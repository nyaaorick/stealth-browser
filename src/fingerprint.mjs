// src/fingerprint.mjs — In-browser fingerprint, Passkey & automation-detection regression suite.
//
// Runs against the real package launch path (bundled genuine Chrome + vdisplay), so it
// validates kernel-level changes (Chrome upgrades, codesign, arg pruning) end to end.
//
// Each check yields { status: 'pass' | 'fail' | 'skip', name, detail }.
// Remote detector sites that are unreachable are reported as 'skip', NEVER 'fail', so a
// flaky network cannot be mistaken for a fingerprint regression.

import http from 'node:http';
import path from 'node:path';
import { launch, closeBrowserGracefully } from '../index.mjs';
import { DEFAULT_PROFILE_DIR } from './runtime.mjs';
import { resolveProfileGeo, sameTimezone } from './geo.mjs';

const SITE_TIMEOUT_MS = 20000; // per-site navigation budget; unreachable sites skip fast
const SITE_READY_MS = 20000;    // extra wait for a site's JS to render its verdict

const GC = 'Google Chrome';

function brandSet(brands) {
  return Array.isArray(brands) ? brands.map((b) => `${b.brand}/${b.version}`) : null;
}

function hasChromeBrand(brands) {
  return Array.isArray(brands) && brands.some((b) => b.brand === GC);
}

function hasHeadlessBrand(brands) {
  return Array.isArray(brands) && brands.some((b) => /headless/i.test(b.brand));
}

// ---------- in-page probes (serialized into the page) ----------

const PROBE_WORKERS = async () => {
  const dedicated = await new Promise((resolve) => {
    try {
      const code = `(async () => { const u = self.navigator.userAgentData; postMessage({ ua: self.navigator.userAgent, brands: u ? u.brands : null, heg: u ? await u.getHighEntropyValues(['formFactors', 'fullVersionList', 'platformVersion']).catch(() => null) : null }); })();`;
      const w = new Worker(URL.createObjectURL(new Blob([code], { type: 'application/javascript' })));
      const t = setTimeout(() => { w.terminate(); resolve({ error: 'timeout' }); }, 5000);
      w.onmessage = (e) => { clearTimeout(t); w.terminate(); resolve(e.data); };
      w.onerror = (e) => { clearTimeout(t); w.terminate(); resolve({ error: String(e.message) }); };
    } catch (e) { resolve({ error: String(e) }); }
  });
  const shared = await new Promise((resolve) => {
    try {
      const code = `onconnect = async (ev) => { const p = ev.ports[0]; const u = self.navigator.userAgentData; const brandsImmediate = u ? u.brands : null; await new Promise((r) => setTimeout(r, 80)); const u2 = self.navigator.userAgentData; const heg = u2 ? await u2.getHighEntropyValues(['formFactors', 'fullVersionList', 'platformVersion']).catch(() => null) : null; const brands = u2 ? u2.brands : null; p.postMessage({ ua: self.navigator.userAgent, brandsImmediate, brands, heg }); };`;
      const w = new SharedWorker(URL.createObjectURL(new Blob([code], { type: 'application/javascript' })));
      const t = setTimeout(() => resolve({ error: 'timeout' }), 5000);
      w.port.onmessage = (e) => { clearTimeout(t); resolve(e.data); };
      w.onerror = (e) => { clearTimeout(t); resolve({ error: String(e.message) }); };
    } catch (e) { resolve({ error: String(e) }); }
  });
  return { dedicated, shared };
};

