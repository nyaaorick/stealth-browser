// index.mjs — launch Playwright Chrome with desktop-consistent browser defaults.
//
// Why: Playwright drives Chrome for Testing over CDP. Out of the box, headless/CfT builds
// expose several automation tells (navigator.webdriver, missing "Google Chrome" UA-CH brand,
// missing window.chrome.runtime, "HeadlessChrome" UA in headless), while passing Playwright's
// built-in `userAgent` option synthesizes incorrect UA-CH metadata (wrong CPU arch / OS version)
// and blanks User-Agent Client Hints inside Web Workers.
//
// What this module does (Host-faithful approach):
//   * runs the real desktop Google Chrome when installed, otherwise falls back to Playwright's
//     full Chrome for Testing binary (never chrome-headless-shell);
//   * strips fingerprintable Playwright default switches (popup-blocking, force sRGB, field
//     trials, component updates, default apps, SwiftShader on GPU hosts, extension blocking on
//     real Chrome), enables macOS sandbox (avoiding --no-sandbox banner), and overrides
//     --disable-features down to the minimal Playwright-required set so native Chrome behavior
//     (e.g. ThirdPartyStoragePartitioning, Display P3, popup blocker, Widevine) stays intact;
//   * safely merges launch args / ignoreDefaultArgs without clobbering stealth flags;
//   * leaves viewport alone (viewport: null) and defaults windowSize to null in headed mode so
//     Chrome uses natural OS window geometry without screen clamping;
//   * keeps real Chrome headed mode untouched (100% native UA & Client Hints);
//   * in headless or CfT modes (when caller does not supply a custom UA), aligns HTTP & JS
//     User-Agent + Client Hints across main frames, iframes, new tabs, popups, and Workers via
//     CDP Emulation.setUserAgentOverride with real host metadata and Chromium's GREASE brands;
//   * injects a minimal, prototype-preserving init script (and evaluates it on initial
//     already-open pages) with native-compatible descriptors and zero leaked marker properties.
//
// Usage:
//   import { launch, browserInfo } from 'stealth-browser';
//   const ctx = await launch('./data/my_profile', { headless: false });
//
// Env:
//   STEALTH_BROWSER=auto|chrome|chromium         (default auto: real Chrome if found)
//   STEALTH_CHROME_PATH=/path/to/Google Chrome   (explicit binary override; fails fast if invalid)

import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VALID_MODES = new Set(['auto', 'chrome', 'chromium']);
const COMMA_MERGED_SWITCHES = new Set([
  '--disable-blink-features',
  '--enable-blink-features',
  '--disable-features',
  '--enable-features',
]);
const DEFAULT_HEADLESS_WINDOW_SIZE = '1440,900';

// Playwright default switches removed to stay Host-faithful (exact-string matches).
// Playwright's operational switches remain intact: --password-store=basic, --use-mock-keychain
// (prevent macOS Keychain modal), --no-first-run, --no-default-browser-check,
// --disable-search-engine-choice-screen, --disable-background-timer-throttling,
// --disable-backgrounding-occluded-windows, --disable-renderer-backgrounding (keep background
// windows responsive), --allow-pre-commit-input, --disable-ipc-flooding-protection,
// --disable-hang-monitor, --disable-prompt-on-repost, --disable-infobars, --disable-sync,
// and headless --blink-settings (desktop hover/pointer media queries).
const HOST_FAITHFUL_IGNORE_ARGS = [
  '--enable-automation',                         // legacy automation banner/flag guard
  '--disable-popup-blocking',                    // restore real popup blocker (ungestured window.open -> null)
  '--disable-field-trial-config',                // restore native Finch feature config
  '--disable-component-update',                  // allow Widevine CDM / CRLSet component updates
  '--disable-default-apps',                      // remove test-only default-app suppression
  '--force-color-profile=srgb',                  // restore native Display P3 color gamut on macOS
  '--disable-breakpad',                          // match normal desktop crash-reporter config
  '--metrics-recording-only',                    // match normal desktop metrics mode
  '--unsafely-disable-devtools-self-xss-warnings', // remove DevTools automation tell
];

