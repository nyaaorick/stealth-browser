// src/vault.mjs — Local credential vault (passwords + RFC 6238 TOTP) with strict redaction & 0600 atomic storage.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STATE_ROOT, ensureSecureDir } from './runtime.mjs';

export const VAULT_FILE = path.join(STATE_ROOT, 'vault.json');

const VAULT_VERSION = 1;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_ALGORITHMS = new Map([
  ['SHA1', 'sha1'],
  ['SHA256', 'sha256'],
  ['SHA512', 'sha512'],
]);

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WHITESPACE_RE = /\s/;
const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const CSV_HEADER_ALIASES = {
  title: new Set(['title', 'name', 'account', 'service']),
  url: new Set(['url', 'login_uri', 'website', 'urls', 'uri', 'origin']),
  domain: new Set(['domain', 'host', 'hostname']),
  username: new Set(['username', 'login_username', 'user', 'email', 'login']),
  password: new Set(['password', 'login_password', 'pass']),
  notes: new Set(['notes', 'note', 'extra', 'comments']),
  totpSecret: new Set(['otpauth', 'totp', 'login_totp', 'otp', 'twofa', 'totp_secret', 'one_time_password']),
};

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function resolveVaultPath(vaultPath = VAULT_FILE) {
  const target = vaultPath ?? VAULT_FILE;
  if (typeof target !== 'string' || !target.trim()) {
    throw new Error('Invalid vault path: expected a non-empty string.');
  }
  if (target.includes('\0')) {
    throw new Error('Invalid vault path: NUL bytes are not allowed.');
  }
  return path.resolve(target.trim());
}

function assertNotSymlinkFile(filePath, label = 'vault file') {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Unsafe ${label} "${filePath}": symlinks are forbidden.`);
  }
  if (!st.isFile()) {
    throw new Error(`Unsafe ${label} "${filePath}": expected a regular file.`);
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

function backupCorruptFile(filePath, parseErr) {
  const backupPath = uniqueCorruptBackupPath(filePath);
  try {
    fs.renameSync(filePath, backupPath);
  } catch (renameErr) {
    try {
      fs.copyFileSync(filePath, backupPath);
      fs.chmodSync(backupPath, 0o600);
    } catch {
      throw new Error(
        `Corrupt vault at "${filePath}" (${parseErr.message}); failed to back up (${renameErr.message}). Refusing to overwrite.`,
      );
    }
    throw new Error(
      `Corrupt vault at "${filePath}" (${parseErr.message}). Copied backup to "${backupPath}"; refusing to overwrite.`,
    );
  }
  try {
    fs.chmodSync(backupPath, 0o600);
  } catch { /* best effort on non-POSIX */ }
  throw new Error(
    `Corrupt vault at "${filePath}" (${parseErr.message}). Backed up to "${backupPath}"; refusing to overwrite.`,
  );
}

function writeVaultAtomic(resolvedVaultPath, vaultData) {
  assertNotSymlinkFile(resolvedVaultPath, 'vault file');
  const dir = path.dirname(resolvedVaultPath);
  ensureSecureDir(dir);
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `${path.basename(resolvedVaultPath)}.tmp.${process.pid}.${rand}`);
  const payload = `${JSON.stringify(vaultData, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, resolvedVaultPath);
    fs.chmodSync(resolvedVaultPath, 0o600);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup */ }
    throw err;
  }
}

