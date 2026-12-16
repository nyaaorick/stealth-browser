// src/kernel-fetch.mjs — Verified on-demand fetcher and installer for pinned genuine Google Chrome.
// Primary source: Google Omaha + pinned dl.google.com/release2/chrome/ HTTPS direct URLs.
// Fallback source: zero-auth chunked DMG parts hosted on GitHub Releases (reassembled & SHA-256 verified).

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  KERNEL_DIR,
  KERNEL_LOCK_PATH,
  ensureSecureDir,
  isSubPath,
  readKernelLock,
  resolveBundledKernel,
} from './runtime.mjs';
import {
  unregisterFromLaunchServices,
  verifyKernelBundleIntegrity,
} from './codesign.mjs';
import {
  excludeFromTimeMachine,
  hasEngineGuardBinary,
  withProfileLease,
} from './engine-guard.mjs';

export const OMAHA_JSON_URL = 'https://update.googleapis.com/service/update2/json';

export const ALLOWED_PRIMARY_HOSTS = new Set([
  'dl.google.com',
  'edgedl.me.gvt1.com',
  'www.google.com',
]);

export const ALLOWED_FALLBACK_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

const DEFAULT_FETCH_TIMEOUT_MS = 180000;
const MAX_REDIRECTS = 8;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function isAllowedHost(hostname, allowedHosts, { isRedirect = false, allowHttpForTests = false } = {}) {
  const h = String(hostname || '').toLowerCase();
  if (!h) return false;
  if (allowHttpForTests && isLoopbackHost(h)) return true;
  if (allowedHosts && allowedHosts.has(h)) return true;
  if (!isRedirect) return false;
  if (allowedHosts === ALLOWED_PRIMARY_HOSTS && (h.endsWith('.gvt1.com') || h.endsWith('.dl.google.com'))) {
    return true;
  }
  if (allowedHosts === ALLOWED_FALLBACK_HOSTS && h.endsWith('.githubusercontent.com')) {
    return true;
  }
  return false;
}

function validateDownloadUrl(rawUrl, { allowedHosts, isRedirect = false, allowHttpForTests = false } = {}) {
  const parsed = new URL(rawUrl);
  const protoOk = parsed.protocol === 'https:' || (allowHttpForTests && parsed.protocol === 'http:');
  if (!protoOk) {
    throw new Error(`Refusing non-HTTPS kernel download URL: ${rawUrl}`);
  }
  if (!isAllowedHost(parsed.hostname, allowedHosts, { isRedirect, allowHttpForTests })) {
    throw new Error(`Refusing untrusted kernel download host "${parsed.hostname}" in URL: ${rawUrl}`);
  }
  return parsed;
}

function makeWritableAndRemove(targetPath) {
  if (!targetPath || !fs.existsSync(targetPath)) return;
  try {
    execFileSync('chmod', ['-R', 'u+w', targetPath], { stdio: 'ignore' });
  } catch { /* ignore */ }
  fs.rmSync(targetPath, { recursive: true, force: true });
}

function writeJsonAtomic(filePath, data, mode = 0o644) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode });
  fs.renameSync(tmpPath, filePath);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function withKernelInstallLock(kernelDir, fn) {
  ensureSecureDir(kernelDir);
  const lockPath = path.join(kernelDir, '.install.lock');
  if (process.platform === 'darwin' && hasEngineGuardBinary()) {
    return withProfileLease(lockPath, fn, { timeoutMs: 120000 });
  }

  const deadline = Date.now() + 120000;
  let fd = null;
  while (Date.now() < deadline) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      sleepSync(150);
    }
  }
  if (fd === null) {
    throw new Error(`Timed out waiting for Chrome kernel install lock: ${lockPath}`);
  }
  try {
    return await fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.rmSync(lockPath, { force: true }); } catch { /* ignore */ }
  }
}

function assertKernelNotRunning(appPath) {
  if (!fs.existsSync(appPath)) return;
  const targetBin = path.join(path.resolve(appPath), 'Contents', 'MacOS', 'Google Chrome');
  try {
    const out = execFileSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 5000 });
    for (const line of out.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!m) continue;
      if (m[2].includes(targetBin)) {
        throw new Error(
          `Chrome kernel at "${appPath}" is currently in use (PID ${m[1]}). Run "sb stop --all" before replacing it.`,
        );
      }
    }
  } catch (err) {
    if (err?.message?.includes('currently in use')) throw err;
  }
}

/**
 * Query Google's official Omaha JSON update endpoint for macOS Universal Google Chrome DMG metadata.
 */
