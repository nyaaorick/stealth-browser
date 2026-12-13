// src/profiles.mjs — L1 + L2 Multi-Profile Isolation Manager for stealth-browser.
//
// Isolation architecture (deliberately NO L3 hardware fingerprint spoofing/noise):
//   * L1 (State & process isolation):
//       runtime/profiles/<name>/
//         profile.json    — L2 config & metadata
//         user-data/      — Isolated Chromium user-data-dir (cookies, logins, storage, cache)
//         daemon.sock     — Per-profile Unix domain socket
//         daemon.pid      — Per-profile daemon PID file
//         daemon.log      — Per-profile daemon log file
//       Plus a deterministic non-zero CGVirtualDisplay serial number per profile so multiple
//       profiles can run concurrently on distinct macOS offscreen virtual displays.
//   * L2 (Playwright-native environment configuration):
//       proxy, timezoneId, locale, windowSize (plus human-readable notes).

import fs from 'node:fs';
import path from 'node:path';
import {
  RUNTIME_DIR,
  PROFILES_DIR,
  ACTIVE_PROFILE_FILE,
  LEGACY_PROFILE_DIR,
  DAEMON_PID,
} from './runtime.mjs';

export const DEFAULT_PROFILE_NAME = 'default';

const PROFILE_CONFIG_VERSION = 1;
const PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const RESERVED_NAMES_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks4:']);
const WINDOW_SIZE_RE = /^(\d+)[xX](\d+)$/;
const LOCALE_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

const MIN_WINDOW_WIDTH = 640;
const MAX_WINDOW_WIDTH = 3840;
const MIN_WINDOW_HEIGHT = 480;
const MAX_WINDOW_HEIGHT = 2160;

// Transient Chromium runtime lock/socket files excluded when cloning user-data/.
const TRANSIENT_CHROME_FILES = new Set([
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  'RunningChromeVersion',
  'DevToolsActivePort',
]);

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isLegacyDaemonRunning(legacyDir, legacyPidPath) {
  if (legacyPidPath && fs.existsSync(legacyPidPath)) {
    try {
      const pid = Number.parseInt(fs.readFileSync(legacyPidPath, 'utf8').trim(), 10);
      if (isPidAlive(pid)) return true;
    } catch { /* ignore unreadable pid file */ }
  }
  if (legacyDir) {
    // On macOS/Linux, Chromium stores a SingletonLock symlink pointing to "<hostname>-<pid>".
    try {
      const target = fs.readlinkSync(path.join(legacyDir, 'SingletonLock'));
      const m = target.match(/-(\d+)$/);
      if (m && isPidAlive(Number.parseInt(m[1], 10))) return true;
    } catch { /* no lock or not a symlink */ }
  }
  return false;
}

/**
 * Validate a profile slug. Must start with alphanumeric, contain only [a-zA-Z0-9._-],
 * be 1..48 chars long, and avoid path traversal, spaces, or reserved OS device names.
 */
export function validateProfileName(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('Profile name must be a non-empty string.');
  }
  if (name.includes('\0') || name.includes('/') || name.includes('\\') || /\s/.test(name)) {
    throw new Error(`Invalid profile name "${name}": must not contain path separators, whitespace, or control characters.`);
  }
  if (name.includes('..') || name.endsWith('.')) {
    throw new Error(`Invalid profile name "${name}": must not contain ".." or end with ".".`);
  }
  if (!PROFILE_NAME_RE.test(name)) {
    throw new Error(
      `Invalid profile name "${name}": must be 1-48 chars matching /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/.`,
    );
  }
  if (RESERVED_NAMES_RE.test(name)) {
    throw new Error(`Invalid profile name "${name}": reserved system name.`);
  }
  return name;
}

