// src/watch.mjs — Ultra-lightweight, read-only terminal live viewer (`sb watch` / `sb view`).
// Connects to the stealth-browser daemon over Unix Domain Socket using NDJSON and renders
// streamed PNG frames in the terminal via ANSI TrueColor half-blocks (default) or Kitty graphics.

import net from 'node:net';
import {
  renderHalfBlock,
  renderKittyPng,
  clearKittyGraphics,
  detectTerminalProtocol,
  readPngDimensions,
} from './png-ansi.mjs';

const ALT_SCREEN_ENTER = '\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H';
const ALT_SCREEN_EXIT = '\x1b[0m\x1b[?25h\x1b[?1049l';
const SYNC_START = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';

const MAX_LINE_BYTES = 32 * 1024 * 1024; // 32 MiB defensive cap per NDJSON line
const RESIZE_DEBOUNCE_MS = 100;
const STATUS_RIGHT_HINT = 'q: quit · "sb show": take over';
const STATUS_RIGHT_SHORT = 'q: quit';

// Strip ANSI escape sequences and C0/C1 control characters from untrusted page metadata.
function sanitizeText(value) {
  if (typeof value !== 'string') return '';
  return value
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function charDisplayWidth(codePoint) {
  if (codePoint === 0) return 0;
  // Combining diacritical marks & variation selectors
  if (
    (codePoint >= 0x0300 && codePoint <= 0x036f)
    || (codePoint >= 0xfe00 && codePoint <= 0xfe0f)
    || codePoint === 0x200d
  ) {
    return 0;
  }
  // East Asian Wide / Fullwidth & common emoji blocks
  if (
    codePoint >= 0x1100 && (
      codePoint <= 0x115f
      || codePoint === 0x2329
      || codePoint === 0x232a
      || (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f)
      || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
      || (codePoint >= 0xf900 && codePoint <= 0xfaff)
      || (codePoint >= 0xfe10 && codePoint <= 0xfe19)
      || (codePoint >= 0xfe30 && codePoint <= 0xfe6f)
      || (codePoint >= 0xff00 && codePoint <= 0xff60)
      || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
      || (codePoint >= 0x1f300 && codePoint <= 0x1faff)
      || (codePoint >= 0x20000 && codePoint <= 0x3fffd)
    )
  ) {
    return 2;
  }
  return 1;
}

function displayWidth(str) {
  let width = 0;
  for (const ch of str) {
    width += charDisplayWidth(ch.codePointAt(0));
  }
  return width;
}

function truncateToWidth(str, maxWidth) {
  if (maxWidth <= 0) return '';
  if (displayWidth(str) <= maxWidth) return str;
  if (maxWidth === 1) return '…';

  let out = '';
  let used = 0;
  const limit = maxWidth - 1;
  for (const ch of str) {
    const w = charDisplayWidth(ch.codePointAt(0));
    if (used + w > limit) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

/**
 * Compute terminal viewport geometry and daemon screencast size hints.
 * Reserves 2 terminal rows for the top HUD bar + clean padding line.
 *
 * @param {number} cols
 * @param {number} rows
 * @param {'ansi'|'kitty'} [proto='ansi']
 */
export function computeViewport(cols, rows, proto = 'ansi') {
  const safeCols = Math.max(20, Number.isFinite(cols) && cols > 0 ? Math.floor(cols) : 80);
  const safeRows = Math.max(4, Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : 24);
  const viewRows = Math.max(1, safeRows - 2);

  if (proto === 'kitty') {
    const maxWidth = Math.min(960, Math.max(160, safeCols * 8));
    const maxHeight = Math.min(600, Math.max(120, viewRows * 16));
    return { cols: safeCols, rows: safeRows, viewCols: safeCols, viewRows, maxWidth, maxHeight };
  }

  const maxWidth = Math.min(240, Math.max(40, safeCols));
  const maxHeight = Math.min(160, Math.max(24, viewRows * 2));
  return { cols: safeCols, rows: safeRows, viewCols: safeCols, viewRows, maxWidth, maxHeight };
}

/**
 * Format the single-line HUD status bar padded/truncated to exact terminal `cols` width.
 *
 * @param {{
 *   profileName?: string,
 *   tabIndex?: number|null,
 *   tabsCount?: number|null,
 *   title?: string,
 *   url?: string,
 *   statusMessage?: string,
 * }} state
 * @param {number} cols
 * @returns {string}
 */
export function formatStatusBar(state, cols) {
  const safeCols = Math.max(10, Math.floor(cols || 80));
  const profile = sanitizeText(state.profileName || 'default') || 'default';
  const hasTab = Number.isInteger(state.tabIndex) && Number.isInteger(state.tabsCount) && state.tabsCount > 0 && state.tabIndex >= 0;
  const tabSegment = hasTab ? ` | tab ${state.tabIndex + 1}/${state.tabsCount}` : '';
  const leftBase = ` [sb watch] profile=${profile}${tabSegment}`;

  const title = sanitizeText(state.title || '');
  const url = sanitizeText(state.url || '');
  const statusMsg = sanitizeText(state.statusMessage || '');

  let pageSegment = '';
  if (title && url) pageSegment = `${title} — ${url}`;
  else if (url) pageSegment = url;
  else if (title) pageSegment = title;
  else if (statusMsg) pageSegment = statusMsg;

  const rightPart = ` | ${STATUS_RIGHT_HINT} `;
  const shortRightPart = ` | ${STATUS_RIGHT_SHORT} `;
  const full = pageSegment
    ? `${leftBase} | ${pageSegment}${rightPart}`
    : `${leftBase}${rightPart}`;

  let text;
  if (displayWidth(full) <= safeCols) {
    text = full;
  } else {
    // Keep left prefix + full right hint when enough room remains for page info;
    // otherwise shorten right hint so title/URL stay visible on 80-column terminals.
    const fullBudget = safeCols - (displayWidth(leftBase) + 3 + displayWidth(rightPart));
    const shortBudget = safeCols - (displayWidth(leftBase) + 3 + displayWidth(shortRightPart));
    if (pageSegment && fullBudget >= 12) {
      text = `${leftBase} | ${truncateToWidth(pageSegment, fullBudget)}${rightPart}`;
    } else if (pageSegment && shortBudget >= 8) {
      text = `${leftBase} | ${truncateToWidth(pageSegment, shortBudget)}${shortRightPart}`;
    } else if (displayWidth(`${leftBase}${rightPart}`) <= safeCols) {
      text = `${leftBase}${rightPart}`;
    } else if (displayWidth(`${leftBase}${shortRightPart}`) <= safeCols) {
      text = `${leftBase}${shortRightPart}`;
    } else {
      text = truncateToWidth(full, safeCols);
    }
  }

  const remaining = safeCols - displayWidth(text);
  return remaining > 0 ? `${text}${' '.repeat(remaining)}` : text;
}

function fitKittyCells(imgW, imgH, viewCols, viewRows) {
  if (!imgW || !imgH) {
    return { fitCols: viewCols, fitRows: viewRows };
  }
  const scale = Math.min(viewCols / imgW, (viewRows * 2) / imgH);
  const fitCols = Math.max(1, Math.min(viewCols, Math.round(imgW * scale)));
  const fitRows = Math.max(1, Math.min(viewRows, Math.round((imgH * scale) / 2)));
  return { fitCols, fitRows };
}

function isQuitKey(chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (buf.length === 0) return false;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x03 || buf[i] === 0x04) return true; // Ctrl+C or Ctrl+D
  }
  // Standalone Escape keypress (ignore multi-byte CSI/OSC/arrow escape sequences)
  if (buf[0] === 0x1b) return buf.length === 1;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x71 || buf[i] === 0x51) return true; // 'q' or 'Q'
  }
  return false;
}

