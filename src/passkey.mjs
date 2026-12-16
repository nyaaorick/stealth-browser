// src/passkey.mjs — Persistent software WebAuthn passkeys backed by Chrome CDP Virtual Authenticator.
// Captures enrolled credentials into a private (0600) JSON store and replays assertions
// seamlessly via ephemeral CDP virtual authenticators without touching Touch ID / Keychain UI.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STATE_ROOT, ensureSecureDir } from './runtime.mjs';

export const PASSKEYS_FILE = path.join(STATE_ROOT, 'passkeys.json');

const PASSKEYS_VERSION = 1;
const ENROLL_POLL_INTERVAL_MS = 150;
const DEFAULT_ENROLL_TIMEOUT_MS = 90_000;

const VIRTUAL_AUTHENTICATOR_OPTIONS = Object.freeze({
  protocol: 'ctap2',
  transport: 'internal',
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
});

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isIpLiteral(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

function normalizeHost(input) {
  if (typeof input !== 'string') return null;
  let raw = input.trim();
  if (!raw || raw.includes('\0')) return null;

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    try {
      raw = new URL(raw).hostname;
    } catch {
      return null;
    }
  } else {
    raw = raw.split(/[/?#]/, 1)[0];
    if (/^\[[^\]]+\](:\d+)?$/.test(raw)) {
      raw = raw.replace(/^\[([^\]]+)\](:\d+)?$/, '$1');
    } else if (/^[^:]+:\d+$/.test(raw)) {
      raw = raw.replace(/:\d+$/, '');
    }
  }

  raw = raw.toLowerCase().replace(/\.+$/, '');
  if (!raw || raw.startsWith('.') || raw.includes('..') || /[\s@\0]/.test(raw)) {
    return null;
  }
  return raw;
}

function isHostMatchForRpId(credRpId, normHost) {
  const rp = normalizeHost(credRpId);
  if (!rp || !normHost) return false;
  if (rp === normHost) return true;
  if (isIpLiteral(normHost) || isIpLiteral(rp)) return false;
  if (!rp.includes('.') && rp !== 'localhost') return false;
  return normHost.endsWith(`.${rp}`);
}

function resolvePasskeysPath(passkeysPath) {
  if (typeof passkeysPath !== 'string' || !passkeysPath.trim() || passkeysPath.includes('\0')) {
    throw new TypeError('passkeysPath must be a valid non-empty file path string.');
  }
  return path.resolve(passkeysPath);
}

