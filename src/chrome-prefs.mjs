// src/chrome-prefs.mjs — Managed Chrome Default/Preferences seeding & host Chrome plist guard.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ASSET_ROOT,
  DOWNLOADS_DIR,
  HOST_PLIST_JOURNAL_PATH,
  KERNEL_APP_PATH,
  KERNEL_DIR,
  PKG_ROOT,
  STATE_ROOT,
  ensureSecureDir,
  isSubPath,
} from './runtime.mjs';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PREF_DEPTH = 8;
const THEME_COLOR_HEX_RE = /^#?([0-9a-fA-F]{6})$/;
export const WEBRTC_IP_HANDLING_POLICY = 'disable_non_proxied_udp';
const JOURNAL_LOCK_WAIT_MS = 2000;
const JOURNAL_LOCK_STALE_MS = 10000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function isSubPathOrEqual(targetPath, basePath) {
  if (!targetPath || !basePath) return false;
  const resolvedTarget = path.resolve(targetPath);
  const resolvedBase = path.resolve(basePath);
  return resolvedTarget === resolvedBase || isSubPath(resolvedTarget, resolvedBase);
}

function safeRealpath(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function syncSleepMs(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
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

function uniqueCorruptBackupPath(filePath) {
  const stamp = Date.now();
  let candidate = `${filePath}.corrupt.${stamp}.bak`;
  if (!fs.existsSync(candidate)) return candidate;
  let seq = 1;
  while (fs.existsSync(candidate)) {
    candidate = `${filePath}.corrupt.${stamp}.${process.pid}.${seq++}.bak`;
  }
  return candidate;
}

function writeJsonAtomic(filePath, data) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  ensureSecureDir(dir);
  const tmpPath = path.join(dir, `${path.basename(resolved)}.sb.tmp.${process.pid}.${Date.now()}`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function readJsonObjectProtected(filePath, label) {
  if (!fs.existsSync(filePath)) {
    return { existed: false, data: {} };
  }
  let rawText;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read Chrome ${label} at "${filePath}": ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
    if (!isPlainObject(parsed)) {
      throw new Error(`${label} root is not a JSON object`);
    }
    return { existed: true, data: parsed };
  } catch (parseErr) {
    const backupPath = uniqueCorruptBackupPath(filePath);
    try {
      fs.renameSync(filePath, backupPath);
    } catch (renameErr) {
      try {
        fs.copyFileSync(filePath, backupPath);
      } catch {
        throw new Error(
          `Corrupt Chrome ${label} at "${filePath}" (${parseErr.message}); failed to back up (${renameErr.message}). Refusing to overwrite.`,
        );
      }
      throw new Error(
        `Corrupt Chrome ${label} at "${filePath}" (${parseErr.message}). Copied backup to "${backupPath}"; refusing to overwrite.`,
      );
    }
    throw new Error(
      `Corrupt Chrome ${label} at "${filePath}" (${parseErr.message}). Backed up to "${backupPath}"; refusing to overwrite.`,
    );
  }
}

function sanitizeJsonValue(val, depth = 0) {
  if (depth > MAX_PREF_DEPTH) {
    throw new Error(`Preference nesting exceeds maximum depth (${MAX_PREF_DEPTH}).`);
  }
  if (val === null || typeof val === 'string' || typeof val === 'boolean') {
    return val;
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      throw new Error('Preference numbers must be finite.');
    }
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeJsonValue(item, depth + 1));
  }
  if (isPlainObject(val)) {
    return validatePrefsObject(val, depth);
  }
  throw new Error(`Unsupported preference value type: ${typeof val}`);
}

/**
 * Resolve an optional user download directory path (expanding leading ~).
 * Accepts null, undefined, '', or 'none' -> returns null.
 */
export function resolveDownloadDir(rawDir) {
  if (rawDir === null || rawDir === undefined) return null;
  if (typeof rawDir !== 'string') {
    throw new Error('downloadDir must be a directory path string, "none", or null.');
  }
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;
  if (trimmed.includes('\0')) {
    throw new Error('Invalid downloadDir: NUL bytes are not allowed.');
  }
  const expanded = trimmed === '~'
    ? os.homedir()
    : trimmed.startsWith('~/')
      ? path.join(os.homedir(), trimmed.slice(2))
      : trimmed;
  return path.resolve(expanded);
}