export async function queryOmahaChromeMac({
  milestonePrefix = '159.',
  ap = 'universal',
  timeoutMs = 20000,
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  let res;
  let bodyText;
  try {
    res = await fetch(OMAHA_JSON_URL, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'stealth-browser-kernel-sync/1.0',
      },
      body: JSON.stringify({
        request: {
          '@os': 'mac',
          '@updater': 'updater',
          arch: 'arm64',
          os: { arch: 'arm64', platform: 'Mac OS X', version: '15.0' },
          protocol: '3.1',
          app: [
            {
              appid: 'com.google.Chrome',
              ap,
              version: '0.0.0.0',
              updatecheck: milestonePrefix ? { targetversionprefix: milestonePrefix } : {},
            },
          ],
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`Omaha query HTTP ${res.status} ${res.statusText}`);
    }
    bodyText = await res.text();
  } finally {
    clearTimeout(timer);
  }

  const stripped = bodyText.replace(/^\)\]\}'\s*\r?\n?/, '');
  const parsed = JSON.parse(stripped);
  const app = parsed?.response?.app?.[0];
  const uc = app?.updatecheck;
  if (!uc || uc.status !== 'ok') {
    throw new Error(
      `Omaha returned status="${uc?.status || 'unknown'}" for milestonePrefix="${milestonePrefix}" (ap="${ap}")`,
    );
  }

  const manifest = uc.manifest || {};
  const pkg = manifest?.packages?.package?.[0];
  const version = String(manifest.version || '').trim();
  const filename = String(pkg?.name || manifest.run || '').trim();
  const size = Number(pkg?.size);
  const sha256 = String(pkg?.hash_sha256 || '').trim().toLowerCase();

  if (!version || !filename || !Number.isSafeInteger(size) || size <= 0 || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error(`Incomplete Omaha manifest for "${milestonePrefix}": ${JSON.stringify(uc)}`);
  }

  const rawUrls = (uc.urls?.url || [])
    .map((u) => (typeof u?.codebase === 'string' ? u.codebase.trim() : ''))
    .filter((u) => u.startsWith('https://'));

  const prioritized = [];
  for (const preferredHost of ['dl.google.com', 'edgedl.me.gvt1.com']) {
    for (const codebase of rawUrls) {
      try {
        const parsedUrl = new URL(codebase);
        if (parsedUrl.hostname.toLowerCase() === preferredHost) {
          const full = new URL(filename, codebase.endsWith('/') ? codebase : `${codebase}/`).toString();
          if (!prioritized.includes(full)) prioritized.push(full);
        }
      } catch { /* ignore invalid codebase */ }
    }
  }
  if (prioritized.length === 0) {
    throw new Error(`No trusted HTTPS download URLs returned by Omaha for ${version}.`);
  }

  const verParts = version.split('.');
  const bundleVersion = verParts.length >= 4 ? `${verParts[2]}.${verParts[3]}` : version;

  return {
    version,
    bundleVersion,
    milestonePrefix: milestonePrefix || null,
    ap,
    filename,
    size,
    sha256,
    urls: prioritized,
  };
}

/**
 * Stream a file download to `destPath` via an atomic `.tmp` file, enforcing HTTPS, allowed hosts,
 * manual redirect verification, exact byte length, and exact SHA-256 checksum.
 */