function extractRawHostToken(trimmed) {
  let rest = trimmed;
  const schemeMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      throw new Error(`Unsupported URL scheme "${scheme}": expected http or https.`);
    }
    rest = rest.slice(schemeMatch[0].length);
  } else if (rest.startsWith('//')) {
    rest = rest.slice(2);
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rest)) {
    const colonIdx = rest.indexOf(':');
    const afterColon = rest.slice(colonIdx + 1);
    if (!/^\d{1,5}(?:[/?#]|$)/.test(afterColon)) {
      throw new Error('Invalid domain or unsupported URI scheme.');
    }
  }

  const authorityEnd = rest.search(/[/\\?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  if (!authority || authority.includes('\\')) {
    throw new Error('Domain cannot be empty or contain backslashes.');
  }
  if (!schemeMatch && !trimmed.startsWith('//') && authority.includes('@')) {
    throw new Error('Invalid domain: unexpected "@" (expected hostname, not email).');
  }
  const atIdx = authority.lastIndexOf('@');
  const hostPort = atIdx === -1 ? authority : authority.slice(atIdx + 1);
  if (!hostPort) {
    throw new Error('Domain cannot be empty.');
  }
  if (hostPort.startsWith('[')) {
    const closeIdx = hostPort.indexOf(']');
    if (closeIdx === -1) throw new Error('Invalid IPv6 host.');
    return hostPort.slice(0, closeIdx + 1);
  }
  const colonIdx = hostPort.indexOf(':');
  return colonIdx === -1 ? hostPort : hostPort.slice(0, colonIdx);
}

/**
 * Normalize a domain, host:port, or HTTP(S) URL to a validated lowercase hostname.
 */
export function normalizeDomain(input) {
  if (typeof input !== 'string') {
    throw new Error('Domain must be a non-empty string.');
  }
  if (CONTROL_CHAR_RE.test(input)) {
    throw new Error('Domain must not contain control characters.');
  }
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Domain must not be empty.');
  }
  if (WHITESPACE_RE.test(trimmed)) {
    throw new Error('Domain must not contain whitespace.');
  }

  const rawHost = extractRawHostToken(trimmed);
  let urlToParse;
  if (/^https?:\/\//i.test(trimmed)) {
    urlToParse = trimmed;
  } else if (trimmed.startsWith('//')) {
    urlToParse = `https:${trimmed}`;
  } else {
    urlToParse = `https://${trimmed}`;
  }

  let parsed;
  try {
    parsed = new URL(urlToParse);
  } catch {
    throw new Error(`Invalid domain "${trimmed}".`);
  }

  let host = parsed.hostname.toLowerCase();
  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  if (!host) {
    throw new Error(`Invalid domain "${trimmed}".`);
  }

  if (host.startsWith('[') && host.endsWith(']')) {
    return host;
  }

  if (IPV4_RE.test(host)) {
    const strippedRaw = rawHost.endsWith('.') ? rawHost.slice(0, -1) : rawHost;
    if (!IPV4_RE.test(strippedRaw)) {
      throw new Error(`Invalid IPv4 host "${trimmed}".`);
    }
    return host;
  }

  if (host.length > 253) {
    throw new Error(`Invalid domain "${host}": exceeds 253 characters.`);
  }
  const labels = host.split('.');
  if (labels.some((label) => !HOST_LABEL_RE.test(label))) {
    throw new Error(`Invalid domain hostname "${host}".`);
  }
  if (labels.length === 1 && /^\d+$/.test(labels[0])) {
    throw new Error(`Invalid domain hostname "${host}".`);
  }
  return host;
}

/**
 * Extract normalized hostname from an HTTP(S) URL, or null for non-web/invalid URLs (e.g. about:blank, data:).
 */
export function extractDomainFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl)) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || WHITESPACE_RE.test(trimmed)) {
    return null;
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return null;
  }
  try {
    return normalizeDomain(trimmed);
  } catch {
    return null;
  }
}

function tryExtractUrlOrHostDomain(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const fromUrl = extractDomainFromUrl(rawUrl);
  if (fromUrl) return fromUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(rawUrl) || WHITESPACE_RE.test(trimmed)) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return null;
  try {
    return normalizeDomain(trimmed);
  } catch {
    return null;
  }
}