const PROBE_CORE = async () => {
  const uad = navigator.userAgentData;
  const heg = uad ? await uad.getHighEntropyValues(['platform', 'platformVersion', 'architecture', 'bitness', 'formFactors', 'uaFullVersion', 'fullVersionList']).catch(() => null) : null;
  const gl = document.createElement('canvas').getContext('webgl');
  const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
  let widevine = 'error';
  try {
    await navigator.requestMediaKeySystemAccess('com.widevine.alpha', [{ initDataTypes: ['cenc'], videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }] }]);
    widevine = 'supported';
  } catch (e) { widevine = `unsupported (${e.name})`; }

  let uvpaa = null;
  let conditionalMediation = null;
  try {
    if (typeof PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
      uvpaa = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    }
  } catch { uvpaa = false; }
  try {
    if (typeof PublicKeyCredential?.isConditionalMediationAvailable === 'function') {
      conditionalMediation = await PublicKeyCredential.isConditionalMediationAvailable();
    }
  } catch { conditionalMediation = false; }

  const videoEl = document.createElement('video');
  const audioEl = document.createElement('audio');
  const h264 = videoEl.canPlayType('video/mp4; codecs="avc1.42E01E"');
  const aac = audioEl.canPlayType('audio/mp4; codecs="mp4a.40.2"');
  let mediaCapH264 = null;
  try {
    if (navigator.mediaCapabilities?.decodingInfo) {
      const cap = await navigator.mediaCapabilities.decodingInfo({
        type: 'file',
        video: {
          contentType: 'video/mp4; codecs="avc1.42E01E"',
          width: 1280,
          height: 720,
          bitrate: 2000000,
          framerate: 30,
        },
      });
      mediaCapH264 = Boolean(cap?.supported);
    }
  } catch { mediaCapH264 = false; }

  const c2d = document.createElement('canvas').getContext('2d');
  let fonts = null;
  if (c2d) {
    const sample = 'mmmmmmmmmmlliWWWW12345';
    const widths = {};
    for (const family of ['Helvetica Neue', 'Menlo', 'Times']) {
      c2d.font = `24px "${family}", monospace`;
      widths[family] = Math.round(c2d.measureText(sample).width * 100) / 100;
    }
    fonts = {
      widths,
      distinct: new Set(Object.values(widths)).size >= 2,
    };
  }

  return {
    webdriver: navigator.webdriver,
    visibilityState: document.visibilityState,
    ua: navigator.userAgent,
    brands: uad ? uad.brands : null,
    heg,
    webglRenderer: gl ? (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) : null,
    plugins: navigator.plugins.length,
    pdfViewerEnabled: navigator.pdfViewerEnabled,
    widevine,
    uvpaa,
    conditionalMediation,
    h264,
    aac,
    mediaCapH264,
    fonts,
    dpr: devicePixelRatio,
    screen: [screen.width, screen.height, screen.colorDepth],
    outer: [window.outerWidth, window.outerHeight],
    inner: [window.innerWidth, window.innerHeight],
    p3: matchMedia('(color-gamut: p3)').matches,
    hasChrome: typeof window.chrome === 'object' && window.chrome !== null,
  };
};

const PROBE_HTTP_HEADERS = () => {
  try { return JSON.parse(document.body.innerText).headers; } catch { return null; }
};

const PROBE_BACKGROUND_TAB = () => {
  try { return JSON.parse(document.body.innerText).headers['Sec-Ch-Ua']; } catch { return null; }
};

// ---------- remote detector probes ----------

const SANNY = () => {
  const rows = [...document.querySelectorAll('table tr')]
    .map((tr) => [...tr.cells].map((c) => c.innerText.trim()))
    .filter((r) => r.length >= 2 && r[0]);
  const bad = rows
    .map(([name, value, result]) => ({ name, failed: /warning/i.test(value) || /failed/i.test(value) || (result || '').toLowerCase().includes('fail') }))
    .filter((r) => r.failed)
    .map((r) => r.name.replace(/\s+/g, ' '));
  return { total: rows.length, bad };
};

const REBROWSER = () => {
  const rows = [...document.querySelectorAll('table tr')]
    .map((tr) => [...tr.cells].map((c) => c.innerText.trim()))
    .filter((r) => r.length >= 3 && r[0]);
  const red = rows.filter((r) => r[0].includes('🔴')).map((r) => r[0].replace(/🔴\s*/, ''));
  const yellow = rows.filter((r) => r[0].includes('🟡')).map((r) => r[0].replace(/🟡\s*/, ''));
  const yellowDetails = rows
    .filter((r) => r[0].includes('🟡'))
    .map((r) => ({ name: r[0].replace(/🟡\s*/, ''), note: r[2] || '' }));
  const green = rows.filter((r) => r[0].includes('🟢')).map((r) => r[0].replace(/🟢\s*/, ''));
  return { total: rows.length, red, yellow, yellowDetails, green };
};

