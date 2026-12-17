// src/runtime.mjs — Single source of truth for package-local vs packaged runtime paths.
// Splits immutable bundled assets (ASSET_ROOT) from writable user/daemon state (STATE_ROOT, SOCKET_ROOT).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export const IS_PACKAGED = process.env.SB_PACKAGED === '1'
  || /\.app\/Contents(\/|$)/.test(PKG_ROOT);

export const ASSET_ROOT = IS_PACKAGED
  ? (process.env.SB_APP_CONTENTS?.trim()
      ? path.resolve(process.env.SB_APP_CONTENTS)
      : path.resolve(PKG_ROOT, '..', '..'))
  : PKG_ROOT;

export const STATE_ROOT = process.env.SB_HOME?.trim()
  ? path.resolve(process.env.SB_HOME)
  : (IS_PACKAGED
      ? path.join(os.homedir(), 'Library', 'Application Support', 'StealthBrowser')
      : path.join(PKG_ROOT, 'runtime'));

export const SOCKET_ROOT = process.env.SB_SOCKET_DIR?.trim()
  ? path.resolve(process.env.SB_SOCKET_DIR)
  : (IS_PACKAGED
      ? path.join('/tmp', `sb-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`)
      : null);

export const RUNTIME_DIR = STATE_ROOT;

/**
 * Canonicalize a path: realpath of the deepest existing ancestor plus the not-yet-existing tail.
 * Mirrored byte-for-byte by `AppPaths.canonicalStatePath` in macos/App/AppPaths.swift.
 */
export function canonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const suffix = [];
  let cur = resolved;
  while (cur !== path.dirname(cur)) {
    try {
      const real = fs.realpathSync(cur);
      return suffix.length ? path.join(real, ...suffix.reverse()) : real;
    } catch {
      suffix.push(path.basename(cur));
      cur = path.dirname(cur);
    }
  }
  return resolved;
}

// Canonical state-root identity: namespaces sockets per SB_HOME.
export const STATE_ROOT_KEY = canonicalPath(STATE_ROOT);
const STATE_ROOT_HASH = crypto.createHash('sha256').update(STATE_ROOT_KEY).digest('hex').slice(0, 8);
export const DEFAULT_PACKAGED_KERNEL_DIR = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'StealthBrowser',
  'kernel',
);
export const KERNEL_DIR = process.env.SB_KERNEL_DIR?.trim()
  ? path.resolve(process.env.SB_KERNEL_DIR)
  : (IS_PACKAGED ? DEFAULT_PACKAGED_KERNEL_DIR : path.join(PKG_ROOT, 'browser', 'kernel'));
export const KERNEL_ENGINE_DIR = path.join(KERNEL_DIR, 'engine.noindex');
export const KERNEL_APP_PATH = path.join(KERNEL_ENGINE_DIR, 'Google Chrome.app');
export const KERNEL_MANIFEST_PATH = path.join(KERNEL_DIR, 'manifest.json');
export const KERNEL_LOCK_PATH = IS_PACKAGED
  ? path.join(ASSET_ROOT, 'Resources', 'kernel-lock.json')
  : path.join(PKG_ROOT, 'browser', 'kernel', 'kernel-lock.json');
export const VDISPLAY_BIN = IS_PACKAGED
  ? path.join(ASSET_ROOT, 'Helpers', 'vdisplay')
  : path.join(PKG_ROOT, 'runtime', 'bin', 'vdisplay');
export const ENGINE_GUARD_BIN = IS_PACKAGED
  ? path.join(ASSET_ROOT, 'Helpers', 'engine-guard')
  : path.join(PKG_ROOT, 'runtime', 'bin', 'engine-guard');
export const HOST_PLIST_JOURNAL_PATH = path.join(STATE_ROOT, 'host-chrome-plist.journal.json');

export const DEFAULT_PROFILE_DIR = process.env.SB_PROFILE?.trim()
  ? path.resolve(process.env.SB_PROFILE)
  : path.join(STATE_ROOT, 'profile');
export const PROFILES_DIR = process.env.SB_PROFILES_DIR?.trim()
  ? path.resolve(process.env.SB_PROFILES_DIR)
  : path.join(STATE_ROOT, 'profiles');
export const ACTIVE_PROFILE_FILE = process.env.SB_ACTIVE_PROFILE_FILE?.trim()
  ? path.resolve(process.env.SB_ACTIVE_PROFILE_FILE)
  : path.join(STATE_ROOT, 'active-profile');