function assertRegularFileIfExists(filePath) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Unsafe passkeys store path "${filePath}": symlinks are forbidden.`);
  }
  if (!st.isFile()) {
    throw new Error(`Unsafe passkeys store path "${filePath}": expected a regular file.`);
  }
  return st;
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

function backupCorruptPasskeysFile(filePath, reason) {
  const backupPath = uniqueCorruptBackupPath(filePath);
  try {
    fs.renameSync(filePath, backupPath);
    try {
      fs.chmodSync(backupPath, 0o600);
    } catch { /* best-effort permissions on backup */ }
  } catch (renameErr) {
    try {
      fs.copyFileSync(filePath, backupPath);
      try {
        fs.chmodSync(backupPath, 0o600);
      } catch { /* best-effort permissions on backup */ }
    } catch {
      throw new Error(
        `Corrupt passkeys store at "${filePath}" (${reason}); failed to back up (${renameErr.message}). Refusing to overwrite.`,
      );
    }
    throw new Error(
      `Corrupt passkeys store at "${filePath}" (${reason}). Copied backup to "${backupPath}"; refusing to overwrite.`,
    );
  }
  throw new Error(
    `Corrupt passkeys store at "${filePath}" (${reason}). Backed up to "${backupPath}"; refusing to overwrite.`,
  );
}

function normalizeStoredCredential(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('passkey entry must be an object');
  }
  const rpId = normalizeHost(raw.rpId);
  if (!rpId) {
    throw new Error('passkey entry missing valid rpId');
  }
  if (typeof raw.credentialId !== 'string' || !raw.credentialId) {
    throw new Error('passkey entry missing credentialId');
  }
  if (typeof raw.privateKey !== 'string' || !raw.privateKey) {
    throw new Error('passkey entry missing privateKey');
  }
  const nowIso = new Date().toISOString();
  const signCount = Number.isInteger(raw.signCount) && raw.signCount >= 0 ? raw.signCount : 0;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : crypto.randomUUID(),
    rpId,
    credentialId: raw.credentialId,
    isResidentCredential: Boolean(raw.isResidentCredential),
    privateKey: raw.privateKey,
    userHandle: typeof raw.userHandle === 'string' && raw.userHandle.length > 0 ? raw.userHandle : null,
    userName: typeof raw.userName === 'string' && raw.userName.length > 0 ? raw.userName : null,
    userDisplayName: typeof raw.userDisplayName === 'string' && raw.userDisplayName.length > 0 ? raw.userDisplayName : null,
    signCount,
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : nowIso,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : nowIso,
    lastUsedAt: typeof raw.lastUsedAt === 'string' && raw.lastUsedAt ? raw.lastUsedAt : null,
  };
}

function writePasskeysAtomic(passkeysPath, data) {
  const resolved = resolvePasskeysPath(passkeysPath);
  const dir = path.dirname(resolved);
  ensureSecureDir(dir);
  assertRegularFileIfExists(resolved);

  const tmpPath = path.join(
    dir,
    `${path.basename(resolved)}.sb.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`,
  );
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    fs.chmodSync(tmpPath, 0o600);
    assertRegularFileIfExists(resolved);
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function recencyTimestamp(record) {
  const lastUsed = record.lastUsedAt ? Date.parse(record.lastUsedAt) : 0;
  const updated = record.updatedAt ? Date.parse(record.updatedAt) : 0;
  const created = record.createdAt ? Date.parse(record.createdAt) : 0;
  return Math.max(
    Number.isFinite(lastUsed) ? lastUsed : 0,
    Number.isFinite(updated) ? updated : 0,
    Number.isFinite(created) ? created : 0,
  );
}

function sortMatchedRecords(records, normHost) {
  return [...records].sort((a, b) => {
    const aExact = a.rpId === normHost ? 1 : 0;
    const bExact = b.rpId === normHost ? 1 : 0;
    if (aExact !== bExact) return bExact - aExact;
    if (a.rpId.length !== b.rpId.length) return b.rpId.length - a.rpId.length;
    const recencyDiff = recencyTimestamp(b) - recencyTimestamp(a);
    if (recencyDiff !== 0) return recencyDiff;
    return String(a.id).localeCompare(String(b.id));
  });
}

function toCdpCredential(record) {
  const cred = {
    credentialId: record.credentialId,
    isResidentCredential: Boolean(record.isResidentCredential),
    rpId: record.rpId,
    privateKey: record.privateKey,
    signCount: Number.isInteger(record.signCount) && record.signCount >= 0 ? record.signCount : 0,
  };
  if (typeof record.userHandle === 'string' && record.userHandle.length > 0) {
    cred.userHandle = record.userHandle;
  }
  if (typeof record.userName === 'string' && record.userName.length > 0) {
    cred.userName = record.userName;
  }
  if (typeof record.userDisplayName === 'string' && record.userDisplayName.length > 0) {
    cred.userDisplayName = record.userDisplayName;
  }
  return cred;
}

async function cleanupVirtualAuthenticator(cdp, authenticatorId, webAuthnEnabled) {
  if (!cdp) return;
  if (authenticatorId) {
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {});
  }
  if (webAuthnEnabled) {
    await cdp.send('WebAuthn.disable').catch(() => {});
  }
  await cdp.detach().catch(() => {});
}

/**
 * Load the persisted software passkeys store from disk.
 * Rejects symlinks, returns an empty v1 store when missing, and backs up corrupt JSON before throwing.
 */
export function loadPasskeys(passkeysPath = PASSKEYS_FILE) {
  const resolved = resolvePasskeysPath(passkeysPath);
  const st = assertRegularFileIfExists(resolved);
  if (!st) {
    return { version: PASSKEYS_VERSION, credentials: [] };
  }

  let rawText;
  try {
    rawText = fs.readFileSync(resolved, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read passkeys store at "${resolved}": ${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
    if (!isPlainObject(parsed)) {
      throw new Error('root value is not a JSON object');
    }
    if (parsed.version !== PASSKEYS_VERSION) {
      throw new Error(`unsupported store version ${String(parsed.version)}`);
    }
    if (!Array.isArray(parsed.credentials)) {
      throw new Error('credentials must be an array');
    }
    const credentials = parsed.credentials.map(normalizeStoredCredential);
    return { version: PASSKEYS_VERSION, credentials };
  } catch (err) {
    backupCorruptPasskeysFile(resolved, err.message);
  }
}

/**
 * Return a redacted passkey metadata record omitting `privateKey`.
 */
export function redactPasskey(record) {
  if (!isPlainObject(record)) {
    throw new TypeError('Passkey record must be a plain object.');
  }
  return {
    id: record.id ?? null,
    rpId: record.rpId ?? null,
    credentialId: record.credentialId ?? null,
    isResidentCredential: Boolean(record.isResidentCredential),
    userHandle: record.userHandle ?? null,
    userName: record.userName ?? null,
    userDisplayName: record.userDisplayName ?? null,
    signCount: Number.isInteger(record.signCount) && record.signCount >= 0 ? record.signCount : 0,
    createdAt: record.createdAt ?? null,
    updatedAt: record.updatedAt ?? null,
    lastUsedAt: record.lastUsedAt ?? null,
  };
}

/**
 * List persisted passkeys (always redacted), optionally filtered by exact or dot-boundary suffix `rpId`.
 */
export function listPasskeys({ rpId, passkeysPath = PASSKEYS_FILE } = {}) {
  const store = loadPasskeys(passkeysPath);
  if (rpId === undefined || rpId === null || (typeof rpId === 'string' && !rpId.trim())) {
    return store.credentials.map(redactPasskey);
  }
  if (typeof rpId !== 'string') {
    throw new TypeError('rpId must be a string.');
  }
  const normFilter = normalizeHost(rpId);
  if (!normFilter) return [];

  const filtered = store.credentials.filter((cred) => (
    cred.rpId === normFilter
    || isHostMatchForRpId(normFilter, cred.rpId)
    || isHostMatchForRpId(cred.rpId, normFilter)
  ));
  return sortMatchedRecords(filtered, normFilter).map(redactPasskey);
}

/**
 * Find stored passkeys valid for `hostname` per WebAuthn RP ID matching rules.
 * Sorted exact match first, then longest `rpId`, then most recently updated/used.
 */
export function findPasskeysForHost(hostname, { passkeysPath = PASSKEYS_FILE, includeSecret = false } = {}) {
  if (hostname === undefined || hostname === null) return [];
  if (typeof hostname !== 'string') {
    throw new TypeError('hostname must be a string.');
  }
  const normHost = normalizeHost(hostname);
  if (!normHost) return [];

  const store = loadPasskeys(passkeysPath);
  const matched = store.credentials.filter((cred) => isHostMatchForRpId(cred.rpId, normHost));
  const sorted = sortMatchedRecords(matched, normHost);
  if (includeSecret) {
    return sorted.map((record) => ({ ...record }));
  }
  return sorted.map(redactPasskey);
}

/**
 * Remove stored passkey entries matching `id`, `credentialId`, or normalized `rpId`.
 */
export function removePasskey(idOrRpId, { passkeysPath = PASSKEYS_FILE } = {}) {
  if (typeof idOrRpId !== 'string' || !idOrRpId.trim()) {
    throw new TypeError('idOrRpId must be a non-empty string.');
  }
  const target = idOrRpId.trim();
  const normTargetRp = normalizeHost(target);
  const store = loadPasskeys(passkeysPath);

  const kept = [];
  const removed = [];
  for (const cred of store.credentials) {
    const matches = cred.id === target
      || cred.credentialId === target
      || (normTargetRp !== null && cred.rpId === normTargetRp);
    if (matches) {
      removed.push(cred);
    } else {
      kept.push(cred);
    }
  }

  if (removed.length > 0) {
    writePasskeysAtomic(passkeysPath, {
      version: PASSKEYS_VERSION,
      credentials: kept,
    });
  }

  return {
    removedCount: removed.length,
    removed: removed.map(redactPasskey),
  };
}

/**
 * Attach an ephemeral CTAP2 virtual authenticator to `page`, wait for a new credential
 * to be created via `navigator.credentials.create()`, persist it atomically (`0600`), and detach.
 */
export async function enrollSoftwarePasskey(
  page,
  { rpId, timeoutMs = DEFAULT_ENROLL_TIMEOUT_MS, passkeysPath = PASSKEYS_FILE } = {},
) {
  if (!page || typeof page.context !== 'function' || typeof page.url !== 'function') {
    throw new TypeError('page must be a valid Playwright/Patchright Page.');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('timeoutMs must be a positive finite number.');
  }

  let targetRpId = rpId !== undefined && rpId !== null ? normalizeHost(rpId) : null;
  if (rpId !== undefined && rpId !== null && !targetRpId) {
    throw new TypeError(`Invalid rpId "${String(rpId)}".`);
  }
  if (!targetRpId) {
    const currentUrl = page.url();
    try {
      targetRpId = normalizeHost(new URL(currentUrl).hostname);
    } catch {
      targetRpId = null;
    }
    if (!targetRpId) {
      throw new Error(
        `Cannot determine rpId from page URL "${currentUrl}"; navigate to an HTTP(S) origin or pass opts.rpId.`,
      );
    }
  }

  // Validate/fail fast on corrupt store or symlink path before launching virtual authenticator.
  const preExistingMatches = findPasskeysForHost(targetRpId, { passkeysPath, includeSecret: true });
  const preloadedIds = new Set(preExistingMatches.map((c) => c.credentialId));

  let cdp = null;
  let webAuthnEnabled = false;
  let authenticatorId = null;
  let onCredentialAdded = null;
  let onPageClose = null;
  let pollTimer = null;
  let timeoutTimer = null;

  try {
    cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable', { enableUI: false });
    webAuthnEnabled = true;

    const addedAuth = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: VIRTUAL_AUTHENTICATOR_OPTIONS,
    });
    authenticatorId = addedAuth.authenticatorId;

    if (preExistingMatches.length > 0) {
      await Promise.all(
        preExistingMatches.map((cred) =>
          cdp.send('WebAuthn.addCredential', {
            authenticatorId,
            credential: toCdpCredential(cred),
          }),
        ),
      );
    }

    const captured = await new Promise((resolve, reject) => {
      let settled = false;

      const finish = (fn, arg) => {
        if (settled) return;
        settled = true;
        if (pollTimer) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        fn(arg);
      };

      onCredentialAdded = (ev) => {
        if (settled) return;
        if (ev?.authenticatorId !== authenticatorId) return;
        const cred = ev?.credential;
        if (!cred?.credentialId || preloadedIds.has(cred.credentialId)) return;
        finish(resolve, cred);
      };
      cdp.on('WebAuthn.credentialAdded', onCredentialAdded);

      if (typeof page.once === 'function') {
        onPageClose = () => {
          finish(reject, new Error(`Page closed before passkey enrollment completed (rpId="${targetRpId}").`));
        };
        page.once('close', onPageClose);
      }

      const pollOnce = async () => {
        if (settled) return;
        try {
          if (typeof page.isClosed === 'function' && page.isClosed()) {
            finish(reject, new Error(`Page closed before passkey enrollment completed (rpId="${targetRpId}").`));
            return;
          }
          const res = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
          if (settled) return;
          const fresh = Array.isArray(res?.credentials)
            ? res.credentials.find((c) => c?.credentialId && !preloadedIds.has(c.credentialId))
            : null;
          if (fresh) {
            finish(resolve, fresh);
            return;
          }
        } catch (err) {
          if (typeof page.isClosed === 'function' && page.isClosed()) {
            finish(reject, new Error(`Page closed during passkey enrollment (rpId="${targetRpId}"): ${err.message}`));
            return;
          }
        }
        if (!settled) {
          pollTimer = setTimeout(pollOnce, ENROLL_POLL_INTERVAL_MS);
        }
      };

      timeoutTimer = setTimeout(() => {
        finish(
          reject,
          new Error(`Timed out waiting ${timeoutMs}ms for software passkey enrollment (rpId="${targetRpId}").`),
        );
      }, timeoutMs);

      pollTimer = setTimeout(pollOnce, ENROLL_POLL_INTERVAL_MS);
    });

    const store = loadPasskeys(passkeysPath);
    const nowIso = new Date().toISOString();
    const storedRpId = normalizeHost(captured.rpId) || targetRpId;

    const existingIdx = store.credentials.findIndex(
      (c) => c.credentialId === captured.credentialId && c.rpId === storedRpId,
    );
    const existing = existingIdx >= 0 ? store.credentials[existingIdx] : null;

    const saved = normalizeStoredCredential({
      id: existing?.id || crypto.randomUUID(),
      rpId: storedRpId,
      credentialId: captured.credentialId,
      isResidentCredential: Boolean(captured.isResidentCredential),
      privateKey: captured.privateKey,
      userHandle: typeof captured.userHandle === 'string' && captured.userHandle.length > 0 ? captured.userHandle : null,
      userName: typeof captured.userName === 'string' && captured.userName.length > 0 ? captured.userName : null,
      userDisplayName: typeof captured.userDisplayName === 'string' && captured.userDisplayName.length > 0
        ? captured.userDisplayName
        : null,
      signCount: Number.isInteger(captured.signCount) && captured.signCount >= 0 ? captured.signCount : 0,
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
      lastUsedAt: existing?.lastUsedAt ?? null,
    });

    if (existingIdx >= 0) {
      store.credentials[existingIdx] = saved;
    } else {
      store.credentials.push(saved);
    }

    writePasskeysAtomic(passkeysPath, store);
    return redactPasskey(saved);
  } finally {
    if (pollTimer) clearTimeout(pollTimer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (cdp && onCredentialAdded && typeof cdp.off === 'function') {
      try { cdp.off('WebAuthn.credentialAdded', onCredentialAdded); } catch { /* ignore */ }
    }
    if (page && onPageClose && typeof page.off === 'function') {
      try { page.off('close', onPageClose); } catch { /* ignore */ }
    }
    await cleanupVirtualAuthenticator(cdp, authenticatorId, webAuthnEnabled);
  }
}

/**
 * Run `fn` with an ephemeral virtual authenticator pre-loaded with all stored credentials
 * matching `hostnameOrRpId`, updating persisted `signCount` and `lastUsedAt` when asserted.
 */
export async function withSoftwarePasskey(
  page,
  hostnameOrRpId,
  fn,
  { passkeysPath = PASSKEYS_FILE } = {},
) {
  if (!page || typeof page.context !== 'function') {
    throw new TypeError('page must be a valid Playwright/Patchright Page.');
  }
  if (typeof fn !== 'function') {
    throw new TypeError('fn must be a function.');
  }

  const matched = findPasskeysForHost(hostnameOrRpId, { passkeysPath, includeSecret: true });
  if (matched.length === 0) {
    return {
      matched: false,
      used: false,
      credentialId: null,
      rpId: null,
      signCount: null,
      result: null,
    };
  }

  const initialSignCount = new Map();
  for (const cred of matched) {
    initialSignCount.set(cred.credentialId, cred.signCount);
  }

  let cdp = null;
  let webAuthnEnabled = false;
  let authenticatorId = null;
  let onCredentialAsserted = null;

  const assertedByCredId = new Map();
  let lastAssertedCredId = null;

  const persistAssertionUpdates = async () => {
    let finalCreds = null;
    if (cdp && authenticatorId) {
      try {
        const res = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
        if (Array.isArray(res?.credentials)) {
          finalCreds = res.credentials;
        }
      } catch {
        finalCreds = null;
      }
    }

    const finalByCredId = new Map();
    if (finalCreds) {
      for (const c of finalCreds) {
        if (c?.credentialId) finalByCredId.set(c.credentialId, c);
      }
    }

    const updatesByCredId = new Map();
    for (const cred of matched) {
      const prevCount = initialSignCount.get(cred.credentialId) ?? 0;
      const finalCred = finalByCredId.get(cred.credentialId);
      const assertedInfo = assertedByCredId.get(cred.credentialId);

      const finalCdpCount = Number.isInteger(finalCred?.signCount) && finalCred.signCount >= 0
        ? finalCred.signCount
        : (Number.isInteger(assertedInfo?.signCount) && assertedInfo.signCount >= 0
            ? assertedInfo.signCount
            : null);

      const counterIncreased = finalCdpCount !== null && finalCdpCount > prevCount;
      const assertedEventSeen = Boolean(assertedInfo);

      if (counterIncreased || assertedEventSeen) {
        const nextSignCount = counterIncreased
          ? finalCdpCount
          : prevCount + Math.max(1, assertedInfo?.eventCount || 1);
        updatesByCredId.set(cred.credentialId, {
          credentialId: cred.credentialId,
          rpId: cred.rpId,
          signCount: nextSignCount,
        });
      }
    }

    if (updatesByCredId.size === 0) {
      return { used: false, primary: null };
    }

    const nowIso = new Date().toISOString();
    const store = loadPasskeys(passkeysPath);
    let mutated = false;
    for (const stored of store.credentials) {
      const upd = updatesByCredId.get(stored.credentialId);
      if (upd && stored.rpId === upd.rpId) {
        stored.signCount = Math.max(stored.signCount, upd.signCount);
        stored.lastUsedAt = nowIso;
        stored.updatedAt = nowIso;
        mutated = true;
      }
    }
    if (mutated) {
      writePasskeysAtomic(passkeysPath, store);
    }

    const primary = (lastAssertedCredId && updatesByCredId.get(lastAssertedCredId))
      || updatesByCredId.values().next().value;
    return { used: true, primary };
  };

  try {
    cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable', { enableUI: false });
    webAuthnEnabled = true;

    const addedAuth = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: VIRTUAL_AUTHENTICATOR_OPTIONS,
    });
    authenticatorId = addedAuth.authenticatorId;

    onCredentialAsserted = (ev) => {
      if (ev?.authenticatorId !== authenticatorId) return;
      const credId = ev?.credential?.credentialId;
      if (!credId || !initialSignCount.has(credId)) return;
      const prev = assertedByCredId.get(credId);
      assertedByCredId.set(credId, {
        eventCount: (prev?.eventCount || 0) + 1,
        signCount: ev.credential.signCount,
      });
      lastAssertedCredId = credId;
    };
    cdp.on('WebAuthn.credentialAsserted', onCredentialAsserted);

    await Promise.all(
      matched.map((cred) =>
        cdp.send('WebAuthn.addCredential', {
          authenticatorId,
          credential: toCdpCredential(cred),
        }),
      ),
    );

    const redactedCredentials = matched.map(redactPasskey);
    let fnError = null;
    let result = null;
    try {
      result = await fn({ cdp, authenticatorId, credentials: redactedCredentials });
    } catch (err) {
      fnError = err;
    }

    if (fnError) {
      await persistAssertionUpdates().catch(() => {});
      throw fnError;
    }
    const { used, primary } = await persistAssertionUpdates();

    return {
      matched: true,
      used,
      credentialId: primary ? primary.credentialId : null,
      rpId: primary ? primary.rpId : null,
      signCount: primary ? primary.signCount : null,
      result,
    };
  } finally {
    if (cdp && onCredentialAsserted && typeof cdp.off === 'function') {
      try { cdp.off('WebAuthn.credentialAsserted', onCredentialAsserted); } catch { /* ignore */ }
    }
    await cleanupVirtualAuthenticator(cdp, authenticatorId, webAuthnEnabled);
  }
}