// Minimal --disable-features set required for Playwright API stability (overrides Playwright's
// 16-item --disable-features switch via Chromium's last-wins CommandLine switch map, restoring
// native ThirdPartyStoragePartitioning, HttpsUpgrades, LensOverlay, OptimizationHints, etc.).
const PLAYWRIGHT_MINIMAL_DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync',       // prevents beforeunload races on page.close/navigation
  'DestroyProfileOnBrowserClose',                // prevents premature profile teardown on last-tab close
  'PaintHolding',                                // prevents stale screenshots/swallowed input post-nav
  'AvoidCorsURLLoaderRestartOnRedirect',         // prevents page.route() ERR_ABORTED on CORS redirects
];

const VERSION_TIMEOUT_MS = 5000;
const versionCache = new Map();
let cachedPlatformVersion;

function safeHomedir() {
  try {
    const home = os.homedir();
    return home && path.isAbsolute(home) ? home : '';
  } catch {
    return '';
  }
}

function normalizeBinaryPath(raw) {
  let p = String(raw).trim();
  if (!p) return '';
  if (p === '~' || p.startsWith('~/') || (process.platform === 'win32' && p.startsWith('~\\'))) {
    const home = safeHomedir();
    if (home) p = path.join(home, p.slice(2));
  }
  if (process.platform === 'darwin') {
    const trimmed = p.replace(/\/+$/, '');
    if (/\.app$/i.test(trimmed)) {
      try {
        if (fs.statSync(trimmed).isDirectory()) {
          const appName = path.basename(trimmed).replace(/\.app$/i, '');
          const derived = path.join(trimmed, 'Contents', 'MacOS', appName);
          if (isExecutable(derived)) return derived;
          const fallback = path.join(trimmed, 'Contents', 'MacOS', 'Google Chrome');
          if (isExecutable(fallback)) return fallback;
          return derived;
        }
      } catch {
        // Let caller report missing path cleanly.
      }
    }
  }
  return p;
}

