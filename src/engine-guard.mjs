// src/engine-guard.mjs — Node bridge for native macOS ./runtime/bin/engine-guard helper.
// Provides policy preflight, libproc process inspection, flock profile leases,
// detached kqueue lifecycle watchdog, and Time Machine exclusion helpers.

import { execFile, execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import {
  ASSET_ROOT,
  IS_PACKAGED,
  PKG_ROOT,
  isExecutable,
} from './runtime.mjs';

export const ENGINE_GUARD_BIN = IS_PACKAGED
  ? path.join(ASSET_ROOT, 'Helpers', 'engine-guard')
  : path.join(PKG_ROOT, 'runtime', 'bin', 'engine-guard');

const DEFAULT_LOCK_TIMEOUT_MS = 10000;
const WATCHDOG_READY_TIMEOUT_MS = 3000;

export function hasEngineGuardBinary() {
  return process.platform === 'darwin' && isExecutable(ENGINE_GUARD_BIN);
}

function parsePositivePid(pid) {
  const numeric = typeof pid === 'string' && /^\d+$/.test(pid.trim())
    ? Number.parseInt(pid.trim(), 10)
    : pid;
  if (typeof numeric !== 'number' || !Number.isSafeInteger(numeric) || numeric <= 0 || numeric > 0x7fffffff) {
    return null;
  }
  return numeric;
}

function emptyProcessInfo(pid = 0) {
  return {
    alive: false,
    pid,
    ppid: null,
    pgid: null,
    startSec: null,
    startUsec: null,
    executablePath: null,
  };
}

/**
 * Inspect system/user macOS managed preferences and CFPreferences forced keys for com.google.Chrome.
 * Never throws on non-fatal errors; returns { ok, hasForcedPolicy, forcedKeys, files }.
 */
export function checkForcedChromePolicy() {
  if (process.platform !== 'darwin' || !hasEngineGuardBinary()) {
    return {
      ok: false,
      hasForcedPolicy: false,
      forcedKeys: [],
      files: [],
    };
  }
  try {
    const out = execFileSync(ENGINE_GUARD_BIN, ['--check-policy'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!out) {
      return { ok: false, hasForcedPolicy: false, forcedKeys: [], files: [] };
    }
    const parsed = JSON.parse(out);
    return {
      ok: Boolean(parsed?.ok),
      hasForcedPolicy: Boolean(parsed?.hasForcedPolicy),
      forcedKeys: Array.isArray(parsed?.forcedKeys) ? parsed.forcedKeys : [],
      files: Array.isArray(parsed?.files) ? parsed.files : [],
    };
  } catch (err) {
    return {
      ok: false,
      hasForcedPolicy: false,
      forcedKeys: [],
      files: [],
      error: err?.message || String(err),
    };
  }
}

/**
 * Inspect a process using libproc (proc_pidpath + PROC_PIDTBSDINFO).
 * Returns { alive, pid, ppid, pgid, startSec, startUsec, executablePath }.
 */
export function inspectProcess(pid) {
  const numericPid = parsePositivePid(pid);
  if (numericPid === null) {
    return emptyProcessInfo(0);
  }

  if (process.platform !== 'darwin' || !hasEngineGuardBinary()) {
    try {
      process.kill(numericPid, 0);
      return { ...emptyProcessInfo(numericPid), alive: true };
    } catch (err) {
      return { ...emptyProcessInfo(numericPid), alive: err?.code === 'EPERM' };
    }
  }

  try {
    const out = execFileSync(ENGINE_GUARD_BIN, ['--proc-info', String(numericPid)], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!out) {
      return emptyProcessInfo(numericPid);
    }
    const parsed = JSON.parse(out);
    return {
      alive: Boolean(parsed?.alive),
      pid: typeof parsed?.pid === 'number' ? parsed.pid : numericPid,
      ppid: typeof parsed?.ppid === 'number' ? parsed.ppid : null,
      pgid: typeof parsed?.pgid === 'number' ? parsed.pgid : null,
      startSec: typeof parsed?.startSec === 'number' ? parsed.startSec : null,
      startUsec: typeof parsed?.startUsec === 'number' ? parsed.startUsec : null,
      executablePath: typeof parsed?.executablePath === 'string' ? parsed.executablePath : null,
    };
  } catch {
    return emptyProcessInfo(numericPid);
  }
}

/**
 * Acquire an exclusive POSIX flock lease on lockPath via engine-guard --flock.
 * Resolves with { pid, lockPath, release } where await release() releases the flock and waits for exit.
 */
export function acquireProfileLease(lockPath, { timeoutMs } = {}) {
  if (typeof lockPath !== 'string' || !lockPath.trim() || lockPath.includes('\0')) {
    return Promise.reject(new Error('lockPath must be a non-empty path without NUL bytes.'));
  }
  if (!hasEngineGuardBinary()) {
    return Promise.reject(
      new Error(
        process.platform === 'darwin'
          ? `Native engine-guard helper is missing or not executable at "${ENGINE_GUARD_BIN}".`
          : `Native engine-guard flock lease is only available on macOS (current: ${process.platform}).`,
      ),
    );
  }

  const resolvedLockPath = path.resolve(lockPath.trim());
  const effectiveTimeoutMs = Number.isInteger(timeoutMs) && timeoutMs >= 0
    ? timeoutMs
    : DEFAULT_LOCK_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    const child = spawn(
      ENGINE_GUARD_BIN,
      ['--flock', resolvedLockPath, '--timeout-ms', String(effectiveTimeoutMs)],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let releasePromise = null;

    const release = () => {
      if (releasePromise) return releasePromise;
      releasePromise = new Promise((res) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          res();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(termTimer);
          clearTimeout(killTimer);
          res();
        };
        const termTimer = setTimeout(() => {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        }, 500);
        termTimer.unref();
        const killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          finish();
        }, 2000);
        killTimer.unref();

        child.once('exit', finish);
        try {
          if (child.stdin && !child.stdin.destroyed) {
            child.stdin.end();
          } else {
            child.kill('SIGTERM');
          }
        } catch {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        }
      });
      return releasePromise;
    };

    const parseErrorMessage = () => {
      const candidate = stderrBuf.trim() || stdoutBuf.trim();
      if (candidate) {
        try {
          const parsed = JSON.parse(candidate);
          if (typeof parsed?.error === 'string' && parsed.error) {
            return parsed.error;
          }
        } catch {
          return candidate;
        }
      }
      return null;
    };

    const spawnTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      release().finally(() => {
        const msg = parseErrorMessage();
        reject(new Error(msg || `Timed out waiting ${effectiveTimeoutMs}ms for profile lease "${resolvedLockPath}"`));
      });
    }, effectiveTimeoutMs + 3000);
    spawnTimer.unref();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      stdoutBuf += chunk;
      const nl = stdoutBuf.indexOf('\n');
      if (nl === -1) return;
      const line = stdoutBuf.slice(0, nl).trim();
      settled = true;
      clearTimeout(spawnTimer);
      try {
        const info = JSON.parse(line);
        if (!info?.locked) {
          release().finally(() => {
            reject(new Error(info?.error || `Failed to acquire profile lease "${resolvedLockPath}"`));
          });
          return;
        }
        resolve({
          pid: typeof info.pid === 'number' ? info.pid : child.pid,
          lockPath: resolvedLockPath,
          release,
        });
      } catch (err) {
        release().finally(() => {
          reject(new Error(`Invalid engine-guard --flock output "${line}": ${err.message}`));
        });
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 2000) stderrBuf += chunk;
    });

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(spawnTimer);
      reject(new Error(`Failed to spawn engine-guard --flock: ${err.message}`));
    });

    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(spawnTimer);
      const detail = parseErrorMessage();
      reject(new Error(detail || `engine-guard --flock exited before locking "${resolvedLockPath}" (code=${code}, signal=${signal})`));
    });
  });
}