/**
 * Attach to the stealth-browser daemon Unix socket and stream live frames to the terminal.
 * Read-only viewer: detaching (`q`, `Esc`, `Ctrl+C`) never closes the browser or daemon.
 *
 * Wire protocol (NDJSON over Unix Domain Socket):
 *   Client -> Server:
 *     { "id": 1, "cmd": "watch", "params": { "maxWidth": 160, "maxHeight": 96, "maxFps": 4 } }
 *     { "type": "resize", "maxWidth": 180, "maxHeight": 108 }
 *   Server -> Client:
 *     { "id": 1, "ok": false, "error": "..." }
 *     { "id": 1, "ok": true, ... } (optional ack)
 *     { "type": "frame", "data": "<base64 PNG>", "width": 160, "height": 96, "url": "...", "title": "...", "tabIndex": 0, "tabsCount": 2, "mode": "...", "profileName": "...", "ts": 123456789 }
 *     { "type": "status", "message": "Waiting for active page...", "mode": "...", "profileName": "..." }
 *     { "type": "end", "reason": "browser-closed" }
 *
 * @param {{
 *   socketPath: string,
 *   profileName?: string,
 *   proto?: 'ansi'|'kitty',
 *   maxFps?: number,
 *   stdout?: NodeJS.WriteStream,
 *   stdin?: NodeJS.ReadStream,
 *   env?: NodeJS.ProcessEnv,
 * }} opts
 * @returns {Promise<{ reason: string, framesRendered: number }>}
 */
