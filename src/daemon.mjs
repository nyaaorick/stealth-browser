#!/usr/bin/env node
// src/daemon.mjs — Lazy auto-sleep Unix Socket daemon for stealth-browser.
//   * Serves NDJSON JSON-RPC (plus streaming read-only `watch` connections) over Unix socket.
//   * Lazily starts genuine Google Chrome kernel (+ macOS CGVirtualDisplay) with per-profile L1/L2 isolation.
//   * Uses patchright-core for 95% of Agent / dev interactions, and CDP for background tab
//     creation (Target.createTarget background:true), live screencast preview, window show/hide,
//     and graceful Browser.close.
//   * Auto-sleeps after idle timeout (default 3 min, paused while any watcher is connected):
//     checkpoints tabs, closes browser, releases its shared-display lease, removes socket/pid, and
//     exits cleanly (0 RAM). The resource coordinator may trim or hibernate it earlier under
//     cross-profile memory pressure (`governor` RPC).
//   * One daemon serves exactly one profile: credentials (vault/passkeys), geo state and Chrome
//     data all come from that profile's directory. Mutating commands run through a serial queue.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  RUNTIME_DIR,
  KERNEL_DIR,
  KERNEL_LOCK_PATH,
  PROFILES_DIR,
  SCREENSHOTS_DIR,
  ensureSecureDir,
  isSubPath,
  readKernelLock,
  resolveBundledKernel,
} from './runtime.mjs';
import { ensureKernelInstalled } from './kernel-fetch.mjs';
import {
  DEFAULT_PROFILE_NAME,
  validateProfileName,
  resolveProfilePaths,
  getProfile,
  updateProfile,
  redactProxy,
  validateGrantOrigin,
  buildLaunchOptionsFromProfile,
} from './profiles.mjs';
import { GeoError, resolveProfileGeo, sameTimezone, storedGeoSnapshot, toGeoSnapshot } from './geo.mjs';
import { acquireProfileLease, withProfileLease } from './engine-guard.mjs';
import { readPngDimensions } from './png-ansi.mjs';
import { createTabManager } from './tabs.mjs';

let browserModPromise = null;
function loadBrowserModule() {
  if (!browserModPromise) browserModPromise = import('../index.mjs');
  return browserModPromise;
}

let loginModPromise = null;
function loadLoginModule() {
  if (!loginModPromise) loginModPromise = import('./login.mjs');
  return loginModPromise;
}

let passkeyModPromise = null;
function loadPasskeyModule() {
  if (!passkeyModPromise) passkeyModPromise = import('./passkey.mjs');
  return passkeyModPromise;
}

function getSleepingBrowserMeta() {
  try {
    const kernel = resolveBundledKernel();
    return {
      engine: kernel.engine,
      binary: kernel.binary,
      version: kernel.version,
      bundleVersion: kernel.bundleVersion,
      installed: true,
      pid: null,
      generation: null,
      mode: 'sleeping',
    };
  } catch {
    let lock = null;
    try {
      lock = readKernelLock(KERNEL_LOCK_PATH);
    } catch { /* ignore */ }
    return {
      engine: 'chrome',
      binary: null,
      version: lock?.version || null,
      bundleVersion: lock?.bundleVersion || null,
      installed: false,
      pid: null,
      generation: null,
      mode: 'sleeping',
    };
  }
}

const DEFAULT_IDLE_MS = 3 * 60 * 1000; // 3 minutes
const DEFAULT_MAX_ACTIVE_TABS = 2;
const PROTOCOL_VERSION = 1;
const MAX_RECENT_ACTIVITY = 50;
const WATCH_BACKPRESSURE_BYTES = 512 * 1024;
const WATCH_FALLBACK_MS = 500;
const WATCH_MAX_LINE_BYTES = 1024 * 1024;
const EXTERNAL_URL_PROTOCOLS = new Set(['http:', 'https:', 'file:']);

// Passive commands never wake Chrome, reset the idle timer, or enter the activity log.
// `governor` is the coordinator's internal maintenance RPC (inspect / trim / hibernate).
const PASSIVE_COMMANDS = new Set(['ping', 'status', 'subscribe', 'governor']);
// Mutating commands are refused during human takeover (unless forced).
const MUTATING_COMMANDS = new Set([
  'start',
  'stop',
  'switch',
  'geo',
  'open',
  'goto',
  'back',
  'forward',
  'reload',
  'new-tab',
  'close-tab',
  'trim',
  'pin',
  'unpin',
  'click',
  'fill',
  'type',
  'press',
  'eval',
  'login',
  'passkey-enroll',
]);
// Mutating commands run one at a time per daemon so concurrent agents cannot interleave
// navigation, tab switching, or form filling. `stop` must pre-empt the queue, and
// `passkey-enroll` waits for a page-side ceremony that other commands have to drive.
const UNQUEUED_MUTATIONS = new Set(['stop', 'passkey-enroll']);
const CHECKPOINT_SHUTDOWN_REASONS = new Set(['idle-timeout', 'memory-pressure', 'display-lost']);

function notifyHumanInputNeeded(profileName, stage, domain) {
  if (process.platform !== 'darwin') return;
  try {
    const label = domain ? `${domain} (${stage})` : stage;
    const msg = `Profile "${profileName}" needs manual input for ${label}`;
    const child = spawn(
      'osascript',
      [
        '-e', 'on run argv',
        '-e', 'display notification (item 1 of argv) with title "Stealth Pilot"',
        '-e', 'end run',
        '--',
        msg,
      ],
      { detached: true, stdio: 'ignore' },
    );
    child.on('error', () => {});
    child.unref();
  } catch { /* ignore */ }
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFps(val, fallback = 4) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(15, n));
}

function readPngDimsFromBase64(b64) {
  if (typeof b64 !== 'string' || b64.length < 32) return null;
  try {
    return readPngDimensions(Buffer.from(b64.slice(0, 32), 'base64'));
  } catch {
    return null;
  }
}

function clampMaxActiveTabs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MAX_ACTIVE_TABS;
  return Math.max(1, Math.min(20, Math.floor(n)));
}

function parseCliArgs(argv) {
  let profileName = null;
  let socketPath = null;
  let pidPath = null;
  let profileDir = null;
  let idleMs = Number(process.env.SB_IDLE_TIMEOUT_MS) || DEFAULT_IDLE_MS;
  let maxActiveTabs = clampMaxActiveTabs(process.env.SB_MAX_ACTIVE_TABS);
  let visible = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--profile-name' && argv[i + 1]) profileName = validateProfileName(argv[++i]);
    else if (a === '--socket' && argv[i + 1]) socketPath = path.resolve(argv[++i]);
    else if (a === '--pid' && argv[i + 1]) pidPath = path.resolve(argv[++i]);
    else if (a === '--profile' && argv[i + 1]) profileDir = path.resolve(argv[++i]);
    else if (a === '--idle-ms' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) idleMs = n;
    } else if (a === '--max-active-tabs' && argv[i + 1]) {
      maxActiveTabs = clampMaxActiveTabs(argv[++i]);
    } else if (a === '--headless' || a.startsWith('--headless=')) {
      throw new Error('--headless mode has been removed; use default virtual-display mode or --visible.');
    } else if (a === '--visible') visible = true;
  }

  const resolvedDefaults = profileName
    ? resolveProfilePaths(profileName)
    : resolveProfilePaths();
  const effectiveProfileName = profileName || resolvedDefaults.name || DEFAULT_PROFILE_NAME;
  const effectiveProfileDir = profileDir || resolvedDefaults.userDataDir;
  const explicitProfilePath = profileDir !== null
    ? !isSubPath(effectiveProfileDir, PROFILES_DIR)
    : (!profileName && !process.env.SB_PROFILE_NAME?.trim() && Boolean(process.env.SB_PROFILE?.trim())
      && !isSubPath(effectiveProfileDir, PROFILES_DIR));

  const lockPath = !explicitProfilePath
    ? resolvedDefaults.lockPath
    : path.join(path.dirname(effectiveProfileDir), '.profile.lock');
  const daemonLockPath = `${lockPath}.daemon`;
  const crashpadDir = !explicitProfilePath
    ? resolvedDefaults.crashpadDir
    : path.join(path.dirname(effectiveProfileDir), 'crashpad');
  const sessionPath = !explicitProfilePath
    ? resolvedDefaults.sessionPath
    : path.join(path.dirname(effectiveProfileDir), 'session-tabs.json');
  // Credential stores always live next to the profile's Chrome data: there is no global store.
  const sidecar = (key, file) => (!explicitProfilePath
    ? resolvedDefaults[key]
    : path.join(path.dirname(effectiveProfileDir), file));

  return {
    profileName: effectiveProfileName,
    socketPath: socketPath || resolvedDefaults.socketPath,
    pidPath: pidPath || resolvedDefaults.pidPath,
    profileDir: effectiveProfileDir,
    lockPath,
    daemonLockPath,
    crashpadDir,
    sessionPath,
    vaultPath: sidecar('vaultPath', 'vault.json'),
    passkeysPath: sidecar('passkeysPath', 'passkeys.json'),
    geoStatePath: sidecar('geoStatePath', 'geo-state.json'),
    explicitProfilePath,
    idleMs,
    maxActiveTabs,
    visible,
  };
}