/**
 * Validate and deep-clone a user preference override object.
 */
export function validatePrefsObject(obj, depth = 0) {
  if (depth > MAX_PREF_DEPTH) {
    throw new Error(`Preference object exceeds maximum nesting depth (${MAX_PREF_DEPTH}).`);
  }
  if (!isPlainObject(obj)) {
    throw new Error('Preferences must be a plain JSON object.');
  }
  const out = {};
  for (const key of Object.keys(obj)) {
    if (!key || FORBIDDEN_KEYS.has(key)) {
      throw new Error(`Invalid preference key "${key}".`);
    }
    if (depth === 0 && key === 'webauthn') {
      throw new Error('Cannot override top-level "webauthn" preference key (managed by Touch ID keystore).');
    }
    out[key] = sanitizeJsonValue(obj[key], depth + 1);
  }
  return out;
}

/**
 * Parse a CLI `--pref <dot.path>=<value>` assignment.
 */
export function parsePrefAssignment(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Preference assignment must be a string in <dot.path>=<value> form.');
  }
  const eqIdx = raw.indexOf('=');
  if (eqIdx <= 0) {
    throw new Error(`Invalid preference assignment "${raw}": expected <dot.path>=<value>.`);
  }
  const dotPath = raw.slice(0, eqIdx).trim();
  const segments = dotPath.split('.');
  if (segments.length === 0 || segments.length > MAX_PREF_DEPTH || segments.some((s) => !s || FORBIDDEN_KEYS.has(s))) {
    throw new Error(`Invalid preference key path "${dotPath}".`);
  }
  if (segments[0] === 'webauthn') {
    throw new Error('Cannot override "webauthn.*" preference key (managed by Touch ID keystore).');
  }

  const rawVal = raw.slice(eqIdx + 1).trim();
  let parsed;
  if (rawVal === '') {
    parsed = '';
  } else {
    try {
      parsed = sanitizeJsonValue(JSON.parse(rawVal), segments.length);
    } catch (err) {
      if (err instanceof SyntaxError) {
        parsed = rawVal;
      } else {
        throw err;
      }
    }
  }
  return { dotPath, value: parsed };
}

/**
 * Set a validated nested dot-path into a target preference object.
 */
export function setPrefByPath(target, dotPath, value) {
  if (!isPlainObject(target)) {
    throw new Error('Target preferences container must be a plain object.');
  }
  const segments = String(dotPath || '').split('.');
  if (segments.length === 0 || segments.length > MAX_PREF_DEPTH || segments.some((s) => !s || FORBIDDEN_KEYS.has(s))) {
    throw new Error(`Invalid preference key path "${dotPath}".`);
  }
  if (segments[0] === 'webauthn') {
    throw new Error('Cannot override "webauthn.*" preference key (managed by Touch ID keystore).');
  }

  let cursor = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (!Object.prototype.hasOwnProperty.call(cursor, seg) || !isPlainObject(cursor[seg])) {
      cursor[seg] = {};
    }
    cursor = cursor[seg];
  }
  cursor[segments[segments.length - 1]] = sanitizeJsonValue(value, segments.length);
  return target;
}

function deepMergeInto(target, patch) {
  for (const key of Object.keys(patch)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const incoming = patch[key];
    if (isPlainObject(incoming) && isPlainObject(target[key])) {
      deepMergeInto(target[key], incoming);
    } else if (isPlainObject(incoming)) {
      const fresh = {};
      deepMergeInto(fresh, incoming);
      target[key] = fresh;
    } else if (Array.isArray(incoming)) {
      target[key] = incoming.map((item) => (isPlainObject(item) ? deepMergeInto({}, item) : item));
    } else {
      target[key] = incoming;
    }
  }
  return target;
}

/**
 * Parse and normalize a 6-digit hex theme color (#RRGGBB or RRGGBB, case-insensitive).
 * Accepts null, undefined, '', 'none', or 'clear' -> returns null.
 */
