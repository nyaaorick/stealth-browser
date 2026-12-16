#!/usr/bin/env node
// scripts/sync-chrome-kernel.mjs — Sync an unmodified, single-version genuine Google Chrome.app
// into ./browser/kernel/engine.noindex/Google Chrome.app without modifying signed bundle contents or metadata.
//
// Usage:
//   node scripts/sync-chrome-kernel.mjs [--source "/Applications/Google Chrome.app"] [--force]
//   node scripts/sync-chrome-kernel.mjs --check

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  PKG_ROOT,
  KERNEL_DIR,
  KERNEL_ENGINE_DIR,
  KERNEL_APP_PATH,
  KERNEL_MANIFEST_PATH,
  resolveBundledKernel,
} from '../src/runtime.mjs';
import {
  verifyKernelBundleIntegrity,
  unregisterFromLaunchServices,
} from '../src/codesign.mjs';

const ENGINE_DIR = KERNEL_ENGINE_DIR;
const DEST_APP = KERNEL_APP_PATH;
const LEGACY_DEST_APP = path.join(KERNEL_DIR, 'Google Chrome.app');
const STAGING_APP = path.join(ENGINE_DIR, '.staging-Google Chrome.app');
const BACKUP_APP = path.join(ENGINE_DIR, '.backup-Google Chrome.app');
const LEGACY_STAGING_APP = path.join(KERNEL_DIR, '.staging-Google Chrome.app');
const MANIFEST_PATH = KERNEL_MANIFEST_PATH;
const DEFAULT_SOURCE = process.env.SB_CHROME_SOURCE?.trim() || '/Applications/Google Chrome.app';

const WIDEVINE_REL = path.join(
  'Libraries',
  'WidevineCdm',
  '_platform_specific',
  'mac_arm64',
  'libwidevinecdm.dylib',
);

function parseArgs(argv) {
  let source = DEFAULT_SOURCE;
  let checkOnly = false;
  let force = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') {
      checkOnly = true;
    } else if (a === '--force' || a === '-f') {
      force = true;
    } else if (a === '--source') {
      if (i + 1 >= argv.length) throw new Error('--source requires a path argument');
      source = argv[++i];
    } else if (a.startsWith('--source=')) {
      source = a.slice('--source='.length);
      if (!source) throw new Error('--source requires a non-empty path');
    } else if (a === '-h' || a === '--help') {
      console.log(`Usage:
  node scripts/sync-chrome-kernel.mjs [--source <path>] [--force]
  node scripts/sync-chrome-kernel.mjs --check`);
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  return { source: path.resolve(source), checkOnly, force };
}

function codesign(args, timeout = 120000) {
  const r = spawnSync('codesign', args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) throw r.error;
  return {
    status: r.status,
    output: `${r.stdout || ''}${r.stderr || ''}`.trim(),
  };
}