export async function downloadFileVerified(
  url,
  destPath,
  {
    expectedSize = null,
    expectedSha256 = null,
    allowedHosts = ALLOWED_PRIMARY_HOSTS,
    allowHttpForTests = false,
    headers = {},
    onProgress = null,
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  } = {},
) {
  const initialUrl = validateDownloadUrl(url, {
    allowedHosts,
    isRedirect: false,
    allowHttpForTests,
  });

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;

  const controller = new AbortController();
  const resetTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error(`Download timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
  };
  let timer = setTimeout(() => controller.abort(new Error(`Download timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();

  let writeStream = null;
  try {
    let currentUrl = initialUrl;
    let res = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const reqHeaders = { 'User-Agent': 'stealth-browser-kernel/1.0' };
      for (const [k, v] of Object.entries(headers || {})) {
        if (k.toLowerCase() === 'authorization' && currentUrl.origin !== initialUrl.origin) {
          continue;
        }
        reqHeaders[k] = v;
      }

      res = await fetch(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: reqHeaders,
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel?.().catch(() => {});
        if (!location) {
          throw new Error(`HTTP ${res.status} redirect missing Location header for ${currentUrl}`);
        }
        const nextUrl = new URL(location, currentUrl);
        currentUrl = validateDownloadUrl(nextUrl.toString(), {
          allowedHosts,
          isRedirect: true,
          allowHttpForTests,
        });
        continue;
      }
      break;
    }

    if (!res) {
      throw new Error(`Too many redirects (>${MAX_REDIRECTS}) while fetching ${initialUrl}`);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`Too many redirects (>${MAX_REDIRECTS}) while fetching ${initialUrl}`);
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`HTTP ${res.status} ${res.statusText} fetching ${currentUrl}`);
    }
    if (!res.body) {
      throw new Error(`Empty response body fetching ${currentUrl}`);
    }

    const contentLengthHeader = res.headers.get('content-length');
    if (expectedSize !== null && contentLengthHeader !== null) {
      const headerLen = Number(contentLengthHeader);
      if (Number.isFinite(headerLen) && headerLen !== expectedSize) {
        await res.body.cancel().catch(() => {});
        throw new Error(
          `Content-Length mismatch for ${path.basename(destPath)}: expected ${expectedSize}, got ${headerLen}`,
        );
      }
    }

    const hash = crypto.createHash('sha256');
    let bytesReceived = 0;
    writeStream = fs.createWriteStream(tmpPath, { mode: 0o600 });

    const reader = res.body.getReader();
    while (true) {
      resetTimer();
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      bytesReceived += chunk.length;
      if (expectedSize !== null && bytesReceived > expectedSize) {
        throw new Error(
          `Download exceeded expected size (${bytesReceived} > ${expectedSize}) for ${path.basename(destPath)}`,
        );
      }
      hash.update(chunk);
      if (!writeStream.write(chunk)) {
        await new Promise((resolve, reject) => {
          const onDrain = () => {
            writeStream.off('error', onErr);
            resolve();
          };
          const onErr = (err) => {
            writeStream.off('drain', onDrain);
            reject(err);
          };
          writeStream.once('drain', onDrain);
          writeStream.once('error', onErr);
        });
      }
      if (typeof onProgress === 'function') {
        onProgress({ bytesReceived, totalBytes: expectedSize });
      }
    }

    await new Promise((resolve, reject) => {
      writeStream.once('error', reject);
      writeStream.end(() => resolve());
    });
    writeStream = null;

    if (expectedSize !== null && bytesReceived !== expectedSize) {
      throw new Error(
        `Downloaded size mismatch for ${path.basename(destPath)}: expected ${expectedSize} bytes, got ${bytesReceived}`,
      );
    }

    const digest = hash.digest('hex');
    if (expectedSha256 && digest !== String(expectedSha256).toLowerCase()) {
      throw new Error(
        `SHA-256 mismatch for ${path.basename(destPath)}: expected ${expectedSha256}, got ${digest}`,
      );
    }

    fs.renameSync(tmpPath, destPath);
    return { path: destPath, size: bytesReceived, sha256: digest };
  } catch (err) {
    if (writeStream) {
      try { writeStream.destroy(); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function createProgressEmitter(onProgress, intervalMs = 100) {
  if (typeof onProgress !== 'function') return () => {};
  let lastEmitAt = 0;
  let lastPhase = null;
  let lastPart = null;

  return (event, { force = false } = {}) => {
    const now = Date.now();
    const phaseChanged = event.phase !== lastPhase || (event.partIndex ?? null) !== lastPart;
    const isTerminalPct = typeof event.percent === 'number' && event.percent >= 100;
    if (!force && !phaseChanged && !isTerminalPct && now - lastEmitAt < intervalMs) {
      return;
    }
    lastEmitAt = now;
    lastPhase = event.phase;
    lastPart = event.partIndex ?? null;
    try {
      onProgress({ type: 'progress', ...event });
    } catch { /* ignore listener errors */ }
  };
}

/**
 * Attempt to download the pinned Google Chrome DMG from primary official Google CDN URLs.
 */
export async function downloadDmgFromPrimary(
  lock,
  workDir,
  { allowHttpForTests = false, log = () => {}, onProgress = null, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = {},
) {
  const urls = lock?.primary?.urls || [];
  if (urls.length === 0) {
    throw new Error('Kernel lock contains no primary URLs.');
  }

  const destDmg = path.join(workDir, lock.dmg.filename);
  const errors = [];
  const totalBytes = lock.dmg.size;
  const emitProgress = createProgressEmitter(onProgress);

  for (const url of urls) {
    const host = new URL(url).hostname;
    log(`primary: downloading ${lock.dmg.filename} from ${host}...`);
    const startedAt = Date.now();
    emitProgress({
      phase: 'downloading',
      source: 'primary',
      host,
      bytesReceived: 0,
      totalBytes,
      percent: 0,
      speedBps: 0,
    }, { force: true });

    try {
      const res = await downloadFileVerified(url, destDmg, {
        expectedSize: totalBytes,
        expectedSha256: lock.dmg.sha256,
        allowedHosts: ALLOWED_PRIMARY_HOSTS,
        allowHttpForTests,
        timeoutMs,
        onProgress: ({ bytesReceived }) => {
          const elapsedSec = Math.max((Date.now() - startedAt) / 1000, 0.05);
          const percent = totalBytes > 0 ? Math.min(100, Number(((bytesReceived / totalBytes) * 100).toFixed(1))) : 0;
          emitProgress({
            phase: 'downloading',
            source: 'primary',
            host,
            bytesReceived,
            totalBytes,
            percent,
            speedBps: Math.round(bytesReceived / elapsedSec),
          });
        },
      });
      return {
        dmgPath: res.path,
        url,
        size: res.size,
        sha256: res.sha256,
      };
    } catch (err) {
      errors.push(`${url}: ${err?.message || err}`);
      try { fs.rmSync(destDmg, { force: true }); } catch { /* ignore */ }
    }
  }

  throw new Error(`All primary Google CDN URLs failed:\n  - ${errors.join('\n  - ')}`);
}

async function concatAndVerifyParts(partPaths, destPath, expectedSize, expectedSha256) {
  const tmpPath = `${destPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const hash = crypto.createHash('sha256');
  let totalBytes = 0;

  const out = fs.createWriteStream(tmpPath, { mode: 0o600 });
  try {
    for (const partPath of partPaths) {
      await new Promise((resolve, reject) => {
        const rs = fs.createReadStream(partPath, { highWaterMark: 1024 * 1024 });
        rs.on('data', (chunk) => {
          totalBytes += chunk.length;
          hash.update(chunk);
          if (!out.write(chunk)) {
            rs.pause();
            out.once('drain', () => rs.resume());
          }
        });
        rs.once('error', reject);
        rs.once('end', resolve);
      });
    }
    await new Promise((resolve, reject) => {
      out.once('error', reject);
      out.end(() => resolve());
    });

    if (totalBytes !== expectedSize) {
      throw new Error(`Reassembled DMG size mismatch: expected ${expectedSize}, got ${totalBytes}`);
    }
    const sha256 = hash.digest('hex');
    if (sha256 !== String(expectedSha256).toLowerCase()) {
      throw new Error(`Reassembled DMG SHA-256 mismatch: expected ${expectedSha256}, got ${sha256}`);
    }
    fs.renameSync(tmpPath, destPath);
    return { path: destPath, size: totalBytes, sha256 };
  } catch (err) {
    try { out.destroy(); } catch { /* ignore */ }
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Download chunked DMG parts from the zero-auth public GitHub Release mirror, verify each
 * chunk's SHA-256 independently, reassemble into a single DMG, and verify full DMG SHA-256.
 */
export async function downloadDmgFromFallback(
  lock,
  workDir,
  { allowHttpForTests = false, log = () => {}, onProgress = null, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = {},
) {
  const parts = lock?.fallback?.parts || [];
  if (parts.length === 0) {
    throw new Error('Kernel lock contains no fallback release parts.');
  }

  const partsDir = path.join(workDir, 'parts');
  fs.mkdirSync(partsDir, { recursive: true });
  const destDmg = path.join(workDir, lock.dmg.filename);
  const downloadedParts = [];
  const totalBytes = lock.dmg.size;
  const emitProgress = createProgressEmitter(onProgress);
  const startedAt = Date.now();
  let completedBytes = 0;

  const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim() || '';
  const headers = token ? { Authorization: `Bearer ${token}` } : {};

  try {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const partPath = path.join(partsDir, part.name);
      const partHost = new URL(part.url).hostname;
      log(
        `fallback (${i + 1}/${parts.length}): downloading ${part.name} (${(part.size / (1024 * 1024)).toFixed(1)} MiB)...`,
      );
      emitProgress({
        phase: 'downloading',
        source: 'fallback',
        host: partHost,
        partIndex: i + 1,
        partsCount: parts.length,
        partName: part.name,
        bytesReceived: completedBytes,
        totalBytes,
        percent: totalBytes > 0 ? Math.min(100, Number(((completedBytes / totalBytes) * 100).toFixed(1))) : 0,
        speedBps: 0,
      }, { force: true });

      await downloadFileVerified(part.url, partPath, {
        expectedSize: part.size,
        expectedSha256: part.sha256,
        allowedHosts: ALLOWED_FALLBACK_HOSTS,
        allowHttpForTests,
        headers,
        timeoutMs,
        onProgress: ({ bytesReceived: partBytes }) => {
          const overallBytes = Math.min(totalBytes, completedBytes + partBytes);
          const elapsedSec = Math.max((Date.now() - startedAt) / 1000, 0.05);
          const percent = totalBytes > 0 ? Math.min(100, Number(((overallBytes / totalBytes) * 100).toFixed(1))) : 0;
          emitProgress({
            phase: 'downloading',
            source: 'fallback',
            host: partHost,
            partIndex: i + 1,
            partsCount: parts.length,
            partName: part.name,
            bytesReceived: overallBytes,
            totalBytes,
            percent,
            speedBps: Math.round(overallBytes / elapsedSec),
          });
        },
      });
      completedBytes += part.size;
      downloadedParts.push(partPath);
    }

    log(`fallback: reassembling ${parts.length} parts into ${lock.dmg.filename}...`);
    emitProgress({
      phase: 'reassembling',
      source: 'fallback',
      partsCount: parts.length,
      bytesReceived: totalBytes,
      totalBytes,
      percent: 100,
      speedBps: 0,
    }, { force: true });
    const reassembled = await concatAndVerifyParts(
      downloadedParts,
      destDmg,
      totalBytes,
      lock.dmg.sha256,
    );

    return {
      dmgPath: reassembled.path,
      tag: lock.fallback.tag,
      partsCount: parts.length,
      size: reassembled.size,
      sha256: reassembled.sha256,
    };
  } finally {
    makeWritableAndRemove(partsDir);
  }
}

/**
 * Mount a verified Google Chrome `.dmg` read-only at a temporary mountpoint, invoke `fn(mountDir, chromeAppPath)`,
 * unregister from LaunchServices, and always cleanly detach & remove the mountpoint directory.
 */
export async function withMountedDmg(dmgPath, fn) {
  if (process.platform !== 'darwin') {
    throw new Error('Mounting Chrome .dmg requires macOS');
  }
  const mountRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-dmg-mnt-'));
  const mountDir = path.join(mountRoot, 'vol');
  fs.mkdirSync(mountDir, { recursive: true });
  let attached = false;
  let chromeAppInVol = null;

  try {
    execFileSync(
      'hdiutil',
      ['attach', '-nobrowse', '-readonly', '-mountpoint', mountDir, path.resolve(dmgPath)],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 },
    );
    attached = true;

    chromeAppInVol = path.join(mountDir, 'Google Chrome.app');
    if (!fs.existsSync(chromeAppInVol) || !fs.existsSync(path.join(chromeAppInVol, 'Contents', 'MacOS', 'Google Chrome'))) {
      throw new Error(`Mounted DMG does not contain expected "Google Chrome.app": ${dmgPath}`);
    }

    return await fn(mountDir, chromeAppInVol);
  } finally {
    if (chromeAppInVol) {
      unregisterFromLaunchServices(chromeAppInVol);
    }
    if (attached) {
      try {
        execFileSync('hdiutil', ['detach', mountDir], { stdio: 'ignore', timeout: 30000 });
      } catch {
        try {
          execFileSync('hdiutil', ['detach', '-force', mountDir], { stdio: 'ignore', timeout: 30000 });
        } catch { /* ignore */ }
      }
    }
    fs.rmSync(mountRoot, { recursive: true, force: true });
  }
}

/**
 * Extract `Google Chrome.app` from a verified `.dmg` into `stagingApp` without changing any
 * file contents or symlinks, stripping macOS HFS+ DMG detritus (`FinderInfo`, `ResourceFork`,
 * `quarantine`) so strict `codesign --verify --deep --strict` succeeds on the clean APFS bundle.
 */
export async function extractChromeFromDmg(dmgPath, stagingApp) {
  await withMountedDmg(dmgPath, async (_mountDir, mountedChromeApp) => {
    fs.mkdirSync(path.dirname(stagingApp), { recursive: true });
    execFileSync('ditto', ['--norsrc', mountedChromeApp, stagingApp], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    });
  });

  for (const xattrName of ['com.apple.FinderInfo', 'com.apple.ResourceFork', 'com.apple.quarantine']) {
    try {
      execFileSync('xattr', ['-r', '-s', '-d', xattrName, stagingApp], {
        stdio: 'ignore',
        timeout: 30000,
      });
    } catch { /* ignore if xattr absent */ }
  }

  unregisterFromLaunchServices(stagingApp);
  return stagingApp;
}

/**
 * Verify a DMG's size + SHA-256 against `lock` (when digests exist), extract `Google Chrome.app`
 * via read-only mount + `ditto`, verify bundle signature/entitlements/digests, atomically swap
 * into `kernelDir/engine.noindex/Google Chrome.app`, unregister from LaunchServices, and write
 * `kernelDir/manifest.json`.
 */
export async function installVerifiedDmg(
  dmgPath,
  lock,
  { kernelDir = KERNEL_DIR, sourceLabel = 'unknown', log = () => {}, onProgress = null } = {},
) {
  const resolvedDmg = path.resolve(dmgPath);
  const resolvedKernelDir = path.resolve(kernelDir);
  const engineDir = path.join(resolvedKernelDir, 'engine.noindex');
  const destApp = path.join(engineDir, 'Google Chrome.app');
  const manifestPath = path.join(resolvedKernelDir, 'manifest.json');
  const emitProgress = createProgressEmitter(onProgress);
  const dmgBytes = Number(lock?.dmg?.size) || 0;

  ensureSecureDir(resolvedKernelDir);
  ensureSecureDir(engineDir);
  excludeFromTimeMachine(resolvedKernelDir);

  return withKernelInstallLock(resolvedKernelDir, async () => {
    assertKernelNotRunning(destApp);

    const suffix = `${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    const stagingDir = path.join(engineDir, `.staging-${suffix}`);
    const stagingApp = path.join(stagingDir, 'Google Chrome.app');
    const backupDir = path.join(engineDir, `.backup-${suffix}`);
    const backupApp = path.join(backupDir, 'Google Chrome.app');

    for (const stale of fs.readdirSync(engineDir)) {
      if (stale.startsWith('.staging-') || stale.startsWith('.backup-')) {
        makeWritableAndRemove(path.join(engineDir, stale));
      }
    }

    try {
      log('installing: mounting verified Chrome DMG read-only and copying bundle...');
      emitProgress({
        phase: 'extracting',
        source: sourceLabel,
        bytesReceived: dmgBytes,
        totalBytes: dmgBytes,
        percent: 100,
        speedBps: 0,
      }, { force: true });
      await extractChromeFromDmg(resolvedDmg, stagingApp);

      log('installing: verifying Apple EQHXZ8M8AV signature, provisioning profile, Widevine CDM, and bundle digest...');
      emitProgress({
        phase: 'verifying',
        source: sourceLabel,
        bytesReceived: dmgBytes,
        totalBytes: dmgBytes,
        percent: 100,
        speedBps: 0,
      }, { force: true });
      const expectedCheck = {
        bundleId: lock.bundleId || 'com.google.Chrome',
        teamIdentifier: lock.teamIdentifier || 'EQHXZ8M8AV',
        version: lock.version,
        bundleVersion: lock.bundleVersion,
        ...(lock.integrity ? lock.integrity : {}),
      };
      const integrity = verifyKernelBundleIntegrity(stagingApp, expectedCheck);
      if (!integrity.ok) {
        throw new Error(`Extracted Chrome kernel failed cryptographic verification: ${integrity.error}`);
      }

      const hadExisting = fs.existsSync(destApp) || (() => {
        try {
          fs.lstatSync(destApp);
          return true;
        } catch {
          return false;
        }
      })();

      if (hadExisting) {
        fs.mkdirSync(backupDir, { recursive: true });
        fs.renameSync(destApp, backupApp);
      }
      try {
        fs.renameSync(stagingApp, destApp);
      } catch (swapErr) {
        if (hadExisting && fs.existsSync(backupApp) && !fs.existsSync(destApp)) {
          try { fs.renameSync(backupApp, destApp); } catch { /* ignore */ }
        }
        throw swapErr;
      }

      unregisterFromLaunchServices(destApp);
      makeWritableAndRemove(stagingDir);
      makeWritableAndRemove(backupDir);

      const relAppDir = 'engine.noindex/Google Chrome.app';
      const relBinary = path.join(relAppDir, 'Contents', 'MacOS', 'Google Chrome');
      const manifest = {
        engine: 'chrome',
        product: 'Google Chrome',
        version: integrity.version || lock.version,
        bundleVersion: integrity.bundleVersion || lock.bundleVersion,
        bundleId: 'com.google.Chrome',
        teamIdentifier: 'EQHXZ8M8AV',
        appDir: relAppDir,
        binary: relBinary,
        platform: 'darwin',
        arch: 'arm64',
        hasProvisioningProfile: true,
        provisionProfileSha256: integrity.provisionProfileSha256,
        mainBinarySha256: integrity.mainBinarySha256,
        widevineSha256: integrity.widevineSha256,
        bundleInventorySha256: integrity.bundleInventorySha256,
        installedFrom: sourceLabel,
        installedAt: new Date().toISOString(),
      };
      writeJsonAtomic(manifestPath, manifest, 0o644);
      excludeFromTimeMachine(resolvedKernelDir);

      return {
        installed: true,
        version: manifest.version,
        bundleVersion: manifest.bundleVersion,
        appPath: destApp,
        binary: path.join(destApp, 'Contents', 'MacOS', 'Google Chrome'),
        manifestPath,
        sourceUsed: sourceLabel,
        integrity,
      };
    } catch (err) {
      makeWritableAndRemove(stagingDir);
      throw err;
    }
  });
}

/**
 * Check whether the external kernel matching `kernel-lock.json` is installed and valid.
 * Pass `deep: true` to run full codesign + bundle inventory SHA-256 verification.
 */
export function isKernelInstalled({
  kernelDir = KERNEL_DIR,
  lockPath = KERNEL_LOCK_PATH,
  deep = false,
} = {}) {
  const resolvedKernelDir = path.resolve(kernelDir);
  const manifestPath = path.join(resolvedKernelDir, 'manifest.json');
  let lock = null;
  try {
    lock = readKernelLock(lockPath);
  } catch (err) {
    return {
      ok: false,
      error: err?.message || String(err),
      kernelDir: resolvedKernelDir,
      manifestPath,
      lockPath: lockPath ? path.resolve(lockPath) : null,
      lock: null,
      kernel: null,
      integrity: null,
    };
  }

  let kernel = null;
  try {
    kernel = resolveBundledKernel({
      kernelDir: resolvedKernelDir,
      manifestPath,
      lockPath: lock.lockPath,
    });
  } catch (err) {
    return {
      ok: false,
      error: err?.message || String(err),
      kernelDir: resolvedKernelDir,
      manifestPath,
      lockPath: lock.lockPath,
      lock,
      kernel: null,
      integrity: null,
    };
  }

  let manifestMeta = null;
  try {
    manifestMeta = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch { /* ignore */ }

  if (!deep) {
    return {
      ok: true,
      version: kernel.version,
      bundleVersion: kernel.bundleVersion,
      appPath: kernel.appPath,
      binary: kernel.binary,
      kernelDir: resolvedKernelDir,
      manifestPath,
      lockPath: lock.lockPath,
      installedFrom: manifestMeta?.installedFrom || null,
      installedAt: manifestMeta?.installedAt || null,
      lock,
      kernel,
      integrity: null,
    };
  }

  const integrity = verifyKernelBundleIntegrity(kernel.appPath, {
    bundleId: lock.bundleId,
    teamIdentifier: lock.teamIdentifier,
    version: lock.version,
    bundleVersion: lock.bundleVersion,
    ...lock.integrity,
  });

  return {
    ok: integrity.ok,
    error: integrity.ok ? null : integrity.error,
    version: kernel.version,
    bundleVersion: kernel.bundleVersion,
    appPath: kernel.appPath,
    binary: kernel.binary,
    kernelDir: resolvedKernelDir,
    manifestPath,
    lockPath: lock.lockPath,
    installedFrom: manifestMeta?.installedFrom || null,
    installedAt: manifestMeta?.installedAt || null,
    lock,
    kernel,
    integrity,
  };
}

/**
 * Ensure the pinned Chrome kernel declared by `kernel-lock.json` is installed and verified.
 * Tries primary Google CDN first, automatically falling back to chunked GitHub Release reassembly.
 */
export async function ensureKernelInstalled({
  force = false,
  source = 'auto',
  noFetch = false,
  silent = false,
  allowHttpForTests = false,
  kernelDir = KERNEL_DIR,
  lockPath = KERNEL_LOCK_PATH,
  log = null,
  onProgress = null,
} = {}) {
  const mode = String(source || 'auto').trim().toLowerCase();
  if (!['auto', 'primary', 'fallback'].includes(mode)) {
    throw new Error(`Invalid kernel source "${source}": expected "auto", "primary", or "fallback".`);
  }

  const emit = typeof log === 'function'
    ? log
    : (msg) => {
        if (!silent) process.stderr.write(`[kernel] ${msg}\n`);
      };
  const emitProgress = createProgressEmitter(onProgress);

  const lock = readKernelLock(lockPath);
  if (!force) {
    const existing = isKernelInstalled({ kernelDir, lockPath: lock.lockPath, deep: false });
    if (existing.ok) {
      emitProgress({
        phase: 'done',
        source: existing.installedFrom || 'cached',
        version: existing.version,
        bundleVersion: existing.bundleVersion,
        bytesReceived: lock.dmg.size,
        totalBytes: lock.dmg.size,
        percent: 100,
        speedBps: 0,
      }, { force: true });
      return {
        installed: true,
        downloaded: false,
        sourceUsed: existing.installedFrom || 'cached',
        version: existing.version,
        bundleVersion: existing.bundleVersion,
        appPath: existing.appPath,
        binary: existing.binary,
        manifestPath: existing.manifestPath,
        lockPath: existing.lockPath,
      };
    }
  }

  if (noFetch) {
    throw new Error(
      `Pinned Chrome kernel v${lock.version} is not installed (or needs update) at "${path.resolve(kernelDir)}". Run "sb kernel install" without --no-fetch.`,
    );
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-kernel-fetch-'));
  const cleanupOnSignal = (sig) => {
    try { makeWritableAndRemove(workDir); } catch { /* ignore */ }
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGTERM', cleanupOnSignal);
  process.on('SIGINT', cleanupOnSignal);

  try {
    let dmgResult = null;
    let sourceUsed = null;
    const errors = [];

    if (mode === 'auto' || mode === 'primary') {
      try {
        dmgResult = await downloadDmgFromPrimary(lock, workDir, {
          allowHttpForTests,
          log: emit,
          onProgress,
        });
        sourceUsed = 'primary:google-cdn';
      } catch (err) {
        errors.push(`primary: ${err?.message || err}`);
        if (mode === 'primary') {
          throw new Error(`Primary kernel download failed for v${lock.version}: ${err?.message || err}`);
        }
        emit(`primary download unavailable (${err?.message || err}); falling back to GitHub Release mirror...`);
      }
    }

    if (!dmgResult && (mode === 'auto' || mode === 'fallback')) {
      try {
        dmgResult = await downloadDmgFromFallback(lock, workDir, {
          allowHttpForTests,
          log: emit,
          onProgress,
        });
        sourceUsed = `fallback:github-release:${lock.fallback.tag}`;
      } catch (err) {
        errors.push(`fallback: ${err?.message || err}`);
        throw new Error(`Failed to fetch pinned Chrome kernel v${lock.version}:\n  - ${errors.join('\n  - ')}`);
      }
    }

    const installed = await installVerifiedDmg(dmgResult.dmgPath, lock, {
      kernelDir,
      sourceLabel: sourceUsed,
      log: emit,
      onProgress,
    });
    emitProgress({
      phase: 'done',
      source: sourceUsed,
      version: installed.version,
      bundleVersion: installed.bundleVersion,
      bytesReceived: lock.dmg.size,
      totalBytes: lock.dmg.size,
      percent: 100,
      speedBps: 0,
    }, { force: true });
    emit(`✅ Chrome kernel v${installed.version} ready (${sourceUsed})`);

    return {
      installed: true,
      downloaded: true,
      sourceUsed,
      version: installed.version,
      bundleVersion: installed.bundleVersion,
      appPath: installed.appPath,
      binary: installed.binary,
      manifestPath: installed.manifestPath,
      lockPath: lock.lockPath,
    };
  } finally {
    process.off('SIGTERM', cleanupOnSignal);
    process.off('SIGINT', cleanupOnSignal);
    makeWritableAndRemove(workDir);
  }
}

/**
 * Safely uninstall the managed Google Chrome.app bundle and manifest from `kernelDir`,
 * preserving `kernel-lock.json`, profiles, cookies, vault, and software passkeys.
 */
export async function uninstallKernel({ kernelDir = KERNEL_DIR } = {}) {
  const resolvedKernelDir = path.resolve(kernelDir);
  const engineDir = path.join(resolvedKernelDir, 'engine.noindex');
  const destApp = path.join(engineDir, 'Google Chrome.app');
  const manifestPath = path.join(resolvedKernelDir, 'manifest.json');

  const pathExistsIncludingSymlink = (p) => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };

  if (!fs.existsSync(resolvedKernelDir)) {
    return {
      uninstalled: false,
      alreadyAbsent: true,
      removedApp: false,
      removedManifest: false,
      kernelDir: resolvedKernelDir,
    };
  }

  return withKernelInstallLock(resolvedKernelDir, async () => {
    assertKernelNotRunning(destApp);

    const removedApp = pathExistsIncludingSymlink(destApp);
    if (removedApp) {
      unregisterFromLaunchServices(destApp);
      makeWritableAndRemove(destApp);
    }

    if (fs.existsSync(engineDir)) {
      for (const entry of fs.readdirSync(engineDir)) {
        if (entry.startsWith('.staging-') || entry.startsWith('.backup-')) {
          makeWritableAndRemove(path.join(engineDir, entry));
        }
      }
    }

    const removedManifest = pathExistsIncludingSymlink(manifestPath);
    if (removedManifest) {
      fs.rmSync(manifestPath, { force: true });
    }

    return {
      uninstalled: removedApp || removedManifest,
      alreadyAbsent: !removedApp && !removedManifest,
      removedApp,
      removedManifest,
      kernelDir: resolvedKernelDir,
    };
  });
}

export function isSubPathWithinKernel(candidatePath, kernelDir = KERNEL_DIR) {
  return isSubPath(candidatePath, path.resolve(kernelDir));
}
