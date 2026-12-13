// index.mjs — Bundled Chrome for Testing launcher with macOS virtual-display background headed
// mode, normal Chrome UA-CH alignment across all targets, and CDP gap-fills.
//
// Single-kernel architecture:
//   * Strictly resolves the locked Chrome for Testing binary inside ./runtime/cft/ (never scans
//     host Chrome installations or accepts browser-selection env vars).
//   * On macOS, defaults to headed mode on an offscreen CGVirtualDisplay (./runtime/bin/vdisplay),
//     delivering genuine headed Chrome behavior (Metal GPU, Display P3, Retina DPR=2, real window
//     chrome) without stealing user focus or appearing on the main display.
//   * Aligns CfT's HTTP & JS User-Agent + Client Hints (Google Chrome + Chromium GREASE brands +
//     formFactors: ['Desktop'] + host platformVersion/arch) across pages, popups, OOPIFs,
//     DedicatedWorkers, SharedWorkers, and ServiceWorkers via a browser-level CDP session.
//   * Exposes CDP gap-fills on top of patchright-core (Playwright-compatible API with the
//     Runtime.enable leak patched out, so CDP-console detectors stay green):
//       - createBackgroundTab(ctx, url)  -> Target.createTarget({ url, background: true })
//       - closeBrowserGracefully(ctx)    -> Browser.close + virtual display teardown (0 RAM)
//       - showBrowserWindow(ctx, opts)   -> Browser.setWindowBounds to main screen + AppKit activate
//       - hideBrowserWindow(ctx)         -> Browser.setWindowBounds back to offscreen virtual display

import { chromium } from 'patchright-core';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RUNTIME_DIR,
  CFT_DIR,
  VDISPLAY_BIN,
  resolveBundledCft,
  hasVdisplayBinary,
} from './src/runtime.mjs';
import { ensureExternalAssets } from './src/cft-assets.mjs';
import { startVirtualDisplay, activatePid } from './src/vdisplay.mjs';

const COMMA_MERGED_SWITCHES = new Set([
  '--disable-blink-features',
  '--enable-blink-features',
  '--disable-features',
  '--enable-features',
]);

const DEFAULT_WINDOW_WIDTH = 1440;
const DEFAULT_WINDOW_HEIGHT = 900;
const DEFAULT_WINDOW_SIZE = `${DEFAULT_WINDOW_WIDTH},${DEFAULT_WINDOW_HEIGHT}`;

// Host-faithful switch pruning: strip fingerprintable Playwright default flags while keeping
// operational stability switches (--password-store=basic, --use-mock-keychain, --no-first-run,
// --no-default-browser-check, --disable-infobars, etc.).
const HOST_FAITHFUL_IGNORE_ARGS = [
  '--enable-automation',
  '--disable-popup-blocking',
  '--disable-field-trial-config',
  '--disable-component-update',
  '--disable-default-apps',
  '--force-color-profile=srgb',
  '--disable-breakpad',
  '--metrics-recording-only',
  '--unsafely-disable-devtools-self-xss-warnings',
];

// Minimal --disable-features set required for patchright-core stability on CfT.
const MINIMAL_DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'DestroyProfileOnBrowserClose',
  'PaintHolding',
  'AvoidCorsURLLoaderRestartOnRedirect',
  'MediaRouter', // avoid macOS Firewall prompt on unsigned CfT builds
];

const OVERRIDE_TARGET_TYPES = new Set([
  'page',
  'iframe',
  'worker',
  'shared_worker',
  'service_worker',
]);

const VERSION_TIMEOUT_MS = 5000;
const versionCache = new Map();
let cachedPlatformVersion;

