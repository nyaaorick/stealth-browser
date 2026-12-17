// src/vdisplay.mjs — Manage the macOS offscreen virtual display helper (./runtime/bin/vdisplay).
// Display helpers are owned exclusively by src/coordinator.mjs (shared pool); browser launches
// lease them through src/coordinator-client.mjs and never stop a helper themselves.

import { spawn, execFileSync } from 'node:child_process';
import { VDISPLAY_BIN, hasVdisplayBinary } from './runtime.mjs';

const START_TIMEOUT_MS = 10000;

/**
 * Start a macOS virtual display via ./runtime/bin/vdisplay.
 * Resolves once the helper emits its display geometry JSON line on stdout.
 * Call handle.stop() to destroy the virtual display and free all resources.
 */
export function startVirtualDisplay(opts = {}) {
  if (!hasVdisplayBinary()) {
    throw new Error(
      process.platform === 'darwin'
        ? `Bundled virtual display helper is missing or not executable at "${VDISPLAY_BIN}".`
        : `Virtual display mode is only available on macOS (current: ${process.platform}). Use visible mode (--visible).`,
    );
  }

  const width = Number.isInteger(opts.width) && opts.width > 0 ? opts.width : 1440;
  const height = Number.isInteger(opts.height) && opts.height > 0 ? opts.height : 900;
  const scale = Number.isInteger(opts.scale) && opts.scale >= 1 && opts.scale <= 2 ? opts.scale : 2;
  const refresh = Number.isInteger(opts.refresh) && opts.refresh > 0 ? opts.refresh : 60;
  const serial = Number.isInteger(opts.serial) && opts.serial > 0 && opts.serial <= 0xffffffff
    ? opts.serial
    : null;
  const name = typeof opts.name === 'string' && opts.name.trim() ? opts.name.trim() : 'Stealth Virtual Display';

  const args = [
    '--width', String(width),
    '--height', String(height),
    '--scale', String(scale),
    '--refresh', String(refresh),
    '--name', name,
  ];
  if (serial !== null) {
    args.push('--serial', String(serial));
  }

  return new Promise((resolve, reject) => {
    const child = spawn(
      VDISPLAY_BIN,
      args,
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    const exited = new Promise((res) => child.once('exit', () => res()));

    const stop = () => new Promise((res) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        res();
        return;
      }
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, 2000);
      killTimer.unref();

      child.once('exit', () => {
        clearTimeout(killTimer);
        res();
      });

      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stop().finally(() => {
        reject(new Error(`Timed out waiting for vdisplay startup (${START_TIMEOUT_MS}ms)${stderrBuf ? `: ${stderrBuf.trim()}` : ''}`));
      });
    }, START_TIMEOUT_MS);

    // Line 1 is the ready geometry; later lines are `{"event":"geometry",...}` updates emitted when
    // macOS rearranges displays (another display added/removed, main display resized).
    let handle = null;
    const geometryListeners = [];
    const onLine = (line) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        try {
          const info = JSON.parse(line);
          if (!info.ok) {
            stop().finally(() => reject(new Error(info.error || 'vdisplay reported failure')));
            return;
          }
          handle = {
            displayId: info.displayId,
            x: info.x,
            y: info.y,
            width: info.width,
            height: info.height,
            pixelWidth: info.pixelWidth ?? (info.width * (info.scale || scale)),
            pixelHeight: info.pixelHeight ?? (info.height * (info.scale || scale)),
            scale: info.scale,
            refreshRate: info.refreshRate ?? refresh,
            serial: info.serial ?? serial ?? 1,
            hiDPI: typeof info.hiDPI === 'boolean' ? info.hiDPI : null,
            wideGamut: typeof info.wideGamut === 'boolean' ? info.wideGamut : null,
            colorSpace: typeof info.colorSpace === 'string' ? info.colorSpace : null,
            pid: child.pid,
            stop,
            exited,
            onGeometry: (fn) => { geometryListeners.push(fn); },
          };
          resolve(handle);
        } catch (err) {
          stop().finally(() => reject(new Error(`Invalid vdisplay output "${line}": ${err.message}`)));
        }
        return;
      }
      if (!handle) return;
      try {
        const msg = JSON.parse(line);
        if (msg.event !== 'geometry') return;
        Object.assign(handle, { x: msg.x, y: msg.y, width: msg.width, height: msg.height });
        for (const fn of geometryListeners) fn({ x: msg.x, y: msg.y, width: msg.width, height: msg.height });
      } catch { /* ignore malformed helper output */ }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line) onLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 2000) stderrBuf += chunk;
    });

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to spawn vdisplay: ${err.message}`));
    });

    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`vdisplay exited early (code=${code}, signal=${signal})${stderrBuf ? `: ${stderrBuf.trim()}` : ''}`));
    });
  });
}

/**
 * Bring a specific macOS application process to the foreground via ./runtime/bin/vdisplay
 * (AppKit NSRunningApplication, requiring zero Accessibility permissions).
 * Returns true if the process was found and activated, false otherwise.
 */
export function activatePid(pid) {
  if (process.platform !== 'darwin' || !hasVdisplayBinary()) return false;
  const numericPid = typeof pid === 'string' && /^\d+$/.test(pid.trim())
    ? Number.parseInt(pid.trim(), 10)
    : pid;
  if (typeof numericPid !== 'number' || !Number.isSafeInteger(numericPid) || numericPid <= 0 || numericPid > 0x7fffffff) {
    return false;
  }
  try {
    const out = execFileSync(VDISPLAY_BIN, ['--activate-pid', String(numericPid)], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return false;
    const parsed = JSON.parse(out);
    return Boolean(parsed?.ok && parsed?.activated);
  } catch {
    return false;
  }
}
