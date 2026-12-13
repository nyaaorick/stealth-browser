#!/usr/bin/env node
// src/daemon.mjs — Lazy auto-sleep Unix Socket daemon for stealth-browser.
//   * Serves NDJSON JSON-RPC (plus streaming read-only `watch` connections) over Unix socket.
//   * Lazily starts bundled CfT (+ macOS CGVirtualDisplay) with per-profile L1/L2 isolation.
//   * Uses patchright-core for 95% of Agent / dev interactions, and CDP for background tab
//     creation (Target.createTarget background:true), live screencast preview, window show/hide,
//     and graceful Browser.close.
//   * Auto-sleeps after idle timeout (default 10 min, paused while any watcher is connected):
//     closes browser, destroys virtual display, removes socket/pid, and exits cleanly (0 RAM).

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  launch,
  browserInfo,
  createBackgroundTab,
  closeBrowserGracefully,
  showBrowserWindow,
  hideBrowserWindow,
} from '../index.mjs';
import {
  RUNTIME_DIR,
  PROFILES_DIR,
} from './runtime.mjs';
import {
  DEFAULT_PROFILE_NAME,
  validateProfileName,
  resolveProfilePaths,
  getProfile,
  redactProxy,
  buildLaunchOptionsFromProfile,
} from './profiles.mjs';
import { readPngDimensions } from './png-ansi.mjs';

const DEFAULT_IDLE_MS = 10 * 60 * 1000; // 10 minutes
const WATCH_BACKPRESSURE_BYTES = 512 * 1024;
const WATCH_FALLBACK_MS = 500;
const WATCH_MAX_LINE_BYTES = 1024 * 1024;