const DABI = () => {
  const text = document.body?.innerText || '';
  const m = text.match(/\{\s*"isBot"\s*:[\s\S]*?\n\}/);
  if (!m) return { parsed: false };
  try {
    const parsed = JSON.parse(m[0]);
    return { parsed: true, isBot: parsed.isBot, flags: Object.entries(parsed.details || {}).filter(([, v]) => v === true).map(([k]) => k) };
  } catch { return { parsed: false }; }
};

const CREEP = () => {
  const text = document.body.innerText;
  const headless = text.match(/(\d+)% headless:/);
  const stealth = text.match(/(\d+)% stealth:/);
  const swIdx = text.indexOf('ServiceWorkerGlobalScope');
  const swSnippet = swIdx >= 0 ? text.slice(swIdx, swIdx + 600) : '';
  const swUa = swSnippet.match(/userAgent:\s*(?:ua reduction\s*)?([^\n]+)/);
  const swUad = swSnippet.match(/userAgentData:\s*([^\n]+)/);
  return {
    headlessPct: headless ? Number(headless[1]) : null,
    stealthPct: stealth ? Number(stealth[1]) : null,
    swUa: swUa ? swUa[1].trim() : null,
    swUad: swUad ? swUad[1].trim() : null,
  };
};

const BROWSERLEAKS = () => {
  const out = {};
  for (const tr of document.querySelectorAll('table tr')) {
    if (tr.cells.length >= 2) out[tr.cells[0].innerText.trim()] = tr.cells[1].innerText.trim();
  }
  return out;
};

// Native location consistency matrix: the timezone applied through launch options (never a JS
// patch) must be identical in the main frame, same-/cross-origin iframes, DedicatedWorker,
// SharedWorker and ServiceWorker. Also reads the default geolocation permission and gathers
// WebRTC ICE candidates to confirm no non-proxied UDP route is exposed.
const PROBE_GEO_MATRIX = async (crossOriginFrameUrl) => {
  const read = () => ({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone, offset: new Date().getTimezoneOffset() });
  const guard = (promise) => Promise.race([
    promise.catch((e) => ({ error: String(e?.message || e) })),
    new Promise((resolve) => setTimeout(() => resolve({ error: 'timeout' }), 8000)),
  ]);
  const frameProbe = (src, id) => guard(new Promise((resolve) => {
    const onMsg = (e) => {
      if (e.data?.kind === 'tz-frame' && e.data.id === id) {
        removeEventListener('message', onMsg);
        resolve(e.data.value);
      }
    };
    addEventListener('message', onMsg);
    const el = document.createElement('iframe');
    el.src = `${src}#${id}`;
    document.body.appendChild(el);
  }));

  const out = { main: read() };
  out.iframe = await frameProbe('/tz-frame.html', 'same');
  out.crossOriginIframe = await frameProbe(crossOriginFrameUrl, 'cross');
  out.dedicated = await guard(new Promise((resolve) => {
    const w = new Worker('/tz-worker.js');
    w.onmessage = (e) => { w.terminate(); resolve(e.data); };
    w.onerror = (e) => resolve({ error: String(e.message) });
  }));
  out.shared = await guard(new Promise((resolve) => {
    const w = new SharedWorker('/tz-shared.js');
    w.port.onmessage = (e) => resolve(e.data);
    w.onerror = (e) => resolve({ error: String(e.message) });
    w.port.start();
  }));
  out.service = await guard((async () => {
    const reg = await navigator.serviceWorker.register('/tz-service.js');
    await navigator.serviceWorker.ready;
    const result = await new Promise((resolve) => {
      navigator.serviceWorker.addEventListener('message', (e) => resolve(e.data), { once: true });
      (reg.active || reg.waiting || reg.installing).postMessage('tz');
    });
    await reg.unregister().catch(() => {});
    return result;
  })());
  try {
    out.geoPermission = (await navigator.permissions.query({ name: 'geolocation' })).state;
  } catch (e) { out.geoPermission = `error: ${e.message}`; }
  out.iceCandidates = await guard(new Promise((resolve) => {
    const cands = [];
    const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    const finish = () => { try { pc.close(); } catch { /* ignore */ } resolve(cands); };
    pc.onicecandidate = (e) => { if (e.candidate) cands.push(e.candidate.candidate); else finish(); };
    pc.createDataChannel('probe');
    pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(finish);
    setTimeout(finish, 3500);
  }));
  return out;
};

