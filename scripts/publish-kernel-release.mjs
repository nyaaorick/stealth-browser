#!/usr/bin/env node
// scripts/publish-kernel-release.mjs — Fetch the official pinned Google Chrome DMG from Omaha,
// verify Apple EQHXZ8M8AV signature & digests, split into <=95 MiB chunks, publish to a
// zero-auth GitHub Release fallback mirror (--latest=false), and write browser/kernel/kernel-lock.json.
//
// Usage:
//   node scripts/publish-kernel-release.mjs [--milestone 159.] [--repo nyaaorick/stealth-browser] [--chunk-mb 95] [--dry-run] [--no-install]

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  KERNEL_DIR,
  KERNEL_LOCK_PATH,
  PKG_ROOT,
  readKernelLock,
} from '../src/runtime.mjs';
import { verifyKernelBundleIntegrity } from '../src/codesign.mjs';
import {
  downloadDmgFromPrimary,
  extractChromeFromDmg,
  installVerifiedDmg,
  queryOmahaChromeMac,
} from '../src/kernel-fetch.mjs';

function parseArgs(argv) {
  let milestonePrefix = '159.';
  let repo = 'nyaaorick/stealth-browser';
  let chunkMb = 95;
  let dryRun = false;
  let noInstall = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--milestone' && argv[i + 1]) {
      milestonePrefix = argv[++i];
    } else if (a.startsWith('--milestone=')) {
      milestonePrefix = a.slice('--milestone='.length);
    } else if (a === '--repo' && argv[i + 1]) {
      repo = argv[++i];
    } else if (a.startsWith('--repo=')) {
      repo = a.slice('--repo='.length);
    } else if (a === '--chunk-mb' && argv[i + 1]) {
      chunkMb = Number(argv[++i]);
    } else if (a.startsWith('--chunk-mb=')) {
      chunkMb = Number(a.slice('--chunk-mb='.length));
    } else if (a === '--dry-run') {
      dryRun = true;
    } else if (a === '--no-install') {
      noInstall = true;
    } else if (a === '-h' || a === '--help') {
      console.log(`Usage:
  node scripts/publish-kernel-release.mjs [--milestone <prefix>] [--repo <owner/repo>] [--chunk-mb <n>] [--dry-run] [--no-install]`);
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  if (!Number.isFinite(chunkMb) || chunkMb < 1 || chunkMb > 1900) {
    throw new Error(`Invalid --chunk-mb "${chunkMb}" (expected 1..1900)`);
  }
  return { milestonePrefix, repo, chunkMb, dryRun, noInstall };
}

