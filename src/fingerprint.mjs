// src/fingerprint.mjs — In-browser fingerprint & automation-detection regression suite.
//
// Runs against the real package launch path (bundled CfT + vdisplay + UA-CH bridge), so it
// validates kernel-level changes (CfT upgrades, re-signing, arg pruning) end to end.
//
// Each check yields { status: 'pass' | 'fail' | 'skip', name, detail }.
// Remote detector sites that are unreachable are reported as 'skip', NEVER 'fail', so a
// flaky network cannot be mistaken for a fingerprint regression.

import { launch, closeBrowserGracefully } from '../index.mjs';
import { DEFAULT_PROFILE_DIR } from './runtime.mjs';

const SITE_TIMEOUT_MS = 12000; // per-site navigation budget; unreachable sites skip fast
const SITE_READY_MS = 10000;    // extra wait for a site's JS to render its verdict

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
      const code = `onconnect = async (ev) => { const p = ev.ports[0]; const u = self.navigator.userAgentData; p.postMessage({ ua: self.navigator.userAgent, brands: u ? u.brands : null, heg: u ? await u.getHighEntropyValues(['formFactors', 'fullVersionList', 'platformVersion']).catch(() => null) : null }); };`;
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
  return {
    webdriver: navigator.webdriver,
    ua: navigator.userAgent,
    brands: uad ? uad.brands : null,
    heg,
    webglRenderer: gl ? (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) : null,
    plugins: navigator.plugins.length,
    pdfViewerEnabled: navigator.pdfViewerEnabled,
    widevine,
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
  const green = rows.filter((r) => r[0].includes('🟢')).map((r) => r[0].replace(/🟢\s*/, ''));
  return { total: rows.length, red, yellow, green };
};