function decodeBase32(normalizedBase32) {
  if (!normalizedBase32 || !/^[A-Z2-7]+={0,6}$/.test(normalizedBase32)) {
    throw new Error('Invalid TOTP Base32 secret format.');
  }
  const withoutPad = normalizedBase32.replace(/=+$/, '');
  const padLen = normalizedBase32.length - withoutPad.length;
  const rem = withoutPad.length % 8;
  if (!withoutPad || rem === 1 || rem === 3 || rem === 6) {
    throw new Error('Invalid TOTP Base32 secret length.');
  }
  if (padLen > 0) {
    const expectedPad = rem === 0 ? 0 : 8 - rem;
    if (padLen !== expectedPad) {
      throw new Error('Invalid TOTP Base32 secret padding.');
    }
  }

  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let i = 0; i < withoutPad.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(withoutPad[i]);
    if (idx === -1) {
      throw new Error('Invalid TOTP Base32 character.');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  if (bytes.length === 0) {
    throw new Error('Invalid TOTP Base32 secret: decoded key is empty.');
  }
  return Buffer.from(bytes);
}

/**
 * Parse a Base32 TOTP secret or otpauth://totp/ URI into normalized parameters.
 */
export function parseTotpSecret(raw) {
  if (typeof raw !== 'string') {
    throw new Error('TOTP secret must be a non-empty string.');
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error('TOTP secret must not contain control characters.');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('TOTP secret must not be empty.');
  }

  let rawSecret = trimmed;
  let algorithm = 'SHA1';
  let digits = 6;
  let period = 30;

  if (/^otpauth:\/\//i.test(trimmed)) {
    let parsedUrl;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new Error('Invalid otpauth:// TOTP URI.');
    }
    if (parsedUrl.hostname.toLowerCase() !== 'totp') {
      throw new Error(`Unsupported otpauth type "${parsedUrl.hostname}": expected otpauth://totp/.`);
    }

    const params = new Map();
    for (const [k, v] of parsedUrl.searchParams.entries()) {
      const lowerKey = k.toLowerCase();
      if (!params.has(lowerKey)) {
        params.set(lowerKey, v);
      }
    }

    const secretParam = params.get('secret');
    if (!secretParam || !secretParam.trim()) {
      throw new Error('Invalid otpauth:// TOTP URI: missing secret parameter.');
    }
    rawSecret = secretParam;

    if (params.has('algorithm')) {
      const rawAlg = params.get('algorithm').trim().toUpperCase();
      if (!TOTP_ALGORITHMS.has(rawAlg)) {
        throw new Error(`Unsupported TOTP algorithm "${rawAlg}": expected SHA1, SHA256, or SHA512.`);
      }
      algorithm = rawAlg;
    }

    if (params.has('digits')) {
      const rawDigits = params.get('digits').trim();
      if (!/^\d+$/.test(rawDigits)) {
        throw new Error('Invalid TOTP digits parameter: expected 6 or 8.');
      }
      digits = Number.parseInt(rawDigits, 10);
      if (digits !== 6 && digits !== 8) {
        throw new Error(`Unsupported TOTP digits "${digits}": expected 6 or 8.`);
      }
    }

    if (params.has('period')) {
      const rawPeriod = params.get('period').trim();
      if (!/^\d+$/.test(rawPeriod)) {
        throw new Error('Invalid TOTP period parameter: expected a positive integer.');
      }
      period = Number.parseInt(rawPeriod, 10);
      if (!Number.isSafeInteger(period) || period <= 0) {
        throw new Error('Invalid TOTP period parameter: must be greater than 0.');
      }
    }
  }

  const normalizedSecret = rawSecret.replace(/[\s-]+/g, '').toUpperCase();
  decodeBase32(normalizedSecret);

  return {
    secret: normalizedSecret,
    algorithm,
    digits,
    period,
  };
}

function canonicalizeTotpSecret(raw) {
  const parsed = parseTotpSecret(raw);
  if (parsed.algorithm === 'SHA1' && parsed.digits === 6 && parsed.period === 30) {
    return parsed.secret;
  }
  const params = new URLSearchParams({
    secret: parsed.secret,
    algorithm: parsed.algorithm,
    digits: String(parsed.digits),
    period: String(parsed.period),
  });
  return `otpauth://totp/vault?${params.toString()}`;
}

/**
 * Generate an RFC 6238 TOTP code from a Base32 secret or otpauth://totp/ URI.
 */
export function generateTotp(secretOrUri, { timestampMs = Date.now() } = {}) {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs < 0) {
    throw new Error('Invalid timestampMs for TOTP generation.');
  }
  const { secret, algorithm, digits, period } = parseTotpSecret(secretOrUri);
  const key = decodeBase32(secret);
  const hmacAlg = TOTP_ALGORITHMS.get(algorithm);

  const epochSec = Math.floor(timestampMs / 1000);
  const counter = Math.floor(epochSec / period);
  const remainingSec = period - (epochSec % period);

  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));

  const digest = crypto.createHmac(hmacAlg, key).update(counterBuf).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binCode = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);

  const code = String(binCode % (10 ** digits)).padStart(digits, '0');
  return { code, remainingSec, period, digits, algorithm };
}

