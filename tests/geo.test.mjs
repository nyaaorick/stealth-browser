// Network-route-aware geo resolution: NetworkPlan precedence, provider fallback, (egressIp, route)
// cache TTL, geo modes, WebRTC preference enforcement. Lookups use an injected fetch (no network);
// the last test launches real Chrome to prove the native override reaches every frame and worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { PKG_ROOT } from '../src/runtime.mjs';
import {
  GEO_CACHE_TTL_MS,
  CITY_ACCURACY_METERS,
  GeoError,
  buildNetworkPlan,
  parseScutilProxy,
  resolveNetworkLocation,
  resolveProfileGeo,
  storedGeoSnapshot,
  toGeoSnapshot,
  readGeoState,
} from '../src/geo.mjs';
import { buildManagedPreferences, WEBRTC_IP_HANDLING_POLICY } from '../src/chrome-prefs.mjs';
import { buildLaunchOptionsFromProfile } from '../src/profiles.mjs';

const SCUTIL_NONE = '<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n  SOCKSEnable : 0\n}';
const SCUTIL_HTTPS = '<dictionary> {\n  ExceptionsList : <array> {\n    0 : localhost\n  }\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n  SOCKSEnable : 1\n  SOCKSPort : 7891\n  SOCKSProxy : 127.0.0.1\n}';
const SCUTIL_SOCKS = '<dictionary> {\n  HTTPSEnable : 0\n  SOCKSEnable : 1\n  SOCKSPort : 7891\n  SOCKSProxy : 127.0.0.1\n}';

const TOKYO = { ip: '203.0.113.7', country: 'Japan', country_code: 'JP', region: 'Tokyo', city: 'Tokyo', latitude: 35.68, longitude: 139.69 };

/** Fake transport: routes by hostname, records every request, and can fail chosen hosts. */
function fakeNet({ ip = TOKYO.ip, down = [], bodies = {} } = {}) {
  const calls = [];
  const fetchText = async (url, plan) => {
    const host = new URL(url).hostname;
    calls.push({ host, url, route: plan.kind });
    if (down.includes(host)) throw new Error(`${host} unreachable`);
    if (bodies[host] !== undefined) return bodies[host];
    switch (host) {
      case 'api.ipify.org': return JSON.stringify({ ip });
      case 'icanhazip.com': return `${ip}\n`;
      case 'ipwho.is': return JSON.stringify({ success: true, ...TOKYO, ip, timezone: { id: 'Asia/Tokyo' } });
      case 'ipapi.co': return JSON.stringify({ ip, country_name: 'Japan', country_code: 'JP', region: 'Tokyo', city: 'Tokyo', timezone: 'Asia/Tokyo', latitude: 35.68, longitude: 139.69 });
      case 'reallyfreegeoip.org': return JSON.stringify({ ip, country_name: 'Japan', country_code: 'JP', region_name: 'Tokyo', city: 'Tokyo', time_zone: 'Asia/Tokyo', latitude: 35.68, longitude: 139.69 });
      default: throw new Error(`unexpected host ${host}`);
    }
  };
  return { fetchText, calls, hosts: () => calls.map((c) => c.host) };
}

function tmpState(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-geo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'geo-state.json');
}