const DABI = () => {
  const text = document.body.innerText;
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

async function runRemote(ctx, results, { name, url, waitUntil, timeout = SITE_TIMEOUT_MS, settle, ready, probe, evaluate, json }) {
  const ck = makeChecker(results);
  let page = null;
  try {
    page = await withPage(ctx, url, { waitUntil, timeout, settle });
    if (ready) {
      await page.waitForFunction(ready, { timeout: SITE_READY_MS }).catch(() => {});
      await page.waitForTimeout(800);
    }
    const data = await page.evaluate(probe);
    if (json) console.log(JSON.stringify({ site: name, ...data }, null, 2));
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
 * @param {boolean} [opts.headless=false]
 * @param {boolean} [opts.remote=true]     include remote detector sites
 * @param {boolean} [opts.json=false]      machine-readable output
 * @param {boolean} [opts.quiet=false]     suppress per-check lines
 * @returns {Promise<{results: Array, passed:number, failed:number, skipped:number}>}
 */
export async function runFingerprint(opts = {}) {
  const { headless = false, remote = true, json = false, quiet = false, siteTimeoutMs = SITE_TIMEOUT_MS } = opts;
  const results = [];
  const ck = makeChecker(results);
  const profile = `${DEFAULT_PROFILE_DIR}-fingerprint`;
  const T = siteTimeoutMs;

  const ctx = await launch(profile, { headless });
  try {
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
      if (json) console.log(JSON.stringify({ core }, null, 2));
      ck('navigator.webdriver === false', core.webdriver === false, String(core.webdriver));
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
      ck('SharedWorker brands include Google Chrome', hasChromeBrand(core.workers.shared?.brands), JSON.stringify(brandSet(core.workers.shared?.brands)));
      ck('SharedWorker formFactors includes Desktop', Array.isArray(core.workers.shared?.heg?.formFactors) && core.workers.shared.heg.formFactors.includes('Desktop'));
      ck('window.chrome present', core.hasChrome);
      ck('plugins >= 3', core.plugins >= 3, String(core.plugins));
      ck('pdfViewerEnabled', core.pdfViewerEnabled === true);
      ck('WebGL renderer is hardware (not SwiftShader)', !!core.webglRenderer && !/SwiftShader/i.test(core.webglRenderer), String(core.webglRenderer));
      ck('Widevine CDM available', core.widevine === 'supported', core.widevine);
      ck('screen is not headless default 800x600', !(core.screen[0] === 800 && core.screen[1] === 600), `${core.screen[0]}x${core.screen[1]}@${core.screen[2]}`);
      ck('inner < outer (real window chrome)', core.inner[1] < core.outer[1], `${core.inner[1]} < ${core.outer[1]}`);
    }

    // ---- 2. HTTP-level Client Hints on main document ----
    await runRemote(ctx, results, {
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
      json,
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
      await runRemote(ctx, results, {
        name: 'sannysoft', url: 'https://bot.sannysoft.com/', settle: 3500, timeout: T,
        probe: SANNY,
        evaluate: (d) => (d.total === 0
          ? [{ name: 'table parsed', ok: false, detail: '0 rows' }]
          : [{ name: 'no warning/failed rows', ok: d.bad.length === 0, detail: d.bad.join(', ') || 'clean' }]),
        json,
      });

      await runRemote(ctx, results, {
        name: 'rebrowser', url: 'https://bot-detector.rebrowser.net/',
        timeout: T,
        ready: () => document.querySelectorAll('table tr').length >= 10,
        probe: REBROWSER,
        evaluate: (d) => (d.total === 0
          ? [{ name: 'table parsed', ok: false, detail: '0 rows' }]
          : [
              { name: 'no red detections', ok: d.red.length === 0, detail: d.red.join(', ') || `${d.green.length} green` },
              { name: 'no yellow detections', ok: d.yellow.length === 0, detail: d.yellow.join(', ') || 'none' },
              { name: 'runtimeEnableLeak green', ok: d.green.includes('runtimeEnableLeak') },
              { name: 'headless green', ok: d.green.includes('headless') },
              { name: 'nativeTampering green', ok: d.green.includes('nativeTampering') },
            ]),
        json,
      });

      await runRemote(ctx, results, {
        name: 'deviceandbrowserinfo', url: 'https://deviceandbrowserinfo.com/are_you_a_bot',
        timeout: T,
        ready: () => /You are (human|a bot)/i.test(document.body.innerText),
        probe: DABI,
        evaluate: (d) => (d.parsed
          ? [{ name: 'isBot === false', ok: d.isBot === false, detail: d.flags.join(', ') || 'clean' }]
          : [{ name: 'result parsed', ok: false, detail: 'JSON not found' }]),
        json,
      });

      await runRemote(ctx, results, {
        name: 'creepjs', url: 'https://abrahamjuliot.github.io/creepjs/', settle: 8000, timeout: T,
        probe: CREEP,
        evaluate: (d) => [
          { name: '0% headless', ok: d.headlessPct === 0, detail: `${d.headlessPct}%` },
          { name: '0% stealth', ok: d.stealthPct === 0, detail: `${d.stealthPct}%` },
          { name: 'ServiceWorker UA has no Headless', ok: !!d.swUa && !/Headless/i.test(d.swUa), detail: d.swUa || 'n/a' },
          { name: 'ServiceWorker userAgentData is Google Chrome', ok: !!d.swUad && /Google Chrome/i.test(d.swUad), detail: d.swUad || 'n/a' },
        ],
        json,
      });

      await runRemote(ctx, results, {
        name: 'browserleaks', url: 'https://browserleaks.com/client-hints',
        timeout: T,
        ready: () => document.querySelectorAll('table tr').length >= 5,
        probe: BROWSERLEAKS,
        evaluate: (rows) => [
          { name: 'Sec-CH-UA includes "Google Chrome"', ok: (rows['Sec-CH-UA'] || '').includes(`"${GC}"`), detail: rows['Sec-CH-UA'] || 'missing' },
          { name: 'Sec-CH-UA-Form-Factors is Desktop', ok: (rows['Sec-CH-UA-Form-Factors'] || '').includes('"Desktop"'), detail: rows['Sec-CH-UA-Form-Factors'] || 'missing' },
        ],
        json,
      });
    }
  } finally {
    await closeBrowserGracefully(ctx).catch(() => {});
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  const failed = results.filter((r) => r.status === 'fail').length;
  const skipped = results.filter((r) => r.status === 'skip').length;

  if (!quiet && !json) {
    console.log('');
    for (const r of results) {
      const icon = r.status === 'pass' ? '✅' : r.status === 'fail' ? '❌' : '⏭️ ';
      console.log(`${icon} ${r.name}${r.detail ? `  (${r.detail})` : ''}`);
    }
  }
  return { results, passed, failed, skipped };
}