function parseRfc4180Csv(rawText) {
  let text = rawText;
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  if (!text.trim()) {
    return [];
  }

  const STATE_FIELD_START = 0;
  const STATE_UNQUOTED = 1;
  const STATE_QUOTED = 2;
  const STATE_QUOTE_IN_QUOTED = 3;

  const rows = [];
  let row = [];
  let field = '';
  let state = STATE_FIELD_START;

  const pushRow = () => {
    if (row.length === 1 && row[0] === '') {
      row = [];
      return;
    }
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (state === STATE_FIELD_START) {
      if (ch === '"') {
        state = STATE_QUOTED;
      } else if (ch === ',') {
        row.push('');
      } else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        if (row.length > 0) {
          row.push('');
          pushRow();
        }
      } else {
        field += ch;
        state = STATE_UNQUOTED;
      }
      continue;
    }

    if (state === STATE_UNQUOTED) {
      if (ch === ',') {
        row.push(field);
        field = '';
        state = STATE_FIELD_START;
      } else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(field);
        field = '';
        pushRow();
        state = STATE_FIELD_START;
      } else {
        field += ch;
      }
      continue;
    }

    if (state === STATE_QUOTED) {
      if (ch === '"') {
        state = STATE_QUOTE_IN_QUOTED;
      } else {
        field += ch;
      }
      continue;
    }

    // STATE_QUOTE_IN_QUOTED
    if (ch === '"') {
      field += '"';
      state = STATE_QUOTED;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      state = STATE_FIELD_START;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      pushRow();
      state = STATE_FIELD_START;
    } else {
      throw new Error('Invalid CSV: unexpected character after closing quote.');
    }
  }

  if (state === STATE_QUOTED) {
    throw new Error('Invalid CSV: unterminated quoted field.');
  }
  if (state === STATE_UNQUOTED || state === STATE_QUOTE_IN_QUOTED || row.length > 0) {
    row.push(field);
    pushRow();
  }

  return rows;
}

function resolveCsvColumnMap(headerRow) {
  const columnMap = {
    title: [],
    url: [],
    domain: [],
    username: [],
    password: [],
    notes: [],
    totpSecret: [],
  };

  for (let i = 0; i < headerRow.length; i++) {
    const norm = headerRow[i].trim().toLowerCase().replace(/[\s-]+/g, '_');
    for (const [key, aliases] of Object.entries(CSV_HEADER_ALIASES)) {
      if (aliases.has(norm)) {
        columnMap[key].push(i);
      }
    }
  }

  const recognizedCount = columnMap.url.length
    + columnMap.domain.length
    + columnMap.username.length
    + columnMap.password.length;
  if (recognizedCount === 0) {
    throw new Error('Unrecognized password CSV header columns.');
  }
  return columnMap;
}

function readCsvColumn(row, indices, { trim = true } = {}) {
  for (const idx of indices) {
    if (idx >= row.length) continue;
    const raw = row[idx];
    if (typeof raw !== 'string') continue;
    const val = trim ? raw.trim() : raw;
    if (val) return val;
  }
  return '';
}

/**
 * Parse Apple Passwords, Chrome, 1Password, or Bitwarden CSV exports (RFC 4180).
 */
export function parsePasswordsCsv(csvText) {
  if (typeof csvText !== 'string') {
    throw new Error('CSV input must be a string.');
  }
  const rows = parseRfc4180Csv(csvText);
  if (rows.length === 0) {
    return [];
  }

  const colMap = resolveCsvColumnMap(rows[0]);
  const records = [];

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (row.every((cell) => !cell || !cell.trim())) {
      continue;
    }

    const title = readCsvColumn(row, colMap.title);
    const url = readCsvColumn(row, colMap.url);
    const explicitDomain = readCsvColumn(row, colMap.domain);
    const username = readCsvColumn(row, colMap.username);
    const password = readCsvColumn(row, colMap.password, { trim: false });
    const notes = readCsvColumn(row, colMap.notes, { trim: false });
    const rawTotp = readCsvColumn(row, colMap.totpSecret);

    const domain = (explicitDomain && tryExtractUrlOrHostDomain(explicitDomain))
      || tryExtractUrlOrHostDomain(url)
      || null;

    let totpSecret = null;
    if (rawTotp) {
      try {
        totpSecret = canonicalizeTotpSecret(rawTotp);
      } catch {
        totpSecret = null;
      }
    }

    records.push({
      title,
      url,
      domain,
      username,
      password,
      totpSecret,
      notes,
    });
  }

  return records;
}

/**
 * Load vault JSON from disk, backing up corrupt files to .corrupt.<ts>.bak and throwing on invalid JSON.
 */