export function runWatch({
  socketPath,
  profileName = 'default',
  proto,
  maxFps = 4,
  stdout = process.stdout,
  stdin = process.stdin,
  env = process.env,
} = {}) {
  if (!socketPath || typeof socketPath !== 'string') {
    return Promise.reject(new Error('runWatch requires a valid socketPath'));
  }

  let protocol;
  try {
    protocol = detectTerminalProtocol(env, proto);
  } catch (err) {
    return Promise.reject(err);
  }

  const fps = Number.isFinite(Number(maxFps)) && Number(maxFps) > 0
    ? Math.min(30, Math.max(0.5, Number(maxFps)))
    : 4;

  const isStdoutTTY = Boolean(stdout && stdout.isTTY);
  const isStdinTTY = Boolean(stdin && stdin.isTTY && typeof stdin.setRawMode === 'function');

  return new Promise((resolve, reject) => {
    let settled = false;
    let cleanedUp = false;
    let altScreenActive = false;
    let rawModeEnabled = false;
    let wasRawMode = false;
    let resizeTimer = null;

    let framesRendered = 0;
    let lastFrameBuf = null;
    let lastFrameDims = null;
    let lastKittyPlacement = null;

    const state = {
      profileName,
      tabIndex: null,
      tabsCount: null,
      title: '',
      url: '',
      mode: '',
      statusMessage: 'Connecting to stealth-browser daemon...',
    };

    const getViewport = () => computeViewport(
      stdout?.columns || 80,
      stdout?.rows || 24,
      protocol,
    );

    const writeStdout = (chunk) => {
      if (!chunk || !stdout || stdout.destroyed) return;
      try {
        stdout.write(chunk);
      } catch {
        // Ignore write errors during shutdown/broken pipe.
      }
    };

    const restoreTerminalSync = () => {
      if (!altScreenActive) return;
      altScreenActive = false;
      const prefix = protocol === 'kitty' ? clearKittyGraphics() : '';
      writeStdout(`${prefix}${ALT_SCREEN_EXIT}`);
    };

    const renderStatusScreen = (message) => {
      const vp = getViewport();
      const bar = formatStatusBar({ ...state, statusMessage: message }, vp.cols);
      const cleanMsg = sanitizeText(message) || 'Waiting for active page...';

      if (!isStdoutTTY) {
        writeStdout(`${bar.trimEnd()}\n${cleanMsg}\n`);
        return;
      }

      let out = `${SYNC_START}\x1b[1;1H\x1b[7m${bar}\x1b[0m\x1b[2;1H\x1b[K`;
      if (protocol === 'kitty' && lastKittyPlacement) {
        out += clearKittyGraphics();
        lastKittyPlacement = null;
      }

      const msgRow = 3 + Math.floor(vp.viewRows / 2);
      const truncatedMsg = truncateToWidth(cleanMsg, vp.cols);
      const padLeft = Math.max(0, Math.floor((vp.cols - displayWidth(truncatedMsg)) / 2));

      for (let r = 3; r <= vp.rows; r++) {
        if (r === msgRow) {
          out += `\x1b[${r};1H${' '.repeat(padLeft)}\x1b[2m${truncatedMsg}\x1b[0m\x1b[K`;
        } else {
          out += `\x1b[${r};1H\x1b[K`;
        }
      }
      out += SYNC_END;
      writeStdout(out);
    };

    const renderFrameBuffer = (pngBuf, dims) => {
      const vp = getViewport();
      const bar = formatStatusBar(state, vp.cols);

      if (protocol === 'kitty') {
        const headerDims = (dims && dims.width > 0 && dims.height > 0)
          ? dims
          : readPngDimensions(pngBuf);
        const { fitCols, fitRows } = fitKittyCells(
          headerDims?.width || 0,
          headerDims?.height || 0,
          vp.viewCols,
          vp.viewRows,
        );
        const padLeft = Math.max(0, Math.floor((vp.viewCols - fitCols) / 2));
        const padTop = Math.max(0, Math.floor((vp.viewRows - fitRows) / 2));
        const startRow = 3 + padTop;
        const startCol = 1 + padLeft;
        const placementKey = `${startRow}:${startCol}:${fitCols}:${fitRows}:${vp.cols}:${vp.rows}`;

        const kittySeq = renderKittyPng(pngBuf, { cols: fitCols, rows: fitRows });

        if (!isStdoutTTY) {
          writeStdout(`${bar.trimEnd()}\n${kittySeq}\n`);
          return;
        }

        let out = `${SYNC_START}\x1b[1;1H\x1b[7m${bar}\x1b[0m\x1b[2;1H\x1b[K`;
        if (lastKittyPlacement !== placementKey) {
          out += clearKittyGraphics();
          for (let r = 3; r <= vp.rows; r++) {
            out += `\x1b[${r};1H\x1b[K`;
          }
          lastKittyPlacement = placementKey;
        }
        out += `\x1b[${startRow};${startCol}H${kittySeq}${SYNC_END}`;
        writeStdout(out);
        return;
      }

      const rendered = renderHalfBlock(pngBuf, {
        cols: vp.viewCols,
        rows: vp.viewRows,
        preserveAspect: true,
      });

      if (!isStdoutTTY) {
        writeStdout(`${bar.trimEnd()}\n${rendered.text}\n`);
        return;
      }

      const lines = rendered.text ? rendered.text.split('\n') : [];
      const padTop = Math.max(0, Math.floor((vp.viewRows - lines.length) / 2));
      const startRow = 3 + padTop;
      const endRow = startRow + lines.length - 1;

      let out = `${SYNC_START}\x1b[1;1H\x1b[7m${bar}\x1b[0m\x1b[2;1H\x1b[K`;
      for (let r = 3; r <= vp.rows; r++) {
        if (r >= startRow && r <= endRow) {
          out += `\x1b[${r};1H${lines[r - startRow]}`;
        } else {
          out += `\x1b[${r};1H\x1b[K`;
        }
      }
      out += SYNC_END;
      writeStdout(out);
    };

    const conn = net.createConnection(socketPath);
    conn.setEncoding('utf8');

    let rxBuf = '';
    let connected = false;

    const sendJson = (obj) => {
      if (conn.destroyed || !conn.writable) return;
      try {
        conn.write(`${JSON.stringify(obj)}\n`);
      } catch {
        // Socket closing; ignore.
      }
    };

    const onResize = () => {
      if (cleanedUp) return;
      if (lastFrameBuf) {
        try {
          renderFrameBuffer(lastFrameBuf, lastFrameDims);
        } catch {
          // Ignore transient render error on resize.
        }
      } else {
        renderStatusScreen(state.statusMessage);
      }

      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        if (cleanedUp || !connected) return;
        const vp = getViewport();
        sendJson({
          type: 'resize',
          maxWidth: vp.maxWidth,
          maxHeight: vp.maxHeight,
        });
      }, RESIZE_DEBOUNCE_MS);
      if (typeof resizeTimer.unref === 'function') resizeTimer.unref();
    };

    const onStdinData = (chunk) => {
      if (isQuitKey(chunk)) {
        finish({ reason: 'user-quit', framesRendered });
      }
    };

    const onSigInt = () => {
      finish({ reason: 'SIGINT', framesRendered });
    };

    const onSigTerm = () => {
      finish({ reason: 'SIGTERM', framesRendered });
    };

    const onSigHup = () => {
      finish({ reason: 'SIGHUP', framesRendered });
    };

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;

      if (resizeTimer) {
        clearTimeout(resizeTimer);
        resizeTimer = null;
      }

      if (stdout && typeof stdout.off === 'function') {
        stdout.off('resize', onResize);
      }
      if (stdin && typeof stdin.off === 'function') {
        stdin.off('data', onStdinData);
      }

      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
      process.off('SIGHUP', onSigHup);
      process.off('exit', restoreTerminalSync);

      if (rawModeEnabled && isStdinTTY) {
        rawModeEnabled = false;
        try { stdin.setRawMode(wasRawMode); } catch { /* ignore */ }
      }
      if (isStdinTTY && typeof stdin.pause === 'function') {
        try { stdin.pause(); } catch { /* ignore */ }
      }

      restoreTerminalSync();

      try {
        conn.removeAllListeners();
        conn.on('error', () => {});
        conn.destroy();
        if (typeof conn.unref === 'function') conn.unref();
      } catch {
        // Ignore cleanup socket errors.
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const handleLine = (line) => {
      if (!line || settled) return;

      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      // Initial RPC error or ack envelope
      if (msg.ok === false) {
        fail(new Error(msg.error || 'Daemon rejected watch request'));
        return;
      }
      if (msg.ok === true && !msg.type) {
        if (msg.data && typeof msg.data === 'object') {
          if (typeof msg.data.profileName === 'string' && msg.data.profileName) {
            state.profileName = msg.data.profileName;
          }
          if (typeof msg.data.mode === 'string') {
            state.mode = msg.data.mode;
          }
          if (typeof msg.data.message === 'string' && msg.data.message) {
            state.statusMessage = msg.data.message;
            renderStatusScreen(state.statusMessage);
          }
        }
        return;
      }

      switch (msg.type) {
        case 'frame': {
          if (typeof msg.data !== 'string' || !msg.data) return;
          if (typeof msg.profileName === 'string' && msg.profileName) {
            state.profileName = msg.profileName;
          }
          if (typeof msg.mode === 'string') state.mode = msg.mode;
          if (typeof msg.url === 'string') state.url = msg.url;
          if (typeof msg.title === 'string') state.title = msg.title;
          if (Number.isInteger(msg.tabIndex)) state.tabIndex = msg.tabIndex;
          if (Number.isInteger(msg.tabsCount)) state.tabsCount = msg.tabsCount;
          state.statusMessage = '';

          try {
            const pngBuf = Buffer.from(msg.data, 'base64');
            const dims = (Number.isInteger(msg.width) && Number.isInteger(msg.height)
              && msg.width > 0 && msg.height > 0)
              ? { width: msg.width, height: msg.height }
              : null;
            renderFrameBuffer(pngBuf, dims);
            lastFrameBuf = pngBuf;
            lastFrameDims = dims;
            framesRendered++;
          } catch (err) {
            state.statusMessage = `Frame render error: ${err?.message || String(err)}`;
            renderStatusScreen(state.statusMessage);
          }
          break;
        }

        case 'status': {
          if (typeof msg.profileName === 'string' && msg.profileName) {
            state.profileName = msg.profileName;
          }
          if (typeof msg.mode === 'string') state.mode = msg.mode;
          if (typeof msg.url === 'string') state.url = msg.url;
          if (typeof msg.title === 'string') state.title = msg.title;
          if (Number.isInteger(msg.tabIndex)) state.tabIndex = msg.tabIndex;
          if (Number.isInteger(msg.tabsCount)) state.tabsCount = msg.tabsCount;
          state.statusMessage = typeof msg.message === 'string' && msg.message
            ? msg.message
            : 'Waiting for active page...';
          lastFrameBuf = null;
          lastFrameDims = null;
          renderStatusScreen(state.statusMessage);
          break;
        }

        case 'end': {
          finish({
            reason: typeof msg.reason === 'string' && msg.reason ? msg.reason : 'ended',
            framesRendered,
          });
          break;
        }

        default:
          break;
      }
    };

    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
    process.on('SIGHUP', onSigHup);

    conn.once('connect', () => {
      if (settled) return;
      connected = true;

      if (isStdoutTTY) {
        altScreenActive = true;
        process.once('exit', restoreTerminalSync);
        writeStdout(ALT_SCREEN_ENTER);
      }

      if (isStdinTTY) {
        wasRawMode = Boolean(stdin.isRaw);
        try {
          stdin.setRawMode(true);
          rawModeEnabled = true;
          stdin.resume();
          stdin.on('data', onStdinData);
        } catch {
          // Non-interactive stdin; continue without raw key input.
        }
      }

      if (stdout && typeof stdout.on === 'function') {
        stdout.on('resize', onResize);
      }

      const vp = getViewport();
      state.statusMessage = 'Waiting for frames...';
      if (isStdoutTTY) {
        renderStatusScreen(state.statusMessage);
      }

      sendJson({
        id: 1,
        cmd: 'watch',
        params: {
          maxWidth: vp.maxWidth,
          maxHeight: vp.maxHeight,
          maxFps: fps,
        },
      });
    });

    conn.on('data', (chunk) => {
      if (settled) return;
      rxBuf += chunk;
      if (rxBuf.length > MAX_LINE_BYTES) {
        fail(new Error('Daemon watch stream exceeded maximum line size'));
        return;
      }
      let nl;
      while ((nl = rxBuf.indexOf('\n')) !== -1) {
        const line = rxBuf.slice(0, nl).trim();
        rxBuf = rxBuf.slice(nl + 1);
        handleLine(line);
        if (settled) return;
      }
    });

    conn.once('end', () => {
      if (settled) return;
      const tail = rxBuf.trim();
      rxBuf = '';
      if (tail) handleLine(tail);
      if (!settled) {
        finish({ reason: 'socket-closed', framesRendered });
      }
    });

    conn.once('close', () => {
      if (!settled) {
        finish({ reason: 'socket-closed', framesRendered });
      }
    });

    conn.once('error', (err) => {
      fail(err);
    });
  });
}