test('NetworkPlan precedence: profile proxy > env proxy > macOS system proxy > direct', () => {
  const env = { HTTPS_PROXY: 'http://envuser:envpw@10.0.0.2:3128', NO_PROXY: 'localhost,.internal' };

  const profile = buildNetworkPlan({ profileProxy: 'http://u:p@10.0.0.1:8080', env, scutilText: SCUTIL_HTTPS });
  assert.equal(profile.kind, 'profile');
  assert.deepEqual(profile.chromeProxy, { server: 'http://10.0.0.1:8080', username: 'u', password: 'p' });

  const fromEnv = buildNetworkPlan({ env, scutilText: SCUTIL_HTTPS });
  assert.equal(fromEnv.kind, 'env');
  assert.deepEqual(fromEnv.chromeProxy, { server: 'http://10.0.0.2:3128', username: 'envuser', password: 'envpw', bypass: 'localhost,.internal' });
  assert.equal(buildNetworkPlan({ env: { http_proxy: '10.0.0.3:8888' }, scutilText: SCUTIL_NONE }).server, 'http://10.0.0.3:8888');
  assert.equal(buildNetworkPlan({ env: { ALL_PROXY: 'socks5h://10.0.0.4:1080' }, scutilText: SCUTIL_NONE }).server, 'socks5://10.0.0.4:1080');

  // System proxies are used natively by Chrome (no --proxy-server); the probe follows the same hop.
  const system = buildNetworkPlan({ env: {}, scutilText: SCUTIL_HTTPS });
  assert.equal(system.kind, 'system');
  assert.equal(system.chromeProxy, null);
  assert.equal(system.server, 'http://127.0.0.1:7890');
  assert.equal(buildNetworkPlan({ env: {}, scutilText: SCUTIL_SOCKS }).server, 'socks5://127.0.0.1:7891');
  assert.deepEqual(parseScutilProxy(SCUTIL_HTTPS).exceptions, ['localhost']);

  const direct = buildNetworkPlan({ env: {}, scutilText: SCUTIL_NONE });
  assert.equal(direct.kind, 'direct');
  assert.equal(direct.probe, null);
  assert.equal(direct.chromeProxy, null);

  // Route fingerprints differ per route and never contain credentials.
  const prints = new Set([profile, fromEnv, system, direct].map((p) => p.fingerprint));
  assert.equal(prints.size, 4);
  assert.equal(JSON.stringify([profile.fingerprint, fromEnv.fingerprint]).includes('envpw'), false);
  assert.equal(buildNetworkPlan({ profileProxy: 'http://u:other@10.0.0.1:8080', env: {} }).fingerprint, profile.fingerprint);
});

test('authenticated SOCKS is rejected explicitly instead of falling back to direct', async () => {
  for (const opts of [
    { profileProxy: 'socks5://u:p@10.0.0.1:1080', env: {} },
    { env: { ALL_PROXY: 'socks5://u:p@10.0.0.1:1080' }, scutilText: SCUTIL_NONE },
    { env: { HTTPS_PROXY: 'socks4://user@10.0.0.1:1080' }, scutilText: SCUTIL_NONE },
  ]) {
    assert.throws(() => buildNetworkPlan(opts), (err) => err instanceof GeoError && err.code === 'PROXY_UNSUPPORTED');
  }
  const net = fakeNet();
  await assert.rejects(
    () => resolveProfileGeo({ profileConfig: { geoMode: 'off' }, env: { ALL_PROXY: 'socks5://u:p@10.0.0.1:1080' }, fetchText: net.fetchText }),
    /authenticated SOCKS/,
  );
  assert.equal(net.calls.length, 0);
});