export const SCREENSHOTS_DIR = path.join(STATE_ROOT, 'screenshots');
export const DOWNLOADS_DIR = path.join(STATE_ROOT, 'downloads');
// Migration-only legacy global credential stores (moved into profiles/default/ on first use).
export const LEGACY_VAULT_FILE = path.join(STATE_ROOT, 'vault.json');
export const LEGACY_PASSKEYS_FILE = path.join(STATE_ROOT, 'passkeys.json');
export const LEGACY_PROFILE_DIR = path.join(PKG_ROOT, 'runtime', 'profile');

export const DAEMON_SOCK = process.env.SB_SOCKET?.trim()
  ? path.resolve(process.env.SB_SOCKET)
  : (SOCKET_ROOT ? path.join(SOCKET_ROOT, 'daemon.sock') : path.join(STATE_ROOT, 'daemon.sock'));
export const DAEMON_PID = process.env.SB_PID_FILE?.trim()
  ? path.resolve(process.env.SB_PID_FILE)
  : path.join(STATE_ROOT, 'daemon.pid');
export const DAEMON_LOG = path.join(STATE_ROOT, 'daemon.log');

/**
 * Derive a deterministic non-zero 32-bit uint (2..0xffffffff) keyed solely by poolKey
 * (e.g. "1440x900@2"). Fixed per-resolution serials prevent macOS colorsyncd / WindowServer
 * from generating unbounded /Library/ColorSync/Profiles/Displays/*.icc files across temporary
 * SB_HOME test roots. `_stateRoot` is kept optional for call-site compatibility.
 */
export function displaySerialForPool(poolKey, _stateRoot = STATE_ROOT) {
  if (typeof poolKey !== 'string' || !poolKey.trim() || poolKey.includes('\0')) {
    throw new Error('poolKey must be a non-empty string without NUL bytes.');
  }
  const digest = crypto.createHash('sha256')
    .update(`stealth-browser\0display\0${poolKey.trim()}`)
    .digest();
  return (digest.readUInt32BE(0) % 0xfffffffe) + 2;
}

// On-demand resource coordinator (shared virtual display pool + cross-profile memory governor).
export const COORDINATOR_SOCK = (() => {
  if (process.env.SB_COORDINATOR_SOCK?.trim()) return path.resolve(process.env.SB_COORDINATOR_SOCK);
  if (SOCKET_ROOT) return path.join(SOCKET_ROOT, `coordinator-${STATE_ROOT_HASH}.sock`);
  const local = path.join(STATE_ROOT, 'coordinator.sock');
  if (Buffer.byteLength(local, 'utf8') <= 103) return local;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return path.join('/tmp', `sb-${uid}`, `coordinator-${STATE_ROOT_HASH}.sock`);
})();
export const COORDINATOR_PID = path.join(STATE_ROOT, 'coordinator.pid');
export const COORDINATOR_LOG = path.join(STATE_ROOT, 'coordinator.log');

/**
 * Create a private (0700) directory and verify POSIX ownership before trusting it.
 */
export function ensureSecureDir(dirPath) {
  const resolved = path.resolve(dirPath);
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(resolved);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`Unsafe runtime directory "${resolved}": expected a regular directory.`);
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    if (st.uid !== process.getuid()) {
      throw new Error(`Unsafe runtime directory "${resolved}": owned by uid ${st.uid}, expected ${process.getuid()}.`);
    }
    try {
      fs.chmodSync(resolved, 0o700);
    } catch { /* ignore if read-only check */ }
  }
  return resolved;
}

/**
 * Compute a deterministic Unix domain socket path for a profile.
 * In packaged mode (or when SB_SOCKET_DIR is set), uses SOCKET_ROOT with a short hash of
 * (canonical STATE_ROOT, name) so distinct SB_HOME roots never collide, while staying well under
 * macOS's 104-byte sun_path limit. Mirrored by `AppPaths.socketPath(for:)` in Swift.
 */
export function socketPathForProfile(name) {
  if (!SOCKET_ROOT) {
    return path.join(PROFILES_DIR, name, 'daemon.sock');
  }
  const hash = crypto.createHash('sha256').update(`${STATE_ROOT_KEY}\0${name}`).digest('hex').slice(0, 8);
  const slug = name.toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 24) || 'p';
  const candidate = path.join(SOCKET_ROOT, `${slug}-${hash}.sock`);
  if (Buffer.byteLength(candidate, 'utf8') <= 103) {
    return candidate;
  }
  return path.join(SOCKET_ROOT, `p-${hash}.sock`);
}