const config = parseCliArgs(process.argv.slice(2));
const startedAt = Date.now();
let lastActivityAt = Date.now();
let idleTimer = null;
let server = null;
let daemonLease = null;
let shuttingDown = false;

let ctx = null;
let launchingPromise = null;
let activePage = null;
let lastLoadedProfileConfig = null;

const activeSockets = new Set();
const watchers = new Set();
const subscribers = new Set();
const activeRequests = new Map();
const recentActivity = [];
let takeoverActive = false;
let virtualControl = null;
let lastCaller = null;
let reqSeq = 1;
let mutationQueue = Promise.resolve();
let queuedMutations = 0;
let currentGeo = null; // contract-shaped geo snapshot of the running browser
let launchTimezoneId = null; // timezone applied natively at launch (null = host-native)

const tabManager = createTabManager({
  maxActiveTabs: config.maxActiveTabs,
  isTakeoverActive: () => takeoverActive,
  onActivePageChanged: (page) => {
    activePage = page && !(typeof page.isClosed === 'function' && page.isClosed()) ? page : null;
    notifyWatchersPageChanged();
  },
});

function pauseIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function resetIdleTimer() {
  lastActivityAt = Date.now();
  pauseIdleTimer();
  if (watchers.size > 0 || takeoverActive || activeRequests.size > 0 || shuttingDown) return;
  idleTimer = setTimeout(() => {
    shutdown('idle-timeout').catch(() => process.exit(0));
  }, config.idleMs);
  idleTimer.unref();
}