// The probe runs as the fixture page's own script (main world): ServiceWorker registration is not
// available to automation-isolated worlds, and this is exactly what a real site would observe.
const TZ_SNIPPET = '({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone, offset: new Date().getTimezoneOffset() })';
const GEO_MATRIX_PAGE = `<!doctype html><title>geo-matrix</title><body><script>
(${PROBE_GEO_MATRIX.toString()})(location.origin.replace('localhost', '127.0.0.1') + '/tz-frame.html')
  .then((result) => { document.documentElement.dataset.matrix = JSON.stringify(result); })
  .catch((err) => { document.documentElement.dataset.matrix = JSON.stringify({ error: String(err) }); });
</script></body>`;
const GEO_MATRIX_ROUTES = {
  '/': ['text/html', GEO_MATRIX_PAGE],
  '/tz-frame.html': ['text/html', `<!doctype html><script>parent.postMessage({ kind: 'tz-frame', id: location.hash.slice(1), value: ${TZ_SNIPPET} }, '*');</script>`],
  '/tz-worker.js': ['application/javascript', `postMessage(${TZ_SNIPPET});`],
  '/tz-shared.js': ['application/javascript', `onconnect = (e) => e.ports[0].postMessage(${TZ_SNIPPET});`],
  '/tz-service.js': ['application/javascript', `self.addEventListener('install', () => self.skipWaiting()); self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim())); self.addEventListener('message', (e) => e.source.postMessage(${TZ_SNIPPET}));`],
};

/** Serve the consistency-matrix fixtures on localhost (a secure context, so ServiceWorker works). */
export function startGeoMatrixServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const route = GEO_MATRIX_ROUTES[(req.url || '/').split(/[?#]/)[0]];
      if (!route) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': route[0], 'Cache-Control': 'no-store' }).end(route[1]);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://localhost:${port}/`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

/** Run the native timezone / geolocation / WebRTC matrix in `ctx` and return the raw observations. */
export async function probeGeoMatrix(ctx, { timeout = 20000 } = {}) {
  const fixture = await startGeoMatrixServer();
  const page = await ctx.newPage();
  try {
    await page.goto(fixture.url, { waitUntil: 'domcontentloaded', timeout });
    const deadline = Date.now() + 30000;
    for (;;) {
      const raw = await page.evaluate(() => document.documentElement.dataset.matrix || null);
      if (raw) {
        const matrix = JSON.parse(raw);
        if (matrix.error) throw new Error(matrix.error);
        return matrix;
      }
      if (Date.now() > deadline) throw new Error('geo consistency matrix timed out');
      await page.waitForTimeout(250);
    }
  } finally {
    await page.close().catch(() => {});
    await fixture.close();
  }
}

export const GEO_MATRIX_CONTEXTS = ['main', 'iframe', 'crossOriginIframe', 'dedicated', 'shared', 'service'];

// ---------- harness ----------

function makeChecker(results) {
  return (name, ok, detail = '') => {
    const status = ok ? 'pass' : 'fail';
    results.push({ status, name, detail: String(detail) });
    return ok;
  };
}

async function withPage(ctx, url, { waitUntil = 'domcontentloaded', timeout = 25000, settle = 0 } = {}) {
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil, timeout });
    if (settle) await page.waitForTimeout(settle);
    return page;
  } catch (err) {
    await page.close().catch(() => {});
    throw err;
  }
}