export function parseThemeColorHex(input) {
  if (input === null || input === undefined) return null;
  if (typeof input !== 'string') {
    throw new Error('themeColor must be a 6-digit hex color string (#RRGGBB), "none", "clear", or null.');
  }
  const trimmed = input.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'none' || lower === 'clear') return null;

  const match = trimmed.match(THEME_COLOR_HEX_RE);
  if (!match) {
    throw new Error(
      `Invalid themeColor "${trimmed}": expected 6-digit hex color (#RRGGBB or RRGGBB), "none", or "clear".`,
    );
  }
  return `#${match[1].toUpperCase()}`;
}

/**
 * Convert a normalized #RRGGBB hex color into Chromium's signed 32-bit ARGB SkColor integer.
 */
export function hexColorToSkColor(hex) {
  const normalized = parseThemeColorHex(hex);
  if (!normalized) return null;
  const rgb = Number.parseInt(normalized.slice(1), 16);
  return (0xff000000 | rgb) >> 0;
}

/**
 * Build declarative Chrome Default/Preferences baseline merged with optional profile overrides.
 * Deliberately preserves Passkey/Sync/Extension/Signin defaults.
 */
export function buildManagedPreferences(
  downloadDir,
  userPrefs = null,
  { fresh = true, includeProfileExitState = fresh, themeColor = undefined } = {},
) {
  const base = {
    browser: {
      has_seen_welcome_page: true,
      check_default_browser: false,
      show_update_promotion_info_bar: false,
    },
    download: {
      default_directory: downloadDir,
      prompt_for_download: false,
      directory_upgrade: true,
    },
    savefile: {
      default_directory: downloadDir,
    },
    net: {
      network_prediction_options: 2,
    },
    privacy_sandbox: {
      first_party_sets_data_access_allowed_initialized: true,
    },
    translate: {
      enabled: false,
    },
    promos: {
      ios_password_promo_opt_out: true,
    },
  };

  if (includeProfileExitState) {
    base.profile = {
      exit_type: 'Normal',
      exited_cleanly: true,
    };
  }

  if (themeColor !== undefined) {
    const skColor = hexColorToSkColor(themeColor);
    if (skColor !== null) {
      base.browser.theme = {
        user_color2: skColor,
        color_variant2: 1,
        follows_system_colors: false,
      };
      base.autogenerated = {
        theme: {
          color: skColor,
        },
      };
    }
  }

  if (userPrefs !== null && userPrefs !== undefined) {
    const validated = validatePrefsObject(userPrefs);
    deepMergeInto(base, validated);
  }
  // Enforced after the user-preference merge: WebRTC must never leak the real IP around a proxy/VPN.
  base.webrtc = {
    ...(isPlainObject(base.webrtc) ? base.webrtc : {}),
    ip_handling_policy: WEBRTC_IP_HANDLING_POLICY,
  };
  return base;
}

function removeManagedThemeKeys(prefsObj) {
  if (!isPlainObject(prefsObj)) return;
  if (isPlainObject(prefsObj.browser) && isPlainObject(prefsObj.browser.theme)) {
    delete prefsObj.browser.theme.user_color2;
    delete prefsObj.browser.theme.color_variant2;
    delete prefsObj.browser.theme.follows_system_colors;
    if (Object.keys(prefsObj.browser.theme).length === 0) {
      delete prefsObj.browser.theme;
    }
  }
  if (isPlainObject(prefsObj.autogenerated) && isPlainObject(prefsObj.autogenerated.theme)) {
    delete prefsObj.autogenerated.theme.color;
    if (Object.keys(prefsObj.autogenerated.theme).length === 0) {
      delete prefsObj.autogenerated.theme;
    }
    if (Object.keys(prefsObj.autogenerated).length === 0) {
      delete prefsObj.autogenerated;
    }
  }
}

/**
 * Seed or non-destructively merge managed preferences into <userDataDir>/Default/Preferences
 * without overwriting unrelated Chrome state (e.g. webauthn.touchid.metadata_secret, sync, extensions).
 */
