// index.mjs — Bundled genuine Google Chrome kernel launcher with macOS virtual-display
// background headed mode, Keychain-backed Passkeys, and CDP gap-fills.
//
// Single-kernel architecture:
//   * Strictly resolves the locked genuine Google Chrome binary inside ./browser/kernel/
//     (packaged: Contents/Helpers/browser/kernel/) without scanning host Chrome or accepting
//     browser-selection env vars.
//   * On macOS, defaults to headed mode on an offscreen CGVirtualDisplay leased from the shared
//     display pool (src/coordinator.mjs), delivering genuine headed Chrome behavior (Metal GPU,
//     Display P3, Retina DPR=2, real window chrome, Touch ID / Apple Passkeys / Chrome Sync)
//     without stealing user focus or appearing on the main display. Any number of profiles share
//     one display; only the coordinator may destroy it.
//   * Exposes CDP gap-fills on top of patchright-core (Playwright-compatible API with the
//     Runtime.enable leak patched out, so CDP-console detectors stay green):
//       - createBackgroundTab(ctx, url)  -> Target.createTarget({ url, background: true })
//       - closeBrowserGracefully(ctx)    -> Browser.close + virtual display teardown (0 RAM)
//       - showBrowserWindow(ctx, opts)   -> Browser.setWindowBounds to main screen + AppKit activate
//       - hideBrowserWindow(ctx)         -> Browser.setWindowBounds back to offscreen virtual display

import { chromium } from 'patchright-core';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RUNTIME_DIR,
  KERNEL_DIR,
  VDISPLAY_BIN,
  HOST_PLIST_JOURNAL_PATH,
  ensureSecureDir,
  resolveBundledKernel,
  hasVdisplayBinary,
} from './src/runtime.mjs';
import {
  applyManagedPreferences,
  beginHostChromePlistTransaction,
  reconcileHostChromePlist,
  endHostChromePlistTransaction,
} from './src/chrome-prefs.mjs';
import { findAppBundle, unregisterFromLaunchServices } from './src/codesign.mjs';
import {
  checkForcedChromePolicy,
  inspectProcess,
  startEngineWatchdog,
  excludeFromTimeMachine,
} from './src/engine-guard.mjs';
import { activatePid } from './src/vdisplay.mjs';
import { acquireDisplayLease } from './src/coordinator-client.mjs';

const COMMA_MERGED_SWITCHES = new Set([
  '--disable-blink-features',
  '--enable-blink-features',
  '--disable-features',
  '--enable-features',
]);

const DEFAULT_WINDOW_WIDTH = 1440;
const DEFAULT_WINDOW_HEIGHT = 900;
const DEFAULT_WINDOW_SIZE = `${DEFAULT_WINDOW_WIDTH},${DEFAULT_WINDOW_HEIGHT}`;

// Host-faithful switch pruning: strip fingerprintable Playwright default flags and
// anti-Passkey / anti-extension flags (--use-mock-keychain, --password-store=basic,
// --disable-sync, --disable-extensions) so Keychain Touch ID, Apple iCloud Passkeys,
// Google Cloud Passkeys, and Web Store extensions work cleanly.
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
  '--use-mock-keychain',
  '--password-store=basic',
  '--disable-sync',
  '--disable-extensions',
];

// Minimal --disable-features set required for patchright-core stability.
const MINIMAL_DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'DestroyProfileOnBrowserClose',
  'PaintHolding',
  'AvoidCorsURLLoaderRestartOnRedirect',
];

const VERSION_TIMEOUT_MS = 15000;
const versionCache = new Map();
let lastLaunchGeneration = 0;

const CHROME_SAFE_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'DISPLAY',
  'XPC_FLAGS',
  'XPC_SERVICE_NAME',
  '__CF_USER_TEXT_ENCODING',
  'COMMAND_MODE',
  'MallocNanoZone',
  'SSH_AUTH_SOCK',
];

export function buildScopedChromeEnv(crashpadDir = null, extraEnv = null) {
  const scoped = {};
  for (const key of CHROME_SAFE_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === 'string') {
      scoped[key] = val;
    }
  }
  if (extraEnv && typeof extraEnv === 'object') {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (typeof val === 'string') {
        scoped[key] = val;
      }
    }
  }
  if (crashpadDir) {
    scoped.BREAKPAD_DUMP_LOCATION = path.resolve(crashpadDir);
  }
  return scoped;
}