function splitDmgIntoParts(dmgPath, outDir, filename, chunkBytes) {
  fs.mkdirSync(outDir, { recursive: true });
  const stat = fs.statSync(dmgPath);
  const totalParts = Math.ceil(stat.size / chunkBytes);
  const padWidth = Math.max(2, String(totalParts - 1).length);

  const parts = [];
  const fullHash = crypto.createHash('sha256');
  const fd = fs.openSync(dmgPath, 'r');
  try {
    let offset = 0;
    let index = 0;
    const copyBuf = Buffer.allocUnsafe(1024 * 1024);

    while (offset < stat.size) {
      const partLen = Math.min(chunkBytes, stat.size - offset);
      const partName = `${filename}.part${String(index).padStart(padWidth, '0')}`;
      const partPath = path.join(outDir, partName);
      const partHash = crypto.createHash('sha256');
      const outFd = fs.openSync(partPath, 'w', 0o644);
      let remaining = partLen;

      try {
        while (remaining > 0) {
          const toRead = Math.min(copyBuf.length, remaining);
          const n = fs.readSync(fd, copyBuf, 0, toRead, offset);
          if (n <= 0) break;
          const slice = copyBuf.subarray(0, n);
          fs.writeSync(outFd, slice);
          partHash.update(slice);
          fullHash.update(slice);
          offset += n;
          remaining -= n;
        }
      } finally {
        fs.closeSync(outFd);
      }

      const actualSize = fs.statSync(partPath).size;
      if (actualSize !== partLen) {
        throw new Error(`Chunk size mismatch for ${partName}: expected ${partLen}, wrote ${actualSize}`);
      }
      parts.push({
        name: partName,
        path: partPath,
        size: actualSize,
        sha256: partHash.digest('hex'),
      });
      index += 1;
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    parts,
    reassembledSha256: fullHash.digest('hex'),
  };
}

function releaseExists(tag, repo) {
  try {
    execFileSync('gh', ['release', 'view', tag, '--repo', repo], {
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 20000,
    });
    return true;
  } catch {
    return false;
  }
}

async function main() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error(`publish-kernel-release requires darwin/arm64 (got ${process.platform}/${process.arch})`);
  }

  const opts = parseArgs(process.argv.slice(2));
  const log = (msg) => console.log(`[kernel:publish] ${msg}`);

  log(`Querying Google Omaha for milestone "${opts.milestonePrefix}" (universal)...`);
  const omaha = await queryOmahaChromeMac({
    milestonePrefix: opts.milestonePrefix,
    ap: 'universal',
  });
  log(
    `Omaha resolved Google Chrome v${omaha.version} (${omaha.filename}, ${(omaha.size / (1024 * 1024)).toFixed(1)} MiB, sha256=${omaha.sha256.slice(0, 16)}...)`,
  );

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-kernel-pub-'));
  try {
    const primaryRes = await downloadDmgFromPrimary(
      {
        dmg: { filename: omaha.filename, size: omaha.size, sha256: omaha.sha256 },
        primary: { urls: omaha.urls },
      },
      workDir,
      { log },
    );

    log('Extracting and verifying genuine Google Chrome.app inside official DMG...');
    const extractedApp = path.join(workDir, 'extracted', 'Google Chrome.app');
    await extractChromeFromDmg(primaryRes.dmgPath, extractedApp);
    const integrity = verifyKernelBundleIntegrity(extractedApp, {
      bundleId: 'com.google.Chrome',
      teamIdentifier: 'EQHXZ8M8AV',
      version: omaha.version,
      bundleVersion: omaha.bundleVersion,
    });
    if (!integrity.ok) {
      throw new Error(`Official DMG Chrome bundle failed verification: ${integrity.error}`);
    }
    fs.rmSync(path.join(workDir, 'extracted'), { recursive: true, force: true });
    log(
      `Verified EQHXZ8M8AV bundle v${integrity.version} (build ${integrity.bundleVersion}, inventory=${integrity.bundleInventorySha256.slice(0, 12)}...)`,
    );

    const chunkBytes = opts.chunkMb * 1024 * 1024;
    const partsDir = path.join(workDir, 'parts');
    log(`Splitting ${omaha.filename} into ${opts.chunkMb} MiB chunks...`);
    const split = splitDmgIntoParts(primaryRes.dmgPath, partsDir, omaha.filename, chunkBytes);
    if (split.reassembledSha256 !== omaha.sha256) {
      throw new Error(
        `Chunk split verification failed: reassembled SHA-256 ${split.reassembledSha256} !== ${omaha.sha256}`,
      );
    }

    const tag = `chrome-${omaha.version}-darwin-universal`;
    const lock = {
      schemaVersion: 1,
      engine: 'chrome',
      product: 'Google Chrome',
      platform: 'darwin',
      arch: 'arm64',
      version: integrity.version || omaha.version,
      bundleVersion: integrity.bundleVersion || omaha.bundleVersion,
      bundleId: 'com.google.Chrome',
      teamIdentifier: 'EQHXZ8M8AV',
      dmg: {
        filename: omaha.filename,
        size: omaha.size,
        sha256: omaha.sha256,
      },
      primary: {
        milestonePrefix: opts.milestonePrefix,
        ap: omaha.ap,
        urls: omaha.urls,
      },
      fallback: {
        provider: 'github-release',
        repo: opts.repo,
        tag,
        chunkBytes,
        parts: split.parts.map((p) => ({
          name: p.name,
          url: `https://github.com/${opts.repo}/releases/download/${tag}/${p.name}`,
          size: p.size,
          sha256: p.sha256,
        })),
      },
      integrity: {
        provisionProfileSha256: integrity.provisionProfileSha256,
        mainBinarySha256: integrity.mainBinarySha256,
        widevineSha256: integrity.widevineSha256,
        bundleInventorySha256: integrity.bundleInventorySha256,
      },
      publishedAt: new Date().toISOString(),
    };

    if (opts.dryRun) {
      log(`--dry-run enabled; skipping GitHub Release publish and lock write.`);
      console.log(JSON.stringify(lock, null, 2));
      return;
    }

    const partPaths = split.parts.map((p) => p.path);
    const notes = [
      `Pinned unmodified Google Chrome kernel v${lock.version} (build ${lock.bundleVersion}) for StealthBrowser (macOS Universal, EQHXZ8M8AV).`,
      '',
      `DMG: \`${lock.dmg.filename}\` (${lock.dmg.size} bytes)`,
      `DMG SHA-256: \`${lock.dmg.sha256}\``,
      '',
      'Chunked parts for zero-auth fallback mirror (each part verified before reassembly):',
      ...lock.fallback.parts.map((p) => `- \`${p.name}\` (${p.size} bytes) \`sha256:${p.sha256}\``),
    ].join('\n');

    if (releaseExists(tag, opts.repo)) {
      log(`Updating existing GitHub Release "${tag}" on ${opts.repo}...`);
      execFileSync('gh', ['release', 'upload', tag, '--repo', opts.repo, '--clobber', ...partPaths], {
        cwd: PKG_ROOT,
        stdio: 'inherit',
        timeout: 300000,
      });
    } else {
      log(`Creating GitHub Release "${tag}" (--latest=false) on ${opts.repo}...`);
      execFileSync(
        'gh',
        [
          'release', 'create', tag,
          '--repo', opts.repo,
          '--title', `Chrome Kernel ${lock.version} (macOS Universal Mirror)`,
          '--notes', notes,
          '--latest=false',
          ...partPaths,
        ],
        {
          cwd: PKG_ROOT,
          stdio: 'inherit',
          timeout: 300000,
        },
      );
    }

    const releaseViewRaw = execFileSync(
      'gh',
      ['release', 'view', tag, '--repo', opts.repo, '--json', 'assets,tagName,url'],
      { cwd: PKG_ROOT, encoding: 'utf8', timeout: 30000 },
    );
    const releaseView = JSON.parse(releaseViewRaw);
    const uploadedAssets = new Map((releaseView.assets || []).map((a) => [a.name, a.size]));
    for (const p of lock.fallback.parts) {
      if (uploadedAssets.get(p.name) !== p.size) {
        throw new Error(`GitHub Release asset mismatch for ${p.name}: expected ${p.size}, got ${uploadedAssets.get(p.name)}`);
      }
    }

    fs.mkdirSync(path.dirname(KERNEL_LOCK_PATH), { recursive: true });
    const lockTmp = `${KERNEL_LOCK_PATH}.tmp.${process.pid}`;
    fs.writeFileSync(lockTmp, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
    fs.renameSync(lockTmp, KERNEL_LOCK_PATH);

    const validatedLock = readKernelLock(KERNEL_LOCK_PATH);
    log(`Wrote verified lockfile: ${KERNEL_LOCK_PATH}`);

    if (!opts.noInstall) {
      await installVerifiedDmg(primaryRes.dmgPath, validatedLock, {
        kernelDir: KERNEL_DIR,
        sourceLabel: 'publish:omaha-primary',
        log,
      });
      log(`✅ Installed Chrome kernel v${validatedLock.version} into ${KERNEL_DIR}`);
    }

    log(`✅ Published fallback release: ${releaseView.url || tag}`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`publish-kernel-release failed: ${err?.message || err}`);
  process.exit(1);
});