export function loadVault(vaultPath = VAULT_FILE) {
  const resolved = resolveVaultPath(vaultPath);
  const st = assertNotSymlinkFile(resolved, 'vault file');
  if (!st) {
    return { version: VAULT_VERSION, entries: [] };
  }

  const rawText = fs.readFileSync(resolved, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(rawText);
    if (
      !isPlainObject(parsed)
      || parsed.version !== VAULT_VERSION
      || !Array.isArray(parsed.entries)
      || !parsed.entries.every((e) => isPlainObject(e))
    ) {
      throw new Error('vault root must be { version: 1, entries: [...] }');
    }
  } catch (err) {
    backupCorruptFile(resolved, err);
  }

  return {
    version: VAULT_VERSION,
    entries: parsed.entries.map((e) => ({ ...e })),
  };
}

/**
 * Return a safe redacted representation of a vault entry (never exposes password or totpSecret).
 */
export function redactVaultEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return {
    id: entry.id ?? null,
    domain: entry.domain ?? null,
    url: entry.url ?? '',
    title: entry.title ?? '',
    username: entry.username ?? '',
    hasPassword: Boolean(entry.password),
    hasTotp: Boolean(entry.totpSecret),
    notes: entry.notes ?? '',
    createdAt: entry.createdAt ?? null,
    updatedAt: entry.updatedAt ?? null,
  };
}