export function applyManagedPreferences(
  userDataDir,
  { downloadDir = null, preferences = null, themeColor = undefined, locale = 'en-US' } = {},
) {
  if (typeof userDataDir !== 'string' || !userDataDir.trim()) {
    return null;
  }

  const normalizedThemeColor = themeColor === undefined ? undefined : parseThemeColorHex(themeColor);
  const resolvedUserDataDir = path.resolve(userDataDir);
  const effectiveDownloadDir = resolveDownloadDir(downloadDir) || DOWNLOADS_DIR;

  const defaultDirPath = path.join(resolvedUserDataDir, 'Default');
  const prefsPath = path.join(defaultDirPath, 'Preferences');
  const localStatePath = path.join(resolvedUserDataDir, 'Local State');
  const firstRunPath = path.join(resolvedUserDataDir, 'First Run');

  const isFreshProfile = !fs.existsSync(prefsPath)
    && !fs.existsSync(localStatePath)
    && !fs.existsSync(firstRunPath);

  // Read and validate existing Preferences and Local State before creating or mutating files.
  const { existed: prefsExisted, data: existing } = readJsonObjectProtected(prefsPath, 'Preferences');
  const { existed: localStateExisted, data: existingLocalState } = readJsonObjectProtected(localStatePath, 'Local State');

  if (isSubPathOrEqual(effectiveDownloadDir, STATE_ROOT)) {
    ensureSecureDir(effectiveDownloadDir);
  } else {
    fs.mkdirSync(effectiveDownloadDir, { recursive: true });
  }
  ensureSecureDir(resolvedUserDataDir);
  ensureSecureDir(defaultDirPath);

  if (isFreshProfile && !fs.existsSync(firstRunPath)) {
    fs.writeFileSync(firstRunPath, '', { encoding: 'utf8', mode: 0o600 });
  }

  const currentBgMode = existingLocalState.background_mode;
  const currentPerformanceTuning = existingLocalState.performance_tuning;
  const currentHighEfficiencyMode = isPlainObject(currentPerformanceTuning)
    ? currentPerformanceTuning.high_efficiency_mode
    : null;
  const needsLocalStateWrite = !localStateExisted
    || !isPlainObject(currentBgMode)
    || currentBgMode.enabled !== false
    || !isPlainObject(currentPerformanceTuning)
    || !isPlainObject(currentHighEfficiencyMode)
    || currentHighEfficiencyMode.state !== 2
    || currentHighEfficiencyMode.aggressiveness !== 2;
  if (needsLocalStateWrite) {
    existingLocalState.background_mode = {
      ...(isPlainObject(currentBgMode) ? currentBgMode : {}),
      enabled: false,
    };
    existingLocalState.performance_tuning = {
      ...(isPlainObject(currentPerformanceTuning) ? currentPerformanceTuning : {}),
      high_efficiency_mode: {
        ...(isPlainObject(currentHighEfficiencyMode) ? currentHighEfficiencyMode : {}),
        state: 2,
        aggressiveness: 2,
      },
    };
    writeJsonAtomic(localStatePath, existingLocalState);
  }

  const hasExistingExitType = prefsExisted
    && isPlainObject(existing.profile)
    && typeof existing.profile.exit_type === 'string'
    && existing.profile.exit_type.length > 0;

  if (normalizedThemeColor === null) {
    removeManagedThemeKeys(existing);
  }

  const managed = buildManagedPreferences(effectiveDownloadDir, preferences, {
    fresh: isFreshProfile,
    includeProfileExitState: isFreshProfile || !hasExistingExitType,
    themeColor: normalizedThemeColor,
  });
  // Chrome can restore selected_languages from an earlier run before the first navigation.
  const languages = [...new Set([locale, locale.split('-')[0]])].join(',');
  managed.intl = {
    ...(isPlainObject(managed.intl) ? managed.intl : {}),
    accept_languages: languages,
    selected_languages: languages,
  };
  deepMergeInto(existing, managed);

  writeJsonAtomic(prefsPath, existing);

  return {
    prefsPath,
    localStatePath,
    firstRunPath,
    downloadDir: effectiveDownloadDir,
    fresh: isFreshProfile,
    themeColor: normalizedThemeColor,
  };
}