function cleanText(val, maxLen = 96) {
  if (typeof val !== 'string') return '';
  return val.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function sanitizeCallerMeta(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const caller = cleanText(meta.caller || 'unknown', 32) || 'unknown';
  const label = cleanText(meta.label || caller, 48) || caller;
  const kind = cleanText(meta.kind || 'unknown', 16) || 'unknown';
  const cwd = cleanText(meta.cwd || '', 240);
  const workspace = cleanText(meta.workspace || (cwd ? path.basename(cwd) : ''), 64);
  const confidence = cleanText(meta.confidence || 'none', 16) || 'none';
  return {
    caller,
    label,
    kind,
    pid: Number.isInteger(meta.pid) ? meta.pid : null,
    ppid: Number.isInteger(meta.ppid) ? meta.ppid : null,
    cwd: cwd || null,
    workspace: workspace || null,
    confidence,
  };
}

function sanitizeUrlForActivity(rawUrl) {
  const s = cleanText(rawUrl || '', 200);
  if (!s) return '';
  try {
    const normalized = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(s) ? s : `https://${s}`;
    const u = new URL(normalized);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return `${u.origin}${u.pathname}`;
    }
    return `${u.protocol}//${u.host || ''}`;
  } catch {
    return s.split(/[?#]/)[0];
  }
}

function sanitizeCommandSummary(cmd, params = {}) {
  switch (cmd) {
    case 'open':
    case 'goto':
    case 'new-tab':
    case 'open-external':
      return `${cmd} ${sanitizeUrlForActivity(params.url) || 'about:blank'}`.trim();
    case 'click':
    case 'text':
    case 'html':
      return `${cmd} ${cleanText(params.selector || 'body', 64)}`.trim();
    case 'fill':
    case 'type':
      return `${cmd} ${cleanText(params.selector || '', 64)}`.trim();
    case 'press':
      return `${cmd} ${cleanText(params.key || '', 24)}${params.selector ? ` (${cleanText(params.selector, 48)})` : ''}`;
    case 'wait':
      return params.ms !== undefined ? `wait ${Number(params.ms)}ms` : `wait ${cleanText(params.selector || '', 64)}`;
    case 'eval':
      return `eval (${typeof params.expr === 'string' ? params.expr.length : 0} chars)`;
    case 'login':
      return 'login';
    case 'passkey-enroll':
      return 'passkey-enroll';
    case 'screenshot':
      return `screenshot ${params.path ? path.basename(cleanText(params.path, 120)) : 'viewport'}`;
    case 'switch':
    case 'close-tab':
    case 'pin':
    case 'unpin':
      return `${cmd} ${params.index !== undefined ? `#${params.index}` : ''}`.trim();
    case 'trim':
      return `trim${params.keep !== undefined ? ` (keep=${params.keep})` : ''}`;
    case 'geo':
      return `geo ${cleanText(params.action || 'status', 16)}`;
    default:
      return cmd;
  }
}

function categorizeError(err) {
  const msg = String(err?.message || err || '');
  if (/takeover/i.test(msg)) return 'takeover-locked';
  if (/timeout/i.test(msg)) return 'timeout';
  if (/Unknown command/i.test(msg)) return 'invalid-command';
  if (/Missing required/i.test(msg)) return 'invalid-params';
  return 'execution-error';
}

function broadcastEvent(type, payload = {}) {
  const line = `${JSON.stringify({
    type,
    ts: Date.now(),
    profileName: config.profileName,
    ...payload,
  })}\n`;
  for (const sub of subscribers) {
    sub.sendLine(line);
  }
}

function recordActivityEnd(entry) {
  recentActivity.push(entry);
  if (recentActivity.length > MAX_RECENT_ACTIVITY) {
    recentActivity.splice(0, recentActivity.length - MAX_RECENT_ACTIVITY);
  }
}

class SubscribeClient {
  constructor(conn) {
    this.conn = conn;
    this.closed = false;
  }

  send(obj) {
    return this.sendLine(`${JSON.stringify(obj)}\n`);
  }

  sendLine(line) {
    if (this.closed || this.conn.destroyed || !this.conn.writable) return false;
    if (this.conn.writableLength > WATCH_BACKPRESSURE_BYTES) return false;
    try {
      this.conn.write(line);
      return true;
    } catch {
      return false;
    }
  }

  close({ sendEndReason = null } = {}) {
    if (this.closed) return;
    if (sendEndReason) {
      this.send({ type: 'end', reason: sendEndReason, ts: Date.now(), profileName: config.profileName });
    }
    this.closed = true;
    subscribers.delete(this);
  }
}

function getLivePages() {
  if (!ctx) return [];
  return ctx.pages().filter((p) => !p.isClosed());
}

function loadProfileConfigSafe() {
  if (config.explicitProfilePath) return null;
  try {
    return getProfile(config.profileName).config;
  } catch {
    return lastLoadedProfileConfig;
  }
}

function buildStatusConfigSummary(profileConfig) {
  return {
    proxy: redactProxy(profileConfig?.proxy ?? null),
    geoMode: profileConfig?.geoMode ?? 'off',
    timezoneId: profileConfig?.timezoneId ?? null,
    locale: profileConfig?.locale ?? null,
    windowSize: profileConfig?.windowSize ?? null,
    downloadDir: profileConfig?.downloadDir ?? null,
    themeColor: profileConfig?.themeColor ?? null,
    prefs: profileConfig?.prefs ?? null,
  };
}

class WatchClient {
  constructor(conn, params = {}) {
    this.conn = conn;
    this.maxWidth = clampInt(params.maxWidth, 32, 1920, 160);
    this.maxHeight = clampInt(params.maxHeight, 24, 1080, 96);
    this.maxFps = clampFps(params.maxFps, 4);
    this.closed = false;
    this.cdp = null;
    this.frameHandler = null;
    this.attachedPage = null;
    this.generation = 0;
    this.lastFrameSentAt = 0;
    this.hasEmittedFrameForPage = false;
    this.fallbackTimer = null;
    this.navRefreshTimer = null;
    this.cachedTitle = '';
    this.lastUrl = '';
    this.lastTitleFetchAt = 0;
    this.titleFetchInFlight = false;
  }

  send(obj, { checkBackpressure = false } = {}) {
    if (this.closed || this.conn.destroyed || !this.conn.writable) return false;
    if (checkBackpressure && this.conn.writableLength > WATCH_BACKPRESSURE_BYTES) return false;
    try {
      this.conn.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  clearTimers() {
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (this.navRefreshTimer) {
      clearTimeout(this.navRefreshTimer);
      this.navRefreshTimer = null;
    }
  }

  async detachCdp() {
    this.clearTimers();
    const cdp = this.cdp;
    const handler = this.frameHandler;
    this.cdp = null;
    this.frameHandler = null;
    this.attachedPage = null;
    if (!cdp) return;
    try {
      if (handler && typeof cdp.off === 'function') {
        cdp.off('Page.screencastFrame', handler);
      }
    } catch { /* ignore */ }
    await cdp.send('Page.stopScreencast').catch(() => {});
    await cdp.detach().catch(() => {});
  }

  emitFrame(data, dims, page, now) {
    const pages = getLivePages();
    const tabIndex = pages.indexOf(page);
    const width = dims?.width || this.maxWidth;
    const height = dims?.height || this.maxHeight;
    const url = page && !page.isClosed() ? page.url() : '';

    const sent = this.send({
      type: 'frame',
      data,
      width,
      height,
      url,
      title: this.cachedTitle,
      tabIndex: tabIndex >= 0 ? tabIndex : 0,
      tabsCount: pages.length,
      mode: ctx?.__stealth?.mode || '',
      profileName: config.profileName,
      ts: now,
    }, { checkBackpressure: true });

    if (sent) {
      this.lastFrameSentAt = now;
      this.hasEmittedFrameForPage = true;
      if (this.fallbackTimer) {
        clearTimeout(this.fallbackTimer);
        this.fallbackTimer = null;
      }
    }
    return sent;
  }

  async captureSnapshotFrame(gen, cdp, page, { onlyIfNoFrame = true, minSinceTs = 0 } = {}) {
    if (this.closed || gen !== this.generation || !page || page.isClosed() || !ctx) return;
    if (onlyIfNoFrame && this.hasEmittedFrameForPage) return;
    if (minSinceTs > 0 && this.lastFrameSentAt >= minSinceTs) return;

    let data = null;
    try {
      const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
      data = res?.data || null;
    } catch {
      try {
        const buf = await page.screenshot({ type: 'png' });
        data = buf.toString('base64');
      } catch {
        data = null;
      }
    }
    if (!data || this.closed || gen !== this.generation || page.isClosed()) return;
    if (onlyIfNoFrame && this.hasEmittedFrameForPage) return;
    if (minSinceTs > 0 && this.lastFrameSentAt >= minSinceTs) return;

    this.cachedTitle = await page.title().catch(() => this.cachedTitle);
    this.lastUrl = page.isClosed() ? '' : page.url();
    this.lastTitleFetchAt = Date.now();
    const dims = readPngDimsFromBase64(data);
    this.emitFrame(data, dims, page, Date.now());
  }

  async attachToPage(page) {
    const gen = ++this.generation;
    await this.detachCdp();
    if (this.closed || gen !== this.generation) return;

    if (!page || page.isClosed() || !ctx) {
      const sleeping = !ctx;
      this.send({
        type: 'status',
        message: sleeping
          ? 'Browser sleeping — waiting for agent command...'
          : 'Waiting for active page...',
        mode: sleeping ? 'sleeping' : (ctx.__stealth?.mode || 'running'),
        profileName: config.profileName,
      });
      return;
    }

    this.hasEmittedFrameForPage = false;
    this.lastFrameSentAt = 0;
    this.lastUrl = page.url();
    this.cachedTitle = await page.title().catch(() => '');
    this.lastTitleFetchAt = Date.now();
    if (this.closed || gen !== this.generation || page.isClosed() || !ctx) return;

    let cdp;
    try {
      cdp = await ctx.newCDPSession(page);
    } catch {
      if (!this.closed && gen === this.generation) {
        this.send({
          type: 'status',
          message: 'Waiting for active page...',
          mode: ctx?.__stealth?.mode || 'sleeping',
          profileName: config.profileName,
        });
      }
      return;
    }

    if (this.closed || gen !== this.generation || page.isClosed() || !ctx) {
      await cdp.detach().catch(() => {});
      return;
    }

    this.cdp = cdp;
    this.attachedPage = page;
    const minIntervalMs = Math.floor(1000 / this.maxFps);

    const onScreencastFrame = ({ data, metadata, sessionId }) => {
      // CRITICAL: Immediately ack EVERY screencast frame (even when throttled or closing),
      // otherwise Chromium stalls and stops producing further frames.
      cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});

      if (this.closed || gen !== this.generation || !data) return;

      const now = Date.now();
      if (this.hasEmittedFrameForPage && (now - this.lastFrameSentAt) < minIntervalMs) {
        return;
      }

      const currentUrl = page.isClosed() ? '' : page.url();
      if (
        !this.titleFetchInFlight
        && !page.isClosed()
        && (currentUrl !== this.lastUrl || (now - this.lastTitleFetchAt) > 1000)
      ) {
        this.lastUrl = currentUrl;
        this.titleFetchInFlight = true;
        page.title()
          .then((t) => {
            this.cachedTitle = t || '';
            this.lastTitleFetchAt = Date.now();
          })
          .catch(() => {})
          .finally(() => {
            this.titleFetchInFlight = false;
          });
      }

      const headerDims = readPngDimsFromBase64(data);
      const dims = headerDims || (metadata?.deviceWidth && metadata?.deviceHeight
        ? { width: Math.round(metadata.deviceWidth), height: Math.round(metadata.deviceHeight) }
        : { width: this.maxWidth, height: this.maxHeight });

      this.emitFrame(data, dims, page, now);
    };

    this.frameHandler = onScreencastFrame;
    cdp.on('Page.screencastFrame', onScreencastFrame);

    try {
      await cdp.send('Page.startScreencast', {
        format: 'png',
        maxWidth: this.maxWidth,
        maxHeight: this.maxHeight,
        everyNthFrame: 1,
      });
    } catch {
      await this.detachCdp();
      return;
    }

    if (this.closed || gen !== this.generation) {
      await this.detachCdp();
      return;
    }

    // Static-page fallback: if no screencast repaint arrives within ~500ms, emit one
    // screenshot frame so the terminal viewer immediately renders idle pages.
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = null;
      this.captureSnapshotFrame(gen, cdp, page, { onlyIfNoFrame: true }).catch(() => {});
    }, WATCH_FALLBACK_MS);
    this.fallbackTimer.unref();
  }

  schedulePostNavigationRefresh(page) {
    if (this.closed || !this.cdp || this.attachedPage !== page) return;
    const gen = this.generation;
    const cdp = this.cdp;
    const navDoneAt = Date.now();
    if (this.navRefreshTimer) clearTimeout(this.navRefreshTimer);
    this.navRefreshTimer = setTimeout(() => {
      this.navRefreshTimer = null;
      this.captureSnapshotFrame(gen, cdp, page, { onlyIfNoFrame: false, minSinceTs: navDoneAt }).catch(() => {});
    }, 350);
    this.navRefreshTimer.unref();
  }

  async handleResize(nextWidth, nextHeight) {
    this.maxWidth = clampInt(nextWidth, 32, 1920, this.maxWidth);
    this.maxHeight = clampInt(nextHeight, 24, 1080, this.maxHeight);
    if (this.closed || !this.attachedPage || this.attachedPage.isClosed() || !ctx) return;
    await this.attachToPage(this.attachedPage);
  }

  async close({ sendEndReason = null } = {}) {
    if (this.closed) return;
    if (sendEndReason) {
      this.send({ type: 'end', reason: sendEndReason });
    }
    this.closed = true;
    this.generation++;
    watchers.delete(this);
    await this.detachCdp();
    if (watchers.size === 0 && !shuttingDown) {
      resetIdleTimer();
    }
  }
}

function notifyWatchersPageChanged() {
  for (const w of watchers) {
    w.attachToPage(activePage).catch(() => {});
  }
}

function notifyWatchersNavigated(page) {
  for (const w of watchers) {
    w.schedulePostNavigationRefresh(page);
  }
}

function setActivePage(page) {
  const next = page && !page.isClosed() ? page : null;
  if (next === activePage) return;
  activePage = next;
  notifyWatchersPageChanged();
}