function readBinaryVersion(bin) {
  let cacheKey = null;
  try {
    const st = fs.statSync(bin);
    cacheKey = `${bin}\0${st.mtimeMs}\0${st.size}`;
    const cached = versionCache.get(cacheKey);
    if (cached) return { ...cached };
  } catch {
    // Fall through to execFileSync error reporting.
  }

  let out = '';
  try {
    out = execFileSync(bin, ['--version'], {
      encoding: 'utf8',
      timeout: VERSION_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
  } catch (err) {
    if (err?.code === 'ETIMEDOUT') {
      throw new Error(`Timed out after ${VERSION_TIMEOUT_MS}ms reading version from "${bin}"`);
    }
    const stderr = typeof err?.stderr === 'string' ? err.stderr.trim().slice(0, 200) : '';
    throw new Error(`Failed to read CfT version from "${bin}": ${err?.message || err}${stderr ? ` (${stderr})` : ''}`);
  }

  const m = out.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
  if (!m) {
    throw new Error(`Cannot parse CfT version from "${out}"`);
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

// Mirrors Chromium's GenerateBrandVersionList so GREASE brand, version, and slot permutation
// match genuine desktop Google Chrome for the given major version.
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
    formFactors: ['Desktop'],
  };
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function resolveBoundInt(val, fallback, { positive = false } = {}) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  if (positive && rounded <= 0) return fallback;
  return rounded;
}

function parseWindowSize(windowSize) {
  if (windowSize === null || windowSize === false) return null;
  if (typeof windowSize === 'string') {
    const m = windowSize.match(/^\s*(\d+)\s*,\s*(\d+)\s*$/);
    if (!m || Number(m[1]) <= 0 || Number(m[2]) <= 0) {
      throw new RangeError(`Invalid windowSize "${windowSize}"; expected "width,height" with positive integers`);
    }
    return { width: Number(m[1]), height: Number(m[2]), str: `${Number(m[1])},${Number(m[2])}` };
  }
  if (isPlainObject(windowSize)) {
    const { width, height } = windowSize;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new RangeError('Invalid windowSize object; expected positive integer { width, height }');
    }
    return { width, height, str: `${width},${height}` };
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
      } else if (!flagSet.has(arg)) {
        flagSet.add(arg);
        entries.push({ kind: 'raw', value: arg });
      }
    }
  }

  return entries.map((e) => (e.kind === 'comma' ? `${e.rawKey}=${e.tokens.join(',')}` : e.value));
}

function hasSwitch(args, switchName) {
  const prefix = `${switchName.toLowerCase()}=`;
  return args.some((a) => a.toLowerCase().startsWith(prefix));
}

// Minimal prototype-preserving init script: no-op when native & CDP signals are already aligned.
function stealthInit({ major, full, brands: expectedBrands, fullVersionList: expectedFullVersionList, chromeRuntimeShim }) {
  const define = (obj, prop, desc) => {
    try { Object.defineProperty(obj, prop, desc); } catch { /* ignore */ }
  };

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

  if (chromeRuntimeShim) {
    if (typeof window.chrome === 'undefined') {
      define(window, 'chrome', { configurable: true, enumerable: true, writable: true, value: {} });
    }
    if (window.chrome && !window.chrome.runtime) {
      define(window.chrome, 'runtime', { configurable: true, enumerable: true, writable: true, value: {} });
    }
  }

  // Defense-in-depth Client Hints fallback for any popup that briefly races CDP attachment.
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
      const list = Array.isArray(expectedBrands) && expectedBrands.length > 0
        ? expectedBrands.map((b) => ({ brand: String(b.brand), version: String(b.version) }))
        : [
            { brand: 'Google Chrome', version: String(major) },
            { brand: 'Not/A)Brand', version: '8' },
            { brand: 'Chromium', version: String(major) },
          ];
      const fullList = Array.isArray(expectedFullVersionList) && expectedFullVersionList.length > 0
        ? expectedFullVersionList.map((b) => ({ brand: String(b.brand), version: String(b.version) }))
        : list.map((b) => ({
            brand: b.brand,
            version: b.brand === 'Google Chrome' || b.brand === 'Chromium'
              ? String(full)
              : (b.version.includes('.') ? b.version : `${b.version}.0.0.0`),
          }));

      const frozenBrands = Object.freeze(list.map((b) => Object.freeze({ brand: b.brand, version: b.version })));
      const cloneBrands = (arr) => arr.map((b) => ({ brand: b.brand, version: b.version }));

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
                  out.fullVersionList = cloneBrands(fullList);
                }
                if ('uaFullVersion' in values && !values.uaFullVersion) {
                  out.uaFullVersion = String(full);
                }
                if (Array.isArray(values.formFactors) && values.formFactors.length === 0) {
                  out.formFactors = ['Desktop'];
                }
                return out;
              });
            },
          }),
        });
      }
    }
  }
}