function nextLaunchGeneration() {
  const now = Date.now();
  lastLaunchGeneration = now > lastLaunchGeneration ? now : lastLaunchGeneration + 1;
  return lastLaunchGeneration;
}

function isLocalSingletonHost(lockHost) {
  if (!lockHost) return false;
  const host = os.hostname();
  if (lockHost === host) return true;
  const stripLocal = (h) => h.replace(/\.local\.?$/i, '').toLowerCase();
  return stripLocal(lockHost) === stripLocal(host);
}

function healStaleSingletonLocks(userDataDir) {
  if (typeof userDataDir !== 'string' || !userDataDir.trim()) return;
  const lockPath = path.join(userDataDir, 'SingletonLock');
  let st = null;
  try {
    st = fs.lstatSync(lockPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }

  let target = null;
  if (st.isSymbolicLink()) {
    try {
      target = fs.readlinkSync(lockPath);
    } catch {
      target = null;
    }
  }
  const match = target ? target.match(/^(.+)-(\d+)$/) : null;
  if (match) {
    const [, lockHost, pidStr] = match;
    if (!isLocalSingletonHost(lockHost)) {
      throw new Error(
        `Refusing to remove SingletonLock "${lockPath}" owned by remote host "${lockHost}".`,
      );
    }
    const pid = Number.parseInt(pidStr, 10);
    const info = inspectProcess(pid);
    const looksLikeChrome = !info.executablePath
      || /Chrome/i.test(path.basename(info.executablePath));
    if (info.alive && looksLikeChrome) {
      throw new Error(
        `Profile userDataDir "${userDataDir}" is already in use by Chrome pid=${pid}. Stop it first.`,
      );
    }
  }

  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      fs.rmSync(path.join(userDataDir, name), { force: true });
    } catch { /* ignore */ }
  }
}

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
    throw new Error(`Failed to read Chrome kernel version from "${bin}": ${err?.message || err}${stderr ? ` (${stderr})` : ''}`);
  }

  const m = out.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
  if (!m) {
    throw new Error(`Cannot parse Chrome kernel version from "${out}"`);
  }

  const info = { full: m[0], major: m[1], out };
  if (cacheKey) versionCache.set(cacheKey, info);
  return { ...info };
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

