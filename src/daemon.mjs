#!/usr/bin/env node
// src/daemon.mjs — Lazy auto-sleep Unix Socket daemon for stealth-browser.
//   * Serves NDJSON JSON-RPC over ./runtime/daemon.sock.
//   * Lazily starts bundled CfT (+ macOS CGVirtualDisplay) on first browser command.
//   * Uses patchright-core for 95% of Agent / dev interactions, and CDP for background tab
//     creation (Target.createTarget background:true) and graceful Browser.close.
//   * Auto-sleeps after idle timeout (default 10 min): closes browser, destroys virtual display,
//     removes socket/pid, and exits cleanly (0 RAM).

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { launch, browserInfo, createBackgroundTab, closeBrowserGracefully } from '../index.mjs';
import {
  RUNTIME_DIR,
  DEFAULT_PROFILE_DIR,
  DAEMON_SOCK,
  DAEMON_PID,
} from './runtime.mjs';

const DEFAULT_IDLE_MS = 10 * 60 * 1000; // 10 minutes

function parseCliArgs(argv) {
  const cfg = {
    socketPath: DAEMON_SOCK,
    pidPath: DAEMON_PID,
    profileDir: DEFAULT_PROFILE_DIR,
    idleMs: Number(process.env.SB_IDLE_TIMEOUT_MS) || DEFAULT_IDLE_MS,
    headless: false,
    visible: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--socket' && argv[i + 1]) cfg.socketPath = path.resolve(argv[++i]);
    else if (a === '--pid' && argv[i + 1]) cfg.pidPath = path.resolve(argv[++i]);
    else if (a === '--profile' && argv[i + 1]) cfg.profileDir = path.resolve(argv[++i]);
    else if (a === '--idle-ms' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) cfg.idleMs = n;
    } else if (a === '--headless') cfg.headless = true;
    else if (a === '--visible') cfg.visible = true;
  }
  return cfg;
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

function resetIdleTimer() {
  lastActivityAt = Date.now();
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    shutdown('idle-timeout').catch(() => process.exit(0));
  }, config.idleMs);
  idleTimer.unref();
}

function getLivePages() {
  if (!ctx) return [];
  return ctx.pages().filter((p) => !p.isClosed());
}

async function ensureBrowser(launchOverrides = {}) {
  if (ctx) return ctx;
  if (launchingPromise) return launchingPromise;

  launchingPromise = (async () => {
    const profileDir = launchOverrides.profile ? path.resolve(launchOverrides.profile) : config.profileDir;
    fs.mkdirSync(profileDir, { recursive: true });
    const headless = launchOverrides.headless ?? config.headless;
    const visible = launchOverrides.visible ?? config.visible;
    const launched = await launch(profileDir, { headless, visible });
    ctx = launched;
    activePage = getLivePages()[0] || null;
    ctx.on('page', (page) => {
      if (!activePage || activePage.isClosed()) {
        activePage = page;
      }
      page.once('close', () => {
        if (activePage === page) {
          activePage = getLivePages()[0] || null;
        }
      });
    });
    ctx.once('close', () => {
      ctx = null;
      activePage = null;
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
    activePage = pages[0];
    return activePage;
  }
  activePage = await createBackgroundTab(ctx, 'about:blank');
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
      return {
        running: true,
        pid: process.pid,
        socket: config.socketPath,
        profile: config.profileDir,
        uptimeMs: Date.now() - startedAt,
        idleTimeoutMs: config.idleMs,
        idleRemainingMs: Math.max(0, config.idleMs - idleElapsedMs),
        browserRunning: Boolean(ctx),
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
        browser: ctx.__stealth,
        url: page.url(),
      };
    }

    case 'stop': {
      // Respond before exiting so the client gets a clean acknowledgement.
      setTimeout(() => {
        shutdown('cli-stop').catch(() => process.exit(0));
      }, 25);
      return { stopped: true, pid: process.pid };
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
        activePage = page;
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
      activePage = pages[idx];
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
        activePage = remaining[Math.min(idx, remaining.length - 1)] || null;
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
      return {
        url: page.url(),
        status: res ? res.status() : null,
        title: await page.title().catch(() => ''),
      };
    }

    case 'back': {
      const page = await ensureActivePage();
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: Number(params.timeout) || 30000 });
      return { url: page.url(), title: await page.title().catch(() => '') };
    }

    case 'forward': {
      const page = await ensureActivePage();
      await page.goForward({ waitUntil: 'domcontentloaded', timeout: Number(params.timeout) || 30000 });
      return { url: page.url(), title: await page.title().catch(() => '') };
    }

    case 'reload': {
      const page = await ensureActivePage();
      await page.reload({ waitUntil: params.waitUntil || 'domcontentloaded', timeout: Number(params.timeout) || 45000 });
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
        // eslint-disable-next-line no-new-func
        const fn = new Function(`return (async () => (\n${source}\n))();`);
        try {
          return await fn();
        } catch {
          // eslint-disable-next-line no-new-func
          const stmt = new Function(`return (async () => {\n${source}\n})();`);
          return await stmt();
        }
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
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  if (server) {
    await new Promise((resolve) => server.close(() => resolve()));
  }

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
    conn.setEncoding('utf8');
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;

        let req;
        try {
          req = JSON.parse(line);
        } catch (err) {
          conn.write(`${JSON.stringify({ ok: false, error: `Invalid JSON: ${err.message}` })}\n`);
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