async function ensureBrowser(launchOverrides = {}) {
  if (ctx) return ctx;
  if (launchingPromise) return launchingPromise;

  launchingPromise = withProfileLease(config.lockPath, async () => {
    const overrideProfilePath = launchOverrides.profile ? path.resolve(launchOverrides.profile) : null;
    const useExternalPath = overrideProfilePath
      ? !isSubPath(overrideProfilePath, PROFILES_DIR)
      : config.explicitProfilePath;

    // Fail closed: a named profile without a readable profile.json must never launch, otherwise
    // Chrome would silently start without that profile's proxy / geo configuration.
    let profileLaunchOpts = null;
    let geoPlan = null;
    if (!useExternalPath) {
      const profile = getProfile(config.profileName);
      lastLoadedProfileConfig = profile.config;
      profileLaunchOpts = buildLaunchOptionsFromProfile(profile.config, profile.name);
      // One network plan feeds both Chrome's proxy and the location lookup (launch-time only).
      geoPlan = await resolveProfileGeo({ profileConfig: profile.config, geoStatePath: config.geoStatePath });
      profileLaunchOpts.contextOptions = { ...profileLaunchOpts.contextOptions, ...geoPlan.contextOptions };
    }

    if (launchOverrides.headless === true) {
      throw new Error('--headless mode has been removed; use default virtual-display mode or --visible.');
    }

    const profileDir = overrideProfilePath || config.profileDir;
    fs.mkdirSync(profileDir, { recursive: true });
    const visible = launchOverrides.visible ?? config.visible;

    const launchOpts = {
      visible,
      profileName: config.profileName,
      daemonSocket: config.socketPath,
      // The shared display (or its coordinator) vanished: checkpoint and sleep instead of letting
      // macOS migrate this profile's windows onto the user's desktop.
      onDisplayLost: () => { shutdown('display-lost').catch(() => process.exit(0)); },
      ...(profileLaunchOpts?.windowSize ? { windowSize: profileLaunchOpts.windowSize } : {}),
      ...(profileLaunchOpts?.downloadDir ? { downloadDir: profileLaunchOpts.downloadDir } : {}),
      crashpadDir: profileLaunchOpts?.crashpadDir || config.crashpadDir,
      ...(profileLaunchOpts?.themeColor !== undefined ? { themeColor: profileLaunchOpts.themeColor } : {}),
      ...(profileLaunchOpts?.preferences ? { preferences: profileLaunchOpts.preferences } : {}),
      ...(profileLaunchOpts?.contextOptions && Object.keys(profileLaunchOpts.contextOptions).length > 0
        ? { contextOptions: profileLaunchOpts.contextOptions }
        : {}),
    };

    await ensureKernelInstalled({ silent: true });
    const { launch, createBackgroundTab } = await loadBrowserModule();
    const launched = await launch(profileDir, launchOpts);
    ctx = launched;
    launchTimezoneId = profileLaunchOpts?.contextOptions?.timezoneId || null;
    currentGeo = geoPlan ? toGeoSnapshot(geoPlan.state) : null;
    // Geolocation stays "prompt" by default; only explicitly granted origins are pre-approved.
    for (const origin of profileLaunchOpts?.geoGrants || []) {
      await launched.grantPermissions(['geolocation'], { origin }).catch(() => {});
    }
    if (currentGeo) broadcastEvent('geo.changed', { geo: currentGeo });
    tabManager.setShuttingDown(false);
    tabManager.attachContext(ctx, {
      createBackgroundTab: (url) => createBackgroundTab(launched, url),
    });
    if (fs.existsSync(config.sessionPath)) {
      await tabManager.restoreSession(config.sessionPath).catch(() => {});
    }
    setActivePage(tabManager.getActivePage() || getLivePages()[0] || null);
    broadcastEvent('display.changed', {
      browserRunning: true,
      displayId: ctx.__stealth?.vdisplay?.displayId ?? null,
      vdisplay: ctx.__stealth?.vdisplay ?? null,
      windowVisible: Boolean(ctx.__stealth?.windowVisible),
      browserPid: ctx.__stealth?.pid ?? null,
      browserExe: ctx.__stealth?.binary ?? null,
      browserGeneration: ctx.__stealth?.generation ?? null,
    });
    ctx.once('close', () => {
      tabManager.detachContext();
      ctx = null;
      activePage = null;
      virtualControl = null;
      takeoverActive = false;
      currentGeo = null;
      launchTimezoneId = null;
      notifyWatchersPageChanged();
      broadcastEvent('display.changed', {
        browserRunning: false,
        displayId: null,
        vdisplay: null,
        windowVisible: false,
        browserPid: null,
        browserExe: null,
        browserGeneration: null,
      });
    });
    return ctx;
  }).finally(() => {
    launchingPromise = null;
  });

  return launchingPromise;
}

// Chrome owns tab changes during manual control. Resume on the tab the user left visible.
async function syncNativeTab() {
  const pages = getLivePages();
  if (pages.length < 2) return;
  const visible = await Promise.race([
    Promise.all(pages.map(async page => {
      const shown = await page.evaluate(() => document.visibilityState === 'visible').catch(() => false);
      return shown ? page : null;
    })),
    new Promise(resolve => setTimeout(() => resolve([]), 500)),
  ]);
  const shown = visible.filter(page => page && !page.isClosed());
  if (shown.length === 1) tabManager.setActivePage(shown[0]);
}

async function ensureActivePage() {
  await ensureBrowser();
  const page = await tabManager.ensureActivePage();
  setActivePage(page);
  return page;
}

async function takeSnapshot(page, maxChars = 6000) {
  return page.evaluate((limit) => {
    const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const cssPath = (el) => {
      if (el.id && /^[A-Za-z_][\w-]*$/.test(el.id)) return `#${el.id}`;
      const name = el.getAttribute('name');
      const tag = el.tagName.toLowerCase();
      if (name && /^[\w.-]+$/.test(name)) return `${tag}[name="${name}"]`;
      const aria = el.getAttribute('aria-label');
      if (aria && aria.length < 48 && !aria.includes('"')) return `${tag}[aria-label="${aria}"]`;
      const testId = el.getAttribute('data-testid');
      if (testId && !testId.includes('"')) return `[data-testid="${testId}"]`;
      const parts = [];
      let cur = el;
      for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
        let seg = cur.tagName.toLowerCase();
        if (cur.id && /^[A-Za-z_][\w-]*$/.test(cur.id)) {
          parts.unshift(`#${cur.id}`);
          break;
        }
        const parent = cur.parentElement;
        if (parent) {
          const same = [...parent.children].filter((c) => c.tagName === cur.tagName);
          if (same.length > 1) seg += `:nth-of-type(${same.indexOf(cur) + 1})`;
        }
        parts.unshift(seg);
        cur = parent;
      }
      return parts.join(' > ');
    };

    const isVisible = (el) => {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const interactive = [];
    const nodes = document.querySelectorAll('a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"]');
    for (const el of nodes) {
      if (interactive.length >= 80) break;
      if (!isVisible(el)) continue;
      const item = {
        tag: el.tagName.toLowerCase(),
        selector: cssPath(el),
      };
      const role = el.getAttribute('role');
      if (role) item.role = role;
      const type = el.getAttribute('type');
      if (type) item.type = type;
      const label = clean(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.getAttribute('value'));
      if (label) item.label = label.slice(0, 80);
      if (el.tagName === 'A' && el.href) item.href = el.href.slice(0, 120);
      if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && el.type !== 'password' && el.value) {
        item.value = String(el.value).slice(0, 80);
      }
      interactive.push(item);
    }

    const headings = [...document.querySelectorAll('h1, h2, h3')]
      .filter(isVisible)
      .slice(0, 20)
      .map((h) => ({ level: h.tagName.toLowerCase(), text: clean(h.innerText).slice(0, 120) }))
      .filter((h) => h.text);

    const text = clean(document.body?.innerText || '').slice(0, limit);
    return {
      url: location.href,
      title: document.title,
      headings,
      interactive,
      text,
    };
  }, maxChars);
}

/** Geo metadata for status/`sb ps`: live browser state, else last persisted state (never a lookup). */
function geoSnapshotFor(profileConfig) {
  if (ctx && currentGeo) return currentGeo;
  return storedGeoSnapshot(profileConfig, config.geoStatePath);
}

function daemonState() {
  if (takeoverActive) return 'takeover';
  if (activeRequests.size > 0) return 'working';
  return ctx ? 'idle' : 'sleeping';
}