/**
 * Return true if `childPath` resolves strictly inside `parentPath` (no prefix collision or traversal).
 */
export function isSubPath(childPath, parentPath) {
  if (typeof childPath !== 'string' || typeof parentPath !== 'string') return false;
  if (!childPath || !parentPath || childPath.includes('\0') || parentPath.includes('\0')) return false;
  const rel = path.relative(path.resolve(parentPath), path.resolve(childPath));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function validateRelativeManifestPath(rawPath, fieldName) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error(`Invalid bundled Chrome kernel manifest: "${fieldName}" must be a non-empty relative path.`);
  }
  if (rawPath.includes('\0')) {
    throw new Error(`Invalid bundled Chrome kernel manifest: "${fieldName}" contains null bytes.`);
  }
  if (path.isAbsolute(rawPath)) {
    throw new Error(`Unsafe bundled Chrome kernel manifest "${fieldName}": absolute paths are forbidden ("${rawPath}").`);
  }
  const parts = rawPath.split(/[\\/]/);
  if (parts.some((p) => p === '..')) {
    throw new Error(`Unsafe bundled Chrome kernel manifest "${fieldName}": parent traversal ("..") is forbidden ("${rawPath}").`);
  }
  return rawPath;
}

function normalizeDigest(val) {
  return typeof val === 'string' && val.trim() ? val.trim().toLowerCase() : null;
}

const ALLOWED_PRIMARY_LOCK_HOSTS = new Set(['dl.google.com', 'edgedl.me.gvt1.com', 'www.google.com']);
const ALLOWED_FALLBACK_LOCK_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

function assertSha256Hex(val, label) {
  if (typeof val !== 'string' || !/^[a-f0-9]{64}$/i.test(val.trim())) {
    throw new Error(`Invalid kernel lock: "${label}" must be a 64-char SHA-256 hex digest.`);
  }
  return val.trim().toLowerCase();
}

function assertPositiveSafeInt(val, label) {
  if (!Number.isSafeInteger(val) || val <= 0) {
    throw new Error(`Invalid kernel lock: "${label}" must be a positive integer.`);
  }
  return val;
}

