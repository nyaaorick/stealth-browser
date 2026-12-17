// src/geo.mjs — Network-route-aware location / timezone resolution for a profile.
//
// Runs ONLY at browser launch and on explicit `sb geo sync` (no polling, no network watchers):
//   1. buildNetworkPlan(): profile proxy -> HTTPS_PROXY/HTTP_PROXY/ALL_PROXY (+NO_PROXY) ->
//      macOS `scutil --proxy` (HTTPS/SOCKS system proxies) -> direct (VPN/TUN follow OS routing).
//   2. Probe the egress IP through that same route, then resolve city/timezone/coordinates via
//      keyless HTTPS providers with a 5-minute cache keyed by (egressIp, routeFingerprint).
//   3. The daemon applies the result natively (context timezoneId + geolocation / CDP Emulation);
//      nothing here patches JavaScript, and `locale` is never touched.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { ensureSecureDir } from './runtime.mjs';

export const GEO_CACHE_TTL_MS = 5 * 60 * 1000;
export const CITY_ACCURACY_METERS = 10000;
const REQUEST_TIMEOUT_MS = 4000;
const GEO_STATE_VERSION = 1;

export class GeoError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GeoError';
    this.code = code;
  }
}

const ECHO_ENDPOINTS = [
  { id: 'ipify', url: 'https://api.ipify.org/?format=json', parse: (text) => JSON.parse(text).ip },
  { id: 'icanhazip', url: 'https://icanhazip.com/', parse: (text) => text.trim() },
];

// `ip === null` asks the provider to locate the caller (used only when every echo endpoint failed).
export const GEO_PROVIDERS = [
  {
    id: 'ipwho.is',
    url: (ip) => `https://ipwho.is/${ip || ''}`,
    parse: (j) => {
      if (j.success === false) throw new Error(j.message || 'lookup failed');
      return {
        ip: j.ip, country: j.country, countryCode: j.country_code, region: j.region, city: j.city,
        timezoneId: j.timezone?.id, latitude: j.latitude, longitude: j.longitude,
      };
    },
  },
  {
    id: 'ipapi.co',
    url: (ip) => (ip ? `https://ipapi.co/${ip}/json/` : 'https://ipapi.co/json/'),
    parse: (j) => {
      if (j.error) throw new Error(j.reason || 'lookup failed');
      return {
        ip: j.ip, country: j.country_name, countryCode: j.country_code, region: j.region, city: j.city,
        timezoneId: j.timezone, latitude: j.latitude, longitude: j.longitude,
      };
    },
  },
  {
    id: 'reallyfreegeoip.org',
    url: (ip) => `https://reallyfreegeoip.org/json/${ip || ''}`,
    parse: (j) => ({
      ip: j.ip, country: j.country_name, countryCode: j.country_code, region: j.region_name, city: j.city,
      timezoneId: j.time_zone, latitude: j.latitude, longitude: j.longitude,
    }),
  },
];

// ---------- NetworkPlan ----------

function parseProxyEndpoint(raw, label) {
  const text = String(raw).trim();
  let parsed;
  try {
    parsed = new URL(/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(text) ? text : `http://${text}`);
  } catch {
    throw new GeoError('PROXY_INVALID', `Invalid ${label} proxy "${text.replace(/:[^:@/]*@/, ':***@')}".`);
  }
  const protocol = parsed.protocol.replace(/:$/, '').replace(/^socks5h$/, 'socks5').replace(/^socks4a$/, 'socks4').replace(/^socks$/, 'socks5');
  if (!['http', 'https', 'socks5', 'socks4'].includes(protocol) || !parsed.hostname) {
    throw new GeoError('PROXY_INVALID', `Unsupported ${label} proxy scheme "${parsed.protocol}//".`);
  }
  const username = parsed.username ? decodeURIComponent(parsed.username) : '';
  const password = parsed.password ? decodeURIComponent(parsed.password) : '';
  if (protocol.startsWith('socks') && (username || password)) {
    // Chrome has no SOCKS authentication; never silently fall back to a direct connection.
    throw new GeoError(
      'PROXY_UNSUPPORTED',
      `The ${label} proxy is an authenticated SOCKS proxy, which Chrome cannot use. Use an unauthenticated SOCKS endpoint or an HTTP/HTTPS proxy.`,
    );
  }
  const defaultPort = protocol === 'https' ? 443 : protocol === 'http' ? 80 : 1080;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  return { protocol, host, port, username, password, server: `${protocol}://${parsed.hostname}:${port}` };
}