function readPlistKey(plistPath, key) {
  return execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plistPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function readBinaryVersion(binaryPath) {
  const out = execFileSync(binaryPath, ['--version'], {
    encoding: 'utf8',
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const m = out.match(/(\d+\.\d+\.\d+\.\d+)/);
  if (!m) {
    throw new Error(`Cannot parse Chrome version from "${out}"`);
  }
  return { full: m[1], out };
}

function verifyChromeBundle(appPath, label = 'Chrome bundle', { allowExtraVersions = false } = {}) {
  if (!appPath.endsWith('.app') || !fs.existsSync(path.join(appPath, 'Contents', 'Info.plist'))) {
    throw new Error(`${label} is not a valid .app bundle: ${appPath}`);
  }

  const profilePath = path.join(appPath, 'Contents', 'embedded.provisionprofile');
  if (!fs.existsSync(profilePath)) {
    throw new Error(`${label} missing Contents/embedded.provisionprofile: ${appPath}`);
  }

  const fwVersionsDir = path.join(
    appPath,
    'Contents',
    'Frameworks',
    'Google Chrome Framework.framework',
    'Versions',
  );
  const currentLink = path.join(fwVersionsDir, 'Current');
  let activeVer;
  try {
    activeVer = fs.readlinkSync(currentLink);
  } catch (err) {
    throw new Error(`${label} missing Versions/Current symlink: ${err.message}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(activeVer) || activeVer === '.' || activeVer === '..') {
    throw new Error(`${label} has unsafe Versions/Current symlink target: "${activeVer}"`);
  }
  const activeVerDir = path.join(fwVersionsDir, activeVer);
  if (!fs.existsSync(activeVerDir) || !fs.statSync(activeVerDir).isDirectory()) {
    throw new Error(`${label} active framework version directory missing: ${activeVerDir}`);
  }

  const widevinePath = path.join(activeVerDir, WIDEVINE_REL);
  if (!fs.existsSync(widevinePath)) {
    throw new Error(`${label} missing arm64 Widevine CDM: ${widevinePath}`);
  }

  const verifyRes = codesign(['--verify', '--deep', '--strict', '--verbose=4', appPath]);
  if (verifyRes.status !== 0) {
    const onlyStaleVersions = allowExtraVersions
      && /embedded framework contains modified or invalid version/.test(verifyRes.output);
    if (!onlyStaleVersions) {
      throw new Error(`${label} failed codesign --verify --deep --strict:\n${verifyRes.output}`);
    }
    const exeCheck = codesign(['--verify', '--verbose=2', path.join(appPath, 'Contents', 'MacOS', 'Google Chrome')]);
    if (exeCheck.status !== 0) {
      throw new Error(`${label} main binary failed codesign --verify:\n${exeCheck.output}`);
    }
    const fwCheck = codesign(['--verify', '--deep', '--strict', '--verbose=2', path.join(fwVersionsDir, 'Current')]);
    if (fwCheck.status !== 0) {
      throw new Error(`${label} active framework failed codesign --verify --deep --strict:\n${fwCheck.output}`);
    }
  }

  const descRes = codesign(['-d', '--verbose=4', appPath], 30000);
  if (descRes.status !== 0) {
    throw new Error(`${label} failed codesign -d:\n${descRes.output}`);
  }
  const identifier = descRes.output.match(/^Identifier=(.+)$/m)?.[1] ?? null;
  const teamId = descRes.output.match(/^TeamIdentifier=(.+)$/m)?.[1] ?? null;
  if (identifier !== 'com.google.Chrome') {
    throw new Error(`${label} unexpected Identifier "${identifier}" (expected com.google.Chrome)`);
  }
  if (teamId !== 'EQHXZ8M8AV') {
    throw new Error(`${label} unexpected TeamIdentifier "${teamId}" (expected EQHXZ8M8AV)`);
  }

  const infoPlist = path.join(appPath, 'Contents', 'Info.plist');
  const shortVersion = readPlistKey(infoPlist, 'CFBundleShortVersionString');
  const bundleVersion = readPlistKey(infoPlist, 'CFBundleVersion');
  const exePath = path.join(appPath, 'Contents', 'MacOS', 'Google Chrome');
  const binVer = readBinaryVersion(exePath);

  return {
    appPath,
    exePath,
    activeVer,
    version: binVer.full || shortVersion,
    shortVersion,
    bundleVersion,
    identifier,
    teamIdentifier: teamId,
    widevinePath,
    hasProvisioningProfile: true,
  };
}

function existsIncludingSymlink(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function makeWritableAndRemove(targetPath) {
  if (!existsIncludingSymlink(targetPath)) return;
  const lst = fs.lstatSync(targetPath);
  if (lst.isSymbolicLink()) {
    fs.unlinkSync(targetPath);
    return;
  }
  try {
    execFileSync('chmod', ['-R', 'u+w', targetPath], { stdio: 'ignore' });
  } catch { /* ignore */ }
  fs.rmSync(targetPath, { recursive: true, force: true });
}

function copyEntryViaDittoOrSymlink(srcPath, dstPath) {
  const lst = fs.lstatSync(srcPath);
  if (lst.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(srcPath), dstPath);
  } else {
    execFileSync('ditto', [srcPath, dstPath], { stdio: 'inherit' });
  }
}

function assertKernelNotRunning() {
  const candidates = new Set();
  for (const app of [DEST_APP, LEGACY_DEST_APP]) {
    const exe = path.join(app, 'Contents', 'MacOS', 'Google Chrome');
    candidates.add(exe);
    try {
      if (fs.existsSync(exe)) {
        candidates.add(fs.realpathSync(exe));
      }
    } catch { /* ignore */ }
  }

  const ps = spawnSync('ps', ['-axo', 'pid=,command='], {
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (ps.error || ps.status !== 0 || !ps.stdout) return;
  for (const line of ps.stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    for (const exe of candidates) {
      if (trimmed.includes(exe)) {
        const pid = trimmed.split(/\s+/)[0];
        throw new Error(
          `Refusing to replace Chrome kernel while it is running (pid=${pid}). Stop running profiles first ("sb stop --all").`,
        );
      }
    }
  }
}

function writeManifestAtomic(manifest) {
  const tmpPath = `${MANIFEST_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, MANIFEST_PATH);
}

function runCheck() {
  if (existsIncludingSymlink(LEGACY_DEST_APP)) {
    throw new Error(
      `Legacy Chrome kernel path leaked at "${LEGACY_DEST_APP}". Run "npm run sync-chrome -- --force" to migrate cleanly into "${DEST_APP}".`,
    );
  }
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error(`Kernel manifest not found at ${MANIFEST_PATH}. Run "npm run sync-chrome" first.`);
  }

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  if (!manifest || manifest.engine !== 'chrome' || typeof manifest.binary !== 'string') {
    throw new Error(`Invalid Chrome kernel manifest at ${MANIFEST_PATH}`);
  }
  if (manifest.appDir !== 'engine.noindex/Google Chrome.app') {
    throw new Error(`Manifest appDir mismatch: expected "engine.noindex/Google Chrome.app", got "${manifest.appDir}"`);
  }

  const kernel = resolveBundledKernel();
  const expectedExe = path.join(DEST_APP, 'Contents', 'MacOS', 'Google Chrome');
  if (kernel.binary !== expectedExe) {
    throw new Error(`Manifest binary mismatch: expected "${expectedExe}", got "${kernel.binary}"`);
  }

  for (const key of ['provisionProfileSha256', 'mainBinarySha256', 'widevineSha256', 'bundleInventorySha256']) {
    if (typeof manifest[key] !== 'string' || !/^[a-f0-9]{64}$/i.test(manifest[key])) {
      throw new Error(`Manifest missing valid SHA-256 digest "${key}" at ${MANIFEST_PATH}. Run "npm run sync-chrome -- --force".`);
    }
  }

  const integrity = verifyKernelBundleIntegrity(DEST_APP, manifest);
  if (!integrity.ok) {
    throw new Error(`Chrome kernel integrity check failed: ${integrity.error}`);
  }
  const binVer = readBinaryVersion(kernel.binary);
  if (manifest.version && binVer.full !== String(manifest.version)) {
    throw new Error(`Chrome binary version mismatch: expected ${manifest.version}, got ${binVer.full}`);
  }

  console.log(
    `✅ Chrome kernel OK: v${binVer.full} (build ${integrity.bundleVersion}, team=${integrity.teamIdentifier}, embedded.provisionprofile=present, codesign --strict=ok, inventory=${integrity.bundleInventorySha256.slice(0, 12)}…)`,
  );
  console.log(`   path: ${DEST_APP}`);
}

function runSync({ source, force }) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error(`sync-chrome requires darwin/arm64 (got ${process.platform}/${process.arch})`);
  }

  console.log(`[sync-chrome] inspecting source: ${source}`);
  const srcInfo = verifyChromeBundle(source, 'Source Google Chrome.app', { allowExtraVersions: true });
  const srcIntegrity = verifyKernelBundleIntegrity(source, { allowExtraVersions: true });
  if (!srcIntegrity.ok) {
    throw new Error(`Source Chrome integrity check failed: ${srcIntegrity.error}`);
  }

  if (!force && !existsIncludingSymlink(LEGACY_DEST_APP) && fs.existsSync(DEST_APP) && fs.existsSync(MANIFEST_PATH)) {
    try {
      const existingManifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
      const hasAllDigests = ['provisionProfileSha256', 'mainBinarySha256', 'widevineSha256', 'bundleInventorySha256']
        .every((k) => typeof existingManifest[k] === 'string' && /^[a-f0-9]{64}$/i.test(existingManifest[k]));
      if (
        hasAllDigests
        && existingManifest.appDir === 'engine.noindex/Google Chrome.app'
        && existingManifest.binary === 'browser/kernel/engine.noindex/Google Chrome.app/Contents/MacOS/Google Chrome'
        && existingManifest.source === source
      ) {
        const existingIntegrity = verifyKernelBundleIntegrity(DEST_APP, existingManifest);
        const existingBinVer = readBinaryVersion(path.join(DEST_APP, 'Contents', 'MacOS', 'Google Chrome'));
        if (
          existingIntegrity.ok
          && existingBinVer.full === srcInfo.version
          && existingIntegrity.bundleVersion === srcInfo.bundleVersion
          && existingIntegrity.provisionProfileSha256 === srcIntegrity.provisionProfileSha256
          && existingIntegrity.mainBinarySha256 === srcIntegrity.mainBinarySha256
          && existingIntegrity.widevineSha256 === srcIntegrity.widevineSha256
        ) {
          unregisterFromLaunchServices(LEGACY_DEST_APP);
          unregisterFromLaunchServices(DEST_APP);
          const size = execFileSync('du', ['-sh', DEST_APP], { encoding: 'utf8' }).trim().split(/\s+/)[0];
          console.log(
            `✅ Chrome kernel already up-to-date: v${existingBinVer.full} (build ${existingIntegrity.bundleVersion}, team=${existingIntegrity.teamIdentifier}, size=${size})`,
          );
          return;
        }
      }
    } catch {
      // Existing kernel invalid or incomplete; proceed with fresh sync.
    }
  }

  assertKernelNotRunning();

  fs.mkdirSync(ENGINE_DIR, { recursive: true });
  makeWritableAndRemove(STAGING_APP);
  makeWritableAndRemove(BACKUP_APP);
  makeWritableAndRemove(LEGACY_STAGING_APP);

  console.log(`[sync-chrome] staging single active version (${srcInfo.activeVer}) into ${STAGING_APP}`);
  try {
    const srcContents = path.join(source, 'Contents');
    const dstContents = path.join(STAGING_APP, 'Contents');
    fs.mkdirSync(dstContents, { recursive: true });

    for (const entry of fs.readdirSync(srcContents, { withFileTypes: true })) {
      if (entry.name === 'Frameworks') continue;
      copyEntryViaDittoOrSymlink(path.join(srcContents, entry.name), path.join(dstContents, entry.name));
    }

    const srcFrameworks = path.join(srcContents, 'Frameworks');
    const dstFrameworks = path.join(dstContents, 'Frameworks');
    fs.mkdirSync(dstFrameworks, { recursive: true });

    for (const entry of fs.readdirSync(srcFrameworks, { withFileTypes: true })) {
      const srcItem = path.join(srcFrameworks, entry.name);
      const dstItem = path.join(dstFrameworks, entry.name);
      if (entry.name !== 'Google Chrome Framework.framework') {
        copyEntryViaDittoOrSymlink(srcItem, dstItem);
        continue;
      }

      fs.mkdirSync(dstItem, { recursive: true });
      for (const fwEntry of fs.readdirSync(srcItem, { withFileTypes: true })) {
        if (fwEntry.name === 'Versions') continue;
        copyEntryViaDittoOrSymlink(path.join(srcItem, fwEntry.name), path.join(dstItem, fwEntry.name));
      }

      const srcVersions = path.join(srcItem, 'Versions');
      const dstVersions = path.join(dstItem, 'Versions');
      fs.mkdirSync(dstVersions, { recursive: true });
      execFileSync(
        'ditto',
        [path.join(srcVersions, srcInfo.activeVer), path.join(dstVersions, srcInfo.activeVer)],
        { stdio: 'inherit' },
      );
      fs.symlinkSync(srcInfo.activeVer, path.join(dstVersions, 'Current'));
    }

    console.log('[sync-chrome] verifying staged Chrome kernel signature & integrity...');
    const stagedInfo = verifyChromeBundle(STAGING_APP, 'Staged Chrome kernel');
    const stagedIntegrity = verifyKernelBundleIntegrity(STAGING_APP, {
      bundleId: 'com.google.Chrome',
      teamIdentifier: 'EQHXZ8M8AV',
      version: stagedInfo.shortVersion,
      bundleVersion: stagedInfo.bundleVersion,
      provisionProfileSha256: srcIntegrity.provisionProfileSha256,
      mainBinarySha256: srcIntegrity.mainBinarySha256,
      widevineSha256: srcIntegrity.widevineSha256,
    });
    if (!stagedIntegrity.ok) {
      throw new Error(`Staged Chrome kernel failed integrity verification: ${stagedIntegrity.error}`);
    }

    // Protected replacement: move existing DEST_APP aside before committing STAGING_APP.
    const hadExisting = existsIncludingSymlink(DEST_APP);
    if (hadExisting) {
      fs.renameSync(DEST_APP, BACKUP_APP);
    }
    try {
      fs.renameSync(STAGING_APP, DEST_APP);
    } catch (renameErr) {
      if (hadExisting && existsIncludingSymlink(BACKUP_APP) && !existsIncludingSymlink(DEST_APP)) {
        try { fs.renameSync(BACKUP_APP, DEST_APP); } catch { /* ignore */ }
      }
      throw renameErr;
    }

    unregisterFromLaunchServices(LEGACY_DEST_APP);
    makeWritableAndRemove(LEGACY_DEST_APP);
    unregisterFromLaunchServices(DEST_APP);

    const manifest = {
      engine: 'chrome',
      product: 'Google Chrome',
      version: stagedInfo.version,
      bundleVersion: stagedInfo.bundleVersion,
      bundleId: 'com.google.Chrome',
      teamIdentifier: 'EQHXZ8M8AV',
      appDir: 'engine.noindex/Google Chrome.app',
      binary: 'browser/kernel/engine.noindex/Google Chrome.app/Contents/MacOS/Google Chrome',
      platform: 'darwin',
      arch: 'arm64',
      hasProvisioningProfile: true,
      provisionProfileSha256: stagedIntegrity.provisionProfileSha256,
      mainBinarySha256: stagedIntegrity.mainBinarySha256,
      widevineSha256: stagedIntegrity.widevineSha256,
      bundleInventorySha256: stagedIntegrity.bundleInventorySha256,
      syncedAt: new Date().toISOString(),
      source,
    };
    writeManifestAtomic(manifest);
    makeWritableAndRemove(BACKUP_APP);

    const size = execFileSync('du', ['-sh', DEST_APP], { encoding: 'utf8' }).trim().split(/\s+/)[0];
    console.log(
      `✅ Synced Chrome kernel: v${manifest.version} (build ${manifest.bundleVersion}, team=${manifest.teamIdentifier}, size=${size}, inventory=${manifest.bundleInventorySha256.slice(0, 12)}…)`,
    );
    console.log(`   path: ${DEST_APP}`);
    console.log(`   manifest: ${MANIFEST_PATH}`);
  } catch (err) {
    makeWritableAndRemove(STAGING_APP);
    throw err;
  }
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.checkOnly) runCheck();
  else runSync(opts);
} catch (err) {
  console.error(`sync-chrome-kernel failed: ${err?.message || err}`);
  process.exit(1);
}