function assertTrustedHttpsUrl(rawUrl, allowedHosts, label) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error(`Invalid kernel lock: "${label}" must be a non-empty URL string.`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid kernel lock: "${label}" is not a valid URL ("${rawUrl}").`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Unsafe kernel lock URL "${label}": HTTPS is required ("${rawUrl}").`);
  }
  if (allowedHosts && !allowedHosts.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Untrusted kernel lock host in "${label}": "${parsed.hostname}" is not allowed.`);
  }
  return parsed.toString();
}

export function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function readKernelLock(lockPath = KERNEL_LOCK_PATH) {
  const resolvedLockPath = path.resolve(lockPath);
  const st = fs.lstatSync(resolvedLockPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Unsafe Chrome kernel lock path "${resolvedLockPath}": expected a regular non-symlink file.`);
  }
  const raw = JSON.parse(fs.readFileSync(resolvedLockPath, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid Chrome kernel lock at "${resolvedLockPath}": expected a JSON object.`);
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(`Unsupported kernel lock schemaVersion "${raw.schemaVersion}" at "${resolvedLockPath}".`);
  }
  if (raw.engine !== 'chrome' || raw.product !== 'Google Chrome') {
    throw new Error(`Invalid kernel lock engine/product at "${resolvedLockPath}".`);
  }
  if (raw.bundleId !== 'com.google.Chrome' || raw.teamIdentifier !== 'EQHXZ8M8AV') {
    throw new Error(
      `Invalid kernel lock signing identity at "${resolvedLockPath}": expected com.google.Chrome / EQHXZ8M8AV.`,
    );
  }
  if (typeof raw.version !== 'string' || !/^\d+\.\d+\.\d+\.\d+$/.test(raw.version.trim())) {
    throw new Error(`Invalid kernel lock version "${raw.version}" at "${resolvedLockPath}".`);
  }
  if (typeof raw.bundleVersion !== 'string' || !raw.bundleVersion.trim()) {
    throw new Error(`Invalid kernel lock bundleVersion at "${resolvedLockPath}".`);
  }
  if (!raw.dmg || typeof raw.dmg !== 'object' || Array.isArray(raw.dmg)) {
    throw new Error(`Invalid kernel lock dmg metadata at "${resolvedLockPath}".`);
  }
  if (
    typeof raw.dmg.filename !== 'string'
    || !raw.dmg.filename.trim()
    || /[\\/]|\.\./.test(raw.dmg.filename)
    || !raw.dmg.filename.endsWith('.dmg')
  ) {
    throw new Error(`Invalid kernel lock dmg.filename "${raw.dmg.filename}" at "${resolvedLockPath}".`);
  }
  const dmgSize = assertPositiveSafeInt(raw.dmg.size, 'dmg.size');
  const dmgSha256 = assertSha256Hex(raw.dmg.sha256, 'dmg.sha256');

  if (!raw.primary || !Array.isArray(raw.primary.urls) || raw.primary.urls.length === 0) {
    throw new Error(`Invalid kernel lock primary.urls at "${resolvedLockPath}".`);
  }
  const primaryUrls = raw.primary.urls.map((u, idx) =>
    assertTrustedHttpsUrl(u, ALLOWED_PRIMARY_LOCK_HOSTS, `primary.urls[${idx}]`),
  );

  if (
    !raw.fallback
    || typeof raw.fallback.repo !== 'string'
    || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw.fallback.repo.trim())
    || typeof raw.fallback.tag !== 'string'
    || !raw.fallback.tag.trim()
    || !Array.isArray(raw.fallback.parts)
    || raw.fallback.parts.length === 0
  ) {
    throw new Error(`Invalid kernel lock fallback metadata at "${resolvedLockPath}".`);
  }
  let partsTotalSize = 0;
  const fallbackParts = raw.fallback.parts.map((part, idx) => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) {
      throw new Error(`Invalid kernel lock fallback.parts[${idx}] at "${resolvedLockPath}".`);
    }
    if (typeof part.name !== 'string' || !part.name.trim() || /[\\/]|\.\./.test(part.name)) {
      throw new Error(`Invalid kernel lock fallback.parts[${idx}].name at "${resolvedLockPath}".`);
    }
    const size = assertPositiveSafeInt(part.size, `fallback.parts[${idx}].size`);
    const sha256 = assertSha256Hex(part.sha256, `fallback.parts[${idx}].sha256`);
    const url = assertTrustedHttpsUrl(part.url, ALLOWED_FALLBACK_LOCK_HOSTS, `fallback.parts[${idx}].url`);
    partsTotalSize += size;
    return { name: part.name.trim(), url, size, sha256 };
  });
  if (partsTotalSize !== dmgSize) {
    throw new Error(
      `Invalid kernel lock at "${resolvedLockPath}": sum of fallback part sizes (${partsTotalSize}) !== dmg.size (${dmgSize}).`,
    );
  }

  if (!raw.integrity || typeof raw.integrity !== 'object' || Array.isArray(raw.integrity)) {
    throw new Error(`Invalid kernel lock integrity block at "${resolvedLockPath}".`);
  }
  const integrity = {
    provisionProfileSha256: assertSha256Hex(raw.integrity.provisionProfileSha256, 'integrity.provisionProfileSha256'),
    mainBinarySha256: assertSha256Hex(raw.integrity.mainBinarySha256, 'integrity.mainBinarySha256'),
    widevineSha256: assertSha256Hex(raw.integrity.widevineSha256, 'integrity.widevineSha256'),
    bundleInventorySha256: assertSha256Hex(raw.integrity.bundleInventorySha256, 'integrity.bundleInventorySha256'),
  };

  return {
    schemaVersion: 1,
    engine: 'chrome',
    product: 'Google Chrome',
    platform: raw.platform || 'darwin',
    arch: raw.arch || 'arm64',
    version: raw.version.trim(),
    bundleVersion: raw.bundleVersion.trim(),
    bundleId: 'com.google.Chrome',
    teamIdentifier: 'EQHXZ8M8AV',
    dmg: {
      filename: raw.dmg.filename.trim(),
      size: dmgSize,
      sha256: dmgSha256,
    },
    primary: {
      milestonePrefix: typeof raw.primary.milestonePrefix === 'string' ? raw.primary.milestonePrefix.trim() : null,
      ap: typeof raw.primary.ap === 'string' ? raw.primary.ap.trim() : 'universal',
      urls: primaryUrls,
    },
    fallback: {
      provider: raw.fallback.provider || 'github-release',
      repo: raw.fallback.repo.trim(),
      tag: raw.fallback.tag.trim(),
      chunkBytes: raw.fallback.chunkBytes || null,
      parts: fallbackParts,
    },
    integrity,
    lockPath: resolvedLockPath,
  };
}

export function readKernelManifest(manifestPath = KERNEL_MANIFEST_PATH) {
  let rawText;
  const resolvedManifestPath = path.resolve(manifestPath);
  try {
    const manifestStat = fs.lstatSync(resolvedManifestPath);
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      throw new Error(`Unsafe Chrome kernel manifest path "${resolvedManifestPath}": expected a regular file.`);
    }
    rawText = fs.readFileSync(resolvedManifestPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error(
        `Chrome kernel manifest not found at "${resolvedManifestPath}". Run "sb kernel install" (or "npm run kernel:fetch") to fetch and verify pinned Google Chrome.`,
      );
    }
    throw err;
  }
  const raw = JSON.parse(rawText);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.binary !== 'string') {
    throw new Error(`Invalid Chrome kernel manifest at "${resolvedManifestPath}"`);
  }
  return raw;
}

/**
 * Resolve the external/managed genuine Google Chrome binary declared in KERNEL_MANIFEST_PATH
 * and pinned against KERNEL_LOCK_PATH when present.
 * Rejects absolute paths, `..` traversal, legacy locations outside KERNEL_ENGINE_DIR,
 * version/digest drift from kernel-lock.json, and symlink escapes.
 */
export function resolveBundledKernel({
  kernelDir = KERNEL_DIR,
  manifestPath = KERNEL_MANIFEST_PATH,
  lockPath = KERNEL_LOCK_PATH,
} = {}) {
  const resolvedKernelDir = path.resolve(kernelDir);
  const resolvedEngineDir = path.join(resolvedKernelDir, 'engine.noindex');
  const resolvedManifestPath = path.resolve(manifestPath);
  const resolvedLockPath = lockPath ? path.resolve(lockPath) : null;

  let lock = null;
  if (resolvedLockPath) {
    if (IS_PACKAGED || fs.existsSync(resolvedLockPath)) {
      lock = readKernelLock(resolvedLockPath);
    }
  }

  const manifest = readKernelManifest(resolvedManifestPath);
  const relBinary = validateRelativeManifestPath(manifest.binary, 'binary');
  const usePkgRootLegacy = !IS_PACKAGED
    && relBinary.startsWith('browser/kernel/')
    && resolvedKernelDir === path.resolve(PKG_ROOT, 'browser', 'kernel');
  const baseRoot = usePkgRootLegacy ? PKG_ROOT : resolvedKernelDir;
  const binary = path.resolve(baseRoot, relBinary);
  const expectedAppPath = path.join(resolvedEngineDir, 'Google Chrome.app');

  if (!isSubPath(binary, baseRoot) || !isSubPath(binary, resolvedEngineDir)) {
    throw new Error(
      `Unsafe Chrome kernel binary "${manifest.binary}": must reside inside "${resolvedEngineDir}".`,
    );
  }

  let resolvedAppDir = expectedAppPath;
  if (manifest.appDir !== undefined && manifest.appDir !== null) {
    const relAppDir = validateRelativeManifestPath(manifest.appDir, 'appDir');
    resolvedAppDir = path.resolve(resolvedKernelDir, relAppDir);
    if (!isSubPath(resolvedAppDir, resolvedEngineDir) || resolvedAppDir !== expectedAppPath) {
      throw new Error(
        `Unsafe Chrome kernel appDir "${manifest.appDir}": must resolve to "${expectedAppPath}".`,
      );
    }
  }

  const expectedExe = path.join(resolvedAppDir, 'Contents', 'MacOS', 'Google Chrome');
  if (!isSubPath(binary, resolvedAppDir) || binary !== expectedExe) {
    throw new Error(
      `Unexpected Chrome kernel binary "${binary}": expected "${expectedExe}".`,
    );
  }

  if (!isExecutable(binary)) {
    throw new Error(
      `Google Chrome kernel binary is missing or not executable: "${binary}". Run "sb kernel install" (or "npm run kernel:fetch").`,
    );
  }

  // Enforce non-symlink roots & bundle and realpath containment within KERNEL_ENGINE_DIR.
  const kernelDirStat = fs.lstatSync(resolvedKernelDir);
  const kernelEngineStat = fs.lstatSync(resolvedEngineDir);
  const appDirStat = fs.lstatSync(resolvedAppDir);
  const binStat = fs.lstatSync(binary);
  if (kernelDirStat.isSymbolicLink() || !kernelDirStat.isDirectory()) {
    throw new Error(`Unsafe Chrome kernel root "${resolvedKernelDir}": expected a regular directory.`);
  }
  if (kernelEngineStat.isSymbolicLink() || !kernelEngineStat.isDirectory()) {
    throw new Error(`Unsafe Chrome kernel engine root "${resolvedEngineDir}": expected a regular directory.`);
  }
  if (appDirStat.isSymbolicLink() || !appDirStat.isDirectory()) {
    throw new Error(`Unsafe Chrome kernel bundle "${resolvedAppDir}": symlinks are forbidden.`);
  }
  if (binStat.isSymbolicLink() || !binStat.isFile()) {
    throw new Error(`Unsafe Chrome kernel binary "${binary}": symlinks are forbidden.`);
  }

  const realKernelRoot = fs.realpathSync(resolvedEngineDir);
  const realAppDir = fs.realpathSync(resolvedAppDir);
  const realBinary = fs.realpathSync(binary);
  if (!isSubPath(realAppDir, realKernelRoot)) {
    throw new Error(`Symlink escape detected for Chrome kernel bundle "${resolvedAppDir}" -> "${realAppDir}".`);
  }
  if (!isSubPath(realBinary, realAppDir) || !isSubPath(realBinary, realKernelRoot)) {
    throw new Error(`Symlink escape detected for Chrome kernel binary "${binary}" -> "${realBinary}".`);
  }

  if (lock) {
    if (String(manifest.version || '') !== lock.version) {
      throw new Error(
        `Chrome kernel version mismatch (installed "${manifest.version}", lock requires "${lock.version}"). Run "sb kernel install".`,
      );
    }
    if (manifest.bundleVersion && String(manifest.bundleVersion) !== lock.bundleVersion) {
      throw new Error(
        `Chrome kernel bundleVersion mismatch (installed "${manifest.bundleVersion}", lock requires "${lock.bundleVersion}"). Run "sb kernel install".`,
      );
    }
    for (const key of ['provisionProfileSha256', 'mainBinarySha256', 'widevineSha256', 'bundleInventorySha256']) {
      const mVal = normalizeDigest(manifest[key]);
      if (mVal && mVal !== lock.integrity[key]) {
        throw new Error(
          `Chrome kernel manifest digest mismatch on "${key}" vs lock. Run "sb kernel install --force".`,
        );
      }
    }
  }

  return {
    engine: manifest.engine || 'chrome',
    product: manifest.product || 'Google Chrome',
    appDir: path.relative(resolvedKernelDir, resolvedAppDir),
    appPath: resolvedAppDir,
    kernelDir: resolvedKernelDir,
    binary,
    version: lock ? lock.version : (manifest.version ? String(manifest.version) : null),
    bundleVersion: lock ? lock.bundleVersion : (manifest.bundleVersion ? String(manifest.bundleVersion) : null),
    bundleId: lock ? lock.bundleId : (manifest.bundleId || 'com.google.Chrome'),
    teamIdentifier: lock ? lock.teamIdentifier : (manifest.teamIdentifier || 'EQHXZ8M8AV'),
    hasProvisioningProfile: Boolean(manifest.hasProvisioningProfile ?? true),
    provisionProfileSha256: lock ? lock.integrity.provisionProfileSha256 : normalizeDigest(manifest.provisionProfileSha256),
    mainBinarySha256: lock ? lock.integrity.mainBinarySha256 : normalizeDigest(manifest.mainBinarySha256),
    widevineSha256: lock ? lock.integrity.widevineSha256 : normalizeDigest(manifest.widevineSha256),
    bundleInventorySha256: lock ? lock.integrity.bundleInventorySha256 : normalizeDigest(manifest.bundleInventorySha256),
    manifestPath: resolvedManifestPath,
    lockPath: lock ? lock.lockPath : null,
  };
}

export function hasVdisplayBinary() {
  return process.platform === 'darwin' && isExecutable(VDISPLAY_BIN);
}

export function hasEngineGuardBinary() {
  return process.platform === 'darwin' && isExecutable(ENGINE_GUARD_BIN);
}