async function attachBrowserCdpBridge(ctx, overrideParams) {
  const browser = typeof ctx.browser === 'function' ? ctx.browser() : null;
  if (!browser || typeof browser.newBrowserCDPSession !== 'function') {
    throw new Error('patchright-core browser.newBrowserCDPSession() is required');
  }

  const bcdp = await browser.newBrowserCDPSession();
  let nextId = 1;
  let closed = false;
  const pendingMsgs = new Map();
  const nonFlatByTarget = new Map();
  const targetByNonFlatSid = new Map();
  const inFlightJobs = new Set();

  const rejectSessionMessages = (sessionId, reason) => {
    for (const [id, entry] of pendingMsgs) {
      if (!sessionId || entry.sessionId === sessionId) {
        pendingMsgs.delete(id);
        entry.reject(new Error(reason));
      }
    }
  };

  bcdp.on('Target.receivedMessageFromTarget', ({ message }) => {
    try {
      const parsed = JSON.parse(message);
      if (parsed.id && pendingMsgs.has(parsed.id)) {
        const entry = pendingMsgs.get(parsed.id);
        pendingMsgs.delete(parsed.id);
        if (parsed.error) entry.reject(new Error(parsed.error.message || 'CDP error'));
        else entry.resolve(parsed.result);
      }
    } catch { /* ignore */ }
  });

  const sendToNonFlat = (sessionId, method, params = {}) => {
    if (closed) return Promise.reject(new Error('Browser CDP session closed'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pendingMsgs.set(id, { sessionId, resolve, reject });
      bcdp.send('Target.sendMessageToTarget', {
        sessionId,
        message: JSON.stringify({ id, method, params }),
      }).catch((err) => {
        pendingMsgs.delete(id);
        reject(err);
      });
    });
  };

  const ensureTargetOverridden = (targetId, type) => {
    if (!overrideParams || closed || !OVERRIDE_TARGET_TYPES.has(type)) return Promise.resolve();
    const existing = nonFlatByTarget.get(targetId);
    if (existing) return existing;

    const job = (async () => {
      const { sessionId: nonFlatSid } = await bcdp.send('Target.attachToTarget', {
        targetId,
        flatten: false,
      });
      targetByNonFlatSid.set(nonFlatSid, targetId);
      await sendToNonFlat(nonFlatSid, 'Emulation.setUserAgentOverride', overrideParams);
      return nonFlatSid;
    })().catch(() => {
      nonFlatByTarget.delete(targetId);
    });

    nonFlatByTarget.set(targetId, job);
    inFlightJobs.add(job);
    job.finally(() => { inFlightJobs.delete(job); });
    return job;
  };

  if (overrideParams) {
    bcdp.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
      if (closed) return;
      if (nonFlatByTarget.has(targetInfo.targetId)) return;

      const job = (async () => {
        try {
          await ensureTargetOverridden(targetInfo.targetId, targetInfo.type);
        } finally {
          if (!targetByNonFlatSid.has(sessionId) && !closed) {
            await bcdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
          }
        }
      })();
      inFlightJobs.add(job);
      job.finally(() => { inFlightJobs.delete(job); });
    });

    bcdp.on('Target.detachedFromTarget', ({ sessionId, targetId }) => {
      rejectSessionMessages(sessionId, 'Target detached');
      const mappedTarget = targetByNonFlatSid.get(sessionId);
      if (mappedTarget) {
        targetByNonFlatSid.delete(sessionId);
        nonFlatByTarget.delete(mappedTarget);
      } else if (targetId) {
        nonFlatByTarget.delete(targetId);
      }
    });

    bcdp.on('Target.targetDestroyed', ({ targetId }) => {
      nonFlatByTarget.delete(targetId);
    });

    await bcdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    if (inFlightJobs.size > 0) {
      await Promise.allSettled([...inFlightJobs]);
    }
  }

  const waitForInFlight = async () => {
    if (inFlightJobs.size > 0) {
      await Promise.allSettled([...inFlightJobs]);
    }
  };

  // Wrap ctx.newPage so any in-flight UA-CH override settles before newPage() resolves.
  const origNewPage = ctx.newPage.bind(ctx);
  ctx.newPage = async (...pageArgs) => {
    const page = await origNewPage(...pageArgs);
    await waitForInFlight();
    return page;
  };

  // CDP gap-fill #1: create a tab in the background without stealing window focus.
  // Create it at about:blank first so the UA-CH override lands BEFORE the first real navigation
  // request (otherwise a background tab's first HTTP request would leak bare "Chromium" brands).
  const createBackgroundTab = async (url = 'about:blank') => {
    if (closed) throw new Error('BrowserContext is closed');
    const targetPromise = ctx.waitForEvent('page', { timeout: 15000 });
    const { targetId } = await bcdp.send('Target.createTarget', {
      url: 'about:blank',
      background: true,
    });
    const page = await targetPromise;
    await ensureTargetOverridden(targetId, 'page');
    await waitForInFlight();
    if (url && url !== 'about:blank') {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
    }
    return page;
  };

  // CDP gap-fill #2: gracefully send Browser.close before tearing down sessions.
  const sendBrowserClose = async () => {
    if (closed) return;
    await bcdp.send('Browser.close').catch(() => {});
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    rejectSessionMessages(null, 'BrowserContext closed');
    nonFlatByTarget.clear();
    targetByNonFlatSid.clear();
    inFlightJobs.clear();
  };

  return {
    bcdp,
    createBackgroundTab,
    sendBrowserClose,
    detach: async () => {
      cleanup();
      await bcdp.detach().catch(() => {});
    },
  };
}