/** Eligibility report for the cross-profile memory governor (never resets the idle timer). */
function governorInspection() {
  const reasons = [];
  if (!ctx) reasons.push('browser-not-running');
  if (shuttingDown) reasons.push('shutting-down');
  if (launchingPromise) reasons.push('launching');
  if (activeRequests.size > 0 || queuedMutations > 0) reasons.push('active-requests');
  if (takeoverActive) reasons.push('human-takeover');
  if (watchers.size > 0) reasons.push('active-watchers');
  const counts = ctx ? tabManager.getCounts() : { active: 0, suspended: 0 };
  return {
    profile: config.profileName,
    eligible: reasons.length === 0,
    reasons,
    lastActivityAt,
    idleMs: Date.now() - lastActivityAt,
    activeTabs: counts.active,
    suspendedTabs: counts.suspended,
  };
}

async function handleGovernor(action) {
  const inspection = governorInspection();
  if (action === 'trim') {
    if (!inspection.eligible) return { trimmed: false, reasons: inspection.reasons };
    const res = await tabManager.trim({ keep: 1, force: false });
    return { trimmed: res.suspendedCount > 0, suspended: res.suspendedCount, skippedDirty: res.skippedDirtyCount };
  }
  if (action === 'hibernate') {
    if (!inspection.eligible) return { hibernated: false, reasons: inspection.reasons };
    const blockers = await tabManager.inspectHibernation();
    if (blockers.length > 0) {
      return { hibernated: false, reasons: ['uncheckpointable-state'], blockers };
    }
    // Checkpoint first; a failed checkpoint cancels the hibernation so no work is lost.
    let checkpoint;
    try {
      checkpoint = await tabManager.saveSession(config.sessionPath);
    } catch (err) {
      return { hibernated: false, reasons: ['checkpoint-failed'], error: err?.message || String(err) };
    }
    if (!governorInspection().eligible) return { hibernated: false, reasons: ['became-active'] };
    setTimeout(() => {
      shutdown('memory-pressure', { checkpointed: true }).catch(() => process.exit(0));
    }, 25);
    return { hibernated: true, checkpoint: { saved: checkpoint.saved, count: checkpoint.count } };
  }
  return inspection;
}

async function evaluateTimezone(target) {
  return Promise.race([
    target.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1500)),
  ]);
}

/**
 * Compare the timezone observed in every live frame and worker with `expected`.
 * SharedWorkers are not scriptable from here, so they are reported as `unverified`.
 */
async function checkTimezoneConsistency(expected) {
  const stale = [];
  let checked = 0;
  let unverified = 0;
  const probe = async (kind, target, url) => {
    // Chrome's own component-extension workers are not observable by web content and always run
    // in the host timezone; only web-facing contexts matter for consistency.
    if (/^(chrome-extension|chrome|devtools):/i.test(url || '')) return;
    try {
      const tz = await evaluateTimezone(target);
      checked += 1;
      if (!sameTimezone(tz, expected)) stale.push({ kind, url: sanitizeUrlForActivity(url), timezone: tz });
    } catch {
      unverified += 1;
    }
  };
  const jobs = [];
  for (const page of getLivePages()) {
    for (const frame of page.frames()) jobs.push(probe('frame', frame, frame.url()));
    for (const worker of page.workers()) jobs.push(probe('worker', worker, worker.url()));
  }
  for (const sw of ctx.serviceWorkers()) jobs.push(probe('service-worker', sw, sw.url()));
  await Promise.all(jobs);
  try {
    const session = await ctx.browser().newBrowserCDPSession();
    const { targetInfos } = await session.send('Target.getTargets');
    unverified += targetInfos.filter((t) => t.type === 'shared_worker').length;
    await session.detach().catch(() => {});
  } catch { /* target listing is best effort */ }
  return { expected, checked, unverified, stale };
}

const geoSessions = new WeakMap(); // page -> CDP session kept open so a live override persists

/**
 * Explicit `sb geo sync`: re-resolve the network location (bypassing the cache) and apply it to a
 * running browser with native CDP emulation only. A timezone that differs from the one applied at
 * launch cannot be replaced consistently for new tabs / existing workers, so the result reports
 * `restartRequired: true` instead of patching JavaScript.
 */
async function syncGeo(profile) {
  if (profile.config.geoMode === 'off') {
    throw new GeoError('GEO_DISABLED', `Profile "${profile.name}" has geo mode "off"; run "sb profile update ${profile.name} --geo auto" first.`);
  }
  const { state } = await resolveProfileGeo({
    profileConfig: profile.config,
    geoStatePath: config.geoStatePath,
    bypassCache: true,
    strict: true,
  });
  let restartRequired = false;
  let consistency = null;
  if (ctx) {
    const expected = state.timezoneId || null;
    await ctx.setGeolocation(state.geolocation || null);
    if (expected) {
      for (const page of getLivePages()) {
        try {
          let session = geoSessions.get(page);
          if (!session) {
            session = await ctx.newCDPSession(page);
            geoSessions.set(page, session);
          }
          await session.send('Emulation.setTimezoneOverride', { timezoneId: expected });
        } catch { /* reported through the consistency check below */ }
      }
    }
    consistency = await checkTimezoneConsistency(expected || Intl.DateTimeFormat().resolvedOptions().timeZone);
    const launchMatches = expected ? sameTimezone(expected, launchTimezoneId) : !launchTimezoneId;
    restartRequired = !launchMatches || consistency.stale.length > 0;
  }
  currentGeo = toGeoSnapshot(state, { restartRequired });
  broadcastEvent('geo.changed', { geo: currentGeo });
  return {
    profileName: config.profileName,
    synced: true,
    applied: Boolean(ctx),
    browserRunning: Boolean(ctx),
    restartRequired,
    ...(consistency ? { consistency } : {}),
    geo: currentGeo,
  };
}

function buildStatusSnapshot() {
  const idleElapsedMs = Date.now() - lastActivityAt;
  const profileConfig = loadProfileConfigSafe();
  const counts = ctx
    ? tabManager.getCounts()
    : { total: 0, active: 0, suspended: 0, maxActiveTabs: config.maxActiveTabs };
  return {
    running: true,
    protocolVersion: PROTOCOL_VERSION,
    pid: process.pid,
    profileName: config.profileName,
    socket: config.socketPath,
    profile: config.profileDir,
    uptimeMs: Date.now() - startedAt,
    idleTimeoutMs: config.idleMs,
    idleRemainingMs: (watchers.size > 0 || takeoverActive || activeRequests.size > 0)
      ? config.idleMs
      : Math.max(0, config.idleMs - idleElapsedMs),
    watchersCount: watchers.size,
    subscribersCount: subscribers.size,
    takeoverActive,
    browserRunning: Boolean(ctx),
    state: daemonState(),
    windowVisible: Boolean(ctx?.__stealth?.windowVisible),
    config: buildStatusConfigSummary(profileConfig),
    geo: geoSnapshotFor(profileConfig),
    browser: ctx ? ctx.__stealth : getSleepingBrowserMeta(),
    tabsCount: counts.total,
    activeTabsCount: counts.active,
    suspendedTabsCount: counts.suspended,
    maxActiveTabs: counts.maxActiveTabs,
    activeUrl: activePage && !activePage.isClosed() ? activePage.url() : null,
    activeUrlSanitized: activePage && !activePage.isClosed() ? sanitizeUrlForActivity(activePage.url()) : null,
    lastActivityAt,
    activeRequests: [...activeRequests.values()],
    lastCaller,
    recentActivity: recentActivity.slice(-20),
  };
}