function isExecutable(p) {
  if (!p) return false;
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getRealChromeCandidates() {
  const candidates = [];
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    const home = safeHomedir();
    if (home) {
      candidates.push(path.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'));
    }
  } else if (process.platform === 'linux') {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/opt/google/chrome/google-chrome',
      '/opt/google/chrome/chrome',
    );
  } else if (process.platform === 'win32') {
    const bases = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    for (const base of bases) {
      candidates.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  }
  return [...new Set(candidates)];
}

function describeInvalidPath(raw, normalized) {
  const shown = normalized && normalized !== raw ? `"${raw}" (resolved to "${normalized}")` : `"${raw}"`;
  try {
    const st = fs.statSync(normalized);
    if (!st.isFile()) return `${shown} is not a regular file`;
    return `${shown} is not executable`;
  } catch {
    return `${shown} does not exist`;
  }
}

function resolveBinary() {
  const rawMode = process.env.STEALTH_BROWSER;
  const mode = (rawMode ?? 'auto').trim().toLowerCase() || 'auto';
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid STEALTH_BROWSER="${rawMode}"; expected "auto", "chrome", or "chromium"`);
  }

  const rawOverride = process.env.STEALTH_CHROME_PATH;
  const hasOverride = typeof rawOverride === 'string' && rawOverride.trim().length > 0;
  if (hasOverride && mode !== 'chromium') {
    const normalized = normalizeBinaryPath(rawOverride);
    if (!isExecutable(normalized)) {
      throw new Error(`Invalid STEALTH_CHROME_PATH: ${describeInvalidPath(rawOverride, normalized)}`);
    }
    return { path: normalized, real: null, explicitPath: true };
  }

  const candidates = getRealChromeCandidates();
  const real = candidates.find(isExecutable);
  if ((mode === 'auto' && real) || mode === 'chrome') {
    if (!real) {
      throw new Error(`STEALTH_BROWSER=chrome but no Google Chrome found at ${candidates.join(', ') || '(no default paths for platform)'}`);
    }
    return { path: real, real: true };
  }

  const cft = chromium.executablePath();
  if (!isExecutable(cft)) {
    throw new Error(`Playwright Chromium not found at ${cft}; run: npx playwright install chromium`);
  }
  return { path: cft, real: false };
}

function readWindowsChromeVersion(bin) {
  try {
    const dir = path.dirname(bin);
    const matches = fs.readdirSync(dir)
      .filter((name) => /^\d+\.\d+\.\d+\.\d+$/.test(name))
      .filter((name) => {
        try {
          return fs.statSync(path.join(dir, name, 'chrome.dll')).isFile();
        } catch {
          return false;
        }
      })
      .sort((a, b) => {
        const pa = a.split('.').map(Number);
        const pb = b.split('.').map(Number);
        for (let i = 0; i < 4; i++) {
          if (pa[i] !== pb[i]) return pb[i] - pa[i];
        }
        return 0;
      });
    if (matches.length > 0) {
      const full = matches[0];
      return { full, major: full.split('.')[0], out: `Google Chrome ${full}` };
    }
  } catch {
    // Fall through to standard error.
  }
  return null;
}

function binaryVersion(bin) {
  let cacheKey = null;
  try {
    const st = fs.statSync(bin);
    cacheKey = `${bin}\0${st.mtimeMs}\0${st.size}`;
    const cached = versionCache.get(cacheKey);
    if (cached) return { ...cached };
  } catch {
    // Proceed without cache; execFileSync will report the error.
  }

  let out = '';
  try {
    // "Google Chrome 159.0.8154.59" | "Google Chrome for Testing 159.0.8154.6"
    out = execFileSync(bin, ['--version'], {
      encoding: 'utf8',
      timeout: VERSION_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
  } catch (err) {
    if (process.platform === 'win32') {
      const winVer = readWindowsChromeVersion(bin);
      if (winVer) {
        if (cacheKey) versionCache.set(cacheKey, winVer);
        return { ...winVer };
      }
    }
    if (err?.code === 'ETIMEDOUT') {
      throw new Error(`Timed out after ${VERSION_TIMEOUT_MS}ms reading version from "${bin}"`);
    }
    const stderr = typeof err?.stderr === 'string' ? err.stderr.trim().slice(0, 200) : '';
    throw new Error(`Failed to read Chrome version from "${bin}": ${err?.message || err}${stderr ? ` (${stderr})` : ''}`);
  }

  const m = out.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
  if (!m) {
    if (process.platform === 'win32') {
      const winVer = readWindowsChromeVersion(bin);
      if (winVer) {
        if (cacheKey) versionCache.set(cacheKey, winVer);
        return { ...winVer };
      }
    }
    throw new Error(`cannot parse Chrome version from "${out}"`);
  }

  const info = { full: m[0], major: m[1], out };
  if (cacheKey) versionCache.set(cacheKey, info);
  return { ...info };
}

function getHostPlatformVersion() {
  if (cachedPlatformVersion !== undefined) return cachedPlatformVersion;
  if (process.platform === 'darwin') {
    try {
      const ver = execFileSync('sw_vers', ['-productVersion'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      cachedPlatformVersion = /^\d+(\.\d+)*$/.test(ver) ? ver : '';
    } catch {
      cachedPlatformVersion = '';
    }
  } else if (process.platform === 'win32') {
    const parts = os.release().split('.').map(Number);
    const build = parts[2] || 0;
    cachedPlatformVersion = build >= 22000 ? '15.0.0' : '10.0.0';
  } else {
    // Chromium natively reports an empty platformVersion on Linux.
    cachedPlatformVersion = '';
  }
  return cachedPlatformVersion;
}

function buildReducedUserAgent(major, platform = process.platform) {
  const osToken = platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

// Mirrors Chromium's GenerateBrandVersionList (components/embedder_support/user_agent_utils.cc)
// so GREASE brand, version, and slot permutation match genuine desktop Chrome for the major version.
function buildBrandLists(major, full) {
  const seed = Number.parseInt(major, 10) || 120;
  const greasyChars = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
  const greasedVersions = ['8', '99', '24'];
  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  const greaseBrand = `Not${greasyChars[seed % greasyChars.length]}A${greasyChars[(seed + 1) % greasyChars.length]}Brand`;
  const greaseVersion = greasedVersions[seed % greasedVersions.length];
  const order = orders[seed % orders.length];

  const shortItems = [
    { brand: greaseBrand, version: greaseVersion },
    { brand: 'Chromium', version: String(major) },
    { brand: 'Google Chrome', version: String(major) },
  ];
  const fullItems = [
    { brand: greaseBrand, version: `${greaseVersion}.0.0.0` },
    { brand: 'Chromium', version: String(full) },
    { brand: 'Google Chrome', version: String(full) },
  ];
  const brands = new Array(3);
  const fullVersionList = new Array(3);
  for (let i = 0; i < 3; i++) {
    brands[order[i]] = shortItems[i];
    fullVersionList[order[i]] = fullItems[i];
  }
  return { brands, fullVersionList };
}

function buildUserAgentMetadata(major, full) {
  const { brands, fullVersionList } = buildBrandLists(major, full);
  const platform = process.platform === 'darwin'
    ? 'macOS'
    : process.platform === 'win32'
      ? 'Windows'
      : 'Linux';
  const architecture = process.arch === 'arm64' || process.arch === 'arm' ? 'arm' : 'x86';
  const bitness = process.arch === 'ia32' || process.arch === 'arm' ? '32' : '64';
  return {
    brands,
    fullVersionList,
    fullVersion: String(full),
    platform,
    platformVersion: getHostPlatformVersion(),
    architecture,
    model: '',
    mobile: false,
    bitness,
    wow64: false,
  };
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function normalizeWindowSize(windowSize) {
  if (windowSize === null || windowSize === false) return null;
  if (typeof windowSize === 'string') {
    const m = windowSize.match(/^\s*(\d+)\s*,\s*(\d+)\s*$/);
    if (!m || Number(m[1]) <= 0 || Number(m[2]) <= 0) {
      throw new RangeError(`Invalid windowSize "${windowSize}"; expected "width,height" with positive integers (e.g. "1366,1000")`);
    }
    return `${Number(m[1])},${Number(m[2])}`;
  }
  if (isPlainObject(windowSize)) {
    const { width, height } = windowSize;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new RangeError('Invalid windowSize object; expected positive integer { width, height }');
    }
    return `${width},${height}`;
  }
  throw new TypeError('windowSize must be a "width,height" string, { width, height } object, or null/false');
}

function mergeArgs(argLists) {
  const entries = [];
  const commaIndexes = new Map();
  const keyIndexes = new Map();
  const flagSet = new Set();

  for (const list of argLists) {
    if (!list) continue;
    for (const rawArg of list) {
      const arg = String(rawArg);
      const eq = arg.indexOf('=');
      if (arg.startsWith('--') && eq > 2) {
        const key = arg.slice(0, eq).toLowerCase();
        const rawKey = arg.slice(0, eq);
        const val = arg.slice(eq + 1);
        if (COMMA_MERGED_SWITCHES.has(key)) {
          const tokens = val.split(',').map((t) => t.trim()).filter(Boolean);
          const existingIdx = commaIndexes.get(key);
          if (existingIdx !== undefined) {
            const entry = entries[existingIdx];
            for (const tok of tokens) {
              if (!entry.tokens.includes(tok)) entry.tokens.push(tok);
            }
          } else {
            commaIndexes.set(key, entries.length);
            entries.push({ kind: 'comma', rawKey, tokens: [...new Set(tokens)] });
          }
        } else {
          const existingIdx = keyIndexes.get(key);
          if (existingIdx !== undefined) {
            entries[existingIdx] = { kind: 'raw', value: arg };
          } else {
            keyIndexes.set(key, entries.length);
            entries.push({ kind: 'raw', value: arg });
          }
        }
      } else {
        if (!flagSet.has(arg)) {
          flagSet.add(arg);
          entries.push({ kind: 'raw', value: arg });
        }
      }
    }
  }

  return entries.map((e) => (e.kind === 'comma' ? `${e.rawKey}=${e.tokens.join(',')}` : e.value));
}

function hasSwitch(args, switchName) {
  const prefix = `${switchName.toLowerCase()}=`;
  return args.some((a) => a.toLowerCase().startsWith(prefix));
}

export function browserInfo() {
  const bin = resolveBinary();
  const v = binaryVersion(bin.path);
  const realChrome = bin.real ?? !/Chrome for Testing/i.test(v.out);
  return { binary: bin.path, realChrome, version: v.full, major: v.major, product: v.out };
}

// Runs inside every page before any page script (and on already-open initial pages).
function stealthInit({ major, full, headless, chromeRuntimeShim }) {
  const define = (obj, prop, desc) => {
    try { Object.defineProperty(obj, prop, desc); } catch { /* ignore */ }
  };

  // 1. navigator.webdriver -> false (native prototype getter wrapped in Proxy to preserve
  //    [native code] stringification, .name, enumerable, and Navigator receiver brand checks).
  if (navigator.webdriver !== false) {
    if (Object.prototype.hasOwnProperty.call(navigator, 'webdriver')) {
      try { delete navigator.webdriver; } catch { /* ignore */ }
    }
    const wdDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver');
    const getter = wdDesc?.get
      ? new Proxy(wdDesc.get, {
          apply(target, thisArg, args) {
            Reflect.apply(target, thisArg, args);
            return false;
          },
        })
      : function webdriver() { return false; };
    define(Navigator.prototype, 'webdriver', {
      configurable: true,
      enumerable: wdDesc ? wdDesc.enumerable : true,
      get: getter,
    });
  }

  // 2. Optional opt-in shim for legacy checks expecting window.chrome.runtime on every origin.
  //    Disabled by default (Host-faithful): real desktop Chrome only exposes chrome.runtime on
  //    origins matching an installed extension's externally_connectable manifest.
  if (chromeRuntimeShim) {
    if (typeof window.chrome === 'undefined') {
      define(window, 'chrome', { configurable: true, enumerable: true, writable: true, value: {} });
    }
    if (window.chrome && !window.chrome.runtime) {
      define(window.chrome, 'runtime', { configurable: true, enumerable: true, writable: true, value: {} });
    }
  }

  // 3. Defense-in-depth Client Hints fallback: when CDP metadata is active this is a no-op
  //    (brands already include "Google Chrome" and no "Headless"). If a popup races CDP,
  //    patch NavigatorUAData.prototype directly via Proxy-wrapped native methods so
  //    navigator.userAgentData remains a genuine Blink NavigatorUAData with toJSON().platform.
  const uad = navigator.userAgentData;
  const rawBrands = Array.isArray(uad?.brands) ? uad.brands : [];
  const hasGoogleChrome = rawBrands.some((b) => b.brand === 'Google Chrome');
  const hasHeadless = rawBrands.some((b) => /headless/i.test(b.brand));
  if (uad && typeof uad.getHighEntropyValues === 'function' && (!hasGoogleChrome || hasHeadless)) {
    const uadProto = Object.getPrototypeOf(uad);
    const brandsDesc = uadProto && Object.getOwnPropertyDescriptor(uadProto, 'brands');
    const toJSONDesc = uadProto && Object.getOwnPropertyDescriptor(uadProto, 'toJSON');
    const ghevDesc = uadProto && Object.getOwnPropertyDescriptor(uadProto, 'getHighEntropyValues');

    if (brandsDesc?.get && brandsDesc.configurable && toJSONDesc?.value && ghevDesc?.value) {
      const cleaned = rawBrands
        .map((b) => (/headless/i.test(b.brand)
          ? { brand: 'Google Chrome', version: String(major) }
          : { brand: b.brand, version: b.brand === 'Chromium' ? String(major) : String(b.version) }))
        .filter((b, idx, arr) => arr.findIndex((x) => x.brand === b.brand) === idx);

      let list;
      if (cleaned.length === 0) {
        list = [
          { brand: 'Google Chrome', version: String(major) },
          { brand: 'Not/A)Brand', version: '8' },
          { brand: 'Chromium', version: String(major) },
        ];
      } else {
        list = cleaned.some((b) => b.brand === 'Google Chrome')
          ? cleaned
          : [{ brand: 'Google Chrome', version: String(major) }, ...cleaned];
        if (!list.some((b) => b.brand === 'Chromium')) {
          list.push({ brand: 'Chromium', version: String(major) });
        }
      }

      const frozenBrands = Object.freeze(list.map((b) => Object.freeze({ brand: b.brand, version: b.version })));
      const cloneBrands = (arr) => arr.map((b) => ({ brand: b.brand, version: b.version }));
      const buildFullVersionList = (origFull) => {
        const origGrease = Array.isArray(origFull) ? origFull.find((b) => !/chrom/i.test(b.brand)) : null;
        return frozenBrands.map((b) => {
          if (b.brand === 'Google Chrome' || b.brand === 'Chromium') {
            return { brand: b.brand, version: String(full) };
          }
          if (origGrease && origGrease.brand === b.brand) {
            return { brand: origGrease.brand, version: origGrease.version };
          }
          return { brand: b.brand, version: b.version.includes('.') ? b.version : `${b.version}.0.0.0` };
        });
      };

      define(uadProto, 'brands', {
        configurable: true,
        enumerable: brandsDesc.enumerable,
        get: new Proxy(brandsDesc.get, {
          apply(target, thisArg, args) {
            Reflect.apply(target, thisArg, args);
            return frozenBrands;
          },
        }),
      });

      if (toJSONDesc.configurable) {
        define(uadProto, 'toJSON', {
          configurable: true,
          enumerable: toJSONDesc.enumerable,
          writable: toJSONDesc.writable,
          value: new Proxy(toJSONDesc.value, {
            apply(target, thisArg, args) {
              const res = Reflect.apply(target, thisArg, args);
              return { ...res, brands: cloneBrands(frozenBrands) };
            },
          }),
        });
      }

      if (ghevDesc.configurable) {
        define(uadProto, 'getHighEntropyValues', {
          configurable: true,
          enumerable: ghevDesc.enumerable,
          writable: ghevDesc.writable,
          value: new Proxy(ghevDesc.value, {
            apply(target, thisArg, args) {
              return Reflect.apply(target, thisArg, args).then((values) => {
                const out = { ...values, brands: cloneBrands(frozenBrands) };
                if (Array.isArray(values.fullVersionList)) {
                  out.fullVersionList = buildFullVersionList(values.fullVersionList);
                }
                if ('uaFullVersion' in values && !values.uaFullVersion) {
                  out.uaFullVersion = String(full);
                }
                return out;
              });
            },
          }),
        });
      }
    }
  }

  // 4. Headless-only notification permission consistency: only map headless-default 'denied'
  //    to 'default'/'prompt' while preserving real PermissionStatus (EventTarget) instances,
  //    'granted' state, native descriptors, and zero custom marker properties.
  if (headless) {
    if (typeof Notification !== 'undefined') {
      const notifDesc = Object.getOwnPropertyDescriptor(Notification, 'permission');
      if (notifDesc?.get && notifDesc.configurable) {
        define(Notification, 'permission', {
          configurable: true,
          enumerable: notifDesc.enumerable,
          get: new Proxy(notifDesc.get, {
            apply(target, thisArg, args) {
              const real = Reflect.apply(target, thisArg, args);
              return real === 'denied' ? 'default' : real;
            },
          }),
        });
      }
    }

    try {
      const permsProto = navigator.permissions && Object.getPrototypeOf(navigator.permissions);
      const queryDesc = permsProto && Object.getOwnPropertyDescriptor(permsProto, 'query');
      const statusProto = typeof PermissionStatus !== 'undefined' ? PermissionStatus.prototype : null;
      const stateDesc = statusProto && Object.getOwnPropertyDescriptor(statusProto, 'state');

      if (typeof queryDesc?.value === 'function' && queryDesc.configurable && stateDesc?.get && stateDesc.configurable) {
        const patchedStatuses = new WeakSet();
        define(statusProto, 'state', {
          configurable: true,
          enumerable: stateDesc.enumerable,
          get: new Proxy(stateDesc.get, {
            apply(target, thisArg, args) {
              const real = Reflect.apply(target, thisArg, args);
              return patchedStatuses.has(thisArg) && real === 'denied' ? 'prompt' : real;
            },
          }),
        });
        define(permsProto, 'query', {
          configurable: true,
          enumerable: queryDesc.enumerable,
          writable: queryDesc.writable,
          value: new Proxy(queryDesc.value, {
            apply(target, thisArg, args) {
              const promise = Reflect.apply(target, thisArg, args);
              const desc = args[0];
              if (desc && typeof desc === 'object' && desc.name === 'notifications') {
                return promise.then((status) => {
                  if (status && Reflect.apply(stateDesc.get, status, []) === 'denied') {
                    patchedStatuses.add(status);
                  }
                  return status;
                });
              }
              return promise;
            },
          }),
        });
      }
    } catch { /* ignore */ }
  }
}

async function attachCdpUserAgentOverride(ctx, overrideParams) {
  const pending = new Map();

  const applyToTarget = (target) => {
    if (!target) return Promise.resolve();
    if (typeof target.isClosed === 'function' && target.isClosed()) return Promise.resolve();
    const existing = pending.get(target);
    if (existing) return existing;

    const job = (async () => {
      const cdp = await ctx.newCDPSession(target);
      if (typeof target.once === 'function') {
        target.once('close', () => { pending.delete(target); });
      }
      await cdp.send('Emulation.setUserAgentOverride', overrideParams);
      return cdp;
    })().catch((err) => {
      pending.delete(target);
      throw err;
    });

    pending.set(target, job);
    return job;
  };

  for (const page of ctx.pages()) {
    await applyToTarget(page);
  }
  for (const sw of ctx.serviceWorkers()) {
    await applyToTarget(sw).catch(() => {});
  }

  // Wrap ctx.newPage so the in-flight CDP override completes BEFORE newPage() resolves.
  const origNewPage = ctx.newPage.bind(ctx);
  ctx.newPage = async (...pageArgs) => {
    const page = await origNewPage(...pageArgs);
    await applyToTarget(page).catch(() => {});
    return page;
  };

  ctx.on('page', (page) => {
    applyToTarget(page).catch(() => {});
  });
  ctx.on('serviceworker', (sw) => {
    applyToTarget(sw).catch(() => {});
  });
}

/**
 * Launch a persistent Chromium context with Host-faithful desktop browser defaults.
 * @param {string} userDataDir  profile directory (kept across runs; "" uses a temp profile)
 * @param {object} [opts]
 * @param {boolean} [opts.headless=false]
 * @param {string|{width:number,height:number}|null|false} [opts.windowSize]
 *        Defaults to null in headed mode (natural OS window geometry) and '1440,900' in headless.
 * @param {boolean} [opts.chromeRuntimeShim=false]  opt-in empty window.chrome.runtime shim for legacy checks
 * @param {string[]} [opts.args=[]]           extra Chrome args
 * @param {object}  [opts.contextOptions={}]  merged into launchPersistentContext options
 */
export async function launch(userDataDir, opts = {}) {
  if (typeof userDataDir !== 'string' || userDataDir.includes('\0')) {
    throw new TypeError('userDataDir must be a valid path string');
  }
  if (!isPlainObject(opts)) {
    throw new TypeError('opts must be a plain object');
  }

  const {
    headless = false,
    windowSize,
    chromeRuntimeShim = false,
    args = [],
    contextOptions = {},
  } = opts;
  if (!isPlainObject(contextOptions)) {
    throw new TypeError('opts.contextOptions must be a plain object');
  }
  if (typeof chromeRuntimeShim !== 'boolean') {
    throw new TypeError('opts.chromeRuntimeShim must be a boolean');
  }
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
    throw new TypeError('opts.args must be a string[]');
  }

  const {
    args: ctxArgs,
    ignoreDefaultArgs: ctxIgnoreDefaultArgs,
    executablePath: ctxExecutablePath,
    channel: ctxChannel,
    headless: ctxHeadless,
    ...restContextOptions
  } = contextOptions;

  if (ctxArgs !== undefined && (!Array.isArray(ctxArgs) || !ctxArgs.every((a) => typeof a === 'string'))) {
    throw new TypeError('contextOptions.args must be a string[]');
  }
  if (
    ctxIgnoreDefaultArgs !== undefined
    && typeof ctxIgnoreDefaultArgs !== 'boolean'
    && (!Array.isArray(ctxIgnoreDefaultArgs) || !ctxIgnoreDefaultArgs.every((a) => typeof a === 'string'))
  ) {
    throw new TypeError('contextOptions.ignoreDefaultArgs must be a boolean or string[]');
  }
  if (ctxExecutablePath && ctxChannel) {
    throw new Error('contextOptions cannot specify both "executablePath" and "channel"');
  }

  const effectiveHeadless = ctxHeadless ?? headless;
  if (typeof effectiveHeadless !== 'boolean') {
    throw new TypeError('headless must be a boolean');
  }

  const effectiveWindowSize = windowSize === undefined
    ? (effectiveHeadless ? DEFAULT_HEADLESS_WINDOW_SIZE : null)
    : windowSize;
  const normalizedWindowSize = normalizeWindowSize(effectiveWindowSize);

  let bin;
  let v;
  if (ctxExecutablePath !== undefined) {
    if (typeof ctxExecutablePath !== 'string' || !ctxExecutablePath.trim()) {
      throw new TypeError('contextOptions.executablePath must be a non-empty string');
    }
    const normalized = normalizeBinaryPath(ctxExecutablePath);
    if (!isExecutable(normalized)) {
      throw new Error(`Invalid contextOptions.executablePath: ${describeInvalidPath(ctxExecutablePath, normalized)}`);
    }
    v = binaryVersion(normalized);
    bin = { path: normalized, real: !/Chrome for Testing/i.test(v.out), explicitPath: true };
  } else if (ctxChannel !== undefined) {
    if (ctxChannel === 'chromium') {
      const cft = chromium.executablePath();
      if (!isExecutable(cft)) {
        throw new Error(`Playwright Chromium not found at ${cft}; run: npx playwright install chromium`);
      }
      bin = { path: cft, real: false, explicitPath: false };
      v = binaryVersion(bin.path);
    } else {
      throw new Error(
        `Unsupported contextOptions.channel="${ctxChannel}"; use STEALTH_BROWSER, STEALTH_CHROME_PATH, or contextOptions.executablePath so binary version stays aligned`,
      );
    }
  } else {
    bin = resolveBinary();
    v = binaryVersion(bin.path);
    if (bin.real === null) {
      bin = { ...bin, real: !/Chrome for Testing/i.test(v.out) };
    }
  }

  const minimalDisabledFeatures = [
    ...PLAYWRIGHT_MINIMAL_DISABLED_FEATURES,
    ...(!bin.real ? ['MediaRouter'] : []), // avoid macOS Firewall prompt on unsigned CfT builds
    ...(process.platform === 'win32' ? ['TcpPortRandomizationWin'] : []),
  ];

  const baseArgs = [
    '--disable-blink-features=AutomationControlled',
    `--disable-features=${minimalDisabledFeatures.join(',')}`,
    ...(normalizedWindowSize ? [`--window-size=${normalizedWindowSize}`] : []),
    '--no-first-run',
    '--no-default-browser-check',
  ];
  let mergedArgs = mergeArgs([baseArgs, args, ctxArgs]);

  const callerProvidedUA = Boolean(restContextOptions.userAgent) || hasSwitch(mergedArgs, '--user-agent');
  const needsUaHardening = !callerProvidedUA && (effectiveHeadless || !bin.real);
  const reducedUa = needsUaHardening ? buildReducedUserAgent(v.major) : null;

  // In headless mode, also pass --user-agent so even a popup's very first request before
  // CDP attaches never exposes "HeadlessChrome". Full UA-CH metadata is restored via CDP below.
  if (needsUaHardening && effectiveHeadless) {
    mergedArgs = mergeArgs([mergedArgs, [`--user-agent=${reducedUa}`]]);
  }

  const baseIgnoreDefaultArgs = [...HOST_FAITHFUL_IGNORE_ARGS];
  if (process.platform === 'darwin' || !effectiveHeadless) {
    // Drop SwiftShader fallback on GPU desktops & macOS (keep only for headless Linux/CI).
    baseIgnoreDefaultArgs.push('--enable-unsafe-swiftshader');
  }
  if (bin.real) {
    baseIgnoreDefaultArgs.push(
      '--disable-extensions',
      '--disable-component-extensions-with-background-pages',
    );
  }
  if (hasSwitch(mergedArgs, '--load-extension') && !baseIgnoreDefaultArgs.includes('--disable-extensions')) {
    baseIgnoreDefaultArgs.push('--disable-extensions');
  }

  const ignoreDefaultArgs = ctxIgnoreDefaultArgs === undefined
    ? baseIgnoreDefaultArgs
    : typeof ctxIgnoreDefaultArgs === 'boolean'
      ? ctxIgnoreDefaultArgs
      : [...new Set([...baseIgnoreDefaultArgs, ...ctxIgnoreDefaultArgs])];

  const options = {
    viewport: null, // natural window metrics, no Emulation override
    acceptDownloads: true,
    // Enable Chromium sandbox on macOS by default (avoids real Chrome's --no-sandbox infobar).
    ...(process.platform === 'darwin' ? { chromiumSandbox: true } : {}),
    ...restContextOptions,
    headless: effectiveHeadless,
    ignoreDefaultArgs,
    args: mergedArgs,
  };

  if (bin.real || bin.explicitPath) {
    options.executablePath = bin.path;
  } else {
    options.channel = 'chromium'; // full CfT binary, not the headless shell
  }

  const initPayload = { major: v.major, full: v.full, headless: effectiveHeadless, chromeRuntimeShim };
  const ctx = await chromium.launchPersistentContext(userDataDir, options);
  try {
    if (needsUaHardening) {
      const overrideParams = {
        userAgent: reducedUa,
        userAgentMetadata: buildUserAgentMetadata(v.major, v.full),
        ...(typeof restContextOptions.locale === 'string' && restContextOptions.locale
          ? { acceptLanguage: restContextOptions.locale }
          : {}),
      };
      await attachCdpUserAgentOverride(ctx, overrideParams);
    }

    await ctx.addInitScript(stealthInit, initPayload);
    for (const page of ctx.pages()) {
      if (!page.isClosed()) {
        await page.evaluate(stealthInit, initPayload).catch(() => {});
      }
    }

    ctx.__stealth = { binary: bin.path, realChrome: bin.real, version: v.full };
    return ctx;
  } catch (err) {
    await ctx.close().catch(() => {});
    throw err;
  }
}