async function runRemote(ctx, results, probes, { name, url, waitUntil, timeout = SITE_TIMEOUT_MS, settle, ready, probe, evaluate }) {
  const ck = makeChecker(results);
  let page = null;
  try {
    page = await withPage(ctx, url, { waitUntil, timeout, settle });
    if (ready) {
      await page.waitForFunction(ready, { timeout: SITE_READY_MS }).catch(() => {});
      await page.waitForTimeout(800);
    }
    const data = await page.evaluate(probe);
    probes[name] = data;
    const verdicts = evaluate(data);
    for (const v of verdicts) ck(`${name}: ${v.name}`, v.ok, v.detail || '');
  } catch (err) {
    results.push({ status: 'skip', name: `${name}: unreachable`, detail: (err?.message || String(err)).split('\n')[0] });
  } finally {
    await page?.close().catch(() => {});
  }
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.remote=true]     include remote detector sites
 * @param {boolean} [opts.strict=false]    treat skipped checks as release gate failure
 * @param {boolean} [opts.json=false]      suppress stdout text (caller prints structured JSON)
 * @param {boolean} [opts.quiet=false]     suppress per-check lines
 * @returns {Promise<{ok:boolean, strict:boolean, mode:string, kernel:string, vdisplay:object|null, results: Array, probes:object, passed:number, failed:number, skipped:number}>}
 */