test('provider fallback chain ipwho.is -> ipapi.co -> reallyfreegeoip.org with validation', async () => {
  const plan = buildNetworkPlan({ profileProxy: 'http://10.0.0.1:8080', env: {} });

  const first = fakeNet();
  const viaFirst = await resolveNetworkLocation({ plan, fetchText: first.fetchText });
  assert.equal(viaFirst.provider, 'ipwho.is');
  assert.deepEqual(first.hosts(), ['api.ipify.org', 'ipwho.is']);
  assert.ok(first.calls.every((c) => c.route === 'profile'), 'every lookup must use the profile route');
  assert.equal(first.calls[1].url, 'https://ipwho.is/203.0.113.7');
  assert.deepEqual(
    { ip: viaFirst.ip, cc: viaFirst.countryCode, city: viaFirst.city, tz: viaFirst.timezoneId, geo: viaFirst.geolocation, route: viaFirst.routeKind },
    { ip: '203.0.113.7', cc: 'JP', city: 'Tokyo', tz: 'Asia/Tokyo', geo: { latitude: 35.68, longitude: 139.69, accuracy: CITY_ACCURACY_METERS }, route: 'profile' },
  );

  // Malformed / failing providers are skipped in order.
  const second = fakeNet({ bodies: { 'ipwho.is': JSON.stringify({ success: false, message: 'rate limited' }) } });
  assert.equal((await resolveNetworkLocation({ plan, fetchText: second.fetchText })).provider, 'ipapi.co');
  const third = fakeNet({
    down: ['api.ipify.org', 'ipwho.is'],
    bodies: { 'ipapi.co': JSON.stringify({ ip: TOKYO.ip, timezone: 'Not/AZone', latitude: 1, longitude: 2 }) },
  });
  const viaThird = await resolveNetworkLocation({ plan, fetchText: third.fetchText });
  assert.equal(viaThird.provider, 'reallyfreegeoip.org');
  assert.deepEqual(third.hosts(), ['api.ipify.org', 'icanhazip.com', 'ipwho.is', 'ipapi.co', 'reallyfreegeoip.org']);

  // A provider answering for a different IP than the probed egress is not trusted.
  const mismatch = fakeNet({ bodies: { 'ipwho.is': JSON.stringify({ success: true, ...TOKYO, ip: '198.51.100.9', timezone: { id: 'Asia/Tokyo' } }) } });
  assert.equal((await resolveNetworkLocation({ plan, fetchText: mismatch.fetchText })).provider, 'ipapi.co');

  const dead = fakeNet({ down: ['api.ipify.org', 'icanhazip.com', 'ipwho.is', 'ipapi.co', 'reallyfreegeoip.org'] });
  await assert.rejects(
    () => resolveNetworkLocation({ plan, fetchText: dead.fetchText }),
    (err) => err instanceof GeoError && err.code === 'GEO_UNAVAILABLE',
  );
});

test('5-minute cache is keyed by (egress IP, route fingerprint) and bypassed by explicit sync', async (t) => {
  const geoStatePath = tmpState(t);
  const profileConfig = { geoMode: 'auto', proxy: null };
  const opts = { profileConfig, geoStatePath, env: {}, scutilText: SCUTIL_NONE };
  const t0 = Date.parse('2026-01-01T00:00:00Z');

  const cold = fakeNet();
  const first = await resolveProfileGeo({ ...opts, fetchText: cold.fetchText, now: t0 });
  assert.equal(first.state.status, 'resolved');
  assert.equal(first.state.fromCache, false);
  assert.deepEqual(first.contextOptions, { timezoneId: 'Asia/Tokyo', geolocation: { latitude: 35.68, longitude: 139.69, accuracy: CITY_ACCURACY_METERS } });
  assert.equal(fs.statSync(geoStatePath).mode & 0o777, 0o600);
  assert.equal(readGeoState(geoStatePath).expiresAt, new Date(t0 + GEO_CACHE_TTL_MS).toISOString());

  // Fresh cache + same egress + same route: only the egress probe hits the network.
  const warm = fakeNet();
  const second = await resolveProfileGeo({ ...opts, fetchText: warm.fetchText, now: t0 + 60_000 });
  assert.equal(second.state.fromCache, true);
  assert.deepEqual(warm.hosts(), ['api.ipify.org']);

  // Expired TTL, changed egress IP, changed route, or explicit sync all force a provider lookup.
  const expired = fakeNet();
  await resolveProfileGeo({ ...opts, fetchText: expired.fetchText, now: t0 + GEO_CACHE_TTL_MS + 1 });
  assert.deepEqual(expired.hosts(), ['api.ipify.org', 'ipwho.is']);
  const moved = fakeNet({ ip: '198.51.100.20' });
  const movedRes = await resolveProfileGeo({ ...opts, fetchText: moved.fetchText, now: t0 + GEO_CACHE_TTL_MS + 2000 });
  assert.equal(movedRes.state.ip, '198.51.100.20');
  assert.ok(moved.hosts().includes('ipwho.is'));
  const rerouted = fakeNet({ ip: '198.51.100.20' });
  await resolveProfileGeo({ ...opts, profileConfig: { geoMode: 'auto', proxy: 'http://10.0.0.1:8080' }, fetchText: rerouted.fetchText, now: t0 + GEO_CACHE_TTL_MS + 3000 });
  assert.ok(rerouted.hosts().includes('ipwho.is'));
  const forced = fakeNet({ ip: '198.51.100.20' });
  await resolveProfileGeo({ ...opts, profileConfig: { geoMode: 'auto', proxy: 'http://10.0.0.1:8080' }, bypassCache: true, fetchText: forced.fetchText, now: t0 + GEO_CACHE_TTL_MS + 4000 });
  assert.ok(forced.hosts().includes('ipwho.is'));

  // Providers down: reuse the cached location only while the observed egress still matches.
  const outage = { down: ['ipwho.is', 'ipapi.co', 'reallyfreegeoip.org'] };
  const sameEgress = await resolveProfileGeo({
    ...opts, profileConfig: { geoMode: 'auto', proxy: 'http://10.0.0.1:8080' }, bypassCache: true,
    fetchText: fakeNet({ ip: '198.51.100.20', ...outage }).fetchText, now: t0 + 3 * GEO_CACHE_TTL_MS,
  });
  assert.equal(sameEgress.state.status, 'resolved');
  assert.equal(sameEgress.state.stale, true);
  const otherEgress = await resolveProfileGeo({
    ...opts, profileConfig: { geoMode: 'auto', proxy: 'http://10.0.0.1:8080' },
    fetchText: fakeNet({ ip: '192.0.2.55', ...outage }).fetchText, now: t0 + 3 * GEO_CACHE_TTL_MS,
  });
  assert.equal(otherEgress.state.status, 'unavailable');
  assert.deepEqual(otherEgress.contextOptions, { proxy: { server: 'http://10.0.0.1:8080' } }, 'launch degrades to host-native, proxy kept');
  await assert.rejects(
    () => resolveProfileGeo({ ...opts, strict: true, fetchText: fakeNet({ ip: '192.0.2.55', ...outage }).fetchText }),
    (err) => err.code === 'GEO_UNAVAILABLE',
  );
});