function pickEnv(env, names) {
  for (const name of names) {
    for (const key of [name, name.toLowerCase()]) {
      const val = env?.[key];
      if (typeof val === 'string' && val.trim()) return val.trim();
    }
  }
  return null;
}

/** Parse `scutil --proxy` output into { https, socks, http, pac, exceptions }. */
export function parseScutilProxy(text) {
  const dict = {};
  const exceptions = [];
  for (const line of String(text || '').split('\n')) {
    const kv = line.match(/^\s*([A-Za-z]+)\s*:\s*(.+?)\s*$/);
    if (kv) dict[kv[1]] = kv[2];
    const item = line.match(/^\s*\d+\s*:\s*(\S+)\s*$/);
    if (item) exceptions.push(item[1]);
  }
  const endpoint = (prefix) => (dict[`${prefix}Enable`] === '1' && dict[`${prefix}Proxy`]
    ? { host: dict[`${prefix}Proxy`], port: Number(dict[`${prefix}Port`]) || null }
    : null);
  return {
    http: endpoint('HTTP'),
    https: endpoint('HTTPS'),
    socks: endpoint('SOCKS'),
    pac: dict.ProxyAutoConfigEnable === '1',
    exceptions,
  };
}

function readSystemProxyText() {
  if (process.platform !== 'darwin') return '';
  try {
    return execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
}

/**
 * Build the single immutable network route used by both Chrome and location resolution.
 *   kind "profile" | "env": Chrome is launched with `chromeProxy`.
 *   kind "system" | "direct": Chrome uses macOS network settings natively (`chromeProxy` null).
 * Throws GeoError(PROXY_UNSUPPORTED) for authenticated SOCKS instead of falling back to direct.
 */
export function buildNetworkPlan({ profileProxy = null, env = process.env, scutilText } = {}) {
  let kind = 'direct';
  let probe = null;
  let bypass = null;
  let pac = false;

  const envProxy = pickEnv(env, ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']);
  if (typeof profileProxy === 'string' && profileProxy.trim() && profileProxy.trim().toLowerCase() !== 'none') {
    kind = 'profile';
    probe = parseProxyEndpoint(profileProxy, 'profile');
  } else if (envProxy) {
    kind = 'env';
    probe = parseProxyEndpoint(envProxy, 'environment');
    bypass = pickEnv(env, ['NO_PROXY']);
  } else {
    const sys = parseScutilProxy(scutilText === undefined ? readSystemProxyText() : scutilText);
    pac = sys.pac;
    // Chrome sends https:// traffic through the system HTTPS proxy, else the SOCKS proxy.
    const sysEndpoint = sys.https
      ? { protocol: 'http', ...sys.https, port: sys.https.port || 80 }
      : (sys.socks ? { protocol: 'socks5', ...sys.socks, port: sys.socks.port || 1080 } : null);
    if (sysEndpoint) {
      kind = 'system';
      probe = { ...sysEndpoint, username: '', password: '', server: `${sysEndpoint.protocol}://${sysEndpoint.host}:${sysEndpoint.port}` };
    }
  }

  const chromeProxy = (kind === 'profile' || kind === 'env')
    ? {
        server: probe.server,
        ...(probe.username ? { username: probe.username } : {}),
        ...(probe.password ? { password: probe.password } : {}),
        ...(bypass ? { bypass } : {}),
      }
    : null;
  const fingerprint = `sha256:${crypto.createHash('sha256')
    .update([kind, probe?.server || '', probe?.username || '', pac ? 'pac' : ''].join('\0'))
    .digest('hex').slice(0, 32)}`;
  return Object.freeze({ kind, server: probe?.server || null, probe, chromeProxy, bypass, pac, fingerprint });
}

// ---------- HTTPS through the planned route ----------

function readExactly(socket, isComplete, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => done(new Error('proxy handshake timed out')), timeoutMs);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (isComplete(buf)) done(null);
    };
    const onEnd = () => done(new Error('proxy closed the connection'));
    function done(err) {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', done);
      socket.off('close', onEnd);
      if (err) reject(err instanceof Error ? err : new Error(String(err)));
      else resolve(buf);
    }
    socket.on('data', onData);
    socket.once('error', done);
    socket.once('close', onEnd);
  });
}

