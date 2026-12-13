#!/usr/bin/env node
// scripts/publish-cft-release.mjs — Package the signed >100MB CfT Framework binary as .gz,
// update ./runtime/cft/manifest.json (size, sha256, releaseTag, asset, url), and publish/update
// the GitHub Release via `gh`.
//
// Run this after upgrading ./runtime/cft/ and running `npm run resign`.
//
// Usage:
//   node scripts/publish-cft-release.mjs           # verify codesign, gzip, update manifest, upload release
//   node scripts/publish-cft-release.mjs --dry-run # verify & compute metadata without uploading

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { PKG_ROOT, CFT_MANIFEST_PATH, readCftManifest } from '../src/runtime.mjs';
import { sha256File } from '../src/cft-assets.mjs';
import { resolveBundledAppBundle, verifySignature } from '../src/codesign.mjs';

const dryRun = process.argv.includes('--dry-run');

function runGh(args, opts = {}) {
  const r = spawnSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  if (r.error) throw r.error;
  return r;
}

async function main() {
  const manifest = readCftManifest();
  const assets = Array.isArray(manifest.externalAssets) ? manifest.externalAssets : [];
  if (assets.length === 0) {
    throw new Error(`No externalAssets declared in ${CFT_MANIFEST_PATH}`);
  }

  // 1. Ensure macOS bundle signature is strictly valid before publishing.
  if (process.platform === 'darwin') {
    const appBundle = resolveBundledAppBundle();
    if (!appBundle) throw new Error('Could not resolve bundled .app bundle');
    const v = verifySignature(appBundle);
    if (!v.ok) {
      throw new Error(`Bundle fails codesign --verify --deep --strict. Run "npm run resign" first:\n${v.output}`);
    }
    console.log('✅ codesign --verify --deep --strict PASS');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cft-release-'));
  try {
    let manifestChanged = false;

    for (const item of assets) {
      const absPath = path.isAbsolute(item.path) ? item.path : path.resolve(PKG_ROOT, item.path);
      if (!fs.existsSync(absPath)) {
        throw new Error(`Local asset not found: "${absPath}"`);
      }

      const st = fs.statSync(absPath);
      const sha256 = await sha256File(absPath);
      const repo = item.repo || 'nyaaorick/stealth-browser';
      const releaseTag = item.releaseTag || `cft-${manifest.version}-rev${manifest.revision}-${manifest.platform}-${manifest.arch}`;
      const assetName = item.asset || `Google-Chrome-for-Testing-Framework-${manifest.version}-rev${manifest.revision}-${manifest.platform}-${manifest.arch}.gz`;
      const url = `https://github.com/${repo}/releases/download/${releaseTag}/${assetName}`;

      if (
        item.size !== st.size
        || item.sha256 !== sha256
        || item.releaseTag !== releaseTag
        || item.asset !== assetName
        || item.url !== url
      ) {
        item.repo = repo;
        item.releaseTag = releaseTag;
        item.asset = assetName;
        item.url = url;
        item.encoding = 'gzip';
        item.size = st.size;
        item.sha256 = sha256;
        item.mode = item.mode || '0755';
        manifestChanged = true;
      }

      console.log(`asset  : ${assetName}`);
      console.log(`tag    : ${releaseTag}`);
      console.log(`size   : ${st.size} bytes (${(st.size / (1024 * 1024)).toFixed(1)} MiB)`);
      console.log(`sha256 : ${sha256}`);
      console.log(`url    : ${url}`);

      if (dryRun) {
        console.log('(dry-run: skipped gzip & GitHub release upload)');
        continue;
      }

      const gzPath = path.join(tmpDir, assetName);
      console.log(`compressing -> ${gzPath} ...`);
      await pipeline(
        fs.createReadStream(absPath),
        zlib.createGzip({ level: 6 }),
        fs.createWriteStream(gzPath),
      );
      const gzStat = fs.statSync(gzPath);
      console.log(`compressed: ${(gzStat.size / (1024 * 1024)).toFixed(1)} MiB`);

      // Check if release already exists.
      const view = runGh(['release', 'view', releaseTag, '--repo', repo]);
      if (view.status === 0) {
        console.log(`updating existing GitHub Release "${releaseTag}"...`);
        const up = runGh(['release', 'upload', releaseTag, gzPath, '--repo', repo, '--clobber']);
        if (up.status !== 0) {
          throw new Error(`gh release upload failed:\n${up.stderr || up.stdout}`);
        }
      } else {
        console.log(`creating GitHub Release "${releaseTag}"...`);
        const notes = [
          `Signed Chrome for Testing Framework binary for \`stealth-browser\`.`,
          '',
          `- Version: \`${manifest.version}\` (Playwright rev \`${manifest.revision}\`)`,
          `- Platform: \`${manifest.platform}/${manifest.arch}\``,
          `- Target path: \`${item.path}\``,
          `- Raw size: \`${st.size}\` bytes (${(st.size / (1024 * 1024)).toFixed(1)} MiB)`,
          `- Raw SHA-256: \`${sha256}\``,
          `- Signature: adhoc sealed (\`codesign --verify --deep --strict\` PASS)`,
          '',
          'This asset is downloaded and verified automatically on `npm install`, `git pull` (via `.githooks`), `npm run doctor`, or first launch.',
        ].join('\n');

        const create = runGh([
          'release',
          'create',
          releaseTag,
          gzPath,
          '--repo',
          repo,
          '--target',
          'main',
          '--title',
          `CfT Framework ${manifest.version} (rev ${manifest.revision}, ${manifest.platform}/${manifest.arch})`,
          '--notes',
          notes,
        ]);
        if (create.status !== 0) {
          throw new Error(`gh release create failed:\n${create.stderr || create.stdout}`);
        }
      }

      console.log(`✅ Published ${url}`);
    }

    if (manifestChanged && !dryRun) {
      fs.writeFileSync(CFT_MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      console.log(`✅ Updated ${CFT_MANIFEST_PATH}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`publish-cft-release failed: ${err?.message || err}`);
  process.exit(1);
});