function isValidProfileName(name) {
  try {
    validateProfileName(name);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse and validate a proxy URL string into a Playwright-ready proxy object:
 *   { server, username?, password? }
 * Accepts null, undefined, '', or 'none' to clear/disable the proxy (returns null).
 */
export function parseProxyUrl(proxyStr) {
  if (proxyStr === null || proxyStr === undefined) return null;
  if (typeof proxyStr !== 'string') {
    throw new Error('Proxy must be a URL string (http://, https://, socks5://, socks4://), "none", or null.');
  }
  const trimmed = proxyStr.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;

  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    throw new Error(
      `Invalid proxy URL "${trimmed}": must start with http://, https://, socks5://, or socks4://.`,
    );
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new Error(`Invalid proxy URL "${trimmed}": ${err.message}`);
  }

  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Unsupported proxy protocol "${parsed.protocol}" in "${trimmed}". Supported schemes: http://, https://, socks5://, socks4://.`,
    );
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid proxy URL "${trimmed}": missing host.`);
  }

  const server = `${parsed.protocol}//${parsed.host}`;
  const username = parsed.username ? safeDecodeURIComponent(parsed.username) : '';
  const password = parsed.password ? safeDecodeURIComponent(parsed.password) : '';

  return {
    server,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

/**
 * Redact password credentials from a proxy URL for safe terminal/log display.
 * Example: "http://user:secret@host:8080" -> "http://user:***@host:8080".
 */
export function redactProxy(proxyStr) {
  if (proxyStr === null || proxyStr === undefined) return null;
  if (typeof proxyStr !== 'string') return null;
  const trimmed = proxyStr.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;

  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) return trimmed.replace(/:([^/@]+)@/, ':***@');
    if (parsed.password) {
      const userPart = parsed.username ? `${parsed.username}:` : ':';
      return `${parsed.protocol}//${userPart}***@${parsed.host}`;
    }
    if (parsed.username) {
      return `${parsed.protocol}//${parsed.username}@${parsed.host}`;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return trimmed.replace(/:([^/@]+)@/, ':***@');
  }
}

/**
 * Validate and normalize a window size string in "WxH" format (e.g. "1440x900").
 * Width must be in 640..3840 and height in 480..2160.
 * Accepts null, undefined, '', or 'none' -> returns null.
 */
export function parseWindowSizeString(sizeStr) {
  if (sizeStr === null || sizeStr === undefined) return null;
  if (typeof sizeStr !== 'string') {
    throw new Error('Window size must be a "WxH" string (e.g. "1440x900"), "none", or null.');
  }
  const trimmed = sizeStr.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;

  const m = trimmed.match(WINDOW_SIZE_RE);
  if (!m) {
    throw new Error(`Invalid windowSize "${trimmed}": expected "<width>x<height>" (e.g. "1440x900").`);
  }
  const width = Number.parseInt(m[1], 10);
  const height = Number.parseInt(m[2], 10);
  if (
    width < MIN_WINDOW_WIDTH || width > MAX_WINDOW_WIDTH
    || height < MIN_WINDOW_HEIGHT || height > MAX_WINDOW_HEIGHT
  ) {
    throw new Error(
      `Window size "${width}x${height}" out of range: width must be ${MIN_WINDOW_WIDTH}..${MAX_WINDOW_WIDTH} and height must be ${MIN_WINDOW_HEIGHT}..${MAX_WINDOW_HEIGHT}.`,
    );
  }
  return `${width}x${height}`;
}

/**
 * Validate an IANA timezone ID (e.g. "America/New_York", "Asia/Tokyo", "UTC").
 * Accepts null, undefined, '', or 'none' -> returns null.
 */
export function validateTimezoneId(timezoneId) {
  if (timezoneId === null || timezoneId === undefined) return null;
  if (typeof timezoneId !== 'string') {
    throw new Error('timezoneId must be an IANA timezone string (e.g. "America/New_York"), "none", or null.');
  }
  const trimmed = timezoneId.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;

  try {
    Intl.DateTimeFormat(undefined, { timeZone: trimmed });
  } catch {
    throw new Error(
      `Invalid timezoneId "${trimmed}": expected a valid IANA timezone (e.g. "America/New_York", "Asia/Tokyo", "UTC").`,
    );
  }
  return trimmed;
}

/**
 * Validate and canonicalize a BCP-47 locale tag (e.g. "en-US", "ja-JP", "zh-Hans-CN").
 * Accepts null, undefined, '', or 'none' -> returns null.
 */
export function validateLocale(locale) {
  if (locale === null || locale === undefined) return null;
  if (typeof locale !== 'string') {
    throw new Error('locale must be a BCP-47 locale tag (e.g. "en-US"), "none", or null.');
  }
  const trimmed = locale.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;

  if (trimmed.length > 35 || !LOCALE_RE.test(trimmed)) {
    throw new Error(`Invalid locale "${trimmed}": expected a BCP-47 language tag like "en-US" or "ja-JP".`);
  }
  try {
    const canonical = Intl.getCanonicalLocales(trimmed);
    if (!canonical.length) {
      throw new Error('empty canonical locale');
    }
    return canonical[0];
  } catch {
    throw new Error(`Invalid locale "${trimmed}": expected a valid BCP-47 language tag like "en-US" or "ja-JP".`);
  }
}

function normalizeNotes(notes) {
  if (notes === null || notes === undefined) return null;
  if (typeof notes !== 'string') {
    throw new Error('notes must be a string, "none", or null.');
  }
  const trimmed = notes.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;
  return trimmed;
}

function normalizeProxyString(proxyStr) {
  const parsed = parseProxyUrl(proxyStr);
  if (!parsed) return null;
  return proxyStr.trim();
}

/**
 * Derive a deterministic non-zero 32-bit uint (1..0xffffff) for a profile name so each profile
 * spawns its own distinct macOS CGVirtualDisplay without serial collisions.
 * The "default" profile always maps to serial 1.
 */
export function profileSerialForName(name) {
  const validName = validateProfileName(name);
  if (validName === DEFAULT_PROFILE_NAME) return 1;

  // 32-bit FNV-1a hash folded into [2, 0xffffff] so 0 is never used and 1 is reserved for "default".
  let hash = 0x811c9dc5;
  for (let i = 0; i < validName.length; i++) {
    hash ^= validName.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash % 0xfffffe) + 2;
}

/**
 * Resolve the active profile name:
 *   1. process.env.SB_PROFILE_NAME (if non-empty; validated strictly)
 *   2. ACTIVE_PROFILE_FILE contents (if present and a valid profile name)
 *   3. Fallback to "default"
 */
export function getActiveProfileName() {
  const envName = typeof process.env.SB_PROFILE_NAME === 'string'
    ? process.env.SB_PROFILE_NAME.trim()
    : '';
  if (envName) {
    return validateProfileName(envName);
  }
  try {
    if (fs.existsSync(ACTIVE_PROFILE_FILE)) {
      const saved = fs.readFileSync(ACTIVE_PROFILE_FILE, 'utf8').trim();
      if (saved && isValidProfileName(saved)) {
        return saved;
      }
    }
  } catch { /* fall back to default */ }
  return DEFAULT_PROFILE_NAME;
}

/**
 * Persist the active profile name to ACTIVE_PROFILE_FILE.
 * Auto-ensures "default" if requested; throws if a custom profile does not exist.
 */
export function setActiveProfileName(name) {
  const validName = validateProfileName(name);
  if (validName === DEFAULT_PROFILE_NAME) {
    ensureDefaultProfile();
  } else if (!profileExists(validName)) {
    throw new Error(`Profile "${validName}" does not exist. Run "sb profile create ${validName}" first.`);
  }
  fs.mkdirSync(path.dirname(ACTIVE_PROFILE_FILE), { recursive: true });
  fs.writeFileSync(ACTIVE_PROFILE_FILE, `${validName}\n`, 'utf8');
  return validName;
}

/**
 * Resolve all filesystem paths and virtual-display serial for a profile.
 *
 * Legacy compatibility:
 *   When `name` is NOT explicitly passed AND `process.env.SB_PROFILE` is set (without
 *   `process.env.SB_PROFILE_NAME`), keep backwards compatibility with the legacy single-profile
 *   env override by pointing `userDataDir` at `path.resolve(process.env.SB_PROFILE)` (and honoring
 *   `SB_SOCKET` / `SB_PID_FILE` if explicitly set). When `name` IS passed, paths always resolve
 *   strictly under `runtime/profiles/<name>/`.
 */
export function resolveProfilePaths(name) {
  const explicitName = name !== undefined && name !== null;
  const resolvedName = explicitName ? validateProfileName(name) : getActiveProfileName();
  const dir = path.join(PROFILES_DIR, resolvedName);

  const hasLegacyProfileOverride = !explicitName
    && !process.env.SB_PROFILE_NAME?.trim()
    && Boolean(process.env.SB_PROFILE?.trim());

  const userDataDir = hasLegacyProfileOverride
    ? path.resolve(process.env.SB_PROFILE)
    : path.join(dir, 'user-data');

  const socketPath = !explicitName && process.env.SB_SOCKET?.trim()
    ? path.resolve(process.env.SB_SOCKET)
    : path.join(dir, 'daemon.sock');

  const pidPath = !explicitName && process.env.SB_PID_FILE?.trim()
    ? path.resolve(process.env.SB_PID_FILE)
    : path.join(dir, 'daemon.pid');

  return {
    name: resolvedName,
    dir,
    configPath: path.join(dir, 'profile.json'),
    userDataDir,
    socketPath,
    pidPath,
    logPath: path.join(dir, 'daemon.log'),
    serial: profileSerialForName(resolvedName),
  };
}

function buildConfigRecord(name, fields = {}, existing = null) {
  const now = new Date().toISOString();
  return {
    version: PROFILE_CONFIG_VERSION,
    name,
    proxy: fields.proxy ?? null,
    timezoneId: fields.timezoneId ?? null,
    locale: fields.locale ?? null,
    windowSize: fields.windowSize ?? null,
    notes: fields.notes ?? null,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

function hydrateConfig(raw, fallbackName) {
  const proxy = typeof raw?.proxy === 'string' && raw.proxy.trim() ? raw.proxy.trim() : null;
  const now = new Date().toISOString();
  return {
    version: Number.isInteger(raw?.version) ? raw.version : PROFILE_CONFIG_VERSION,
    name: typeof raw?.name === 'string' && raw.name ? raw.name : fallbackName,
    proxy,
    proxyRedacted: redactProxy(proxy),
    timezoneId: typeof raw?.timezoneId === 'string' && raw.timezoneId.trim() ? raw.timezoneId.trim() : null,
    locale: typeof raw?.locale === 'string' && raw.locale.trim() ? raw.locale.trim() : null,
    windowSize: typeof raw?.windowSize === 'string' && raw.windowSize.trim() ? raw.windowSize.trim() : null,
    notes: typeof raw?.notes === 'string' && raw.notes.trim() ? raw.notes.trim() : null,
    createdAt: typeof raw?.createdAt === 'string' && raw.createdAt ? raw.createdAt : now,
    updatedAt: typeof raw?.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : now,
  };
}

function writeProfileConfigFile(configPath, record) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const serialized = `${JSON.stringify(record, null, 2)}\n`;
  fs.writeFileSync(configPath, serialized, { encoding: 'utf8', mode: 0o600 });
}

function readProfileConfigFile(configPath, name) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to read profile config at "${configPath}": ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid profile config at "${configPath}": expected JSON object.`);
  }
  return hydrateConfig(parsed, name);
}

/**
 * Return true if the named profile exists (has a profile.json under PROFILES_DIR/<name>/).
 */
export function profileExists(name) {
  if (!isValidProfileName(name)) return false;
  const paths = resolveProfilePaths(name);
  return fs.existsSync(paths.configPath);
}

/**
 * Ensure the "default" profile directory, user-data/, and profile.json exist.
 *
 * Legacy migration: if legacy `runtime/profile/` exists with files while
 * `runtime/profiles/default/user-data/` does not exist yet — and no legacy daemon or Chrome
 * instance is running against it — gracefully move `runtime/profile/` to
 * `runtime/profiles/default/user-data/` so existing logins and cookies are preserved.
 */
export function ensureDefaultProfile(opts = {}) {
  const paths = resolveProfilePaths(DEFAULT_PROFILE_NAME);
  fs.mkdirSync(paths.dir, { recursive: true });

  if (!fs.existsSync(paths.userDataDir)) {
    const isDefaultStorage = PROFILES_DIR === path.join(RUNTIME_DIR, 'profiles');
    const legacyDir = opts.legacyDir !== undefined
      ? opts.legacyDir
      : (isDefaultStorage ? LEGACY_PROFILE_DIR : null);
    const legacyPidPath = opts.legacyPidPath !== undefined ? opts.legacyPidPath : DAEMON_PID;

    if (legacyDir && fs.existsSync(legacyDir)) {
      try {
        const st = fs.statSync(legacyDir);
        const entries = st.isDirectory() ? fs.readdirSync(legacyDir) : [];
        if (entries.length > 0 && !isLegacyDaemonRunning(legacyDir, legacyPidPath)) {
          try {
            fs.renameSync(legacyDir, paths.userDataDir);
          } catch (err) {
            if (err?.code === 'EXDEV') {
              fs.cpSync(legacyDir, paths.userDataDir, { recursive: true, verbatimSymlinks: true });
              fs.rmSync(legacyDir, { recursive: true, force: true });
            }
          }
        }
      } catch { /* fall through and create fresh user-data directory */ }
    }
    fs.mkdirSync(paths.userDataDir, { recursive: true });
  }

  if (!fs.existsSync(paths.configPath)) {
    const record = buildConfigRecord(DEFAULT_PROFILE_NAME);
    writeProfileConfigFile(paths.configPath, record);
  }

  return {
    name: DEFAULT_PROFILE_NAME,
    paths,
    config: readProfileConfigFile(paths.configPath, DEFAULT_PROFILE_NAME),
  };
}

/**
 * Read and return the normalized config for a profile.
 * Auto-creates "default" if requested; throws a descriptive error if a custom profile is missing.
 */
export function loadProfileConfig(name) {
  const resolvedName = name === undefined || name === null
    ? getActiveProfileName()
    : validateProfileName(name);

  if (resolvedName === DEFAULT_PROFILE_NAME) {
    if (!profileExists(DEFAULT_PROFILE_NAME)) {
      return ensureDefaultProfile().config;
    }
  } else if (!profileExists(resolvedName)) {
    throw new Error(`Profile "${resolvedName}" does not exist. Run "sb profile create ${resolvedName}" first.`);
  }

  const paths = resolveProfilePaths(resolvedName);
  return readProfileConfigFile(paths.configPath, resolvedName);
}

/**
 * Ensure a profile exists (auto-creating "default" via ensureDefaultProfile or creating a new
 * custom profile with optional L2 settings if it does not yet exist).
 */
export function ensureProfile(name, opts = {}) {
  const validName = validateProfileName(name);
  if (validName === DEFAULT_PROFILE_NAME) {
    return ensureDefaultProfile();
  }
  if (profileExists(validName)) {
    const paths = resolveProfilePaths(validName);
    fs.mkdirSync(paths.userDataDir, { recursive: true });
    return {
      name: validName,
      paths,
      config: readProfileConfigFile(paths.configPath, validName),
    };
  }
  return createProfile(validName, opts);
}

/**
 * Resolve and load a profile's full descriptor `{ name, paths, config }`.
 * Auto-ensures "default" when targeting "default"; throws if a custom profile does not exist.
 */
export function getProfile(name) {
  const explicitName = name !== undefined && name !== null;
  const resolvedName = explicitName ? validateProfileName(name) : getActiveProfileName();

  if (resolvedName === DEFAULT_PROFILE_NAME) {
    ensureDefaultProfile();
  } else if (!profileExists(resolvedName)) {
    throw new Error(`Profile "${resolvedName}" does not exist. Run "sb profile create ${resolvedName}" first.`);
  }

  const paths = explicitName ? resolveProfilePaths(resolvedName) : resolveProfilePaths();
  const config = readProfileConfigFile(paths.configPath, resolvedName);
  return { name: resolvedName, paths, config };
}

/**
 * Create a new isolated profile with validated L2 settings and an empty Chromium user-data/.
 * Throws if the profile already exists or any L2 option fails validation.
 */
export function createProfile(name, { proxy, timezoneId, locale, windowSize, notes } = {}) {
  const validName = validateProfileName(name);
  if (profileExists(validName)) {
    throw new Error(`Profile "${validName}" already exists.`);
  }

  // Validate all L2 fields before creating anything on disk.
  const validated = {
    proxy: normalizeProxyString(proxy),
    timezoneId: validateTimezoneId(timezoneId),
    locale: validateLocale(locale),
    windowSize: parseWindowSizeString(windowSize),
    notes: normalizeNotes(notes),
  };

  const paths = resolveProfilePaths(validName);
  fs.mkdirSync(paths.userDataDir, { recursive: true });

  const record = buildConfigRecord(validName, validated);
  writeProfileConfigFile(paths.configPath, record);

  return {
    name: validName,
    paths,
    config: hydrateConfig(record, validName),
  };
}

/**
 * Update L2 settings on an existing profile. Passing null, '', or 'none' clears a field.
 */
export function updateProfile(name, patch = {}) {
  const validName = validateProfileName(name);
  if (!isPlainObject(patch)) {
    throw new TypeError('patch must be a plain object.');
  }

  if (validName === DEFAULT_PROFILE_NAME) {
    ensureDefaultProfile();
  } else if (!profileExists(validName)) {
    throw new Error(`Profile "${validName}" does not exist. Run "sb profile create ${validName}" first.`);
  }

  const paths = resolveProfilePaths(validName);
  const existing = readProfileConfigFile(paths.configPath, validName);

  const has = (k) => Object.prototype.hasOwnProperty.call(patch, k) && patch[k] !== undefined;

  const updatedFields = {
    proxy: has('proxy') ? normalizeProxyString(patch.proxy) : existing.proxy,
    timezoneId: has('timezoneId') ? validateTimezoneId(patch.timezoneId) : existing.timezoneId,
    locale: has('locale') ? validateLocale(patch.locale) : existing.locale,
    windowSize: has('windowSize') ? parseWindowSizeString(patch.windowSize) : existing.windowSize,
    notes: has('notes') ? normalizeNotes(patch.notes) : existing.notes,
  };

  const record = buildConfigRecord(validName, updatedFields, existing);
  writeProfileConfigFile(paths.configPath, record);

  return {
    name: validName,
    paths,
    config: hydrateConfig(record, validName),
  };
}

/**
 * List all profiles under PROFILES_DIR, ensuring "default" exists.
 * Sorted with "default" first, then alphabetically by name.
 */
export function listProfiles() {
  ensureDefaultProfile();
  const activeName = getActiveProfileName();

  let entries = [];
  try {
    entries = fs.readdirSync(PROFILES_DIR, { withFileTypes: true });
  } catch {
    entries = [];
  }

  const profiles = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (!isValidProfileName(name)) continue;
    const paths = resolveProfilePaths(name);
    if (!fs.existsSync(paths.configPath)) continue;
    const config = readProfileConfigFile(paths.configPath, name);
    profiles.push({
      name,
      active: name === activeName,
      paths,
      config,
    });
  }

  profiles.sort((a, b) => {
    if (a.name === DEFAULT_PROFILE_NAME && b.name !== DEFAULT_PROFILE_NAME) return -1;
    if (b.name === DEFAULT_PROFILE_NAME && a.name !== DEFAULT_PROFILE_NAME) return 1;
    return a.name.localeCompare(b.name);
  });

  return profiles;
}

/**
 * Clone an existing profile (both L2 profile.json and L1 Chromium user-data/) to a new name,
 * excluding transient Chrome lock/socket files (SingletonLock, SingletonSocket, SingletonCookie).
 */
export function cloneProfile(srcName, dstName) {
  const validSrc = validateProfileName(srcName);
  const validDst = validateProfileName(dstName);
  if (validSrc === validDst) {
    throw new Error(`Source and destination profile names must be different ("${validSrc}").`);
  }

  if (validSrc === DEFAULT_PROFILE_NAME) {
    ensureDefaultProfile();
  } else if (!profileExists(validSrc)) {
    throw new Error(`Source profile "${validSrc}" does not exist.`);
  }
  if (profileExists(validDst)) {
    throw new Error(`Destination profile "${validDst}" already exists.`);
  }

  const srcPaths = resolveProfilePaths(validSrc);
  const dstPaths = resolveProfilePaths(validDst);
  const srcConfig = readProfileConfigFile(srcPaths.configPath, validSrc);

  fs.mkdirSync(dstPaths.dir, { recursive: true });
  try {
    if (fs.existsSync(srcPaths.userDataDir)) {
      fs.cpSync(srcPaths.userDataDir, dstPaths.userDataDir, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (src) => {
          const base = path.basename(src);
          if (TRANSIENT_CHROME_FILES.has(base)) return false;
          try {
            const st = fs.lstatSync(src);
            if (st.isSocket() || st.isFIFO()) return false;
          } catch {
            return false;
          }
          return true;
        },
      });
    } else {
      fs.mkdirSync(dstPaths.userDataDir, { recursive: true });
    }

    const record = buildConfigRecord(validDst, {
      proxy: srcConfig.proxy,
      timezoneId: srcConfig.timezoneId,
      locale: srcConfig.locale,
      windowSize: srcConfig.windowSize,
      notes: srcConfig.notes,
    });
    writeProfileConfigFile(dstPaths.configPath, record);

    return {
      name: validDst,
      paths: dstPaths,
      config: hydrateConfig(record, validDst),
    };
  } catch (err) {
    fs.rmSync(dstPaths.dir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Delete a profile directory. Refuses deleting "default" unless `{ force: true }` is passed
 * (which cleanly resets "default" to an empty profile). If the deleted profile was active,
 * resets ACTIVE_PROFILE_FILE back to "default".
 */
export function deleteProfile(name, { force = false } = {}) {
  const validName = validateProfileName(name);
  const paths = resolveProfilePaths(validName);

  if (validName === DEFAULT_PROFILE_NAME) {
    if (!force) {
      throw new Error('Refusing to delete the "default" profile. Pass { force: true } to reset it cleanly.');
    }
    fs.rmSync(paths.dir, { recursive: true, force: true });
    // Recreate clean default profile without re-migrating legacy runtime/profile.
    ensureDefaultProfile({ legacyDir: null });
    return {
      deleted: validName,
      reset: true,
      activeProfile: getActiveProfileName(),
    };
  }

  if (!profileExists(validName)) {
    throw new Error(`Profile "${validName}" does not exist.`);
  }

  fs.rmSync(paths.dir, { recursive: true, force: true });

  // Reset persisted active-profile pointer back to "default" if it targeted the deleted profile.
  try {
    if (fs.existsSync(ACTIVE_PROFILE_FILE)) {
      const persisted = fs.readFileSync(ACTIVE_PROFILE_FILE, 'utf8').trim();
      if (persisted === validName) {
        ensureDefaultProfile();
        fs.writeFileSync(ACTIVE_PROFILE_FILE, `${DEFAULT_PROFILE_NAME}\n`, 'utf8');
      }
    }
  } catch { /* ignore */ }

  return {
    deleted: validName,
    reset: false,
    activeProfile: getActiveProfileName(),
  };
}

/**
 * Map a profile's L2 configuration into options ready to pass directly into `launch()`:
 *   { windowSize, vdisplayName, vdisplaySerial, contextOptions }
 */
export function buildLaunchOptionsFromProfile(profileConfig = {}, profileName) {
  const effectiveName = profileName !== undefined && profileName !== null
    ? validateProfileName(profileName)
    : (typeof profileConfig?.name === 'string' && profileConfig.name
        ? validateProfileName(profileConfig.name)
        : DEFAULT_PROFILE_NAME);

  const normalizedWindow = parseWindowSizeString(profileConfig?.windowSize ?? null);
  let windowSize;
  if (normalizedWindow) {
    const [w, h] = normalizedWindow.split('x').map((n) => Number.parseInt(n, 10));
    windowSize = { width: w, height: h };
  }

  const contextOptions = {};
  const parsedProxy = parseProxyUrl(profileConfig?.proxy ?? null);
  if (parsedProxy) {
    contextOptions.proxy = parsedProxy;
  }
  const timezoneId = validateTimezoneId(profileConfig?.timezoneId ?? null);
  if (timezoneId) {
    contextOptions.timezoneId = timezoneId;
  }
  const locale = validateLocale(profileConfig?.locale ?? null);
  if (locale) {
    contextOptions.locale = locale;
  }

  const vdisplayName = effectiveName === DEFAULT_PROFILE_NAME
    ? 'Stealth Virtual Display'
    : `Stealth Virtual Display (${effectiveName})`;

  return {
    windowSize,
    vdisplayName,
    vdisplaySerial: profileSerialForName(effectiveName),
    contextOptions,
  };
}
