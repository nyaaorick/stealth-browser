// src/profiles.mjs — L1 + L2 Multi-Profile Isolation Manager for stealth-browser.
//
// Isolation architecture (deliberately NO L3 hardware fingerprint spoofing/noise):
//   * L1 (State & process isolation):
//       profiles/<name>/
//         profile.json      — L2 config & metadata (schema v2)
//         user-data-chrome/ — Isolated Chrome user-data-dir (cookies/storage/Chrome-saved credentials)
//         vault.json        — Per-profile password + TOTP vault (0600)
//         passkeys.json     — Per-profile software passkeys (0600)
//         geo-state.json    — Last resolved network location (0600)
//         session-tabs.json — Sleep/restore tab checkpoint
//         daemon.sock/.pid/.log — Per-profile daemon endpoint, PID file and log
//       Profiles share one offscreen virtual display pool owned by src/coordinator.mjs.
//   * L2 (Playwright-native environment configuration):
//       proxy, geoMode (auto | manual | off), timezoneId, geolocation, locale, windowSize, notes.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PROFILES_DIR,
  ACTIVE_PROFILE_FILE,
  STATE_ROOT,
  LEGACY_VAULT_FILE,
  LEGACY_PASSKEYS_FILE,
  canonicalPath,
  displaySerialForPool,
  ensureSecureDir,
  isSubPath,
  socketPathForProfile,
} from './runtime.mjs';
import {
  resolveDownloadDir,
  validatePrefsObject,
  applyManagedPreferences,
  parseThemeColorHex,
} from './chrome-prefs.mjs';
import { excludeFromTimeMachine } from './engine-guard.mjs';

export { parseThemeColorHex, displaySerialForPool };

export const DEFAULT_PROFILE_NAME = 'default';

const PROFILE_CONFIG_VERSION = 2;
export const GEO_MODES = Object.freeze(['auto', 'manual', 'off']);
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

/**
 * Validate a profile slug. Must start with alphanumeric, contain only [a-zA-Z0-9._-],
 * be 1..48 chars long, and avoid path traversal, spaces, or reserved OS device names.
 */