/**
 * Acquire an exclusive profile lease, execute fn(lease), and always release the lease in finally.
 */
export async function withProfileLease(lockPath, fn, opts = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('withProfileLease callback must be a function.');
  }
  const lease = await acquireProfileLease(lockPath, opts);
  try {
    return await fn(lease);
  } finally {
    await lease.release();
  }
}

/**
 * Spawn a detached kqueue lifecycle watchdog monitoring daemonPid, stdin EOF, and browserPid.
 * Returns { pid, stop } or null if unavailable or invalid arguments.
 * Calling stop() sends "STOP\n" over stdin and waits cleanly without harming Chrome.
 */
export function startEngineWatchdog({
  daemonPid,
  browserPid,
  browserExe,
  browserStartSec,
  browserPgid,
  journalPath,
} = {}) {
  if (process.platform !== 'darwin' || !hasEngineGuardBinary()) {
    return Promise.resolve(null);
  }

  const effectiveDaemonPid = parsePositivePid(daemonPid ?? process.pid);
  const effectiveBrowserPid = parsePositivePid(browserPid);
  if (!effectiveDaemonPid || !effectiveBrowserPid) {
    return Promise.resolve(null);
  }

  let effectiveExe = typeof browserExe === 'string' && browserExe.trim() ? browserExe.trim() : null;
  let effectiveStartSec = Number.isInteger(browserStartSec) && browserStartSec >= 0 ? browserStartSec : null;
  let effectivePgid = parsePositivePid(browserPgid);

  if (!effectiveExe || effectiveStartSec === null) {
    const probed = inspectProcess(effectiveBrowserPid);
    if (!probed.alive) {
      return Promise.resolve(null);
    }
    if (!effectiveExe) effectiveExe = probed.executablePath;
    if (effectiveStartSec === null) effectiveStartSec = probed.startSec;
    if (!effectivePgid && probed.pgid && probed.pgid > 1) effectivePgid = probed.pgid;
  }

  if (!effectiveExe || effectiveStartSec === null) {
    return Promise.resolve(null);
  }

  const args = [
    '--watchdog',
    '--daemon-pid', String(effectiveDaemonPid),
    '--browser-pid', String(effectiveBrowserPid),
    '--browser-exe', effectiveExe,
    '--browser-start-sec', String(effectiveStartSec),
  ];
  if (effectivePgid && effectivePgid > 1) {
    args.push('--browser-pgid', String(effectivePgid));
  }
  if (typeof journalPath === 'string' && journalPath.trim() && !journalPath.includes('\0')) {
    args.push('--journal', path.resolve(journalPath.trim()));
  }

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ENGINE_GUARD_BIN, args, {
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      resolve(null);
      return;
    }

    let settled = false;
    let stdoutBuf = '';
    let stopPromise = null;

    const cleanupStartupStreams = () => {
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      try { child.stdin?.unref?.(); } catch { /* ignore */ }
      try { child.unref(); } catch { /* ignore */ }
    };

    const stop = () => {
      if (stopPromise) return stopPromise;
      stopPromise = new Promise((res) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          res();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(termTimer);
          clearTimeout(doneTimer);
          res();
        };
        const termTimer = setTimeout(() => {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        }, 800);
        termTimer.unref();
        const doneTimer = setTimeout(finish, 1800);
        doneTimer.unref();

        child.once('exit', finish);
        try {
          child.stdin?.ref?.();
          if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
            child.stdin.end('STOP\n');
          } else {
            child.kill('SIGTERM');
          }
        } catch {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        }
      });
      return stopPromise;
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupStartupStreams();
      stop().finally(() => resolve(null));
    }, WATCHDOG_READY_TIMEOUT_MS);
    timer.unref();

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
        if (!info?.ready) {
          cleanupStartupStreams();
          stop().finally(() => resolve(null));
          return;
        }
        cleanupStartupStreams();
        resolve({
          pid: typeof info.pid === 'number' ? info.pid : child.pid,
          stop,
        });
      } catch {
        cleanupStartupStreams();
        stop().finally(() => resolve(null));
      }
    });

    child.once('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupStartupStreams();
      resolve(null);
    });

    child.once('exit', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupStartupStreams();
      resolve(null);
    });
  });
}

