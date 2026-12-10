// index.mjs — launch Playwright Chrome with desktop-consistent browser defaults.
//
// Why: Playwright drives Chrome for Testing over CDP. Out of the box that build leaks a
// few automation tells (navigator.webdriver, no "Google Chrome" UA-CH brand, no
// window.chrome.runtime, "HeadlessChrome" UA in headless), and a stale hard-coded
// userAgent in a script makes UA vs UA-CH client hints contradict each other.
//
// What this module does:
//   * runs the real desktop Google Chrome when installed (~/Applications, /Applications),
//     otherwise falls back to Playwright's Chrome for Testing;
//   * never passes --enable-automation, keeps --disable-blink-features=AutomationControlled;
//   * leaves viewport alone (viewport: null) so window.outer*/inner* look like a real window;
//   * injects a tiny, conservative init script:
//       - navigator.webdriver === false
//       - window.chrome.runtime present
//       - navigator.userAgentData advertises "Google Chrome" like a branded build
//       - (headless only) UA has no "Headless" and Notification.permission is "default";
//   * never overrides userAgent in headed mode (the engine's own UA is correct there).
//
// Usage:
//   import { launch } from 'stealth-browser';
//   const ctx = await launch('./data/my_profile', { headless: false });
//
// Env:
//   STEALTH_BROWSER=auto|chrome|chromium   (default auto: real Chrome if found)
//   STEALTH_CHROME_PATH=/path/to/Google Chrome   (explicit binary override)

import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REAL_CHROME_CANDIDATES = [
  process.env.STEALTH_CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  path.join(process.env.HOME || '', 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
].filter(Boolean);

function isExecutable(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolveBinary() {
  const mode = process.env.STEALTH_BROWSER || 'auto';
  const real = REAL_CHROME_CANDIDATES.find(isExecutable);
  if ((mode === 'auto' && real) || mode === 'chrome') {
    if (!real) throw new Error(`STEALTH_BROWSER=chrome but no Google Chrome found at ${REAL_CHROME_CANDIDATES.join(', ')}`);
    return { path: real, real: true };
  }
  const cft = chromium.executablePath();
  if (!isExecutable(cft)) throw new Error(`Playwright Chromium not found at ${cft}; run: npx playwright install chromium`);
  return { path: cft, real: false };
}

function binaryVersion(bin) {
  // "Google Chrome 159.0.8154.6" | "Google Chrome for Testing 159.0.8154.6"
  const out = execFileSync(bin, ['--version'], { encoding: 'utf8' }).trim();
  const m = out.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
  if (!m) throw new Error(`cannot parse Chrome version from "${out}"`);
  return { full: m[0], major: m[1], out };
}

export function browserInfo() {
  const bin = resolveBinary();
  const v = binaryVersion(bin.path);
  return { binary: bin.path, realChrome: bin.real, version: v.full, major: v.major, product: v.out };
}

// Runs inside every page before any page script.
function stealthInit({ major, full, headless }) {
  const define = (obj, prop, desc) => {
    try { Object.defineProperty(obj, prop, desc); } catch { /* ignore */ }
  };

  // 1. navigator.webdriver -> false. Real Chrome reports `false`, not `undefined`.
  if (navigator.webdriver !== false) {
    define(Navigator.prototype, 'webdriver', { configurable: true, enumerable: true, get: () => false });
  }

  // 2. window.chrome.runtime exists in desktop Chrome. It is missing when Chrome runs
  //    with --disable-extensions (Playwright's default) and no component extensions.
  if (window.chrome && !window.chrome.runtime) {
    define(window.chrome, 'runtime', { configurable: true, enumerable: true, writable: true, value: {} });
  }

  // 3. Client Hints: Chrome for Testing advertises only "Chromium". A branded desktop
  //    Chrome advertises "Google Chrome" first. Skip the proxy on real Chrome.
  const uad = navigator.userAgentData;
  if (uad && typeof uad.getHighEntropyValues === 'function' && !uad.brands.some((b) => b.brand === 'Google Chrome')) {
    const grease = uad.brands.find((b) => /not/i.test(b.brand)) || { brand: 'Not/A)Brand', version: '8' };
    const brands = [
      { brand: 'Google Chrome', version: major },
      { brand: grease.brand, version: grease.version },
      { brand: 'Chromium', version: major },
    ];
    const fullVersionList = [
      { brand: 'Google Chrome', version: full },
      { brand: grease.brand, version: grease.version.includes('.') ? grease.version : `${grease.version}.0.0.0` },
      { brand: 'Chromium', version: full },
    ];
    const proxy = new Proxy(uad, {
      get(target, prop) {
        if (prop === 'brands') return brands;
        if (prop === 'toJSON') return () => ({ brands, mobile: target.mobile });
        if (prop === 'getHighEntropyValues') {
          return (hints = []) => target.getHighEntropyValues(hints).then((values) => {
            const out = { ...values, brands };
            if (Array.isArray(values.fullVersionList)) out.fullVersionList = fullVersionList;
            return out;
          });
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    define(Navigator.prototype, 'userAgentData', {
      configurable: true,
      get() { return window.isSecureContext ? proxy : undefined; },
    });
  }

  // 4. Headless-only fixes. The UA string is patched at launch; these are page-visible.
  if (headless) {
    define(Notification, 'permission', { configurable: true, get: () => 'default' });
    try {
      const origQuery = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (desc) => (desc && desc.name === 'notifications' && !navigator.permissions.__stealthPatched)
        ? Promise.resolve({ state: 'prompt', onchange: null, __stealth: true })
        : origQuery(desc);
    } catch { /* ignore */ }
  }
}

/**
 * Launch a persistent Chromium context disguised as everyday desktop Chrome.
 * @param {string} userDataDir  profile directory (kept across runs)
 * @param {object} [opts]
 * @param {boolean} [opts.headless=false]
 * @param {string}  [opts.windowSize='1366,1000']
 * @param {string[]} [opts.args=[]]           extra Chrome args
 * @param {object}  [opts.contextOptions={}]  merged into launchPersistentContext options
 */
export async function launch(userDataDir, opts = {}) {
  const { headless = false, windowSize = '1366,1000', args = [], contextOptions = {} } = opts;
  const bin = resolveBinary();
  const v = binaryVersion(bin.path);

  const options = {
    headless,
    viewport: null,               // natural window metrics, no Emulation override
    acceptDownloads: true,
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--disable-blink-features=AutomationControlled',
      `--window-size=${windowSize}`,
      '--no-first-run',
      '--no-default-browser-check',
      ...args,
    ],
    ...(headless
      ? { userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v.major}.0.0.0 Safari/537.36` }
      : {}),
    ...contextOptions,
  };

  // Real Chrome: let it load its own component extensions (genuine chrome.runtime).
  if (bin.real) {
    options.executablePath = bin.path;
    options.ignoreDefaultArgs = [...options.ignoreDefaultArgs, '--disable-extensions'];
  } else {
    options.channel = 'chromium'; // full CfT binary, not the headless shell
  }

  const ctx = await chromium.launchPersistentContext(userDataDir, options);
  await ctx.addInitScript(stealthInit, { major: v.major, full: v.full, headless });
  ctx.__stealth = { binary: bin.path, realChrome: bin.real, version: v.full };
  return ctx;
}