async function openTunnel(probe, host, port, timeoutMs) {
  if (probe.protocol === 'http' || probe.protocol === 'https') {
    const mod = probe.protocol === 'https' ? https : http;
    const headers = { Host: `${host}:${port}` };
    if (probe.username || probe.password) {
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(`${probe.username}:${probe.password}`).toString('base64')}`;
    }
    return new Promise((resolve, reject) => {
      const req = mod.request({ host: probe.host, port: probe.port, method: 'CONNECT', path: `${host}:${port}`, headers, timeout: timeoutMs, agent: false });
      req.once('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy();
          reject(new Error(`proxy CONNECT failed with HTTP ${res.statusCode}`));
        } else {
          resolve(socket);
        }
      });
      req.once('timeout', () => req.destroy(new Error('proxy CONNECT timed out')));
      req.once('error', reject);
      req.end();
    });
  }

  const socket = net.connect({ host: probe.host, port: probe.port });
  try {
    await new Promise((resolve, reject) => {
      socket.setTimeout(timeoutMs, () => reject(new Error('proxy connect timed out')));
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.setTimeout(0);
    const hostBuf = Buffer.from(host, 'utf8');
    const portBuf = Buffer.from([(port >> 8) & 0xff, port & 0xff]);
    if (probe.protocol === 'socks5') {
      socket.write(Buffer.from([5, 1, 0]));
      const greet = await readExactly(socket, (b) => b.length >= 2, timeoutMs);
      if (greet[0] !== 5 || greet[1] !== 0) throw new Error('SOCKS5 proxy requires authentication');
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, hostBuf.length]), hostBuf, portBuf]));
      const reply = await readExactly(socket, (b) => {
        if (b.length < 5) return false;
        const addrLen = b[3] === 1 ? 4 : b[3] === 4 ? 16 : b[4] + 1;
        return b.length >= 4 + addrLen + 2;
      }, timeoutMs);
      if (reply[1] !== 0) throw new Error(`SOCKS5 connect failed (code ${reply[1]})`);
    } else {
      // SOCKS4a: hostname resolved by the proxy.
      socket.write(Buffer.concat([Buffer.from([4, 1]), portBuf, Buffer.from([0, 0, 0, 1, 0]), hostBuf, Buffer.from([0])]));
      const reply = await readExactly(socket, (b) => b.length >= 8, timeoutMs);
      if (reply[1] !== 0x5a) throw new Error(`SOCKS4 connect failed (code ${reply[1]})`);
    }
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

/** GET an https:// URL through the NetworkPlan route and return the response body text. */
export async function fetchTextViaPlan(url, plan, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const target = new URL(url);
  if (target.protocol !== 'https:') throw new Error('Only https:// endpoints are allowed.');
  const port = Number(target.port) || 443;
  const tunnel = plan?.probe ? await openTunnel(plan.probe, target.hostname, port, timeoutMs) : null;
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: target.hostname,
      port,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers: { Accept: 'application/json, text/plain', 'User-Agent': 'curl/8.7.1' },
      timeout: timeoutMs,
      ...(tunnel
        ? { createConnection: () => tls.connect({ socket: tunnel, servername: target.hostname }) }
        : { agent: false }),
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > 256 * 1024) req.destroy(new Error('response too large'));
        else chunks.push(c);
      });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) reject(new Error(`HTTP ${res.statusCode}`));
        else resolve(Buffer.concat(chunks).toString('utf8'));
      });
    });
    req.once('timeout', () => req.destroy(new Error('request timed out')));
    req.once('error', (err) => {
      tunnel?.destroy();
      reject(err);
    });
    req.end();
  });
}

// ---------- persisted state ----------

export function readGeoState(geoStatePath) {
  try {
    const st = fs.lstatSync(geoStatePath);
    if (!st.isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(geoStatePath, 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.version === GEO_STATE_VERSION ? parsed : null;
  } catch {
    return null;
  }
}

export function writeGeoState(geoStatePath, state) {
  ensureSecureDir(path.dirname(geoStatePath));
  const tmpPath = `${geoStatePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify({ version: GEO_STATE_VERSION, ...state }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmpPath, geoStatePath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function isValidTimezone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Canonical IANA id (aliases such as Asia/Kolkata vs Asia/Calcutta compare equal), or null. */
export function canonicalTimezone(tz) {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

export function sameTimezone(a, b) {
  const ca = canonicalTimezone(a);
  return Boolean(ca) && ca === canonicalTimezone(b);
}

function cleanStr(val, max = 80) {
  return typeof val === 'string' && val.trim() ? val.trim().slice(0, max) : null;
}

function normalizeLocation(raw, providerId) {
  const latitude = Number(raw?.latitude);
  const longitude = Number(raw?.longitude);
  if (!isValidTimezone(raw?.timezoneId)) throw new Error('missing or invalid timezone');
  if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180) {
    throw new Error('missing or invalid coordinates');
  }
  if (net.isIP(String(raw?.ip || '')) === 0) throw new Error('missing or invalid ip');
  return {
    ip: String(raw.ip),
    country: cleanStr(raw.country),
    countryCode: cleanStr(raw.countryCode, 2)?.toUpperCase() || null,
    region: cleanStr(raw.region),
    city: cleanStr(raw.city),
    timezoneId: raw.timezoneId,
    geolocation: { latitude, longitude, accuracy: CITY_ACCURACY_METERS },
    provider: providerId,
  };
}

/**
 * Resolve the effective egress IP and its city-scale location through `plan`.
 * Reuses the cached state only while (egressIp, routeFingerprint) still match and the TTL is fresh
 * (or as a last resort when every provider fails for the same egress). `bypassCache` forces a lookup.
 */
export async function resolveNetworkLocation({
  plan,
  geoStatePath = null,
  bypassCache = false,
  fetchText = fetchTextViaPlan,
  now = Date.now(),
} = {}) {
  let ip = null;
  for (const echo of ECHO_ENDPOINTS) {
    try {
      const candidate = String(echo.parse(await fetchText(echo.url, plan)) || '').trim();
      if (net.isIP(candidate) !== 0) {
        ip = candidate;
        break;
      }
    } catch { /* try the next echo endpoint */ }
  }

  const cached = geoStatePath ? readGeoState(geoStatePath) : null;
  const cacheMatches = Boolean(
    ip && cached?.status === 'resolved' && cached.ip === ip && cached.routeFingerprint === plan.fingerprint,
  );
  if (cacheMatches && !bypassCache && Date.parse(cached.expiresAt) > now) {
    return { ...cached, fromCache: true };
  }

  const errors = [];
  for (const provider of GEO_PROVIDERS) {
    try {
      const loc = normalizeLocation(provider.parse(JSON.parse(await fetchText(provider.url(ip), plan))), provider.id);
      if (ip && loc.ip !== ip) throw new Error('provider answered for a different ip');
      return {
        mode: 'auto',
        status: 'resolved',
        ...loc,
        routeKind: plan.kind,
        routeFingerprint: plan.fingerprint,
        resolvedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + GEO_CACHE_TTL_MS).toISOString(),
        fromCache: false,
      };
    } catch (err) {
      errors.push(`${provider.id}: ${err?.message || err}`);
    }
  }
  if (cacheMatches) return { ...cached, fromCache: true, stale: true };
  throw new GeoError('GEO_UNAVAILABLE', `Could not resolve network location (${errors.join('; ') || 'no provider reachable'}).`);
}

/** Contract-shaped geo snapshot used by daemon status, `geo.changed` events and geo-state.json. */
export function toGeoSnapshot(state = {}, extra = {}) {
  return {
    mode: state.mode || 'off',
    status: state.status || 'off',
    ip: state.ip ?? null,
    countryCode: state.countryCode ?? null,
    country: state.country ?? null,
    region: state.region ?? null,
    city: state.city ?? null,
    timezoneId: state.timezoneId ?? null,
    geolocation: state.geolocation ?? null,
    routeKind: state.routeKind ?? null,
    provider: state.provider ?? null,
    resolvedAt: state.resolvedAt ?? null,
    restartRequired: Boolean(extra.restartRequired),
    error: state.error ?? null,
  };
}

/**
 * Resolve everything a browser launch (or explicit sync) needs for one profile:
 *   { plan, state, contextOptions: { proxy?, timezoneId?, geolocation? } }
 * "off" keeps host-native behavior, "manual" applies the configured values, "auto" follows the
 * network egress and degrades to host-native (status "unavailable") when no provider answers.
 */
export async function resolveProfileGeo({
  profileConfig = {},
  geoStatePath = null,
  env = process.env,
  bypassCache = false,
  strict = false,
  scutilText,
  fetchText = fetchTextViaPlan,
  now = Date.now(),
} = {}) {
  const plan = buildNetworkPlan({ profileProxy: profileConfig.proxy ?? null, env, scutilText });
  const mode = ['auto', 'manual', 'off'].includes(profileConfig.geoMode) ? profileConfig.geoMode : 'off';
  const contextOptions = {};
  if (plan.chromeProxy) contextOptions.proxy = plan.chromeProxy;

  let state;
  if (mode === 'off') {
    state = { mode, status: 'off', routeKind: plan.kind, routeFingerprint: plan.fingerprint };
  } else if (mode === 'manual') {
    state = {
      mode,
      status: 'manual',
      timezoneId: profileConfig.timezoneId ?? null,
      geolocation: profileConfig.geolocation ?? null,
      routeKind: plan.kind,
      routeFingerprint: plan.fingerprint,
      resolvedAt: new Date(now).toISOString(),
    };
  } else {
    try {
      const resolved = await resolveNetworkLocation({ plan, geoStatePath, bypassCache, fetchText, now });
      const { fromCache, stale, version: _v, ...persisted } = resolved;
      state = { ...persisted, mode };
      state.fromCache = Boolean(fromCache);
      state.stale = Boolean(stale);
    } catch (err) {
      if (strict) throw err;
      state = {
        mode,
        status: 'unavailable',
        routeKind: plan.kind,
        routeFingerprint: plan.fingerprint,
        error: err?.message || String(err),
      };
    }
  }

  if (state.timezoneId) contextOptions.timezoneId = state.timezoneId;
  if (state.geolocation) contextOptions.geolocation = state.geolocation;

  if (geoStatePath && state.status !== 'unavailable') {
    const { fromCache: _c, stale: _s, error: _e, ...persisted } = state;
    try {
      writeGeoState(geoStatePath, persisted);
    } catch { /* state persistence is best effort */ }
  }
  return { plan, state, contextOptions };
}

/**
 * Geo metadata for a profile whose browser is not running: the last persisted state when it
 * still matches the configured mode, else a placeholder. Never performs a network lookup.
 */
export function storedGeoSnapshot(profileConfig, geoStatePath) {
  const mode = ['auto', 'manual', 'off'].includes(profileConfig?.geoMode) ? profileConfig.geoMode : 'off';
  const cached = geoStatePath ? readGeoState(geoStatePath) : null;
  if (cached && cached.mode === mode && mode !== 'manual') return toGeoSnapshot(cached);
  return toGeoSnapshot({
    mode,
    status: mode === 'auto' ? 'pending' : mode,
    timezoneId: mode === 'manual' ? (profileConfig?.timezoneId ?? null) : null,
    geolocation: mode === 'manual' ? (profileConfig?.geolocation ?? null) : null,
  });
}

/** Keep geo-state.json coherent after a config edit without any network traffic. */
export function refreshGeoStateForConfig(profileConfig, geoStatePath) {
  const mode = profileConfig?.geoMode;
  if (mode === 'manual') {
    writeGeoState(geoStatePath, {
      mode,
      status: 'manual',
      timezoneId: profileConfig.timezoneId ?? null,
      geolocation: profileConfig.geolocation ?? null,
      resolvedAt: new Date().toISOString(),
    });
  } else if (mode === 'off') {
    writeGeoState(geoStatePath, { mode, status: 'off' });
  } else if (readGeoState(geoStatePath)?.mode !== 'auto') {
    try { fs.rmSync(geoStatePath, { force: true }); } catch { /* ignore */ }
  }
}

/** Short "CC · Region/City" label for tables. */
export function formatGeoRegion(geo) {
  if (!geo) return '-';
  const place = geo.city || geo.region;
  return [geo.countryCode, place].filter(Boolean).join(' · ') || '-';
}