/**
 * Return metadata about the package-local bundled Chrome for Testing binary and vdisplay helper.
 */
export function browserInfo() {
  const cft = resolveBundledCft();
  const v = readBinaryVersion(cft.binary);
  return {
    binary: cft.binary,
    revision: cft.revision,
    version: v.full,
    major: v.major,
    product: v.out,
    runtimeDir: RUNTIME_DIR,
    cftDir: CFT_DIR,
    vdisplayAvailable: hasVdisplayBinary(),
    vdisplayBinary: hasVdisplayBinary() ? VDISPLAY_BIN : null,
  };
}

/**
 * CDP gap-fill: open a new tab via Target.createTarget({ url, background: true })
 * so it never steals focus or raises the browser window.
 */
export async function createBackgroundTab(ctx, url = 'about:blank') {
  if (ctx?.__stealth?.createBackgroundTab) {
    return ctx.__stealth.createBackgroundTab(url);
  }
  const page = await ctx.newPage();
  if (url && url !== 'about:blank') {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
  }
  return page;
}

/**
 * CDP gap-fill: gracefully close the browser via CDP Browser.close + context teardown
 * and destroy any attached virtual display (returning to 0 RAM).
 */
export async function closeBrowserGracefully(ctx) {
  if (!ctx) return;
  if (ctx.__stealth?.closeGracefully) {
    await ctx.__stealth.closeGracefully();
    return;
  }
  await ctx.close();
}

/**
 * Read the Chrome browser process PID from Chromium's `SingletonLock` symlink
 * inside `userDataDir` (e.g. "<hostname>-<pid>"). Returns a positive integer or null.
 */
