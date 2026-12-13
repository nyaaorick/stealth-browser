// src/cft-assets.mjs — Fetch & verify release-hosted CfT assets declared in runtime/cft/manifest.json.
//
// Only files exceeding GitHub's 100MB single-file limit (specifically the 245MB
// Google Chrome for Testing Framework Mach-O) live in GitHub Releases and are .gitignored.
// Everything else in ./runtime/cft/ stays committed in git.
//
// Zero external dependencies — uses only Node.js built-ins (fetch, zlib, crypto, stream).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PKG_ROOT, CFT_MANIFEST_PATH, readCftManifest } from './runtime.mjs';

const inflightDownloads = new Map();

function formatMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function parseMode(mode) {
  if (typeof mode === 'number') return mode;
  if (typeof mode === 'string' && /^[0-7]{3,4}$/.test(mode.trim())) {
    return parseInt(mode.trim(), 8);
  }
  return 0o755;
}

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('error', reject);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

export function getDeclaredExternalAssets() {
  if (!fs.existsSync(CFT_MANIFEST_PATH)) return { manifest: null, assets: [] };
  const manifest = readCftManifest();
  const list = Array.isArray(manifest.externalAssets) ? manifest.externalAssets : [];
  const assets = list.map((item) => ({
    ...item,
    absPath: path.isAbsolute(item.path) ? item.path : path.resolve(PKG_ROOT, item.path),
    parsedMode: parseMode(item.mode),
  }));
  return { manifest, assets };
}

export async function inspectExternalAsset(asset, { verifyHash = false } = {}) {
  const base = {
    path: asset.path,
    absPath: asset.absPath,
    releaseTag: asset.releaseTag || null,
    asset: asset.asset || null,
    url: asset.url || null,
    expectedSize: typeof asset.size === 'number' ? asset.size : null,
    expectedSha256: asset.sha256 || null,
  };

  let st;
  try {
    st = fs.statSync(asset.absPath);
  } catch {
    return { ...base, ok: false, reason: 'missing', actualSize: null, actualSha256: null };
  }

  if (!st.isFile()) {
    return { ...base, ok: false, reason: 'not-a-file', actualSize: null, actualSha256: null };
  }

  if (typeof asset.size === 'number' && st.size !== asset.size) {
    return { ...base, ok: false, reason: 'size-mismatch', actualSize: st.size, actualSha256: null };
  }

  let actualSha256 = null;
  if (verifyHash && asset.sha256) {
    actualSha256 = await sha256File(asset.absPath);
    if (actualSha256 !== asset.sha256) {
      return { ...base, ok: false, reason: 'sha256-mismatch', actualSize: st.size, actualSha256 };
    }
  }

  // Ensure execute permission matches manifest on POSIX platforms.
  if (process.platform !== 'win32' && (asset.parsedMode & 0o111) !== 0) {
    try {
      fs.accessSync(asset.absPath, fs.constants.X_OK);
    } catch {
      return { ...base, ok: false, reason: 'not-executable', actualSize: st.size, actualSha256 };
    }
  }

  return { ...base, ok: true, reason: null, actualSize: st.size, actualSha256 };
}

export async function inspectExternalAssets({ verifyHash = false } = {}) {
  const { manifest, assets } = getDeclaredExternalAssets();
  const results = [];
  for (const asset of assets) {
    results.push(await inspectExternalAsset(asset, { verifyHash }));
  }
  return {
    ok: results.every((r) => r.ok),
    platformMatch: !manifest?.platform || manifest.platform === process.platform,
    assets: results,
  };
}