export function validateProfileName(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('Profile name must be a non-empty string.');
  }
  if (/[\x00-\x1f\x7f]/.test(name) || name.includes('/') || name.includes('\\') || /\s/.test(name)) {
    throw new Error(`Invalid profile name "${name}": must not contain path separators, whitespace, or control characters.`);
  }
  if (name === '.' || name === '..' || name.includes('..') || name.endsWith('.')) {
    throw new Error(`Invalid profile name "${name}": must not be "." or "..", contain "..", or end with ".".`);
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


function assertPathInsideDir(targetPath, baseDir, label) {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedBase = path.resolve(baseDir);
  if (!isSubPath(resolvedTarget, resolvedBase)) {
    throw new Error(`Unsafe profile ${label} path "${resolvedTarget}": escapes "${resolvedBase}".`);
  }
  try {
    const st = fs.lstatSync(resolvedTarget);
    if (st.isSymbolicLink()) {
      throw new Error(`Unsafe profile ${label} path "${resolvedTarget}": symlinks are forbidden.`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
  const canonicalTarget = canonicalPath(resolvedTarget);
  const canonicalBase = canonicalPath(resolvedBase);
  if (!isSubPath(canonicalTarget, canonicalBase)) {
    throw new Error(
      `Unsafe profile ${label} path "${resolvedTarget}" -> "${canonicalTarget}": escapes "${canonicalBase}".`,
    );
  }
  return resolvedTarget;
}

function safeExcludeFromTimeMachine(targetPath) {
  if (!targetPath) return false;
  try {
    return Boolean(excludeFromTimeMachine(targetPath));
  } catch {
    return false;
  }
}

function excludeProfileCachesFromTimeMachine(paths) {
  const requiredCacheDirs = [
    paths.crashpadDir,
    path.join(paths.userDataDir, 'Default', 'Cache'),
    path.join(paths.userDataDir, 'Default', 'Code Cache'),
    path.join(paths.userDataDir, 'Default', 'GPUCache'),
    path.join(paths.userDataDir, 'ShaderCache'),
    path.join(paths.userDataDir, 'GrShaderCache'),
  ];
  for (const dirPath of requiredCacheDirs) {
    ensureSecureDir(dirPath);
    safeExcludeFromTimeMachine(dirPath);
  }

  const optionalExistingCacheDirs = [
    path.join(paths.userDataDir, 'Default', 'DawnGraphiteCache'),
    path.join(paths.userDataDir, 'Default', 'DawnWebGPUCache'),
    path.join(paths.userDataDir, 'GraphiteDawnCache'),
    path.join(paths.userDataDir, 'GPUPersistentCache'),
  ];
  for (const dirPath of optionalExistingCacheDirs) {
    if (fs.existsSync(dirPath)) {
      safeExcludeFromTimeMachine(dirPath);
    }
  }
}

function ensureCustomDownloadDirIfSet(customDir) {
  if (!customDir) return;
  const resolved = path.resolve(customDir);
  const resolvedState = path.resolve(STATE_ROOT);
  if (resolved === resolvedState || isSubPath(resolved, resolvedState)) {
    ensureSecureDir(resolved);
  } else {
    fs.mkdirSync(resolved, { recursive: true });
  }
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
  if (parsed.protocol.startsWith('socks') && (username || password)) {
    throw new Error(
      `Unsupported proxy "${redactProxy(trimmed)}": Chrome cannot authenticate to SOCKS proxies. Use an unauthenticated SOCKS endpoint or an HTTP/HTTPS proxy.`,
    );
  }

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

/**
 * Validate a geo mode: "auto" (follow network egress), "manual" (explicit timezone/coordinates),
 * or "off" (host-native). Returns null for null/undefined/''.
 */
export function validateGeoMode(mode) {
  if (mode === null || mode === undefined || mode === '') return null;
  const norm = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  if (!GEO_MODES.includes(norm)) {
    throw new Error(`Invalid geo mode "${mode}": expected one of ${GEO_MODES.join(', ')}.`);
  }
  return norm;
}

/**
 * Validate manual coordinates given as "lat,lon[,accuracy]" or { latitude, longitude, accuracy? }.
 * Accepts null, undefined, '', or 'none' -> returns null.
 */
export function parseGeolocation(input) {
  if (input === null || input === undefined) return null;
  let lat;
  let lon;
  let acc;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed || trimmed.toLowerCase() === 'none') return null;
    [lat, lon, acc] = trimmed.split(',').map((p) => (p.trim() === '' ? NaN : Number(p)));
  } else if (isPlainObject(input)) {
    ({ latitude: lat, longitude: lon, accuracy: acc } = input);
  } else {
    throw new Error('geolocation must be "lat,lon[,accuracy]", { latitude, longitude }, "none", or null.');
  }
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new Error('Invalid geolocation: latitude must be -90..90 and longitude -180..180.');
  }
  const accuracy = Number.isFinite(acc) && acc > 0 ? Math.round(acc) : 50;
  return { latitude: lat, longitude: lon, accuracy };
}

/**
 * Validate an exact secure origin for per-origin permission grants (https://host[:port] or
 * http://localhost / 127.0.0.1 for local development).
 */
export function validateGrantOrigin(origin) {
  let parsed;
  try {
    parsed = new URL(typeof origin === 'string' ? origin.trim() : '');
  } catch {
    throw new Error(`Invalid origin "${origin}": expected an exact origin like "https://example.com".`);
  }
  const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) {
    throw new Error(`Invalid origin "${origin}": only https:// origins (or http://localhost) can be granted.`);
  }
  if (parsed.username || parsed.password || (parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error(`Invalid origin "${origin}": expected scheme://host[:port] without path, query, or credentials.`);
  }
  return parsed.origin;
}

function normalizeGeoGrants(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    try {
      const origin = validateGrantOrigin(item);
      if (!out.includes(origin)) out.push(origin);
    } catch { /* drop invalid persisted entries */ }
  }
  return out.sort();
}

function stripProxyCredentials(proxyStr) {
  if (!proxyStr) return { proxy: null, stripped: false };
  try {
    const parsed = new URL(proxyStr);
    if (!parsed.username && !parsed.password) return { proxy: proxyStr, stripped: false };
    return { proxy: `${parsed.protocol}//${parsed.host}`, stripped: true };
  } catch {
    return { proxy: null, stripped: true };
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

function normalizePrefsField(prefs) {
  if (prefs === null || prefs === undefined) return null;
  const validated = validatePrefsObject(prefs);
  return Object.keys(validated).length > 0 ? validated : null;
}

function isUserDataInUse(userDataDir) {
  try {
    const linkTarget = fs.readlinkSync(path.join(userDataDir, 'SingletonLock'));
    const match = linkTarget.match(/-(\d+)$/);
    if (!match) return false;
    const pid = Number.parseInt(match[1], 10);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  } catch {
    return false;
  }
}

/**
 * One-shot idempotent migration of the legacy global credential stores into profiles/default/.
 * Atomic no-clobber move (hard link + unlink): when the destination already exists both files are
 * left untouched, and no profile ever falls back to the global store.
 */
export function migrateLegacyCredentials() {
  const results = [];
  const jobs = [
    [LEGACY_VAULT_FILE, 'vault.json'],
    [LEGACY_PASSKEYS_FILE, 'passkeys.json'],
  ];
  for (const [legacyPath, fileName] of jobs) {
    let st;
    try {
      st = fs.lstatSync(legacyPath);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const defaultDir = path.join(path.resolve(PROFILES_DIR), DEFAULT_PROFILE_NAME);
    const target = path.join(defaultDir, fileName);
    if (path.resolve(legacyPath) === target) continue;
    ensureSecureDir(defaultDir);
    try {
      fs.linkSync(legacyPath, target);
    } catch (err) {
      results.push({ file: fileName, action: err?.code === 'EEXIST' ? 'kept-both' : 'failed', error: err?.code || null });
      continue;
    }
    try { fs.chmodSync(target, 0o600); } catch { /* ignore */ }
    fs.unlinkSync(legacyPath);
    results.push({ file: fileName, action: 'moved', to: target });
  }
  return results;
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
  ensureSecureDir(path.dirname(ACTIVE_PROFILE_FILE));
  writeFileAtomic(ACTIVE_PROFILE_FILE, `${validName}\n`);
  return validName;
}

/**
 * Resolve all filesystem paths (config, Chrome data, credential stores, geo state, socket) for a profile.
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
  const profilesRoot = path.resolve(PROFILES_DIR);
  const dir = assertPathInsideDir(path.join(profilesRoot, resolvedName), profilesRoot, 'dir');

  const hasLegacyProfileOverride = !explicitName
    && !process.env.SB_PROFILE_NAME?.trim()
    && Boolean(process.env.SB_PROFILE?.trim());

  const userDataDir = hasLegacyProfileOverride
    ? path.resolve(process.env.SB_PROFILE)
    : assertPathInsideDir(path.join(dir, 'user-data-chrome'), profilesRoot, 'userDataDir');
  if (!hasLegacyProfileOverride) {
    assertPathInsideDir(userDataDir, dir, 'userDataDir');
  }

  const hasCustomSocket = !explicitName && Boolean(process.env.SB_SOCKET?.trim());
  const socketPath = hasCustomSocket
    ? path.resolve(process.env.SB_SOCKET)
    : socketPathForProfile(resolvedName);
  if (!hasCustomSocket && isSubPath(socketPath, profilesRoot)) {
    assertPathInsideDir(socketPath, dir, 'socketPath');
  }

  const hasCustomPid = !explicitName && Boolean(process.env.SB_PID_FILE?.trim());
  const pidPath = hasCustomPid
    ? path.resolve(process.env.SB_PID_FILE)
    : assertPathInsideDir(path.join(dir, 'daemon.pid'), dir, 'pidPath');

  const configPath = assertPathInsideDir(path.join(dir, 'profile.json'), dir, 'configPath');
  const legacyUserDataDir = assertPathInsideDir(path.join(dir, 'user-data'), dir, 'legacyUserDataDir');
  const downloadsDir = assertPathInsideDir(path.join(dir, 'downloads'), dir, 'downloadsDir');
  const crashpadDir = assertPathInsideDir(path.join(dir, 'crashpad'), dir, 'crashpadDir');
  const lockPath = assertPathInsideDir(path.join(dir, '.profile.lock'), dir, 'lockPath');
  const sessionPath = assertPathInsideDir(path.join(dir, 'session-tabs.json'), dir, 'sessionPath');
  const vaultPath = assertPathInsideDir(path.join(dir, 'vault.json'), dir, 'vaultPath');
  const passkeysPath = assertPathInsideDir(path.join(dir, 'passkeys.json'), dir, 'passkeysPath');
  const geoStatePath = assertPathInsideDir(path.join(dir, 'geo-state.json'), dir, 'geoStatePath');
  const localStatePath = hasLegacyProfileOverride
    ? path.join(userDataDir, 'Local State')
    : assertPathInsideDir(path.join(userDataDir, 'Local State'), dir, 'localStatePath');
  const logPath = assertPathInsideDir(path.join(dir, 'daemon.log'), dir, 'logPath');

  return {
    name: resolvedName,
    dir,
    configPath,
    userDataDir,
    legacyUserDataDir,
    downloadsDir,
    crashpadDir,
    lockPath,
    sessionPath,
    vaultPath,
    passkeysPath,
    geoStatePath,
    localStatePath,
    socketPath,
    pidPath,
    logPath,
  };
}

function writeFileAtomic(filePath, text) {
  ensureSecureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

// New profiles follow the network egress ("auto") unless an explicit timezone implies "manual".
function resolveNewGeoMode(geoMode, timezoneId, geolocation) {
  return geoMode || ((timezoneId || geolocation) ? 'manual' : 'auto');
}

function buildConfigRecord(name, fields = {}, existing = null) {
  const now = new Date().toISOString();
  return {
    version: PROFILE_CONFIG_VERSION,
    engine: 'chrome',
    name,
    proxy: fields.proxy ?? null,
    geoMode: fields.geoMode ?? 'auto',
    timezoneId: fields.timezoneId ?? null,
    geolocation: fields.geolocation ?? null,
    geoGrants: fields.geoGrants ?? [],
    locale: fields.locale ?? null,
    windowSize: fields.windowSize ?? null,
    downloadDir: fields.downloadDir ?? null,
    themeColor: fields.themeColor ?? null,
    prefs: fields.prefs ?? null,
    notes: fields.notes ?? null,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

function hydrateConfig(raw, fallbackName) {
  const proxy = typeof raw?.proxy === 'string' && raw.proxy.trim() ? raw.proxy.trim() : null;
  let downloadDir = null;
  try {
    downloadDir = resolveDownloadDir(raw?.downloadDir ?? null);
  } catch {
    downloadDir = null;
  }
  let themeColor = null;
  try {
    themeColor = parseThemeColorHex(raw?.themeColor ?? null);
  } catch {
    themeColor = null;
  }
  let prefs = null;
  try {
    if (raw?.prefs && isPlainObject(raw.prefs)) {
      const validated = validatePrefsObject(raw.prefs);
      prefs = Object.keys(validated).length > 0 ? validated : null;
    }
  } catch {
    prefs = null;
  }
  const now = new Date().toISOString();
  const timezoneId = typeof raw?.timezoneId === 'string' && raw.timezoneId.trim() ? raw.timezoneId.trim() : null;
  let geolocation = null;
  try {
    geolocation = parseGeolocation(raw?.geolocation ?? null);
  } catch {
    geolocation = null;
  }
  // Schema v1 -> v2: an explicit timezone becomes "manual"; everything else stays host-native ("off")
  // so existing profiles never start unsolicited GeoIP lookups.
  const geoMode = GEO_MODES.includes(raw?.geoMode) ? raw.geoMode : (timezoneId ? 'manual' : 'off');
  return {
    version: PROFILE_CONFIG_VERSION,
    engine: typeof raw?.engine === 'string' && raw.engine ? raw.engine : 'chrome',
    name: typeof raw?.name === 'string' && raw.name ? raw.name : fallbackName,
    proxy,
    proxyRedacted: redactProxy(proxy),
    geoMode,
    timezoneId,
    geolocation,
    geoGrants: normalizeGeoGrants(raw?.geoGrants),
    locale: typeof raw?.locale === 'string' && raw.locale.trim() ? raw.locale.trim() : null,
    windowSize: typeof raw?.windowSize === 'string' && raw.windowSize.trim() ? raw.windowSize.trim() : null,
    downloadDir,
    themeColor,
    prefs,
    notes: typeof raw?.notes === 'string' && raw.notes.trim() ? raw.notes.trim() : null,
    createdAt: typeof raw?.createdAt === 'string' && raw.createdAt ? raw.createdAt : now,
    updatedAt: typeof raw?.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : now,
  };
}

function writeProfileConfigFile(configPath, record) {
  writeFileAtomic(configPath, `${JSON.stringify(record, null, 2)}\n`);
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
  const config = hydrateConfig(parsed, name);
  if (parsed.version !== PROFILE_CONFIG_VERSION) {
    // Persist the v1 -> v2 migration once (best effort; hydration is deterministic either way).
    try {
      const { proxyRedacted: _redacted, ...record } = config;
      writeProfileConfigFile(configPath, record);
    } catch { /* read-only state root */ }
  }
  return config;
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
 * Ensure the "default" profile directory, user-data-chrome/, and profile.json exist.
 *
 * Deliberately does NOT migrate legacy CfT `runtime/profile/` or `user-data/` directories
 * because mock-keychain cookies/storage are incompatible with real Keychain-backed Chrome.
 */
export function ensureDefaultProfile(_opts = {}) {
  const paths = resolveProfilePaths(DEFAULT_PROFILE_NAME);
  ensureSecureDir(paths.dir);
  migrateLegacyCredentials();
  ensureSecureDir(paths.userDataDir);
  ensureSecureDir(paths.downloadsDir);
  ensureSecureDir(paths.crashpadDir);

  if (!fs.existsSync(paths.configPath)) {
    const record = buildConfigRecord(DEFAULT_PROFILE_NAME);
    writeProfileConfigFile(paths.configPath, record);
  }

  const config = readProfileConfigFile(paths.configPath, DEFAULT_PROFILE_NAME);
  ensureCustomDownloadDirIfSet(config.downloadDir);
  const prefsFile = path.join(paths.userDataDir, 'Default', 'Preferences');
  if (!fs.existsSync(prefsFile) && !isUserDataInUse(paths.userDataDir)) {
    applyManagedPreferences(paths.userDataDir, {
      downloadDir: config.downloadDir || paths.downloadsDir,
      preferences: config.prefs,
      ...(config.themeColor ? { themeColor: config.themeColor } : {}),
    });
  }
  excludeProfileCachesFromTimeMachine(paths);

  return {
    name: DEFAULT_PROFILE_NAME,
    paths,
    config,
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
    ensureSecureDir(paths.userDataDir);
    ensureSecureDir(paths.downloadsDir);
    ensureSecureDir(paths.crashpadDir);
    excludeProfileCachesFromTimeMachine(paths);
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
  } else {
    migrateLegacyCredentials();
  }

  const paths = explicitName ? resolveProfilePaths(resolvedName) : resolveProfilePaths();
  const config = readProfileConfigFile(paths.configPath, resolvedName);
  return { name: resolvedName, paths, config };
}

/**
 * Create a new isolated profile with validated L2 settings and an empty Chromium user-data/.
 * Throws if the profile already exists or any L2 option fails validation.
 */
export function createProfile(
  name,
  { proxy, geoMode, timezoneId, geolocation, locale, windowSize, downloadDir, themeColor, prefs, notes } = {},
) {
  const validName = validateProfileName(name);
  if (profileExists(validName)) {
    throw new Error(`Profile "${validName}" already exists.`);
  }
  // Case-insensitive APFS would alias "Work" and "work" onto one directory (and one account store).
  let siblings = [];
  try {
    siblings = fs.readdirSync(PROFILES_DIR);
  } catch { /* profiles dir not created yet */ }
  const clash = siblings.find((n) => n !== validName && n.toLowerCase() === validName.toLowerCase());
  if (clash) {
    throw new Error(`Profile "${validName}" collides with existing profile "${clash}" (names are case-insensitive).`);
  }

  // Validate all L2 fields before creating anything on disk.
  const validTimezone = validateTimezoneId(timezoneId);
  const validGeolocation = parseGeolocation(geolocation);
  const validated = {
    proxy: normalizeProxyString(proxy),
    geoMode: resolveNewGeoMode(validateGeoMode(geoMode), validTimezone, validGeolocation),
    timezoneId: validTimezone,
    geolocation: validGeolocation,
    locale: validateLocale(locale),
    windowSize: parseWindowSizeString(windowSize),
    downloadDir: resolveDownloadDir(downloadDir),
    themeColor: parseThemeColorHex(themeColor),
    prefs: normalizePrefsField(prefs),
    notes: normalizeNotes(notes),
  };

  const paths = resolveProfilePaths(validName);
  ensureSecureDir(paths.dir);
  ensureSecureDir(paths.userDataDir);
  ensureSecureDir(paths.downloadsDir);
  ensureSecureDir(paths.crashpadDir);
  ensureCustomDownloadDirIfSet(validated.downloadDir);

  const record = buildConfigRecord(validName, validated);
  writeProfileConfigFile(paths.configPath, record);
  applyManagedPreferences(paths.userDataDir, {
    downloadDir: validated.downloadDir || paths.downloadsDir,
    preferences: validated.prefs,
    ...(validated.themeColor ? { themeColor: validated.themeColor } : {}),
  });
  excludeProfileCachesFromTimeMachine(paths);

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

  const nextTimezone = has('timezoneId') ? validateTimezoneId(patch.timezoneId) : existing.timezoneId;
  const nextGeolocation = has('geolocation') ? parseGeolocation(patch.geolocation) : existing.geolocation;
  // Setting an explicit timezone/coordinates without --geo switches the profile to "manual".
  const setsManualValue = (has('timezoneId') && nextTimezone) || (has('geolocation') && nextGeolocation);
  const updatedFields = {
    proxy: has('proxy') ? normalizeProxyString(patch.proxy) : existing.proxy,
    geoMode: (has('geoMode') && validateGeoMode(patch.geoMode)) || (setsManualValue ? 'manual' : existing.geoMode),
    timezoneId: nextTimezone,
    geolocation: nextGeolocation,
    geoGrants: has('geoGrants') ? normalizeGeoGrants(patch.geoGrants) : existing.geoGrants,
    locale: has('locale') ? validateLocale(patch.locale) : existing.locale,
    windowSize: has('windowSize') ? parseWindowSizeString(patch.windowSize) : existing.windowSize,
    downloadDir: has('downloadDir') ? resolveDownloadDir(patch.downloadDir) : existing.downloadDir,
    themeColor: has('themeColor') ? parseThemeColorHex(patch.themeColor) : existing.themeColor,
    prefs: has('prefs') ? normalizePrefsField(patch.prefs) : existing.prefs,
    notes: has('notes') ? normalizeNotes(patch.notes) : existing.notes,
  };

  ensureSecureDir(paths.downloadsDir);
  ensureSecureDir(paths.crashpadDir);
  ensureCustomDownloadDirIfSet(updatedFields.downloadDir);

  const record = buildConfigRecord(validName, updatedFields, existing);
  writeProfileConfigFile(paths.configPath, record);
  if (!isUserDataInUse(paths.userDataDir)) {
    applyManagedPreferences(paths.userDataDir, {
      downloadDir: updatedFields.downloadDir || paths.downloadsDir,
      preferences: updatedFields.prefs,
      ...(has('themeColor')
        ? { themeColor: updatedFields.themeColor }
        : updatedFields.themeColor
          ? { themeColor: updatedFields.themeColor }
          : {}),
    });
  }
  excludeProfileCachesFromTimeMachine(paths);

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
 * Clone an existing profile to a new name. The default clone is configuration-only: no Chrome
 * user data, vault, passkeys, or proxy credentials are copied, so the new profile starts as a
 * separate account identity.
 *   includeSecrets      — also copy vault.json, passkeys.json and proxy credentials.
 *   includeBrowserState — also copy user-data-chrome/ (cookies, storage, Chrome-saved logins);
 *                         requires a stopped source profile.
 */
export function cloneProfile(srcName, dstName, { includeSecrets = false, includeBrowserState = false } = {}) {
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
  if (includeBrowserState && isUserDataInUse(srcPaths.userDataDir)) {
    throw new Error(`Cannot clone browser state of profile "${validSrc}" while Chrome is running. Stop it first.`);
  }
  const srcConfig = readProfileConfigFile(srcPaths.configPath, validSrc);
  const clonedProxy = includeSecrets
    ? { proxy: srcConfig.proxy, stripped: false }
    : stripProxyCredentials(srcConfig.proxy);

  ensureSecureDir(dstPaths.dir);
  try {
    if (includeBrowserState && fs.existsSync(srcPaths.userDataDir)) {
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
      ensureSecureDir(dstPaths.userDataDir);
    }

    ensureSecureDir(dstPaths.downloadsDir);
    ensureSecureDir(dstPaths.crashpadDir);
    ensureCustomDownloadDirIfSet(srcConfig.downloadDir);

    if (includeSecrets) {
      for (const key of ['vaultPath', 'passkeysPath']) {
        let st = null;
        try {
          st = fs.lstatSync(srcPaths[key]);
        } catch { /* nothing to copy */ }
        if (st?.isFile()) {
          fs.copyFileSync(srcPaths[key], dstPaths[key], fs.constants.COPYFILE_EXCL);
          fs.chmodSync(dstPaths[key], 0o600);
        }
      }
    }

    const record = buildConfigRecord(validDst, {
      proxy: clonedProxy.proxy,
      geoMode: srcConfig.geoMode,
      timezoneId: srcConfig.timezoneId,
      geolocation: srcConfig.geolocation,
      geoGrants: srcConfig.geoGrants,
      locale: srcConfig.locale,
      windowSize: srcConfig.windowSize,
      downloadDir: srcConfig.downloadDir,
      themeColor: srcConfig.themeColor,
      prefs: srcConfig.prefs,
      notes: srcConfig.notes,
    });
    writeProfileConfigFile(dstPaths.configPath, record);
    applyManagedPreferences(dstPaths.userDataDir, {
      downloadDir: srcConfig.downloadDir || dstPaths.downloadsDir,
      preferences: srcConfig.prefs,
      ...(srcConfig.themeColor ? { themeColor: srcConfig.themeColor } : {}),
    });
    excludeProfileCachesFromTimeMachine(dstPaths);

    return {
      name: validDst,
      paths: dstPaths,
      config: hydrateConfig(record, validDst),
      included: { secrets: Boolean(includeSecrets), browserState: Boolean(includeBrowserState) },
      proxyCredentialsStripped: clonedProxy.stripped,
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
  assertPathInsideDir(paths.dir, PROFILES_DIR, 'dir');

  if (validName === DEFAULT_PROFILE_NAME) {
    if (!force) {
      throw new Error('Refusing to delete the "default" profile. Pass { force: true } to reset it cleanly.');
    }
    if (isUserDataInUse(paths.userDataDir)) {
      throw new Error('Cannot reset the "default" profile while Chromium is running. Stop it first.');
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
  if (isUserDataInUse(paths.userDataDir)) {
    throw new Error(`Cannot delete profile "${validName}" while Chromium is running. Stop it first.`);
  }

  fs.rmSync(paths.dir, { recursive: true, force: true });

  // Reset persisted active-profile pointer back to "default" if it targeted the deleted profile.
  try {
    if (fs.existsSync(ACTIVE_PROFILE_FILE)) {
      const persisted = fs.readFileSync(ACTIVE_PROFILE_FILE, 'utf8').trim();
      if (persisted === validName) {
        ensureDefaultProfile();
        writeFileAtomic(ACTIVE_PROFILE_FILE, `${DEFAULT_PROFILE_NAME}\n`);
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
 *   { windowSize, downloadDir, crashpadDir, themeColor, preferences, contextOptions }
 * Explicit timezone/coordinates are applied only in geoMode "manual"; "auto" values are resolved
 * at launch by src/geo.mjs and "off" keeps host-native behavior. `locale` is always manual.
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
  const geoMode = GEO_MODES.includes(profileConfig?.geoMode)
    ? profileConfig.geoMode
    : (profileConfig?.timezoneId ? 'manual' : 'off');
  if (geoMode === 'manual') {
    const timezoneId = validateTimezoneId(profileConfig?.timezoneId ?? null);
    if (timezoneId) contextOptions.timezoneId = timezoneId;
    const geolocation = parseGeolocation(profileConfig?.geolocation ?? null);
    if (geolocation) contextOptions.geolocation = geolocation;
  }
  const locale = validateLocale(profileConfig?.locale ?? null);
  if (locale) {
    contextOptions.locale = locale;
  }

  const paths = resolveProfilePaths(effectiveName);
  const customDownloadDir = resolveDownloadDir(profileConfig?.downloadDir ?? null);
  const themeColor = parseThemeColorHex(profileConfig?.themeColor ?? null);

  return {
    windowSize,
    geoMode,
    geoGrants: normalizeGeoGrants(profileConfig?.geoGrants),
    downloadDir: customDownloadDir || paths.downloadsDir,
    crashpadDir: paths.crashpadDir,
    themeColor,
    preferences: normalizePrefsField(profileConfig?.prefs ?? null),
    contextOptions,
  };
}