test('geo modes: off stays host-native, manual applies config, auto follows egress; locale is never set', async (t) => {
  const geoStatePath = tmpState(t);
  const net = fakeNet();
  const base = { env: {}, scutilText: SCUTIL_NONE, fetchText: net.fetchText, geoStatePath };

  const off = await resolveProfileGeo({ ...base, profileConfig: { geoMode: 'off', timezoneId: 'Asia/Tokyo', locale: 'ja-JP' } });
  assert.deepEqual(off.contextOptions, {});
  assert.equal(off.state.status, 'off');
  assert.equal(net.calls.length, 0, 'mode "off" must never perform a lookup');

  const manual = await resolveProfileGeo({
    ...base,
    profileConfig: { geoMode: 'manual', timezoneId: 'Europe/Berlin', geolocation: { latitude: 52.52, longitude: 13.4, accuracy: 50 }, locale: 'de-DE' },
  });
  assert.deepEqual(manual.contextOptions, { timezoneId: 'Europe/Berlin', geolocation: { latitude: 52.52, longitude: 13.4, accuracy: 50 } });
  assert.equal(net.calls.length, 0, 'mode "manual" must never perform a lookup');

  const auto = await resolveProfileGeo({ ...base, profileConfig: { geoMode: 'auto', locale: 'en-GB' } });
  assert.equal(auto.contextOptions.timezoneId, 'Asia/Tokyo');
  for (const res of [off, manual, auto]) assert.equal('locale' in res.contextOptions, false);

  // Launch options: explicit timezone only in manual mode; locale always comes from the profile only.
  const launchAuto = buildLaunchOptionsFromProfile({ geoMode: 'auto', timezoneId: 'Asia/Tokyo', locale: 'en-GB' }, 'default');
  assert.deepEqual(launchAuto.contextOptions, { locale: 'en-GB' });
  const launchManual = buildLaunchOptionsFromProfile({ geoMode: 'manual', timezoneId: 'Asia/Tokyo' }, 'default');
  assert.deepEqual(launchManual.contextOptions, { timezoneId: 'Asia/Tokyo' });
  assert.deepEqual(buildLaunchOptionsFromProfile({ timezoneId: 'Asia/Tokyo' }, 'default').contextOptions, { timezoneId: 'Asia/Tokyo' }, 'v1 config with timezone behaves as manual');

  // Snapshots for sleeping profiles come from disk only and follow the configured mode.
  assert.equal(storedGeoSnapshot({ geoMode: 'auto' }, geoStatePath).city, 'Tokyo');
  assert.deepEqual(
    { ...storedGeoSnapshot({ geoMode: 'manual', timezoneId: 'Europe/Berlin' }, geoStatePath) },
    { ...toGeoSnapshot({ mode: 'manual', status: 'manual', timezoneId: 'Europe/Berlin' }) },
  );
  assert.equal(storedGeoSnapshot({ geoMode: 'off' }, geoStatePath).status, 'off');
  assert.deepEqual(Object.keys(toGeoSnapshot({})).sort(), [
    'city', 'country', 'countryCode', 'error', 'geolocation', 'ip', 'mode', 'provider', 'region',
    'resolvedAt', 'restartRequired', 'routeKind', 'status', 'timezoneId',
  ]);
});