export async function runFingerprint(opts = {}) {
  const { remote = true, strict = false, json = false, quiet = false, siteTimeoutMs = SITE_TIMEOUT_MS } = opts;
  const results = [];
  const probes = {};
  const ck = makeChecker(results);
  const profile = `${DEFAULT_PROFILE_DIR}-fingerprint-chrome`;
  const T = siteTimeoutMs;

  // Launch exactly like a new production profile (geo mode "auto"): one network plan, timezone and
  // coordinates applied natively through launch options, on a lease from the shared display pool.
  const geo = await resolveProfileGeo({ profileConfig: { geoMode: 'auto' } });
  let stealthMeta = null;
  const ctx = await launch(profile, {
    profileName: 'fingerprint-probe',
    downloadDir: path.join(profile, 'downloads'),
    crashpadDir: path.join(profile, 'crashpad'),
    contextOptions: geo.contextOptions,
  });
  try {
    stealthMeta = ctx.__stealth;
    if (!quiet && !json) {
      const s = ctx.__stealth;
      console.log(`\nmode=${s.mode}  kernel=${s.version}  vdisplay=${s.vdisplay ? `${s.vdisplay.width}x${s.vdisplay.height}@${s.vdisplay.scale}x` : 'off'}\n`);
    }

    // ---- 1. core (local page, needs secure context for userAgentData) ----
    let core = null;
    try {
      const page = await withPage(ctx, 'https://example.com/', { timeout: T });
      core = await page.evaluate(PROBE_CORE);
      core.workers = await page.evaluate(PROBE_WORKERS);
      await page.close().catch(() => {});
    } catch (err) {
      results.push({ status: 'skip', name: 'core: example.com unreachable', detail: (err?.message || '').split('\n')[0] });
    }

    if (core) {
      probes.core = core;
      ck('navigator.webdriver === false', core.webdriver === false, String(core.webdriver));
      ck('document.visibilityState === "visible"', core.visibilityState === 'visible', String(core.visibilityState));
      ck('UA has no "Headless"', !/Headless/.test(core.ua));
      ck('UA-CH brands include Google Chrome', hasChromeBrand(core.brands), JSON.stringify(brandSet(core.brands)));
      ck('UA-CH brands have no Headless', !hasHeadlessBrand(core.brands));
      const uaMajor = core.ua.match(/Chrome\/(\d+)/)?.[1];
      const hintMajor = core.brands?.find((b) => b.brand === GC)?.version;
      ck('UA major == UA-CH major', !!uaMajor && uaMajor === hintMajor, `${uaMajor} vs ${hintMajor}`);
      ck('UA-CH fullVersionList matches uaFullVersion', Array.isArray(core.heg?.fullVersionList) && core.heg.fullVersionList.some((b) => b.brand === GC && b.version === core.heg.uaFullVersion), `${core.heg?.uaFullVersion}`);
      ck('UA-CH formFactors includes Desktop', Array.isArray(core.heg?.formFactors) && core.heg.formFactors.includes('Desktop'), JSON.stringify(core.heg?.formFactors));
      ck('UA-CH platformVersion is non-empty', typeof core.heg?.platformVersion === 'string' && core.heg.platformVersion.length > 0, String(core.heg?.platformVersion));
      ck('DedicatedWorker brands include Google Chrome', hasChromeBrand(core.workers.dedicated?.brands), JSON.stringify(brandSet(core.workers.dedicated?.brands)));
      ck('DedicatedWorker formFactors includes Desktop', Array.isArray(core.workers.dedicated?.heg?.formFactors) && core.workers.dedicated.heg.formFactors.includes('Desktop'));
      ck('SharedWorker immediate (t=0ms) brands include Google Chrome', hasChromeBrand(core.workers.shared?.brandsImmediate), JSON.stringify(brandSet(core.workers.shared?.brandsImmediate)));
      ck('SharedWorker brands include Google Chrome', hasChromeBrand(core.workers.shared?.brands), JSON.stringify(brandSet(core.workers.shared?.brands)));
      ck('SharedWorker formFactors includes Desktop', Array.isArray(core.workers.shared?.heg?.formFactors) && core.workers.shared.heg.formFactors.includes('Desktop'));
      if (process.platform === 'darwin') {
        ck('WebAuthn platform authenticator (Touch ID / Passkey) available', core.uvpaa === true, String(core.uvpaa));
        ck('WebAuthn conditional mediation (Passkey autofill) available', core.conditionalMediation === true, String(core.conditionalMediation));
      }
      ck('window.chrome present', core.hasChrome);
      ck('plugins >= 3', core.plugins >= 3, String(core.plugins));
      ck('pdfViewerEnabled', core.pdfViewerEnabled === true);
      ck('WebGL renderer is hardware (not SwiftShader)', !!core.webglRenderer && !/SwiftShader/i.test(core.webglRenderer), String(core.webglRenderer));
      ck('Widevine CDM available', core.widevine === 'supported', core.widevine);
      ck('H.264 codec supported', core.h264 === 'probably' || core.h264 === 'maybe', String(core.h264));
      ck('H.264 MediaCapabilities supported', core.mediaCapH264 === true, String(core.mediaCapH264));
      ck('AAC codec supported', core.aac === 'probably' || core.aac === 'maybe', String(core.aac));
      ck('Font metrics distinct across system fonts', Boolean(core.fonts?.distinct), JSON.stringify(core.fonts?.widths));
      if (stealthMeta?.vdisplay?.scale === 2) {
        ck('devicePixelRatio === 2 (Retina vdisplay)', core.dpr === 2, String(core.dpr));
      }
      if (process.platform === 'darwin' && stealthMeta?.vdisplay) {
        ck('Display P3 color gamut supported', core.p3 === true, String(core.p3));
      }
      ck('screen is not headless default 800x600', !(core.screen[0] === 800 && core.screen[1] === 600), `${core.screen[0]}x${core.screen[1]}@${core.screen[2]}`);
      ck('inner < outer (real window chrome)', core.inner[1] < core.outer[1], `${core.inner[1]} < ${core.outer[1]}`);
    }

    // ---- 1b. native location / timezone / WebRTC consistency (local fixtures, zero JS patching) ----
    try {
      const matrix = await probeGeoMatrix(ctx, { timeout: T });
      probes.geoMatrix = { expectedTimezone: geo.state.timezoneId || null, geoStatus: geo.state.status, ...matrix };
      const observed = GEO_MATRIX_CONTEXTS.map((key) => `${key}=${matrix[key]?.tz || matrix[key]?.error || 'n/a'}`).join(' ');
      const consistent = GEO_MATRIX_CONTEXTS.every(
        (key) => matrix[key]?.tz && matrix[key].tz === matrix.main.tz && matrix[key].offset === matrix.main.offset,
      );
      ck('Timezone identical in main frame, iframes, DedicatedWorker, SharedWorker, ServiceWorker', consistent, observed);
      if (geo.state.timezoneId) {
        ck('Timezone matches the network egress location', sameTimezone(matrix.main.tz, geo.state.timezoneId), `${matrix.main.tz} vs ${geo.state.timezoneId} (${geo.state.ip})`);
      }
      ck('Geolocation permission defaults to "prompt"', matrix.geoPermission === 'prompt', String(matrix.geoPermission));
      const ice = Array.isArray(matrix.iceCandidates) ? matrix.iceCandidates : null;
      const udp = (ice || []).filter((c) => / udp /i.test(c));
      ck('WebRTC exposes no non-proxied UDP candidates', Boolean(ice) && udp.length === 0, ice ? `${ice.length} candidate(s), ${udp.length} udp` : 'gathering failed');
    } catch (err) {
      ck('Native location consistency matrix ran', false, (err?.message || String(err)).split('\n')[0]);
    }

    // ---- 2. HTTP-level Client Hints on main document ----
    await runRemote(ctx, results, probes, {
      name: 'httpbin',
      url: 'https://httpbin.org/headers',
      timeout: T,
      probe: PROBE_HTTP_HEADERS,
      evaluate: (h) => {
        if (!h) return [{ name: 'headers parsed', ok: false, detail: 'unparseable body' }];
        const sec = h['Sec-Ch-Ua'] || '';
        return [
          { name: 'HTTP Sec-Ch-Ua includes "Google Chrome"', ok: sec.includes(`"${GC}"`), detail: sec },
          { name: 'HTTP Sec-Ch-Ua has no "Headless"', ok: !/Headless/i.test(sec) },
          { name: 'HTTP User-Agent has no "Headless"', ok: !/Headless/i.test(h['User-Agent'] || '') },
        ];
      },
    });

    // ---- 3. background tab (CDP Target.createTarget path) first request ----
    // createBackgroundTab(url) navigates with its own default timeout, so create blank and
    // navigate here to keep the per-site budget uniform.
    try {
      const { createBackgroundTab } = await import('../index.mjs');
      const bg = await createBackgroundTab(ctx);
      await bg.goto('https://httpbin.org/headers', { waitUntil: 'domcontentloaded', timeout: T });
      const sec = await bg.evaluate(PROBE_BACKGROUND_TAB);
      await bg.close().catch(() => {});
      ck('background tab first-request Sec-Ch-Ua includes "Google Chrome"', typeof sec === 'string' && sec.includes(`"${GC}"`), String(sec));
    } catch (err) {
      results.push({ status: 'skip', name: 'background tab: unreachable', detail: (err?.message || '').split('\n')[0] });
    }

    // ---- 4. remote detectors ----
    if (remote) {
      await runRemote(ctx, results, probes, {
        name: 'sannysoft', url: 'https://bot.sannysoft.com/', settle: 3500, timeout: T,
        probe: SANNY,
        evaluate: (d) => (d.total === 0
          ? [{ name: 'table parsed', ok: false, detail: '0 rows' }]
          : [{ name: 'no warning/failed rows', ok: d.bad.length === 0, detail: d.bad.join(', ') || 'clean' }]),
      });

      await runRemote(ctx, results, probes, {
        name: 'rebrowser', url: 'https://bot-detector.rebrowser.net/',
        timeout: T,
        ready: () => document.querySelectorAll('table tr').length >= 10,
        probe: REBROWSER,
        evaluate: (d) => {
          if (d.total === 0) return [{ name: 'table parsed', ok: false, detail: '0 rows' }];
          const actionableYellow = (d.yellowDetails || [])
            .filter((y) => !(y.name === 'useragent' && /higher than the latest stable release/i.test(y.note)))
            .map((y) => y.name);
          const yellowDetail = actionableYellow.length > 0
            ? actionableYellow.join(', ')
            : (d.yellow.length > 0 ? `none (ignored ${d.yellow.join(', ')})` : 'none');
          return [
            { name: 'no red detections', ok: d.red.length === 0, detail: d.red.join(', ') || `${d.green.length} green` },
            { name: 'no yellow detections', ok: actionableYellow.length === 0, detail: yellowDetail },
            { name: 'runtimeEnableLeak green', ok: d.green.includes('runtimeEnableLeak') },
            { name: 'headless green', ok: d.green.includes('headless') },
            { name: 'nativeTampering green', ok: d.green.includes('nativeTampering') },
          ];
        },
      });

      await runRemote(ctx, results, probes, {
        name: 'deviceandbrowserinfo', url: 'https://deviceandbrowserinfo.com/are_you_a_bot',
        waitUntil: 'commit',
        timeout: Math.max(T, 30000),
        ready: () => Boolean(document.body && /You are (human|a bot)/i.test(document.body.innerText)),
        probe: DABI,
        evaluate: (d) => (d.parsed
          ? [{ name: 'isBot === false', ok: d.isBot === false, detail: d.flags.join(', ') || 'clean' }]
          : [{ name: 'result parsed', ok: false, detail: 'JSON not found' }]),
      });

      await runRemote(ctx, results, probes, {
        name: 'creepjs', url: 'https://abrahamjuliot.github.io/creepjs/', settle: 8000, timeout: T,
        probe: CREEP,
        evaluate: (d) => [
          { name: '0% headless', ok: d.headlessPct === 0, detail: `${d.headlessPct}%` },
          { name: '0% stealth', ok: d.stealthPct === 0, detail: `${d.stealthPct}%` },
          { name: 'ServiceWorker UA has no Headless', ok: !!d.swUa && !/Headless/i.test(d.swUa), detail: d.swUa || 'n/a' },
          { name: 'ServiceWorker userAgentData is Google Chrome', ok: !!d.swUad && /Google Chrome/i.test(d.swUad), detail: d.swUad || 'n/a' },
        ],
      });

      await runRemote(ctx, results, probes, {
        name: 'browserleaks', url: 'https://browserleaks.com/client-hints',
        timeout: T,
        ready: () => [...document.querySelectorAll('table tr')].some(
          (tr) => tr.cells.length >= 2 && tr.cells[0].innerText.trim() === 'Sec-CH-UA-Form-Factors' && tr.cells[1].innerText.trim().length > 0,
        ),
        probe: BROWSERLEAKS,
        evaluate: (rows) => [
          { name: 'Sec-CH-UA includes "Google Chrome"', ok: (rows['Sec-CH-UA'] || '').includes(`"${GC}"`), detail: rows['Sec-CH-UA'] || 'missing' },
          { name: 'Sec-CH-UA-Form-Factors is Desktop', ok: (rows['Sec-CH-UA-Form-Factors'] || '').includes('"Desktop"'), detail: rows['Sec-CH-UA-Form-Factors'] || 'missing' },
        ],
      });
    }
  } finally {
    await closeBrowserGracefully(ctx).catch(() => {});
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  const failed = results.filter((r) => r.status === 'fail').length;
  const skipped = results.filter((r) => r.status === 'skip').length;
  const ok = failed === 0 && (!strict || skipped === 0);

  if (!quiet && !json) {
    console.log('');
    for (const r of results) {
      const icon = r.status === 'pass' ? '✅' : r.status === 'fail' ? '❌' : '⏭️ ';
      console.log(`${icon} ${r.name}${r.detail ? `  (${r.detail})` : ''}`);
    }
  }
  return {
    ok,
    strict,
    mode: stealthMeta?.mode || null,
    kernel: stealthMeta?.version || null,
    vdisplay: stealthMeta?.vdisplay || null,
    results,
    probes,
    passed,
    failed,
    skipped,
  };
}