async function streamToValidatedFile(readable, asset, tmpPath, { contentLength = null, quiet = false, log = console.error } = {}) {
  let compressedBytes = 0;
  let lastLoggedPct = -1;
  let rawBytes = 0;
  const hash = crypto.createHash('sha256');

  const progressStream = new Transform({
    transform(chunk, _enc, cb) {
      compressedBytes += chunk.length;
      if (!quiet && contentLength && contentLength > 0) {
        const pct = Math.min(100, Math.floor((compressedBytes / contentLength) * 100));
        if (pct >= lastLoggedPct + 20 || pct === 100) {
          lastLoggedPct = pct;
          log(`[stealth-browser] downloading ${asset.asset || path.basename(asset.absPath)}... ${pct}% (${formatMiB(compressedBytes)} / ${formatMiB(contentLength)})`);
        }
      }
      cb(null, chunk);
    },
  });

  const hashAndCountStream = new Transform({
    transform(chunk, _enc, cb) {
      rawBytes += chunk.length;
      hash.update(chunk);
      cb(null, chunk);
    },
  });

  const ws = fs.createWriteStream(tmpPath, { mode: asset.parsedMode });
  const stages = [readable, progressStream];
  if (asset.encoding === 'gzip') {
    stages.push(zlib.createGunzip());
  }
  stages.push(hashAndCountStream, ws);

  await pipeline(...stages);

  const actualSha256 = hash.digest('hex');
  if (typeof asset.size === 'number' && rawBytes !== asset.size) {
    throw new Error(`Size mismatch for ${asset.path}: expected ${asset.size} bytes, got ${rawBytes}`);
  }
  if (asset.sha256 && actualSha256 !== asset.sha256) {
    throw new Error(`SHA-256 mismatch for ${asset.path}: expected ${asset.sha256}, got ${actualSha256}`);
  }
  return { rawBytes, actualSha256 };
}