async function handleCommand(cmd, params = {}, callerMeta = null) {
  if (!PASSIVE_COMMANDS.has(cmd)) {
    resetIdleTimer();
  }

  const isReadOnlyGeo = cmd === 'geo' && (params.action || 'status') === 'status';
  if (virtualControl && cmd === 'show' && params.token !== virtualControl) {
    throw new Error('Use Show on Desktop in the active Take Over window.');
  }
  if (virtualControl && (MUTATING_COMMANDS.has(cmd) || cmd === 'open-external') && cmd !== 'stop' && !isReadOnlyGeo) {
    throw new Error('Human takeover is active. Release control before running Agent actions.');
  }
  if (takeoverActive && MUTATING_COMMANDS.has(cmd) && !isReadOnlyGeo && params.force !== true) {
    throw new Error(
      `Profile "${config.profileName}" is under manual human takeover; run "sb hide" (or pass --force) before "${cmd}".`,
    );
  }

  switch (cmd) {
    case 'ping':
      return { pong: true, pid: process.pid, protocolVersion: PROTOCOL_VERSION };

    case 'status':
      return buildStatusSnapshot();

    case 'governor':
      return handleGovernor(params.action || 'inspect');

    case 'geo': {
      if (config.explicitProfilePath) throw new Error('Geo commands require a named profile.');
      const profile = getProfile(config.profileName);
      const action = params.action || 'status';
      if (action === 'status') {
        return { profileName: config.profileName, browserRunning: Boolean(ctx), geo: geoSnapshotFor(profile.config) };
      }
      if (action === 'sync') return syncGeo(profile);
      if (action === 'grant' || action === 'revoke') {
        const origin = validateGrantOrigin(params.origin);
        const grants = new Set(profile.config.geoGrants);
        if (action === 'grant') grants.add(origin);
        else grants.delete(origin);
        const updated = updateProfile(profile.name, { geoGrants: [...grants] });
        if (ctx) {
          // Permission overrides are context-wide: rebuild them from the persisted grant list.
          await ctx.clearPermissions();
          for (const granted of updated.config.geoGrants) {
            await ctx.grantPermissions(['geolocation'], { origin: granted });
          }
        }
        return {
          profileName: config.profileName,
          [action === 'grant' ? 'granted' : 'revoked']: origin,
          geoGrants: updated.config.geoGrants,
          applied: Boolean(ctx),
        };
      }
      throw new Error(`Unknown geo action "${action}"`);
    }

    case 'start': {
      if (params.idleMs && Number.isFinite(Number(params.idleMs)) && Number(params.idleMs) > 0) {
        config.idleMs = Number(params.idleMs);
        resetIdleTimer();
      }
      if (params.maxActiveTabs !== undefined) {
        config.maxActiveTabs = clampMaxActiveTabs(params.maxActiveTabs);
        tabManager.setMaxActiveTabs(config.maxActiveTabs);
      }
      await ensureBrowser(params);
      const page = await ensureActivePage();
      return {
        started: true,
        pid: process.pid,
        profileName: config.profileName,
        maxActiveTabs: config.maxActiveTabs,
        browser: ctx.__stealth,
        url: page.url(),
      };
    }

    case 'takeover': {
      if (virtualControl || takeoverActive) throw new Error('Already under human takeover.');
      if ([...activeRequests.values()].some(r => r.cmd === 'passkey-enroll')) {
        throw new Error('Wait for passkey enrollment to finish.');
      }
      const page = await ensureActivePage();
      if (!ctx.__stealth.vdisplay || ctx.__stealth.windowVisible) throw new Error('Virtual display required.');
      await page.bringToFront();
      virtualControl = randomUUID();
      takeoverActive = true;
      pauseIdleTimer();
      broadcastEvent('takeover.changed', { takeoverActive: true, windowVisible: false, caller: callerMeta });
      return { token: virtualControl };
    }

    case 'show': {
      await ensureBrowser();
      const page = await ensureActivePage();
      const { showBrowserWindow } = await loadBrowserModule();
      const res = await showBrowserWindow(ctx, { ...params, page });
      virtualControl = null;
      takeoverActive = true;
      pauseIdleTimer();
      broadcastEvent('takeover.changed', {
        takeoverActive: true,
        windowVisible: true,
        caller: callerMeta,
      });
      broadcastEvent('display.changed', {
        browserRunning: true,
        displayId: ctx.__stealth?.vdisplay?.displayId ?? null,
        vdisplay: ctx.__stealth?.vdisplay ?? null,
        windowVisible: true,
        browserPid: ctx.__stealth?.pid ?? null,
        browserExe: ctx.__stealth?.binary ?? null,
        browserGeneration: ctx.__stealth?.generation ?? null,
      });
      return { profileName: config.profileName, takeoverActive: true, browserPid: ctx.__stealth?.pid, ...res };
    }

    case 'hide': {
      if (virtualControl) {
        await syncNativeTab();
        virtualControl = null;
        takeoverActive = false;
        resetIdleTimer();
        broadcastEvent('takeover.changed', { takeoverActive: false, windowVisible: false, caller: callerMeta });
        return { takeoverActive: false, visible: false };
      }
      await ensureBrowser();
      await ensureActivePage();
      await syncNativeTab();
      const { hideBrowserWindow } = await loadBrowserModule();
      const res = await hideBrowserWindow(ctx);
      takeoverActive = false;
      resetIdleTimer();
      broadcastEvent('takeover.changed', {
        takeoverActive: false,
        windowVisible: false,
        caller: callerMeta,
      });
      broadcastEvent('display.changed', {
        browserRunning: true,
        displayId: ctx.__stealth?.vdisplay?.displayId ?? null,
        vdisplay: ctx.__stealth?.vdisplay ?? null,
        windowVisible: false,
        browserPid: ctx.__stealth?.pid ?? null,
        browserExe: ctx.__stealth?.binary ?? null,
        browserGeneration: ctx.__stealth?.generation ?? null,
      });
      return { profileName: config.profileName, takeoverActive: false, ...res };
    }

    case 'open-external': {
      const rawUrl = typeof params.url === 'string' ? params.url.trim() : '';
      if (!rawUrl) throw new Error('Missing required "url"');
      const normalizedUrl = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
      let parsedUrl;
      try {
        parsedUrl = new URL(normalizedUrl);
      } catch (err) {
        throw new Error(`Invalid external URL "${rawUrl}": ${err.message}`);
      }
      if (!EXTERNAL_URL_PROTOCOLS.has(parsedUrl.protocol)) {
        throw new Error(`Unsupported external URL scheme "${parsedUrl.protocol}": only http, https, and file are allowed.`);
      }

      await ensureBrowser();
      await tabManager.openNewTab({ url: 'about:blank', background: false, activate: true });
      const page = tabManager.getActivePage() || await ensureActivePage();
      let navError = null;
      try {
        await page.goto(normalizedUrl, {
          waitUntil: params.waitUntil || 'commit',
          timeout: Number(params.timeout) || 20000,
        });
      } catch (err) {
        navError = err;
      }
      notifyWatchersNavigated(page);

      if (ctx.__stealth?.vdisplay) {
        const { showBrowserWindow } = await loadBrowserModule();
        const res = await showBrowserWindow(ctx, { page });
        takeoverActive = true;
        pauseIdleTimer();
        broadcastEvent('takeover.changed', {
          takeoverActive: true,
          windowVisible: true,
          caller: callerMeta,
        });
        broadcastEvent('display.changed', {
          browserRunning: true,
          displayId: ctx.__stealth?.vdisplay?.displayId ?? null,
          vdisplay: ctx.__stealth?.vdisplay ?? null,
          windowVisible: true,
          browserPid: ctx.__stealth?.pid ?? null,
          browserExe: ctx.__stealth?.binary ?? null,
          browserGeneration: ctx.__stealth?.generation ?? null,
        });
        return {
          openedExternal: true,
          profileName: config.profileName,
          url: page.url(),
          title: await page.title().catch(() => ''),
          takeoverActive: true,
          ...(navError ? { navigationWarning: navError.message } : {}),
          ...res,
        };
      }

      await page.bringToFront().catch(() => {});
      return {
        openedExternal: true,
        profileName: config.profileName,
        url: page.url(),
        title: await page.title().catch(() => ''),
        takeoverActive,
        visible: true,
        ...(navError ? { navigationWarning: navError.message } : {}),
      };
    }

    case 'stop': {
      // Respond before exiting so the client gets a clean acknowledgement.
      setTimeout(() => {
        shutdown('cli-stop').catch(() => process.exit(0));
      }, 25);
      return { stopped: true, pid: process.pid, profileName: config.profileName };
    }

    case 'tabs': {
      await ensureBrowser();
      const tabs = await tabManager.listTabs();
      return { tabs, ...tabManager.getCounts() };
    }

    case 'new-tab': {
      await ensureBrowser();
      const url = typeof params.url === 'string' && params.url.trim() ? params.url.trim() : 'about:blank';
      return tabManager.openNewTab({
        url,
        background: params.background !== false,
        activate: params.activate !== false,
        waitUntil: params.waitUntil || 'domcontentloaded',
      });
    }

    case 'switch': {
      await ensureBrowser();
      return tabManager.switchTab(params.index, { bringToFront: Boolean(params.bringToFront) });
    }

    case 'close-tab': {
      await ensureBrowser();
      return tabManager.closeTab(params.index);
    }

    case 'trim': {
      await ensureBrowser();
      return tabManager.trim({
        keep: params.keep !== undefined ? Number(params.keep) : 1,
        force: Boolean(params.force),
      });
    }

    case 'pin': {
      await ensureBrowser();
      return tabManager.pinTab(params.index, true);
    }

    case 'unpin': {
      await ensureBrowser();
      return tabManager.pinTab(params.index, false);
    }

    case 'open':
    case 'goto': {
      const url = typeof params.url === 'string' ? params.url.trim() : '';
      if (!url) throw new Error('Missing required "url"');
      const normalizedUrl = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(url) ? url : `https://${url}`;
      const page = await ensureActivePage();
      const res = await page.goto(normalizedUrl, {
        waitUntil: params.waitUntil || 'domcontentloaded',
        timeout: Number(params.timeout) || 45000,
      });
      notifyWatchersNavigated(page);
      return {
        url: page.url(),
        status: res ? res.status() : null,
        title: await page.title().catch(() => ''),
      };
    }

    case 'back': {
      const page = await ensureActivePage();
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: Number(params.timeout) || 30000 });
      notifyWatchersNavigated(page);
      return { url: page.url(), title: await page.title().catch(() => '') };
    }

    case 'forward': {
      const page = await ensureActivePage();
      await page.goForward({ waitUntil: 'domcontentloaded', timeout: Number(params.timeout) || 30000 });
      notifyWatchersNavigated(page);
      return { url: page.url(), title: await page.title().catch(() => '') };
    }

    case 'reload': {
      const page = await ensureActivePage();
      await page.reload({ waitUntil: params.waitUntil || 'domcontentloaded', timeout: Number(params.timeout) || 45000 });
      notifyWatchersNavigated(page);
      return { url: page.url(), title: await page.title().catch(() => '') };
    }

    case 'url': {
      const page = await ensureActivePage();
      return { url: page.url() };
    }

    case 'title': {
      const page = await ensureActivePage();
      return { title: await page.title() };
    }

    case 'text': {
      const page = await ensureActivePage();
      const selector = params.selector || 'body';
      const text = await page.locator(selector).first().innerText({ timeout: Number(params.timeout) || 15000 });
      return { selector, text };
    }

    case 'html': {
      const page = await ensureActivePage();
      const selector = params.selector;
      const html = selector
        ? await page.locator(selector).first().evaluate((el) => el.outerHTML)
        : await page.content();
      return { selector: selector || 'document', html };
    }

    case 'snapshot': {
      const page = await ensureActivePage();
      return takeSnapshot(page, Number(params.maxChars) || 6000);
    }

    case 'click': {
      if (!params.selector) throw new Error('Missing required "selector"');
      const page = await ensureActivePage();
      await page.locator(params.selector).first().click({ timeout: Number(params.timeout) || 15000 });
      return { clicked: params.selector, url: page.url() };
    }

    case 'fill': {
      if (!params.selector) throw new Error('Missing required "selector"');
      const page = await ensureActivePage();
      await page.locator(params.selector).first().fill(String(params.value ?? ''), { timeout: Number(params.timeout) || 15000 });
      return { filled: params.selector };
    }

    case 'type': {
      if (!params.selector) throw new Error('Missing required "selector"');
      const page = await ensureActivePage();
      await page.locator(params.selector).first().pressSequentially(String(params.text ?? ''), {
        delay: Number(params.delay) || 20,
        timeout: Number(params.timeout) || 15000,
      });
      return { typed: params.selector };
    }

    case 'press': {
      if (!params.key) throw new Error('Missing required "key"');
      const page = await ensureActivePage();
      if (params.selector) {
        await page.locator(params.selector).first().press(params.key, { timeout: Number(params.timeout) || 15000 });
      } else {
        await page.keyboard.press(params.key);
      }
      return { pressed: params.key };
    }

    case 'wait': {
      const page = await ensureActivePage();
      if (params.ms !== undefined && params.ms !== null) {
        await page.waitForTimeout(Number(params.ms));
        return { waitedMs: Number(params.ms) };
      }
      if (!params.selector) throw new Error('Provide a selector or milliseconds to wait');
      await page.locator(params.selector).first().waitFor({
        state: params.state || 'visible',
        timeout: Number(params.timeout) || 30000,
      });
      return { waitedSelector: params.selector };
    }

    case 'eval': {
      if (typeof params.expr !== 'string' || !params.expr.trim()) {
        throw new Error('Missing required JS expression');
      }
      const page = await ensureActivePage();
      const result = await page.evaluate(async (source) => {
        let fn;
        try {
          // eslint-disable-next-line no-new-func
          fn = new Function(`return (async () => (\n${source}\n))();`);
        } catch {
          // eslint-disable-next-line no-new-func
          fn = new Function(`return (async () => {\n${source}\n})();`);
        }
        return await fn();
      }, params.expr);
      return { result };
    }

    case 'screenshot': {
      const page = await ensureActivePage();
      const outPath = params.path
        ? path.resolve(params.cwd || process.cwd(), params.path)
        : path.join(ensureSecureDir(SCREENSHOTS_DIR), `screenshot-${config.profileName}-${Date.now()}.png`);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      await page.screenshot({ path: outPath, fullPage: Boolean(params.fullPage) });
      return { path: outPath, fullPage: Boolean(params.fullPage) };
    }

    case 'cookies': {
      await ensureBrowser();
      const urls = Array.isArray(params.urls) && params.urls.length ? params.urls : undefined;
      return { cookies: await ctx.cookies(urls) };
    }

    case 'login': {
      const page = await ensureActivePage();
      const { performSmartLogin } = await loadLoginModule();
      const res = await performSmartLogin(page, {
        user: params.user,
        pass: params.pass,
        totp: params.totp,
        totpSecret: params.totpSecret,
        save: Boolean(params.save),
        useVault: params.useVault !== false,
        usePasskey: params.usePasskey !== false,
        userSelector: params.userSelector,
        passSelector: params.passSelector,
        totpSelector: params.totpSelector,
        submitSelector: params.submitSelector,
        timeoutMs: params.timeout !== undefined ? Number(params.timeout) : undefined,
        vaultPath: config.vaultPath,
        passkeysPath: config.passkeysPath,
      });

      if (
        params.autoShow !== false
        && ['needs_human', 'needs_passkey', 'needs_2fa'].includes(res.stage)
        && ctx.__stealth?.vdisplay
      ) {
        const { showBrowserWindow } = await loadBrowserModule();
        await showBrowserWindow(ctx, { page });
        takeoverActive = true;
        pauseIdleTimer();
        broadcastEvent('takeover.changed', {
          takeoverActive: true,
          windowVisible: true,
          caller: callerMeta,
        });
        broadcastEvent('display.changed', {
          browserRunning: true,
          displayId: ctx.__stealth?.vdisplay?.displayId ?? null,
          vdisplay: ctx.__stealth?.vdisplay ?? null,
          windowVisible: true,
          browserPid: ctx.__stealth?.pid ?? null,
          browserExe: ctx.__stealth?.binary ?? null,
          browserGeneration: ctx.__stealth?.generation ?? null,
        });
        notifyHumanInputNeeded(config.profileName, res.stage, res.domain);
        return { ...res, autoShown: true, takeoverActive: true };
      }

      return { ...res, autoShown: false };
    }

    case 'passkey-enroll': {
      const page = await ensureActivePage();
      const { enrollSoftwarePasskey } = await loadPasskeyModule();
      const record = await enrollSoftwarePasskey(page, {
        rpId: params.rpId,
        timeoutMs: Number(params.timeout) || 90000,
        passkeysPath: config.passkeysPath,
      });
      return { enrolled: true, passkey: record };
    }

    default:
      throw new Error(`Unknown command "${cmd}"`);
  }
}

