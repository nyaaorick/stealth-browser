// src/vdisplay.mjs — Manage the macOS offscreen virtual display helper (./runtime/bin/vdisplay).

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

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      stdoutBuf += chunk;
      const nl = stdoutBuf.indexOf('\n');
      if (nl === -1) return;
      const line = stdoutBuf.slice(0, nl).trim();
      settled = true;
      clearTimeout(timer);
      try {
        const info = JSON.parse(line);
        if (!info.ok) {
          stop().finally(() => reject(new Error(info.error || 'vdisplay reported failure')));
          return;
        }
        resolve({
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
          pid: child.pid,
          stop,
        });
      } catch (err) {
        stop().finally(() => reject(new Error(`Invalid vdisplay output "${line}": ${err.message}`)));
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