async function downloadViaFetch(asset, tmpPath, opts) {
  const headers = {
    'User-Agent': 'stealth-browser-asset-sync',
    Accept: 'application/octet-stream',
  };
  const res = await fetch(asset.url, { headers, redirect: 'follow' });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${res.statusText} fetching ${asset.url}`);
    err.status = res.status;
    throw err;
  }
  if (!res.body) {
    throw new Error(`Empty response body fetching ${asset.url}`);
  }
  const clHeader = res.headers.get('content-length');
  const contentLength = clHeader ? Number(clHeader) : null;
  const readable = Readable.fromWeb(res.body);
  return streamToValidatedFile(readable, asset, tmpPath, { ...opts, contentLength });
}

async function downloadViaGhCli(asset, tmpPath, opts) {
  if (!asset.repo || !asset.releaseTag || !asset.asset) {
    throw new Error('Manifest asset is missing repo/releaseTag/asset for gh fallback');
  }
  const child = spawn(
    'gh',
    ['release', 'download', asset.releaseTag, '--repo', asset.repo, '--pattern', asset.asset, '--output', '-'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });

  const exitPromise = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`gh release download exited with code ${code}: ${stderr.trim()}`));
    });
  });

  const [result] = await Promise.all([
    streamToValidatedFile(child.stdout, asset, tmpPath, opts),
    exitPromise,
  ]);
  return result;
}

async function downloadSingleAsset(asset, { quiet = false, log = console.error, retries = 2 } = {}) {
  if (!asset.url) {
    throw new Error(`Manifest externalAsset "${asset.path}" has no download url`);
  }

  fs.mkdirSync(path.dirname(asset.absPath), { recursive: true });
  const tmpPath = `${asset.absPath}.sb-download-${process.pid}-${Date.now()}.tmp`;
  const startedAt = Date.now();

  if (!quiet) {
    log(`[stealth-browser] fetching release asset ${asset.releaseTag || ''}/${asset.asset || path.basename(asset.absPath)} -> ${asset.path}`);
  }

  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      let result;
      try {
        result = await downloadViaFetch(asset, tmpPath, { quiet, log });
      } catch (err) {
        // If repo becomes private or unauthenticated fetch gets 401/403/404, try authenticated `gh` CLI.
        if ((err.status === 401 || err.status === 403 || err.status === 404) && asset.repo && asset.releaseTag && asset.asset) {
          const hasGh = spawnSync('gh', ['--version'], { stdio: 'ignore' }).status === 0;
          if (hasGh) {
            if (!quiet) log('[stealth-browser] HTTP fetch returned auth/not-found; falling back to `gh release download`...');
            result = await downloadViaGhCli(asset, tmpPath, { quiet, log });
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }

      if (process.platform !== 'win32') {
        fs.chmodSync(tmpPath, asset.parsedMode);
      }
      fs.renameSync(tmpPath, asset.absPath);

      const elapsedMs = Date.now() - startedAt;
      if (!quiet) {
        log(`[stealth-browser] ready (${formatMiB(result.rawBytes)}, sha256 verified in ${(elapsedMs / 1000).toFixed(1)}s): ${asset.path}`);
      }
      return {
        path: asset.path,
        absPath: asset.absPath,
        status: 'downloaded',
        size: result.rawBytes,
        sha256: result.actualSha256,
        elapsedMs,
      };
    } catch (err) {
      lastErr = err;
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      if (attempt < retries) {
        const delayMs = 1000 * (attempt + 1) * 2;
        if (!quiet) log(`[stealth-browser] download attempt ${attempt + 1} failed (${err.message}); retrying in ${delayMs / 1000}s...`);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  throw lastErr;
}

/**
 * Ensure all release-hosted assets declared in runtime/cft/manifest.json are present at their
 * exact paths and verified against size + SHA-256.
 *
 * Idempotent and concurrency-safe: when already present and valid, exits without network I/O.
 */
export async function ensureExternalAssets({
  force = false,
  verifyHash = true,
  quiet = false,
  log = console.error,
} = {}) {
  const { manifest, assets } = getDeclaredExternalAssets();
  if (assets.length === 0) {
    return { ok: true, skipped: false, assets: [] };
  }

  if (process.env.SB_SKIP_DOWNLOAD === '1' && !force) {
    return { ok: true, skipped: true, reason: 'SB_SKIP_DOWNLOAD=1', assets: [] };
  }

  if (manifest?.platform && manifest.platform !== process.platform && !force) {
    if (!quiet) {
      log(`[stealth-browser] skipping ${manifest.platform}/${manifest.arch || ''} CfT asset on ${process.platform}/${process.arch}`);
    }
    return { ok: true, skipped: true, reason: `platform-mismatch:${process.platform}`, assets: [] };
  }

  const results = [];
  for (const asset of assets) {
    if (!force) {
      const check = await inspectExternalAsset(asset, { verifyHash });
      if (check.ok) {
        results.push({
          path: asset.path,
          absPath: asset.absPath,
          status: 'present',
          size: check.actualSize,
          sha256: check.actualSha256 || asset.sha256 || null,
          elapsedMs: 0,
        });
        continue;
      }
      // If only execute permission is missing and hash matches, fix chmod in place without re-downloading.
      if (check.reason === 'not-executable' && process.platform !== 'win32') {
        const hashOk = !asset.sha256 || (await sha256File(asset.absPath)) === asset.sha256;
        if (hashOk) {
          fs.chmodSync(asset.absPath, asset.parsedMode);
          results.push({
            path: asset.path,
            absPath: asset.absPath,
            status: 'chmod-fixed',
            size: check.actualSize,
            sha256: asset.sha256 || null,
            elapsedMs: 0,
          });
          continue;
        }
      }
    }

    let p = inflightDownloads.get(asset.absPath);
    if (!p) {
      p = downloadSingleAsset(asset, { quiet, log }).finally(() => {
        inflightDownloads.delete(asset.absPath);
      });
      inflightDownloads.set(asset.absPath, p);
    }
    results.push(await p);
  }

  return { ok: true, skipped: false, assets: results };
}

/**
 * Configure local repo git hooks (`core.hooksPath = .githooks`) if inside a git checkout
 * and the user has not configured a custom hooksPath. This ensures `git pull`, `git checkout`,
 * and `git rebase` automatically sync release-hosted CfT assets to their exact paths.
 */
export function installGitHooks({ quiet = false, log = console.error } = {}) {
  const gitPath = path.join(PKG_ROOT, '.git');
  const hooksDir = path.join(PKG_ROOT, '.githooks');
  if (!fs.existsSync(gitPath) || !fs.existsSync(hooksDir)) {
    return { configured: false, reason: 'not-a-git-checkout' };
  }

  const probe = spawnSync('git', ['-C', PKG_ROOT, 'config', '--local', '--get', 'core.hooksPath'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const current = (probe.stdout || '').trim();
  if (current === '.githooks') {
    return { configured: true, alreadyConfigured: true, path: '.githooks' };
  }
  if (current) {
    return { configured: false, custom: true, path: current };
  }

  const set = spawnSync('git', ['-C', PKG_ROOT, 'config', '--local', 'core.hooksPath', '.githooks'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (set.status !== 0) {
    return { configured: false, error: (set.stderr || set.stdout || '').trim() };
  }
  if (!quiet) {
    log('[stealth-browser] enabled local git hooks (core.hooksPath=.githooks) for auto-sync on `git pull`');
  }
  return { configured: true, alreadyConfigured: false, path: '.githooks' };
}