async function shutdown(reason = 'signal', { checkpointed = false } = {}) {
  if (shuttingDown) return;
  shuttingDown = true;
  pauseIdleTimer();

  // Notify and detach all streaming watchers and passive subscribers before closing.
  const watcherCloseJobs = [...watchers].map((w) => w.close({ sendEndReason: 'daemon-stopped' }).catch(() => {}));
  await Promise.allSettled(watcherCloseJobs);
  for (const sub of [...subscribers]) {
    sub.close({ sendEndReason: 'daemon-stopped' });
  }

  for (const sock of activeSockets) {
    try { sock.end(); } catch { /* ignore */ }
  }

  if (server) {
    await Promise.race([
      new Promise((resolve) => server.close(() => resolve())),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  }

  for (const sock of activeSockets) {
    try { sock.destroy(); } catch { /* ignore */ }
  }
  activeSockets.clear();

  if (ctx) {
    tabManager.setShuttingDown(true);
    if (CHECKPOINT_SHUTDOWN_REASONS.has(reason)) {
      // Sleep-type shutdowns keep the tab session for the next wake.
      if (!checkpointed) {
        await tabManager.saveSession(config.sessionPath).catch((err) => {
          console.error(`[daemon] session checkpoint failed (${reason}): ${err?.message || err}`);
        });
      }
    } else {
      try { fs.rmSync(config.sessionPath, { force: true }); } catch { /* ignore */ }
    }
    const { closeBrowserGracefully } = await loadBrowserModule();
    await closeBrowserGracefully(ctx).catch(() => {});
    tabManager.detachContext();
    ctx = null;
    activePage = null;
  } else if (!CHECKPOINT_SHUTDOWN_REASONS.has(reason)) {
    try { fs.rmSync(config.sessionPath, { force: true }); } catch { /* ignore */ }
  }

  try { fs.rmSync(config.socketPath, { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(config.pidPath, { force: true }); } catch { /* ignore */ }
  await daemonLease?.release().catch(() => {});
  daemonLease = null;

  void reason;
  process.exit(0);
}

function canConnectSocket(socketPath, timeoutMs = 1000) {
  if (!socketPath || !fs.existsSync(socketPath)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const sock = net.createConnection(socketPath);
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      finish(true);
    });
    sock.once('error', () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

function cleanupStaleSocket(socketPath) {
  if (!fs.existsSync(socketPath)) return;
  try {
    fs.rmSync(socketPath, { force: true });
  } catch {
    // Ignore if already removed.
  }
}

/** Run `fn` after every previously queued mutating command has settled (FIFO, one at a time). */
function runSerialized(fn) {
  queuedMutations += 1;
  const run = mutationQueue.then(fn).finally(() => {
    queuedMutations -= 1;
  });
  mutationQueue = run.catch(() => {});
  return run;
}

async function executeTrackedCommand(req) {
  const cmd = req.cmd;
  const params = req.params || {};
  const callerMeta = sanitizeCallerMeta(req.meta);

  if (PASSIVE_COMMANDS.has(cmd)) {
    return handleCommand(cmd, params, callerMeta);
  }

  const requestId = req.id !== undefined && req.id !== null ? String(req.id) : `r-${reqSeq++}`;
  const reqKey = `${requestId}:${reqSeq++}`;
  const summary = sanitizeCommandSummary(cmd, params);
  const started = Date.now();

  if (callerMeta) {
    lastCaller = { ...callerMeta, cmd, summary, ts: started };
  }

  const activeEntry = {
    requestId,
    cmd,
    summary,
    caller: callerMeta,
    startedAt: started,
  };
  activeRequests.set(reqKey, activeEntry);
  pauseIdleTimer();
  broadcastEvent('activity.start', activeEntry);

  try {
    const data = (MUTATING_COMMANDS.has(cmd) || ['show','hide','takeover','open-external'].includes(cmd)) && !UNQUEUED_MUTATIONS.has(cmd)
      ? await runSerialized(() => handleCommand(cmd, params, callerMeta))
      : await handleCommand(cmd, params, callerMeta);
    const finished = Date.now();
    const record = {
      requestId,
      cmd,
      summary,
      caller: callerMeta,
      ok: true,
      startedAt: started,
      endedAt: finished,
      durationMs: finished - started,
    };
    activeRequests.delete(reqKey);
    recordActivityEnd(record);
    broadcastEvent('activity.end', record);
    return data;
  } catch (err) {
    const finished = Date.now();
    const record = {
      requestId,
      cmd,
      summary,
      caller: callerMeta,
      ok: false,
      errorCategory: categorizeError(err),
      startedAt: started,
      endedAt: finished,
      durationMs: finished - started,
    };
    activeRequests.delete(reqKey);
    recordActivityEnd(record);
    broadcastEvent('activity.end', record);
    throw err;
  } finally {
    activeRequests.delete(reqKey);
    if (!shuttingDown && cmd !== 'stop') {
      resetIdleTimer();
    }
  }
}

async function main() {
  ensureSecureDir(path.dirname(config.socketPath));
  ensureSecureDir(path.dirname(config.pidPath));
  ensureSecureDir(path.dirname(config.daemonLockPath));

  if (await canConnectSocket(config.socketPath)) {
    process.exit(0);
  }
  try {
    daemonLease = await acquireProfileLease(config.daemonLockPath, { timeoutMs: 10000 });
  } catch (err) {
    if (await canConnectSocket(config.socketPath)) {
      process.exit(0);
    }
    throw err;
  }
  if (await canConnectSocket(config.socketPath)) {
    await daemonLease?.release().catch(() => {});
    daemonLease = null;
    process.exit(0);
  }

  cleanupStaleSocket(config.socketPath);

  server = net.createServer((conn) => {
    activeSockets.add(conn);
    conn.setEncoding('utf8');
    let buf = '';
    let watcher = null;
    let subscriber = null;

    const cleanupStreams = () => {
      if (watcher) {
        const w = watcher;
        watcher = null;
        w.close().catch(() => {});
      }
      if (subscriber) {
        const s = subscriber;
        subscriber = null;
        s.close();
      }
    };

    conn.on('error', () => {
      cleanupStreams();
    });

    conn.once('close', () => {
      activeSockets.delete(conn);
      cleanupStreams();
    });

    conn.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > WATCH_MAX_LINE_BYTES) {
        conn.destroy();
        return;
      }
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;

        let req;
        try {
          req = JSON.parse(line);
        } catch (err) {
          if (!watcher && !subscriber && !conn.destroyed) {
            conn.write(`${JSON.stringify({ ok: false, error: `Invalid JSON: ${err.message}` })}\n`);
          }
          continue;
        }

        // Already upgraded to a streaming watch connection: only accept control messages.
        if (watcher) {
          if (req && req.type === 'resize') {
            watcher.handleResize(req.maxWidth, req.maxHeight).catch(() => {});
          }
          continue;
        }

        // Passive subscription connections ignore subsequent frames.
        if (subscriber) {
          continue;
        }

        // Upgrade connection into a passive read-only status/event stream (never starts Chrome or resets idle).
        if (req && req.cmd === 'subscribe') {
          if (shuttingDown) {
            if (!conn.destroyed) {
              conn.write(`${JSON.stringify({ id: req.id ?? null, ok: false, error: 'Daemon is shutting down' })}\n`);
            }
            continue;
          }
          subscriber = new SubscribeClient(conn);
          subscribers.add(subscriber);
          subscriber.send({
            id: req.id ?? null,
            ok: true,
            data: {
              subscribed: true,
              protocolVersion: PROTOCOL_VERSION,
              snapshot: buildStatusSnapshot(),
            },
          });
          continue;
        }

        // Upgrade connection into a read-only live frame watcher.
        if (req && req.cmd === 'watch') {
          if (shuttingDown) {
            if (!conn.destroyed) {
              conn.write(`${JSON.stringify({ id: req.id ?? null, ok: false, error: 'Daemon is shutting down' })}\n`);
            }
            continue;
          }
          watcher = new WatchClient(conn, req.params || {});
          watchers.add(watcher);
          pauseIdleTimer();
          watcher.send({
            id: req.id ?? null,
            ok: true,
            data: { watching: true, profileName: config.profileName },
          });
          watcher.attachToPage(activePage).catch(() => {});
          continue;
        }

        executeTrackedCommand(req)
          .then((data) => {
            if (!conn.destroyed) {
              conn.write(`${JSON.stringify({ id: req.id ?? null, ok: true, data })}\n`);
            }
          })
          .catch((err) => {
            if (!conn.destroyed) {
              conn.write(`${JSON.stringify({ id: req.id ?? null, ok: false, error: err?.message || String(err) })}\n`);
            }
          });
      }
    });
  });

  server.on('error', (err) => {
    console.error(`[daemon] server error: ${err.message}`);
    process.exit(1);
  });

  await new Promise((resolve) => {
    server.listen(config.socketPath, () => {
      try { fs.chmodSync(config.socketPath, 0o600); } catch { /* ignore */ }
      resolve();
    });
  });

  fs.writeFileSync(config.pidPath, `${process.pid}\n`);
  resetIdleTimer();

  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  process.on('SIGINT', () => { shutdown('SIGINT'); });
}

main().catch((err) => {
  console.error(`[daemon] fatal: ${err?.message || err}`);
  process.exit(1);
});