test('WebRTC ip_handling_policy is enforced after the user preference merge', () => {
  assert.equal(WEBRTC_IP_HANDLING_POLICY, 'disable_non_proxied_udp');
  assert.equal(buildManagedPreferences('/tmp/dl').webrtc.ip_handling_policy, 'disable_non_proxied_udp');
  const overridden = buildManagedPreferences('/tmp/dl', {
    webrtc: { ip_handling_policy: 'default', audio_capture_allowed_urls: ['https://meet.example'] },
    translate: { enabled: true },
  });
  assert.equal(overridden.webrtc.ip_handling_policy, 'disable_non_proxied_udp', 'user prefs must not relax the WebRTC policy');
  assert.deepEqual(overridden.webrtc.audio_capture_allowed_urls, ['https://meet.example']);
  assert.equal(overridden.translate.enabled, true, 'unrelated user prefs still win');
});

test('native timezone/geolocation override is identical in frames, DedicatedWorker, SharedWorker and ServiceWorker', { timeout: 90000 }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-geo-live-'));
  const sock = fs.mkdtempSync('/tmp/sb-geo-');
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(sock, { recursive: true, force: true });
  });
  // Launch exactly like the daemon does (context timezoneId + geolocation, zero JS patching) in a
  // foreign timezone so a stale host-timezone context cannot pass by accident.
  const script = `
    import { launch, closeBrowserGracefully } from './index.mjs';
    import { probeGeoMatrix, GEO_MATRIX_CONTEXTS } from './src/fingerprint.mjs';
    const ctx = await launch(process.argv[1], {
      contextOptions: { timezoneId: 'Asia/Tokyo', geolocation: { latitude: 35.68, longitude: 139.69, accuracy: 10000 } },
    });
    try {
      console.log(JSON.stringify({ contexts: GEO_MATRIX_CONTEXTS, matrix: await probeGeoMatrix(ctx) }));
    } finally {
      await closeBrowserGracefully(ctx);
    }`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script, path.join(home, 'user-data-chrome')], {
    cwd: PKG_ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR || os.tmpdir(), SB_HOME: home, SB_SOCKET_DIR: sock },
    encoding: 'utf8',
    timeout: 80000,
  });
  const { contexts, matrix } = JSON.parse(out.trim().split('\n').pop());
  assert.deepEqual(contexts, ['main', 'iframe', 'crossOriginIframe', 'dedicated', 'shared', 'service']);
  for (const key of contexts) {
    assert.deepEqual(matrix[key], { tz: 'Asia/Tokyo', offset: -540 }, `${key} must observe the native timezone override`);
  }
  assert.equal(matrix.geoPermission, 'prompt', 'geolocation must never be pre-granted');
  assert.ok(Array.isArray(matrix.iceCandidates));
  assert.deepEqual(matrix.iceCandidates.filter((c) => / udp /i.test(c)), [], 'WebRTC must not expose non-proxied UDP candidates');
});