/**
 * Mark a path as excluded from Time Machine backups via NSURLIsExcludedFromBackupKey.
 * Best-effort: returns true on success, false on non-fatal failure.
 */
export function excludeFromTimeMachine(targetPath) {
  if (process.platform !== 'darwin' || !hasEngineGuardBinary()) {
    return false;
  }
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    return false;
  }
  const resolved = path.resolve(targetPath.trim());
  try {
    const out = execFileSync(ENGINE_GUARD_BIN, ['--exclude-backup', resolved], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!out) return false;
    const parsed = JSON.parse(out);
    return Boolean(parsed?.ok);
  } catch {
    return false;
  }
}

/** Sum RSS (bytes) of `rootPid` and all of its descendants from a `ps -axo pid=,ppid=,rss=` table. */
export function sumTreeRss(psText, rootPid) {
  const children = new Map();
  const rssKb = new Map();
  for (const line of String(psText).split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    rssKb.set(pid, Number(m[3]));
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  if (!rssKb.has(rootPid)) return { rssBytes: 0, processes: 0 };
  let total = 0;
  let count = 0;
  const seen = new Set();
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    total += rssKb.get(pid) || 0;
    count += 1;
    for (const child of children.get(pid) || []) stack.push(child);
  }
  return { rssBytes: total * 1024, processes: count };
}

/**
 * Measure memory of several process trees in one snapshot:
 *   Map<rootPid, { processes, rssBytes, footprintBytes, memBytes }>
 * `memBytes` is the governed number: the kernel's physical footprint (Activity Monitor "Memory")
 * when the native helper is available, else summed RSS (which over-counts shared Chrome pages).
 */
export function measureProcessTrees(rootPids) {
  const roots = [...new Set((rootPids || []).filter((p) => Number.isInteger(p) && p > 0))];
  const out = new Map();
  if (roots.length === 0) return Promise.resolve(out);
  const viaPs = () => new Promise((resolve) => {
    execFile('/bin/ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      for (const pid of roots) {
        const tree = err ? { rssBytes: 0, processes: 0 } : sumTreeRss(stdout, pid);
        out.set(pid, { ...tree, footprintBytes: null, memBytes: tree.rssBytes });
      }
      resolve(out);
    });
  });
  if (process.platform !== 'darwin' || !hasEngineGuardBinary()) return viaPs();
  return new Promise((resolve) => {
    execFile(ENGINE_GUARD_BIN, ['--tree-mem', ...roots.map(String)], { encoding: 'utf8', timeout: 4000 }, (err, stdout) => {
      try {
        if (err) throw err;
        for (const tree of JSON.parse(stdout).trees) {
          out.set(tree.pid, {
            processes: tree.processes,
            rssBytes: tree.rssBytes,
            footprintBytes: tree.footprintBytes,
            memBytes: tree.footprintBytes,
          });
        }
        resolve(out);
      } catch {
        resolve(viaPs());
      }
    });
  });
}