async function attachBrowserCdpBridge(ctx) {
  const browser = typeof ctx.browser === 'function' ? ctx.browser() : null;
  if (!browser || typeof browser.newBrowserCDPSession !== 'function') {
    throw new Error('patchright-core browser.newBrowserCDPSession() is required');
  }

  const bcdp = await browser.newBrowserCDPSession();
  let closed = false;

  // CDP gap-fill #1: open a tab in the background without stealing window focus.
  const createBackgroundTab = async (url = 'about:blank') => {
    if (closed) throw new Error('BrowserContext is closed');
    const targetPromise = ctx.waitForEvent('page', { timeout: 15000 });
    await bcdp.send('Target.createTarget', {
      url: 'about:blank',
      background: true,
    });
    const page = await targetPromise;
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

  return {
    bcdp,
    createBackgroundTab,
    sendBrowserClose,
    detach: async () => {
      if (closed) return;
      closed = true;
      await bcdp.detach().catch(() => {});
    },
  };
}

/**
 * Return metadata about the bundled genuine Google Chrome kernel and vdisplay helper.
 */
export function browserInfo() {
  const kernel = resolveBundledKernel();
  const v = readBinaryVersion(kernel.binary);
  return {
    engine: kernel.engine,
    product: kernel.product,
    binary: kernel.binary,
    version: v.full,
    major: v.major,
    bundleVersion: kernel.bundleVersion,
    bundleId: kernel.bundleId,
    teamIdentifier: kernel.teamIdentifier,
    out: v.out,
    runtimeDir: RUNTIME_DIR,
    kernelDir: KERNEL_DIR,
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
 * Launch the bundled genuine Google Chrome kernel persistent context in headed mode
 * (default offscreen virtual-display background mode, or foreground desktop with visible: true).
 *
 * @param {string} userDataDir                 Profile directory ("" for temporary profile).
 * @param {object} [opts]
 * @param {boolean} [opts.visible=false]       Show headed window on main desktop (skips virtual display).
 * @param {boolean} [opts.virtualDisplay]      Defaults to true on macOS when !visible.
 * @param {string|{width:number,height:number}|null|false} [opts.windowSize]
 * @param {string} [opts.profileName]          Profile label reported to the resource coordinator.
 * @param {string} [opts.daemonSocket]         Owning daemon RPC socket (enables memory governance).
 * @param {Function} [opts.onDisplayLost]      Called if the shared display vanishes (default: close browser).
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
    headless,
    visible = false,
    virtualDisplay,
    windowSize,
    profileName = null,
    daemonSocket = null,
    onDisplayLost = null,
    downloadDir = null,
    crashpadDir = null,
    themeColor = undefined,
    preferences = null,
    args = [],
    contextOptions = {},
  } = opts;

  if (!isPlainObject(contextOptions)) throw new TypeError('opts.contextOptions must be a plain object');
  if (typeof visible !== 'boolean') throw new TypeError('opts.visible must be a boolean');
  if (crashpadDir !== undefined && crashpadDir !== null && (typeof crashpadDir !== 'string' || crashpadDir.includes('\0'))) {
    throw new TypeError('opts.crashpadDir must be a valid path string');
  }
  if (onDisplayLost !== null && typeof onDisplayLost !== 'function') {
    throw new TypeError('opts.onDisplayLost must be a function');
  }
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
    throw new TypeError('opts.args must be a string[]');
  }

  const {
    args: ctxArgs,
    ignoreDefaultArgs: ctxIgnoreDefaultArgs,
    executablePath: _ignoredExecPath,
    channel: _ignoredChannel,
    env: ctxEnv,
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

  const hasHeadlessFlag = (list) => Array.isArray(list) && list.some((raw) => {
    const norm = String(raw).trim().toLowerCase();
    return norm === '--headless' || norm.startsWith('--headless=');
  });
  if (headless === true || ctxHeadless === true || hasHeadlessFlag(args) || hasHeadlessFlag(ctxArgs)) {
    throw new Error(
      'Headless mode has been removed; StealthBrowser runs genuine headed Chrome in offscreen virtual-display mode by default, or foreground desktop mode with visible: true.',
    );
  }

  // Strictly resolve the locked Chrome kernel binary from browser/kernel/ (or Contents/Helpers/browser/kernel/).
  const kernel = resolveBundledKernel();
  const v = readBinaryVersion(kernel.binary);
  const kernelBundle = findAppBundle(kernel.binary);
  const policyCheck = checkForcedChromePolicy();
  if (policyCheck?.hasForcedPolicy) {
    console.warn(
      `[stealth-browser] Warning: forced com.google.Chrome policy keys detected: ${policyCheck.forcedKeys.join(', ')}`,
    );
  }

  const trimmedUserDataDir = userDataDir.trim();
  const effectiveCrashpadDir = crashpadDir
    ? path.resolve(crashpadDir)
    : (trimmedUserDataDir
        ? (path.basename(path.resolve(trimmedUserDataDir)) === 'user-data-chrome'
            ? path.join(path.dirname(path.resolve(trimmedUserDataDir)), 'crashpad')
            : path.join(path.resolve(trimmedUserDataDir), '.crashpad'))
        : path.join(os.tmpdir(), `sb-crashpad-${process.pid}-${crypto.randomUUID().slice(0, 8)}`));

  ensureSecureDir(effectiveCrashpadDir);
  excludeFromTimeMachine(effectiveCrashpadDir);

  const locale = restContextOptions.locale || 'en-US';
  if (trimmedUserDataDir) {
    healStaleSingletonLocks(trimmedUserDataDir);
    applyManagedPreferences(trimmedUserDataDir, { downloadDir, preferences, themeColor, locale });
  }

  const useVirtualDisplay = virtualDisplay !== undefined
    ? (Boolean(virtualDisplay) && !visible)
    : (!visible && hasVdisplayBinary());

  const parsedWindow = parseWindowSize(
    windowSize === undefined
      ? (useVirtualDisplay ? DEFAULT_WINDOW_SIZE : null)
      : windowSize,
  );

  // Lease a shared offscreen display. The lease is bound to this process: releasing it (or dying)
  // never affects other profiles on the same display.
  let vdisplayHandle = null;
  let handleDisplayLost = () => {};
  let handleDisplayGeometry = () => {};
  if (useVirtualDisplay) {
    vdisplayHandle = await acquireDisplayLease({
      width: parsedWindow?.width || DEFAULT_WINDOW_WIDTH,
      height: parsedWindow?.height || DEFAULT_WINDOW_HEIGHT,
      scale: 2,
      profile: typeof profileName === 'string' ? profileName : null,
      daemonSocket: typeof daemonSocket === 'string' ? daemonSocket : null,
      onLost: (reason) => handleDisplayLost(reason),
      onGeometry: (lease) => handleDisplayGeometry(lease),
    });
  }
  const releaseDisplay = async () => {
    const handle = vdisplayHandle;
    vdisplayHandle = null;
    if (handle) await handle.release().catch(() => {});
  };

  const disabledFeatures = [
    ...MINIMAL_DISABLED_FEATURES,
    ...(process.platform === 'win32' ? ['TcpPortRandomizationWin'] : []),
  ];

  const baseArgs = [
    `--lang=${locale}`,
    '--disable-blink-features=AutomationControlled',
    `--disable-features=${disabledFeatures.join(',')}`,
    ...(parsedWindow ? [`--window-size=${parsedWindow.str}`] : []),
    ...(vdisplayHandle ? [`--window-position=${vdisplayHandle.x},${vdisplayHandle.y}`] : []),
    '--no-first-run',
    '--no-default-browser-check',
  ];

  const mergedArgs = mergeArgs([baseArgs, args, ctxArgs]);

  const baseIgnoreDefaultArgs = [...HOST_FAITHFUL_IGNORE_ARGS, '--enable-unsafe-swiftshader'];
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
    locale,
    env: buildScopedChromeEnv(effectiveCrashpadDir, ctxEnv),
    executablePath: kernel.binary,
    headless: false,
    ignoreDefaultArgs,
    args: mergedArgs,
  };

  const plistSessionId = crypto.randomUUID();
  beginHostChromePlistTransaction(plistSessionId, kernelBundle, HOST_PLIST_JOURNAL_PATH);

  let plistEnded = false;
  const finalizeHostPlistTransaction = () => {
    if (plistEnded) return;
    plistEnded = true;
    try {
      endHostChromePlistTransaction(plistSessionId, kernelBundle, HOST_PLIST_JOURNAL_PATH);
    } catch { /* ignore */ }
  };

  let ctx;
  try {
    ctx = await chromium.launchPersistentContext(userDataDir, launchOptions);
  } catch (err) {
    finalizeHostPlistTransaction();
    if (kernelBundle) unregisterFromLaunchServices(kernelBundle);
    await releaseDisplay();
    throw err;
  }

  reconcileHostChromePlist(kernelBundle, HOST_PLIST_JOURNAL_PATH);
  const browserPid = trimmedUserDataDir ? readChromeBrowserPid(trimmedUserDataDir) : null;
  const browserProcInfo = browserPid ? inspectProcess(browserPid) : null;
  const browserGeneration = nextLaunchGeneration();
  if (browserPid) vdisplayHandle?.attach(browserPid);
  // The watchdog only ever cleans up this profile's own Chrome process tree; the shared virtual
  // display belongs to the coordinator and must survive a crashed daemon.
  const watchdog = browserPid
    ? await startEngineWatchdog({
        daemonPid: process.pid,
        browserPid,
        browserExe: kernel.binary,
        browserStartSec: browserProcInfo?.startSec ?? undefined,
        browserPgid: browserProcInfo?.pgid ?? undefined,
        journalPath: HOST_PLIST_JOURNAL_PATH,
      }).catch(() => null)
    : null;

  const hostRestoreTimers = new Set();
  const scheduleHostPlistRestore = (delayMs) => {
    const timer = setTimeout(() => {
      hostRestoreTimers.delete(timer);
      try {
        reconcileHostChromePlist(kernelBundle, HOST_PLIST_JOURNAL_PATH);
      } catch { /* ignore */ }
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    hostRestoreTimers.add(timer);
  };
  for (const delayMs of [1200, 3000, 5500]) {
    scheduleHostPlistRestore(delayMs);
  }

  const clearAndRestoreHostPlist = () => {
    for (const timer of hostRestoreTimers) {
      clearTimeout(timer);
    }
    hostRestoreTimers.clear();
    finalizeHostPlistTransaction();
  };

  try {
    const bridge = await attachBrowserCdpBridge(ctx);

    let closing = false;
    const origClose = ctx.close.bind(ctx);
    const closeGracefully = async () => {
      if (closing) return;
      closing = true;
      for (const timer of hostRestoreTimers) {
        clearTimeout(timer);
      }
      hostRestoreTimers.clear();
      await bridge.sendBrowserClose().catch(() => {});
      await bridge.detach().catch(() => {});
      await origClose().catch(() => {});
      await watchdog?.stop().catch(() => {});
      clearAndRestoreHostPlist();
      if (kernelBundle) unregisterFromLaunchServices(kernelBundle);
      await releaseDisplay();
    };

    ctx.close = async () => {
      await closeGracefully();
    };

    handleDisplayLost = (reason) => {
      if (closing) return;
      if (onDisplayLost) {
        try {
          onDisplayLost(reason);
          return;
        } catch { /* fall through to a plain close */ }
      }
      closeGracefully().catch(() => {});
    };

    ctx.once('close', () => {
      if (closing) return;
      closing = true;
      bridge.detach().catch(() => {});
      watchdog?.stop().catch(() => {});
      clearAndRestoreHostPlist();
      if (kernelBundle) unregisterFromLaunchServices(kernelBundle);
      releaseDisplay().catch(() => {});
    });

    const getWindowTargets = async (preferredPage = null) => {
      let live = ctx.pages().filter((p) => !p.isClosed());
      if (live.length === 0) {
        const created = await bridge.createBackgroundTab('about:blank');
        live = [created];
      }
      const orderedPages = preferredPage && live.includes(preferredPage)
        ? [preferredPage, ...live.filter((p) => p !== preferredPage)]
        : live;

      const windows = new Map();
      for (const page of orderedPages) {
        const pageCdp = await ctx.newCDPSession(page).catch(() => null);
        if (!pageCdp) continue;
        try {
          const { windowId } = await pageCdp.send('Browser.getWindowForTarget');
          if (windowId !== undefined && !windows.has(windowId)) {
            windows.set(windowId, page);
          }
        } catch {
          // Ignore closing targets.
        } finally {
          await pageCdp.detach().catch(() => {});
        }
      }
      if (windows.size === 0) {
        throw new Error('Could not resolve any Chrome browser window via CDP.');
      }
      return windows;
    };

    const moveSingleWindowToBounds = async (windowId, { left, top, width, height }) => {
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
      return verifiedBounds;
    };

    // Window ids are resolved through this browser's own CDP connection, so moving them can never
    // touch another profile sharing the display. Every window must be confirmed (bounds re-read
    // from Chrome) before the caller flips takeover / visibility state. `withinRect` additionally
    // requires the window origin to sit inside that rectangle (macOS may nudge it below a menu bar).
    const originInside = (actual, rect) => Boolean(actual)
      && actual.left >= rect.x - 2 && actual.left < rect.x + rect.width
      && actual.top >= rect.y - 2 && actual.top < rect.y + rect.height;

    const moveAllWindowsToBounds = async (targetBounds, preferredPage = null, { withinRect = null } = {}) => {
      const windows = await getWindowTargets(preferredPage);
      let primaryResult = null;
      const movedWindowIds = [];
      const failedWindowIds = [];
      for (const [windowId, page] of windows.entries()) {
        let verifiedBounds = await moveSingleWindowToBounds(windowId, targetBounds).catch(() => null);
        if (verifiedBounds && withinRect && !originInside(verifiedBounds, withinRect)) {
          verifiedBounds = await moveSingleWindowToBounds(windowId, targetBounds).catch(() => null);
          if (verifiedBounds && !originInside(verifiedBounds, withinRect)) verifiedBounds = null;
        }
        if (verifiedBounds) {
          movedWindowIds.push(windowId);
          if (!primaryResult) {
            primaryResult = { windowId, verifiedBounds, page };
          }
        } else {
          failedWindowIds.push(windowId);
        }
      }
      if (!primaryResult || failedWindowIds.length > 0) {
        throw new Error(
          `Failed to move ${failedWindowIds.length || 'all'} of ${windows.size} Chrome window(s) to the requested bounds.`,
        );
      }
      return {
        ...primaryResult,
        windowIds: movedWindowIds,
        windowsMoved: movedWindowIds.length,
      };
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

      const { windowId, windowIds, windowsMoved, verifiedBounds, page } = await moveAllWindowsToBounds(
        { left, top, width, height },
        showOpts.page || null,
      );
      await page.bringToFront().catch(() => {});
      const chromePid = browserPid || readChromeBrowserPid(userDataDir);
      const activated = chromePid ? activatePid(chromePid) : false;
      scheduleHostPlistRestore(600);

      ctx.__stealth.windowVisible = true;
      ctx.__stealth.mode = 'virtual-display (visible)';

      return {
        visible: true,
        windowId,
        windowIds,
        windowsMoved,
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

      // Park this profile's windows at the leased display origin using its own window size (the
      // shared display may be larger than this profile's window).
      const { windowId, windowIds, windowsMoved, verifiedBounds } = await moveAllWindowsToBounds({
        left: vd.x,
        top: vd.y,
        width: Math.min(parsedWindow?.width || vd.width, vd.width),
        height: Math.min(parsedWindow?.height || vd.height, vd.height),
      }, null, { withinRect: vd });
      scheduleHostPlistRestore(600);

      ctx.__stealth.windowVisible = false;
      ctx.__stealth.mode = 'virtual-display';

      return {
        visible: false,
        windowId,
        windowIds,
        windowsMoved,
        bounds: verifiedBounds,
      };
    };

    // The shared display moved (macOS rearranged displays): refresh the recorded origin and, while
    // the window is parked offscreen, re-park it so it stays on its own display.
    handleDisplayGeometry = (lease) => {
      const vd = ctx.__stealth?.vdisplay;
      if (!vd || closing) return;
      Object.assign(vd, { x: lease.x, y: lease.y, width: lease.width, height: lease.height });
      if (!ctx.__stealth.windowVisible) hideWindow().catch(() => {});
    };

    ctx.__stealth = {
      engine: kernel.engine,
      product: kernel.product,
      binary: kernel.binary,
      version: v.full,
      major: v.major,
      bundleVersion: kernel.bundleVersion,
      bundleId: kernel.bundleId,
      teamIdentifier: kernel.teamIdentifier,
      kernelDir: KERNEL_DIR,
      pid: browserPid,
      generation: browserGeneration,
      crashpadDir: effectiveCrashpadDir,
      downloadDir: downloadDir || null,
      themeColor: themeColor ?? null,
      forcedPolicy: policyCheck,
      mode: vdisplayHandle ? 'virtual-display' : 'visible',
      windowVisible: false,
      vdisplay: vdisplayHandle
        ? {
            displayId: vdisplayHandle.displayId,
            x: vdisplayHandle.x,
            y: vdisplayHandle.y,
            width: vdisplayHandle.width,
            height: vdisplayHandle.height,
            pixelWidth: vdisplayHandle.pixelWidth,
            pixelHeight: vdisplayHandle.pixelHeight,
            scale: vdisplayHandle.scale,
            refreshRate: vdisplayHandle.refreshRate,
            serial: vdisplayHandle.serial,
            pid: vdisplayHandle.pid,
            shared: true,
            poolKey: vdisplayHandle.poolKey,
            leaseId: vdisplayHandle.leaseId,
            hiDPI: vdisplayHandle.hiDPI ?? null,
            wideGamut: vdisplayHandle.wideGamut ?? null,
            colorSpace: vdisplayHandle.colorSpace ?? null,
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
    clearAndRestoreHostPlist();
    await releaseDisplay();
    throw err;
  }
}