function buildUpsertedEntry(vault, input, nowIso) {
  const {
    domain,
    url,
    title,
    username,
    password,
    totpSecret,
    notes,
  } = input || {};

  let normalizedDomain = null;
  if (typeof domain === 'string' && domain.trim()) {
    normalizedDomain = normalizeDomain(domain);
  } else if (typeof url === 'string' && url.trim()) {
    normalizedDomain = tryExtractUrlOrHostDomain(url);
  }
  if (!normalizedDomain) {
    throw new Error('Vault entry requires a valid domain or HTTP(S) URL.');
  }

  if (typeof username === 'string' && username.includes('\0')) {
    throw new Error('Vault username must not contain NUL bytes.');
  }
  if (typeof password === 'string' && password.includes('\0')) {
    throw new Error('Vault password must not contain NUL bytes.');
  }

  const cleanUsername = typeof username === 'string' ? username.trim() : '';
  const cleanUrl = typeof url === 'string' ? url.trim() : '';
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  const cleanPassword = typeof password === 'string' ? password : '';
  const cleanNotes = typeof notes === 'string' ? notes : '';

  let cleanTotp = null;
  if (totpSecret !== undefined && totpSecret !== null) {
    if (typeof totpSecret !== 'string') {
      throw new Error('TOTP secret must be a string.');
    }
    if (totpSecret.trim()) {
      cleanTotp = canonicalizeTotpSecret(totpSecret);
    }
  }

  const existingIdx = vault.entries.findIndex(
    (e) => e.domain === normalizedDomain && (e.username || '') === cleanUsername,
  );

  if (existingIdx !== -1) {
    const existing = vault.entries[existingIdx];
    const updated = {
      id: existing.id || crypto.randomUUID(),
      domain: normalizedDomain,
      url: cleanUrl || existing.url || '',
      title: cleanTitle || existing.title || '',
      username: cleanUsername,
      password: cleanPassword || existing.password || '',
      totpSecret: cleanTotp || existing.totpSecret || null,
      notes: cleanNotes || existing.notes || '',
      createdAt: existing.createdAt || nowIso,
      updatedAt: nowIso,
    };
    vault.entries[existingIdx] = updated;
    return { status: 'updated', entry: updated };
  }

  const created = {
    id: crypto.randomUUID(),
    domain: normalizedDomain,
    url: cleanUrl,
    title: cleanTitle,
    username: cleanUsername,
    password: cleanPassword,
    totpSecret: cleanTotp,
    notes: cleanNotes,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  vault.entries.push(created);
  return { status: 'imported', entry: created };
}

/**
 * Add or upsert a vault entry by (domain, username) and persist atomically with 0600 permissions.
 */
export function addVaultEntry(
  { domain, url, title, username, password, totpSecret, notes } = {},
  { vaultPath = VAULT_FILE } = {},
) {
  const resolvedVaultPath = resolveVaultPath(vaultPath);
  const vault = loadVault(resolvedVaultPath);
  const nowIso = new Date().toISOString();

  const { entry } = buildUpsertedEntry(
    vault,
    { domain, url, title, username, password, totpSecret, notes },
    nowIso,
  );
  writeVaultAtomic(resolvedVaultPath, vault);
  return redactVaultEntry(entry);
}

/**
 * Import credentials from a password manager CSV export into the vault atomically.
 */
export function importVaultCsv(csvPath, { vaultPath = VAULT_FILE } = {}) {
  if (typeof csvPath !== 'string' || !csvPath.trim() || csvPath.includes('\0')) {
    throw new Error('Invalid CSV file path.');
  }
  const resolvedCsvPath = path.resolve(csvPath.trim());
  if (!fs.statSync(resolvedCsvPath).isFile()) {
    throw new Error(`CSV path "${resolvedCsvPath}" is not a regular file.`);
  }
  const csvText = fs.readFileSync(resolvedCsvPath, 'utf8');
  const parsedRows = parsePasswordsCsv(csvText);

  const resolvedVaultPath = resolveVaultPath(vaultPath);
  const vault = loadVault(resolvedVaultPath);
  const nowIso = new Date().toISOString();

  let imported = 0;
  let updated = 0;
  let skipped = 0;

  for (const row of parsedRows) {
    const hasCredential = Boolean(row.password) || Boolean(row.totpSecret);
    if (!row.domain || !hasCredential) {
      skipped++;
      continue;
    }
    const result = buildUpsertedEntry(vault, row, nowIso);
    if (result.status === 'imported') imported++;
    else updated++;
  }

  writeVaultAtomic(resolvedVaultPath, vault);

  return {
    imported,
    updated,
    skipped,
    total: vault.entries.length,
    entries: vault.entries.map(redactVaultEntry),
  };
}

function isIpHost(host) {
  return IPV4_RE.test(host) || (host.startsWith('[') && host.endsWith(']'));
}

function domainsOverlap(entryDomain, filterDomain) {
  if (!entryDomain || !filterDomain) return false;
  if (entryDomain === filterDomain) return true;
  if (isIpHost(entryDomain) || isIpHost(filterDomain)) return false;
  if (filterDomain.includes('.') && entryDomain.endsWith(`.${filterDomain}`)) return true;
  if (entryDomain.includes('.') && filterDomain.endsWith(`.${entryDomain}`)) return true;
  return false;
}

/**
 * List redacted vault entries, optionally filtered by normalized domain or subdomain/parent.
 */
export function listVaultEntries({ domain, vaultPath = VAULT_FILE } = {}) {
  const vault = loadVault(vaultPath);
  if (domain === undefined || domain === null || (typeof domain === 'string' && !domain.trim())) {
    return vault.entries.map(redactVaultEntry);
  }
  const target = extractDomainFromUrl(domain) || normalizeDomain(domain);
  return vault.entries
    .filter((entry) => domainsOverlap(entry.domain, target))
    .map(redactVaultEntry);
}

function resolveTargetHost(urlOrDomain) {
  if (typeof urlOrDomain !== 'string' || CONTROL_CHAR_RE.test(urlOrDomain)) {
    return null;
  }
  const trimmed = urlOrDomain.trim();
  if (!trimmed || WHITESPACE_RE.test(trimmed)) {
    return null;
  }
  const fromUrl = extractDomainFromUrl(trimmed);
  if (fromUrl) return fromUrl;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^[a-zA-Z0-9.-]+:\d{1,5}(?:[/?#]|$)/.test(trimmed)) {
    return null;
  }
  try {
    return normalizeDomain(trimmed);
  } catch {
    return null;
  }
}

function classifyDomainMatchTier(entryDomain, host) {
  if (!entryDomain || !host) return 0;
  if (entryDomain === host) return 4;

  if (isIpHost(entryDomain) || isIpHost(host)) return 0;

  const wwwStrippedHost = host.startsWith('www.') ? host.slice(4) : null;
  if (wwwStrippedHost && wwwStrippedHost.includes('.') && entryDomain === wwwStrippedHost) {
    return 3;
  }
  if (host.includes('.') && entryDomain === `www.${host}`) {
    return 3;
  }

  if (entryDomain.includes('.') && host.endsWith(`.${entryDomain}`)) {
    return 2;
  }
  if (host.includes('.') && entryDomain.endsWith(`.${host}`)) {
    return 1;
  }
  return 0;
}

/**
 * Resolve the best vault entry for a URL or domain using strict dot-boundary matching.
 * Returns { entry (unredacted for internal autofill), matchesCount, alternatives (redacted) }.
 */
export function getVaultEntryForLogin(urlOrDomain, { username, vaultPath = VAULT_FILE } = {}) {
  const host = resolveTargetHost(urlOrDomain);
  if (!host) {
    return { entry: null, matchesCount: 0, alternatives: [] };
  }

  const vault = loadVault(vaultPath);
  const targetUser = typeof username === 'string' && username.trim() ? username.trim() : null;
  const targetUserLower = targetUser ? targetUser.toLowerCase() : null;

  const primaryMatches = [];
  const childMatches = [];

  for (const entry of vault.entries) {
    if (targetUserLower !== null) {
      const entryUser = (entry.username || '').trim().toLowerCase();
      if (entryUser !== targetUserLower) continue;
    }

    const tier = classifyDomainMatchTier(entry.domain, host);
    if (tier === 0) continue;

    const scored = { entry, tier };
    if (tier >= 2) {
      primaryMatches.push(scored);
    } else {
      childMatches.push(scored);
    }
  }

  const pool = primaryMatches.length > 0 ? primaryMatches : childMatches;
  if (pool.length === 0) {
    return { entry: null, matchesCount: 0, alternatives: [] };
  }

  pool.sort((a, b) => {
    if (a.tier !== b.tier) return b.tier - a.tier;
    if (a.tier === 2 && a.entry.domain.length !== b.entry.domain.length) {
      return b.entry.domain.length - a.entry.domain.length;
    }
    if (a.tier === 1 && a.entry.domain.length !== b.entry.domain.length) {
      return a.entry.domain.length - b.entry.domain.length;
    }
    if (targetUser !== null) {
      const aExactUser = (a.entry.username || '').trim() === targetUser ? 1 : 0;
      const bExactUser = (b.entry.username || '').trim() === targetUser ? 1 : 0;
      if (aExactUser !== bExactUser) return bExactUser - aExactUser;
    }
    const aCredScore = (a.entry.password ? 2 : 0) + (a.entry.totpSecret ? 1 : 0);
    const bCredScore = (b.entry.password ? 2 : 0) + (b.entry.totpSecret ? 1 : 0);
    if (aCredScore !== bCredScore) return bCredScore - aCredScore;

    const aTime = Date.parse(a.entry.updatedAt || '') || 0;
    const bTime = Date.parse(b.entry.updatedAt || '') || 0;
    if (aTime !== bTime) return bTime - aTime;

    return String(a.entry.id || '').localeCompare(String(b.entry.id || ''));
  });

  const orderedEntries = pool.map((item) => item.entry);
  return {
    entry: { ...orderedEntries[0] },
    matchesCount: orderedEntries.length,
    alternatives: orderedEntries.slice(1).map(redactVaultEntry),
  };
}

/**
 * Remove vault entry/entries matching an exact id or normalized domain (and optional username).
 */
export function removeVaultEntry(selector, { username, vaultPath = VAULT_FILE } = {}) {
  if (typeof selector !== 'string' || !selector.trim()) {
    throw new Error('Removal selector must be a non-empty entry id or domain.');
  }
  const cleanSelector = selector.trim();
  const hasUserFilter = username !== undefined && username !== null;
  const targetUserLower = hasUserFilter ? String(username).trim().toLowerCase() : null;

  const resolvedVaultPath = resolveVaultPath(vaultPath);
  const vault = loadVault(resolvedVaultPath);

  const matchesById = vault.entries.some((e) => e.id === cleanSelector);
  const targetDomain = matchesById ? null : normalizeDomain(cleanSelector);

  const kept = [];
  const removed = [];

  for (const entry of vault.entries) {
    const idMatch = matchesById && entry.id === cleanSelector;
    const domainMatch = !matchesById && entry.domain === targetDomain;
    const userMatch = !hasUserFilter || (entry.username || '').trim().toLowerCase() === targetUserLower;

    if ((idMatch || domainMatch) && userMatch) {
      removed.push(entry);
    } else {
      kept.push(entry);
    }
  }

  if (removed.length > 0) {
    vault.entries = kept;
    writeVaultAtomic(resolvedVaultPath, vault);
  }

  return {
    removedCount: removed.length,
    removed: removed.map(redactVaultEntry),
  };
}