export function readChromeBrowserPid(userDataDir) {
  if (typeof userDataDir !== 'string' || !userDataDir.trim()) return null;
  try {
    const linkTarget = fs.readlinkSync(path.join(userDataDir, 'SingletonLock'));
    const match = linkTarget.match(/-(\d+)$/);
    if (!match) return null;
    const pid = Number.parseInt(match[1], 10);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * CDP gap-fill: move the real Chrome window from its offscreen macOS virtual display onto the
 * main screen and activate the Chrome process for manual interaction (e.g. password / 2FA input).
 */
export async function showBrowserWindow(ctx, opts = {}) {
  if (!ctx?.__stealth?.vdisplay || typeof ctx.__stealth.showWindow !== 'function') {
    throw new Error('Cannot show browser window: browser was not launched in virtual-display mode.');
  }
  return ctx.__stealth.showWindow(opts);
}

/**
 * CDP gap-fill: move the Chrome window back onto its offscreen macOS virtual display.
 */
export async function hideBrowserWindow(ctx) {
  if (!ctx?.__stealth?.vdisplay || typeof ctx.__stealth.hideWindow !== 'function') {
    throw new Error('Cannot hide browser window: browser was not launched in virtual-display mode.');
  }
  return ctx.__stealth.hideWindow();
}

/**
 * Launch the bundled ./runtime/cft/ Chrome for Testing persistent context.
 *
 * @param {string} userDataDir                 Profile directory ("" for temporary profile).
 * @param {object} [opts]
 * @param {boolean} [opts.headless=false]      Force headless mode (skips virtual display).
 * @param {boolean} [opts.visible=false]       Show headed window on main desktop (skips virtual display).
 * @param {boolean} [opts.virtualDisplay]      Defaults to true on macOS when headed & !visible.
 * @param {string|{width:number,height:number}|null|false} [opts.windowSize]
 * @param {string} [opts.vdisplayName]         Optional virtual display label (macOS).
 * @param {number} [opts.vdisplaySerial]       Optional 32-bit uint virtual display serial (macOS).
 * @param {boolean} [opts.chromeRuntimeShim=false]
 * @param {string[]} [opts.args=[]]
 * @param {object} [opts.contextOptions={}]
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
    visible = false,
    virtualDisplay,
    windowSize,
    vdisplayName,
    vdisplaySerial,
    chromeRuntimeShim = false,
    args = [],
    contextOptions = {},
  } = opts;

  if (!isPlainObject(contextOptions)) throw new TypeError('opts.contextOptions must be a plain object');
  if (typeof chromeRuntimeShim !== 'boolean') throw new TypeError('opts.chromeRuntimeShim must be a boolean');
  if (vdisplayName !== undefined && vdisplayName !== null && typeof vdisplayName !== 'string') {
    throw new TypeError('opts.vdisplayName must be a string');
  }
  if (
    vdisplaySerial !== undefined
    && vdisplaySerial !== null
    && (!Number.isInteger(vdisplaySerial) || vdisplaySerial <= 0 || vdisplaySerial > 0xffffffff)
  ) {
    throw new RangeError('opts.vdisplaySerial must be a positive 32-bit unsigned integer');
  }
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
    throw new TypeError('opts.args must be a string[]');
  }

  const {
    args: ctxArgs,
    ignoreDefaultArgs: ctxIgnoreDefaultArgs,
    executablePath: _ignoredExecPath,
    channel: _ignoredChannel,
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

  // Ensure release-hosted CfT assets (e.g. 245MB Framework Mach-O) are fetched & verified,
  // then strictly use package-local ./runtime/cft/ binary.
  await ensureExternalAssets({ quiet: false });
  const cft = resolveBundledCft();
  const v = readBinaryVersion(cft.binary);

  const effectiveHeadless = ctxHeadless ?? headless;
  if (typeof effectiveHeadless !== 'boolean') {
    throw new TypeError('headless must be a boolean');
  }

  const useVirtualDisplay = virtualDisplay !== undefined
    ? Boolean(virtualDisplay) && !effectiveHeadless
    : (!effectiveHeadless && !visible && hasVdisplayBinary());

  const parsedWindow = parseWindowSize(
    windowSize === undefined
      ? (effectiveHeadless || useVirtualDisplay ? DEFAULT_WINDOW_SIZE : null)
      : windowSize,
  );

  let vdisplayHandle = null;
  if (useVirtualDisplay) {
    vdisplayHandle = await startVirtualDisplay({
      width: parsedWindow?.width || DEFAULT_WINDOW_WIDTH,
      height: parsedWindow?.height || DEFAULT_WINDOW_HEIGHT,
      scale: 2,
      ...(vdisplayName ? { name: vdisplayName } : {}),
      ...(vdisplaySerial ? { serial: vdisplaySerial } : {}),
    });
  }

  const disabledFeatures = [
    ...MINIMAL_DISABLED_FEATURES,
    ...(process.platform === 'win32' ? ['TcpPortRandomizationWin'] : []),
  ];

  const baseArgs = [
    '--disable-blink-features=AutomationControlled',
    `--disable-features=${disabledFeatures.join(',')}`,
    ...(parsedWindow ? [`--window-size=${parsedWindow.str}`] : []),
    ...(vdisplayHandle ? [`--window-position=${vdisplayHandle.x},${vdisplayHandle.y}`] : []),
    ...(effectiveHeadless && parsedWindow
      ? [`--screen-info={${parsedWindow.width}x${parsedWindow.height}}`]
      : []),
    '--no-first-run',
    '--no-default-browser-check',
  ];

  let mergedArgs = mergeArgs([baseArgs, args, ctxArgs]);

  const callerProvidedUA = Boolean(restContextOptions.userAgent) || hasSwitch(mergedArgs, '--user-agent');
  const reducedUa = callerProvidedUA ? null : buildReducedUserAgent(v.major);

  if (!callerProvidedUA && effectiveHeadless) {
    mergedArgs = mergeArgs([mergedArgs, [`--user-agent=${reducedUa}`]]);
  }

  const baseIgnoreDefaultArgs = [...HOST_FAITHFUL_IGNORE_ARGS];
  if (process.platform === 'darwin' || !effectiveHeadless) {
    baseIgnoreDefaultArgs.push('--enable-unsafe-swiftshader');
  }
  if (hasSwitch(mergedArgs, '--load-extension') && !baseIgnoreDefaultArgs.includes('--disable-extensions')) {
    baseIgnoreDefaultArgs.push('--disable-extensions');
  }

  const ignoreDefaultArgs = ctxIgnoreDefaultArgs === undefined
    ? baseIgnoreDefaultArgs
    : typeof ctxIgnoreDefaultArgs === 'boolean'
      ? ctxIgnoreDefaultArgs
      : [...new Set([...baseIgnoreDefaultArgs, ...ctxIgnoreDefaultArgs])];

  const launchOptions = {
    viewport: null,
    acceptDownloads: true,
    ...(process.platform === 'darwin' ? { chromiumSandbox: true } : {}),
    ...restContextOptions,
    executablePath: cft.binary,
    headless: effectiveHeadless,
    ignoreDefaultArgs,
    args: mergedArgs,
  };

  let ctx;
  try {
    ctx = await chromium.launchPersistentContext(userDataDir, launchOptions);
  } catch (err) {
    if (vdisplayHandle) await vdisplayHandle.stop().catch(() => {});
    throw err;
  }

  try {
    const overrideParams = callerProvidedUA
      ? null
      : {
          userAgent: reducedUa,
          userAgentMetadata: buildUserAgentMetadata(v.major, v.full),
          ...(typeof restContextOptions.locale === 'string' && restContextOptions.locale
            ? { acceptLanguage: restContextOptions.locale }
            : {}),
        };

    const bridge = await attachBrowserCdpBridge(ctx, overrideParams);

    const { brands, fullVersionList } = buildBrandLists(v.major, v.full);
    await ctx.addInitScript(stealthInit, {
      major: v.major,
      full: v.full,
      brands,
      fullVersionList,
      chromeRuntimeShim,
    });

    let closing = false;
    const origClose = ctx.close.bind(ctx);
    const closeGracefully = async () => {
      if (closing) return;
      closing = true;
      await bridge.sendBrowserClose().catch(() => {});
      await bridge.detach().catch(() => {});
      await origClose().catch(() => {});
      if (vdisplayHandle) {
        await vdisplayHandle.stop().catch(() => {});
        vdisplayHandle = null;
      }
    };

    ctx.close = async () => {
      await closeGracefully();
    };

    ctx.once('close', () => {
      bridge.detach().catch(() => {});
      if (vdisplayHandle) {
        vdisplayHandle.stop().catch(() => {});
        vdisplayHandle = null;
      }
    });

    const getLivePageForWindow = async (preferredPage) => {
      if (preferredPage && typeof preferredPage.isClosed === 'function' && !preferredPage.isClosed()) {
        return preferredPage;
      }
      const live = ctx.pages().filter((p) => !p.isClosed());
      if (live.length > 0) return live[0];
      return bridge.createBackgroundTab('about:blank');
    };

    const moveWindowToBounds = async ({ left, top, width, height }, preferredPage = null) => {
      const page = await getLivePageForWindow(preferredPage);
      const pageCdp = await ctx.newCDPSession(page);
      let windowId;
      try {
        ({ windowId } = await pageCdp.send('Browser.getWindowForTarget'));
      } finally {
        await pageCdp.detach().catch(() => {});
      }

      const { bounds: currentBounds } = await bridge.bcdp.send('Browser.getWindowBounds', { windowId });
      if (currentBounds?.windowState && currentBounds.windowState !== 'normal') {
        await bridge.bcdp.send('Browser.setWindowBounds', {
          windowId,
          bounds: { windowState: 'normal' },
        });
      }

      await bridge.bcdp.send('Browser.setWindowBounds', {
        windowId,
        bounds: {
          left: Math.round(left),
          top: Math.round(top),
          width: Math.round(width),
          height: Math.round(height),
        },
      });

      const { bounds: verifiedBounds } = await bridge.bcdp.send('Browser.getWindowBounds', { windowId });
      return { windowId, verifiedBounds, page };
    };

    const showWindow = async (showOpts = {}) => {
      if (!isPlainObject(showOpts)) {
        throw new TypeError('showWindow opts must be a plain object');
      }
      const vd = ctx.__stealth?.vdisplay;
      if (!vd || !vdisplayHandle) {
        throw new Error(
          `Cannot show browser window in "${ctx.__stealth?.mode || 'unknown'}" mode; virtual-display mode is required.`,
        );
      }

      const left = resolveBoundInt(showOpts.left, 80);
      const top = resolveBoundInt(showOpts.top, 60);
      const width = resolveBoundInt(showOpts.width, Math.min(vd.width, 1280), { positive: true });
      const height = resolveBoundInt(showOpts.height, Math.min(vd.height, 820), { positive: true });

      const { windowId, verifiedBounds, page } = await moveWindowToBounds(
        { left, top, width, height },
        showOpts.page || null,
      );
      await page.bringToFront().catch(() => {});
      const chromePid = readChromeBrowserPid(userDataDir);
      const activated = chromePid ? activatePid(chromePid) : false;

      ctx.__stealth.windowVisible = true;
      ctx.__stealth.mode = 'virtual-display (visible)';

      return {
        visible: true,
        windowId,
        bounds: verifiedBounds,
        activated,
      };
    };

    const hideWindow = async () => {
      const vd = ctx.__stealth?.vdisplay;
      if (!vd || !vdisplayHandle) {
        throw new Error(
          `Cannot hide browser window in "${ctx.__stealth?.mode || 'unknown'}" mode; virtual-display mode is required.`,
        );
      }

      const { windowId, verifiedBounds } = await moveWindowToBounds({
        left: vd.x,
        top: vd.y,
        width: vd.width,
        height: vd.height,
      });

      ctx.__stealth.windowVisible = false;
      ctx.__stealth.mode = 'virtual-display';

      return {
        visible: false,
        windowId,
        bounds: verifiedBounds,
      };
    };

    ctx.__stealth = {
      binary: cft.binary,
      revision: cft.revision,
      version: v.full,
      mode: effectiveHeadless ? 'headless' : (vdisplayHandle ? 'virtual-display' : 'visible'),
      windowVisible: false,
      vdisplay: vdisplayHandle
        ? {
            displayId: vdisplayHandle.displayId,
            x: vdisplayHandle.x,
            y: vdisplayHandle.y,
            width: vdisplayHandle.width,
            height: vdisplayHandle.height,
            scale: vdisplayHandle.scale,
            serial: vdisplayHandle.serial,
            pid: vdisplayHandle.pid,
          }
        : null,
      createBackgroundTab: bridge.createBackgroundTab,
      closeGracefully,
      showWindow,
      hideWindow,
    };

    return ctx;
  } catch (err) {
    await ctx.close().catch(() => {});
    if (vdisplayHandle) await vdisplayHandle.stop().catch(() => {});
    throw err;
  }
}