function isSubPath(childPath, parentPath) {
  const rel = path.relative(path.resolve(parentPath), path.resolve(childPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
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

function parseCliArgs(argv) {
  let profileName = null;
  let socketPath = null;
  let pidPath = null;
  let profileDir = null;
  let idleMs = Number(process.env.SB_IDLE_TIMEOUT_MS) || DEFAULT_IDLE_MS;
  let headless = false;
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
    } else if (a === '--headless') headless = true;
    else if (a === '--visible') visible = true;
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

  return {
    profileName: effectiveProfileName,
    socketPath: socketPath || resolvedDefaults.socketPath,
    pidPath: pidPath || resolvedDefaults.pidPath,
    profileDir: effectiveProfileDir,
    explicitProfilePath,
    idleMs,
    headless,
    visible,
  };
}

const config = parseCliArgs(process.argv.slice(2));
const startedAt = Date.now();
let lastActivityAt = Date.now();
let idleTimer = null;
let server = null;
let shuttingDown = false;

let ctx = null;
let launchingPromise = null;
let activePage = null;
let lastLoadedProfileConfig = null;

const activeSockets = new Set();
const watchers = new Set();

function pauseIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function resetIdleTimer() {
  lastActivityAt = Date.now();
  pauseIdleTimer();
  if (watchers.size > 0 || shuttingDown) return;
  idleTimer = setTimeout(() => {
    shutdown('idle-timeout').catch(() => process.exit(0));
  }, config.idleMs);
  idleTimer.unref();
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
    timezoneId: profileConfig?.timezoneId ?? null,
    locale: profileConfig?.locale ?? null,
    windowSize: profileConfig?.windowSize ?? null,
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

  launchingPromise = (async () => {
    const overrideProfilePath = launchOverrides.profile ? path.resolve(launchOverrides.profile) : null;
    const useExternalPath = overrideProfilePath
      ? !isSubPath(overrideProfilePath, PROFILES_DIR)
      : config.explicitProfilePath;

    let profileLaunchOpts = null;
    if (!useExternalPath) {
      try {
        const profile = getProfile(config.profileName);
        lastLoadedProfileConfig = profile.config;
        profileLaunchOpts = buildLaunchOptionsFromProfile(profile.config, profile.name);
      } catch {
        // Gracefully fall back if profile.json is missing.
        lastLoadedProfileConfig = null;
        profileLaunchOpts = null;
      }
    }

    const profileDir = overrideProfilePath || config.profileDir;
    fs.mkdirSync(profileDir, { recursive: true });
    const headless = launchOverrides.headless ?? config.headless;
    const visible = launchOverrides.visible ?? config.visible;

    const launchOpts = {
      headless,
      visible,
      ...(profileLaunchOpts?.windowSize ? { windowSize: profileLaunchOpts.windowSize } : {}),
      ...(profileLaunchOpts?.vdisplayName ? { vdisplayName: profileLaunchOpts.vdisplayName } : {}),
      ...(profileLaunchOpts?.vdisplaySerial ? { vdisplaySerial: profileLaunchOpts.vdisplaySerial } : {}),
      ...(profileLaunchOpts?.contextOptions && Object.keys(profileLaunchOpts.contextOptions).length > 0
        ? { contextOptions: profileLaunchOpts.contextOptions }
        : {}),
    };

    const launched = await launch(profileDir, launchOpts);
    ctx = launched;
    setActivePage(getLivePages()[0] || null);
    ctx.on('page', (page) => {
      if (!activePage || activePage.isClosed()) {
        setActivePage(page);
      }
      page.once('close', () => {
        if (activePage === page) {
          setActivePage(getLivePages()[0] || null);
        }
      });
    });
    ctx.once('close', () => {
      ctx = null;
      activePage = null;
      notifyWatchersPageChanged();
    });
    return ctx;
  })().finally(() => {
    launchingPromise = null;
  });

  return launchingPromise;
}

async function ensureActivePage() {
  await ensureBrowser();
  if (activePage && !activePage.isClosed()) return activePage;
  const pages = getLivePages();
  if (pages.length > 0) {
    setActivePage(pages[0]);
    return activePage;
  }
  const page = await createBackgroundTab(ctx, 'about:blank');
  setActivePage(page);
  return activePage;
}

function resolveTabIndex(pages, indexArg) {
  if (indexArg === undefined || indexArg === null) {
    const idx = pages.indexOf(activePage);
    return idx >= 0 ? idx : 0;
  }
  const idx = Number(indexArg);
  if (!Number.isInteger(idx) || idx < 0 || idx >= pages.length) {
    throw new RangeError(`Tab index ${indexArg} out of range (0..${Math.max(0, pages.length - 1)})`);
  }
  return idx;
}

async function listTabs() {
  const pages = getLivePages();
  return Promise.all(pages.map(async (p, index) => ({
    index,
    active: p === activePage,
    url: p.url(),
    title: await p.title().catch(() => ''),
  })));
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

async function handleCommand(cmd, params = {}) {
  resetIdleTimer();

  switch (cmd) {
    case 'ping':
      return { pong: true, pid: process.pid };

    case 'status': {
      const info = browserInfo();
      const pages = getLivePages();
      const idleElapsedMs = Date.now() - lastActivityAt;
      const profileConfig = loadProfileConfigSafe();
      return {
        running: true,
        pid: process.pid,
        profileName: config.profileName,
        socket: config.socketPath,
        profile: config.profileDir,
        uptimeMs: Date.now() - startedAt,
        idleTimeoutMs: config.idleMs,
        idleRemainingMs: watchers.size > 0 ? config.idleMs : Math.max(0, config.idleMs - idleElapsedMs),
        watchersCount: watchers.size,
        browserRunning: Boolean(ctx),
        windowVisible: Boolean(ctx?.__stealth?.windowVisible),
        config: buildStatusConfigSummary(profileConfig),
        browser: ctx ? ctx.__stealth : { binary: info.binary, version: info.version, revision: info.revision, mode: 'sleeping' },
        tabsCount: pages.length,
        activeUrl: activePage && !activePage.isClosed() ? activePage.url() : null,
      };
    }

    case 'start': {
      if (params.idleMs && Number.isFinite(Number(params.idleMs)) && Number(params.idleMs) > 0) {
        config.idleMs = Number(params.idleMs);
        resetIdleTimer();
      }
      await ensureBrowser(params);
      const page = await ensureActivePage();
      return {
        started: true,
        pid: process.pid,
        profileName: config.profileName,
        browser: ctx.__stealth,
        url: page.url(),
      };
    }

    case 'show': {
      await ensureBrowser();
      const page = await ensureActivePage();
      const res = await showBrowserWindow(ctx, { ...params, page });
      return { profileName: config.profileName, ...res };
    }

    case 'hide': {
      await ensureBrowser();
      await ensureActivePage();
      const res = await hideBrowserWindow(ctx);
      return { profileName: config.profileName, ...res };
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
      return { tabs: await listTabs() };
    }

    case 'new-tab': {
      await ensureBrowser();
      const url = typeof params.url === 'string' && params.url.trim() ? params.url.trim() : 'about:blank';
      const background = params.background !== false;
      let page;
      if (background) {
        // CDP Target.createTarget({ background: true }) — never steals focus. The library creates
        // the tab at about:blank, applies the UA-CH override, then navigates.
        page = await createBackgroundTab(ctx, url);
      } else {
        page = await ctx.newPage();
        if (url !== 'about:blank') {
          await page.goto(url, { waitUntil: params.waitUntil || 'domcontentloaded' });
        }
      }
      if (params.activate !== false) {
        setActivePage(page);
      }
      const pages = getLivePages();
      return {
        index: pages.indexOf(page),
        url: page.url(),
        title: await page.title().catch(() => ''),
        background,
      };
    }

    case 'switch': {
      await ensureBrowser();
      const pages = getLivePages();
      if (pages.length === 0) throw new Error('No open tabs');
      const idx = resolveTabIndex(pages, params.index);
      setActivePage(pages[idx]);
      if (params.bringToFront) {
        await activePage.bringToFront().catch(() => {});
      }
      return {
        index: idx,
        url: activePage.url(),
        title: await activePage.title().catch(() => ''),
      };
    }

    case 'close-tab': {
      await ensureBrowser();
      const pages = getLivePages();
      if (pages.length === 0) return { closed: false, remaining: 0 };
      const idx = resolveTabIndex(pages, params.index);
      const target = pages[idx];
      await target.close();
      const remaining = getLivePages();
      if (activePage === target || !activePage || activePage.isClosed()) {
        setActivePage(remaining[Math.min(idx, remaining.length - 1)] || null);
      }
      return { closed: true, remaining: remaining.length };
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
        : path.join(RUNTIME_DIR, `screenshot-${Date.now()}.png`);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      await page.screenshot({ path: outPath, fullPage: Boolean(params.fullPage) });
      return { path: outPath, fullPage: Boolean(params.fullPage) };
    }

    case 'cookies': {
      await ensureBrowser();
      const urls = Array.isArray(params.urls) && params.urls.length ? params.urls : undefined;
      return { cookies: await ctx.cookies(urls) };
    }

    default:
      throw new Error(`Unknown command "${cmd}"`);
  }
}

async function shutdown(reason = 'signal') {
  if (shuttingDown) return;
  shuttingDown = true;
  pauseIdleTimer();

  // Notify and detach all streaming watchers before closing the server and browser.
  const watcherCloseJobs = [...watchers].map((w) => w.close({ sendEndReason: 'daemon-stopped' }).catch(() => {}));
  await Promise.allSettled(watcherCloseJobs);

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
    await closeBrowserGracefully(ctx).catch(() => {});
    ctx = null;
    activePage = null;
  }

  try { fs.rmSync(config.socketPath, { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(config.pidPath, { force: true }); } catch { /* ignore */ }

  void reason;
  process.exit(0);
}

function cleanupStaleSocket(socketPath) {
  if (!fs.existsSync(socketPath)) return;
  try {
    fs.rmSync(socketPath, { force: true });
  } catch {
    // Ignore if already removed.
  }
}

async function main() {
  fs.mkdirSync(path.dirname(config.socketPath), { recursive: true });
  fs.mkdirSync(path.dirname(config.pidPath), { recursive: true });
  cleanupStaleSocket(config.socketPath);

  server = net.createServer((conn) => {
    activeSockets.add(conn);
    conn.setEncoding('utf8');
    let buf = '';
    let watcher = null;

    const cleanupWatcher = () => {
      if (!watcher) return;
      const w = watcher;
      watcher = null;
      w.close().catch(() => {});
    };

    conn.on('error', () => {
      cleanupWatcher();
    });

    conn.once('close', () => {
      activeSockets.delete(conn);
      cleanupWatcher();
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
          if (!watcher && !conn.destroyed) {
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

        handleCommand(req.cmd, req.params || {})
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