export function isStealthBrowserChromePath(bundlePath, kernelBundle = null) {
  if (typeof bundlePath !== 'string' || !bundlePath.trim()) return false;
  const resolved = path.resolve(bundlePath.trim());
  const realResolved = safeRealpath(resolved);

  if (kernelBundle) {
    const resolvedKernel = path.resolve(kernelBundle);
    const realKernel = safeRealpath(resolvedKernel);
    if (isSubPathOrEqual(resolved, resolvedKernel) || isSubPathOrEqual(realResolved, realKernel)) {
      return true;
    }
  }
  if (/\/StealthBrowser\.app(\/|$)/.test(resolved)) return true;
  if (/\/StealthBrowser\/kernel\/engine\.noindex\/Google Chrome\.app(\/|$)/.test(resolved)) return true;
  if (/\/browser\/kernel\/engine\.noindex\/Google Chrome\.app(\/|$)/.test(resolved)) return true;
  if (resolved.endsWith('/browser/kernel/Google Chrome.app')) return true;
  if (resolved.endsWith('/browser/kernel/engine.noindex/Google Chrome.app')) return true;
  if (isSubPathOrEqual(resolved, KERNEL_APP_PATH) || isSubPathOrEqual(realResolved, safeRealpath(KERNEL_APP_PATH))) {
    return true;
  }
  if (isSubPathOrEqual(resolved, KERNEL_DIR) || isSubPathOrEqual(realResolved, safeRealpath(KERNEL_DIR))) {
    return true;
  }
  if (isSubPathOrEqual(resolved, PKG_ROOT) || isSubPathOrEqual(realResolved, safeRealpath(PKG_ROOT))) {
    return true;
  }
  if (isSubPathOrEqual(resolved, ASSET_ROOT) || isSubPathOrEqual(realResolved, safeRealpath(ASSET_ROOT))) {
    return true;
  }
  return false;
}

export function readHostChromeLastRunPath() {
  if (process.platform !== 'darwin') return null;
  try {
    const out = execFileSync('defaults', ['read', 'com.google.Chrome', 'LastRunAppBundlePath'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export const readHostChromeBundlePath = readHostChromeLastRunPath;

export function resolveHostChromeRestoreTarget(kernelBundle = null) {
  if (process.platform !== 'darwin') return null;
  const cur = readHostChromeLastRunPath();
  if (cur && !isStealthBrowserChromePath(cur, kernelBundle) && fs.existsSync(cur)) {
    return cur;
  }
  const sysChrome = '/Applications/Google Chrome.app';
  if (fs.existsSync(sysChrome) && !isStealthBrowserChromePath(sysChrome, kernelBundle)) {
    return sysChrome;
  }
  const userChrome = path.join(os.homedir(), 'Applications', 'Google Chrome.app');
  if (fs.existsSync(userChrome) && !isStealthBrowserChromePath(userChrome, kernelBundle)) {
    return userChrome;
  }
  return null;
}

export function restoreHostChromeBundlePath(restoreTarget, kernelBundle = null) {
  if (process.platform !== 'darwin') {
    return false;
  }
  if (restoreTarget && !fs.existsSync(restoreTarget)) {
    return false;
  }
  try {
    const cur = readHostChromeLastRunPath();
    if (!cur || !isStealthBrowserChromePath(cur, kernelBundle)) {
      return false;
    }
    if (restoreTarget) {
      if (path.resolve(cur) === path.resolve(restoreTarget)) {
        return false;
      }
      execFileSync('defaults', ['write', 'com.google.Chrome', 'LastRunAppBundlePath', '-string', restoreTarget], {
        timeout: 3000,
        stdio: 'ignore',
      });
      return true;
    }
    execFileSync('defaults', ['delete', 'com.google.Chrome', 'LastRunAppBundlePath'], {
      timeout: 3000,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function withJournalLock(journalPath, fn) {
  const resolvedJournal = path.resolve(journalPath || HOST_PLIST_JOURNAL_PATH);
  ensureSecureDir(path.dirname(resolvedJournal));
  const lockPath = `${resolvedJournal}.lock`;
  const deadline = Date.now() + JOURNAL_LOCK_WAIT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;

      // Evict stale lock if owner exited or lock exceeded stale TTL.
      let evicted = false;
      try {
        const st = fs.statSync(lockPath);
        const rawLock = fs.readFileSync(lockPath, 'utf8');
        const holderPid = Number.parseInt(rawLock.split('\n')[0] || '', 10);
        const ageMs = Date.now() - st.mtimeMs;
        if ((Number.isInteger(holderPid) && holderPid > 0 && !isPidAlive(holderPid)) || ageMs > JOURNAL_LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
          evicted = true;
        }
      } catch {
        evicted = true;
      }

      if (evicted) continue;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring host Chrome plist journal lock at "${lockPath}".`);
      }
      syncSleepMs(15);
    }
  }

  try {
    return fn(resolvedJournal);
  } finally {
    try { fs.rmSync(lockPath, { force: true }); } catch { /* ignore */ }
  }
}

function readJournalOrEmpty(resolvedJournal) {
  if (!fs.existsSync(resolvedJournal)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resolvedJournal, 'utf8'));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.sessions)) {
      throw new Error('Malformed host plist journal');
    }
    return {
      version: 1,
      restoreTarget: typeof parsed.restoreTarget === 'string' && parsed.restoreTarget.trim()
        ? parsed.restoreTarget.trim()
        : null,
      kernelBundle: typeof parsed.kernelBundle === 'string' && parsed.kernelBundle.trim()
        ? path.resolve(parsed.kernelBundle.trim())
        : null,
      sessions: { ...parsed.sessions },
    };
  } catch {
    const backup = uniqueCorruptBackupPath(resolvedJournal);
    try { fs.renameSync(resolvedJournal, backup); } catch { /* ignore */ }
    return null;
  }
}

function pruneDeadSessions(sessions) {
  const kept = {};
  let removed = 0;
  for (const [sid, meta] of Object.entries(sessions || {})) {
    const pid = typeof meta?.pid === 'number' ? meta.pid : null;
    if (pid !== null && Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) {
      removed += 1;
      continue;
    }
    kept[sid] = meta;
  }
  return { sessions: kept, removed };
}

function reconcileHostPlistWithTarget(restoreTarget, kernelBundle) {
  if (process.platform !== 'darwin') return false;
  const cur = readHostChromeLastRunPath();
  if (!cur || !isStealthBrowserChromePath(cur, kernelBundle)) {
    return false;
  }
  const effectiveTarget = restoreTarget === null
    ? null
    : (fs.existsSync(restoreTarget) ? restoreTarget : resolveHostChromeRestoreTarget(kernelBundle));
  return restoreHostChromeBundlePath(effectiveTarget, kernelBundle);
}

/**
 * Begin a host Chrome plist transaction in a shared durable journal.
 * Captures the original non-StealthBrowser LastRunAppBundlePath (or null if Chrome is absent),
 * records this session, and immediately restores host plist if already leaked.
 */
export function beginHostChromePlistTransaction(
  sessionId,
  kernelBundle,
  journalPath = HOST_PLIST_JOURNAL_PATH,
) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new Error('sessionId must be a non-empty string.');
  }
  const sid = sessionId.trim();
  const resolvedKernel = kernelBundle ? path.resolve(kernelBundle) : null;

  return withJournalLock(journalPath, (resolvedJournal) => {
    let journal = readJournalOrEmpty(resolvedJournal);
    if (!journal) {
      const cur = readHostChromeLastRunPath();
      const restoreTarget = (cur && !isStealthBrowserChromePath(cur, resolvedKernel) && fs.existsSync(cur))
        ? cur
        : resolveHostChromeRestoreTarget(resolvedKernel);
      journal = {
        version: 1,
        restoreTarget,
        kernelBundle: resolvedKernel,
        sessions: {},
      };
    } else if (!journal.kernelBundle && resolvedKernel) {
      journal.kernelBundle = resolvedKernel;
    }

    journal.sessions[sid] = {
      startedAt: new Date().toISOString(),
      pid: process.pid,
    };
    writeJsonAtomic(resolvedJournal, journal);

    const restored = reconcileHostPlistWithTarget(journal.restoreTarget, resolvedKernel || journal.kernelBundle);
    return {
      journalPath: resolvedJournal,
      restoreTarget: journal.restoreTarget,
      restored,
      activeSessions: Object.keys(journal.sessions).length,
    };
  });
}

/**
 * Reconcile host Chrome's LastRunAppBundlePath against the shared transaction journal.
 * Restores or deletes the leaked key only when it points inside StealthBrowser/kernelBundle.
 */
export function reconcileHostChromePlist(
  kernelBundle = null,
  journalPath = HOST_PLIST_JOURNAL_PATH,
  { pruneDead = true } = {},
) {
  const resolvedKernel = kernelBundle ? path.resolve(kernelBundle) : null;

  return withJournalLock(journalPath, (resolvedJournal) => {
    const journal = readJournalOrEmpty(resolvedJournal);
    if (!journal) {
      const fallbackTarget = resolveHostChromeRestoreTarget(resolvedKernel);
      const restored = reconcileHostPlistWithTarget(fallbackTarget, resolvedKernel);
      return {
        journalPath: resolvedJournal,
        journalExists: false,
        restoreTarget: fallbackTarget,
        restored,
        activeSessions: 0,
      };
    }

    const effectiveKernel = resolvedKernel || journal.kernelBundle;
    const restored = reconcileHostPlistWithTarget(journal.restoreTarget, effectiveKernel);

    if (pruneDead) {
      const pruned = pruneDeadSessions(journal.sessions);
      if (pruned.removed > 0) {
        journal.sessions = pruned.sessions;
        if (Object.keys(journal.sessions).length === 0) {
          fs.rmSync(resolvedJournal, { force: true });
          return {
            journalPath: resolvedJournal,
            journalExists: false,
            restoreTarget: journal.restoreTarget,
            restored,
            activeSessions: 0,
          };
        }
        writeJsonAtomic(resolvedJournal, journal);
      }
    }

    return {
      journalPath: resolvedJournal,
      journalExists: true,
      restoreTarget: journal.restoreTarget,
      restored,
      activeSessions: Object.keys(journal.sessions).length,
    };
  });
}

/**
 * End a host Chrome plist transaction for sessionId, reconcile host plist if leaked,
 * and remove the journal file once no active sessions remain.
 */
export function endHostChromePlistTransaction(
  sessionId,
  kernelBundle = null,
  journalPath = HOST_PLIST_JOURNAL_PATH,
  { pruneDead = false } = {},
) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new Error('sessionId must be a non-empty string.');
  }
  const sid = sessionId.trim();
  const resolvedKernel = kernelBundle ? path.resolve(kernelBundle) : null;

  return withJournalLock(journalPath, (resolvedJournal) => {
    const journal = readJournalOrEmpty(resolvedJournal);
    if (!journal) {
      const fallbackTarget = resolveHostChromeRestoreTarget(resolvedKernel);
      const restored = reconcileHostPlistWithTarget(fallbackTarget, resolvedKernel);
      return {
        journalPath: resolvedJournal,
        journalExists: false,
        restoreTarget: fallbackTarget,
        restored,
        activeSessions: 0,
      };
    }

    const effectiveKernel = resolvedKernel || journal.kernelBundle;
    delete journal.sessions[sid];
    if (pruneDead) {
      journal.sessions = pruneDeadSessions(journal.sessions).sessions;
    }

    const restored = reconcileHostPlistWithTarget(journal.restoreTarget, effectiveKernel);
    const remaining = Object.keys(journal.sessions).length;
    if (remaining === 0) {
      fs.rmSync(resolvedJournal, { force: true });
    } else {
      writeJsonAtomic(resolvedJournal, journal);
    }

    return {
      journalPath: resolvedJournal,
      journalExists: remaining > 0,
      restoreTarget: journal.restoreTarget,
      restored,
      activeSessions: remaining,
    };
  });
}
