// src/coordinator-client.mjs — Client for the on-demand resource coordinator (src/coordinator.mjs).
// A display lease lives exactly as long as its Unix socket: closing the socket (or dying) releases it.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { COORDINATOR_SOCK, COORDINATOR_LOG, ensureSecureDir } from './runtime.mjs';

const COORDINATOR_ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'coordinator.mjs');
const CONNECT_DEADLINE_MS = 8000;
const ACQUIRE_TIMEOUT_MS = 25000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tryConnect(timeoutMs = 500) {
  return new Promise((resolve) => {
    if (!fs.existsSync(COORDINATOR_SOCK)) {
      resolve(null);
      return;
    }
    const conn = net.createConnection(COORDINATOR_SOCK);
    const timer = setTimeout(() => {
      conn.destroy();
      resolve(null);
    }, timeoutMs);
    conn.once('connect', () => {
      clearTimeout(timer);
      resolve(conn);
    });
    conn.once('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

function spawnCoordinator() {
  ensureSecureDir(path.dirname(COORDINATOR_LOG));
  const logFd = fs.openSync(COORDINATOR_LOG, 'a', 0o600);
  try {
    const child = spawn(process.execPath, ['--max-old-space-size=48', COORDINATOR_ENTRY], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: process.env,
    });
    child.on('error', () => {});
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }
}

async function connectOrSpawn() {
  const deadline = Date.now() + CONNECT_DEADLINE_MS;
  let lastSpawnAt = 0;
  for (;;) {
    const conn = await tryConnect();
    if (conn) return conn;
    if (Date.now() - lastSpawnAt > 1500) {
      lastSpawnAt = Date.now();
      spawnCoordinator();
    }
    if (Date.now() > deadline) {
      throw new Error(`Resource coordinator did not start on "${COORDINATOR_SOCK}" (see ${COORDINATOR_LOG}).`);
    }
    await sleep(40);
  }
}

/** Minimal NDJSON request/response channel with unsolicited `event` messages. */
function createChannel(conn) {
  let buf = '';
  let seq = 0;
  let closed = false;
  const pending = new Map();
  const listeners = { event: [], close: [] };
  conn.setEncoding('utf8');
  conn.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.event) {
        for (const fn of listeners.event) fn(msg);
      } else if (pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.ok) resolve(msg.data);
        else reject(Object.assign(new Error(msg.error || 'Coordinator request failed'), { code: msg.code || null }));
      }
    }
  });
  conn.on('error', () => {});
  conn.once('close', () => {
    closed = true;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(Object.assign(new Error('Coordinator connection closed'), { code: 'COORDINATOR_CLOSED' }));
    }
    pending.clear();
    for (const fn of listeners.close) fn();
  });
  return {
    request(op, params = {}, timeoutMs = ACQUIRE_TIMEOUT_MS) {
      if (closed) return Promise.reject(Object.assign(new Error('Coordinator connection closed'), { code: 'COORDINATOR_CLOSED' }));
      return new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Coordinator "${op}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        conn.write(`${JSON.stringify({ id, op, ...params })}\n`);
      });
    },
    on(type, fn) {
      listeners[type].push(fn);
    },
    close() {
      conn.destroy();
    },
    get closed() {
      return closed;
    },
  };
}

/**
 * Lease a shared offscreen virtual display (starting the coordinator on demand).
 * Returns the display geometry plus:
 *   attach(browserPid) — register the Chrome pid for cross-profile RSS accounting
 *   release()          — drop the lease (the coordinator destroys an unused display and exits)
 * `onLost(reason)` fires once if the display or the coordinator disappears underneath the lease;
 * `onGeometry(lease)` fires when macOS moves or resizes the display (lease fields are updated first).
 */
export async function acquireDisplayLease({
  width,
  height,
  scale = 2,
  profile = null,
  daemonSocket = null,
  onLost = null,
  onGeometry = null,
} = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const channel = createChannel(await connectOrSpawn());
    let geometry;
    try {
      geometry = await channel.request('acquire', {
        width,
        height,
        scale,
        profile,
        daemonPid: process.pid,
        daemonSocket,
      });
    } catch (err) {
      channel.close();
      lastErr = err;
      // The coordinator may be exiting between two leases: reconnect (and respawn) and retry.
      if (err?.code === 'COORDINATOR_CLOSED' || err?.code === 'SHUTTING_DOWN') {
        await sleep(80);
        continue;
      }
      throw err;
    }

    let released = false;
    let lostFired = false;
    const fireLost = (reason) => {
      if (released || lostFired) return;
      lostFired = true;
      try {
        onLost?.(reason);
      } catch { /* ignore */ }
    };
    const lease = {
      ...geometry,
      attach(browserPid) {
        return channel.request('attach', { browserPid }, 3000).catch(() => null);
      },
      release() {
        released = true;
        channel.close();
        return Promise.resolve();
      },
    };
    channel.on('event', (msg) => {
      if (msg.event === 'display-lost') {
        fireLost(msg.reason || 'display-lost');
      } else if (msg.event === 'display-geometry' && !released) {
        // macOS rearranged displays: keep the lease's origin current for window parking.
        Object.assign(lease, { x: msg.x, y: msg.y, width: msg.width, height: msg.height });
        try {
          onGeometry?.(lease);
        } catch { /* ignore */ }
      }
    });
    channel.on('close', () => fireLost('coordinator-exited'));
    return lease;
  }
  throw lastErr || new Error('Could not lease a shared virtual display.');
}

/** Read coordinator stats without ever starting it. Returns null when no coordinator is running. */
export async function coordinatorStats({ timeoutMs = 2500 } = {}) {
  const conn = await tryConnect();
  if (!conn) return null;
  const channel = createChannel(conn);
  try {
    return await channel.request('stats', {}, timeoutMs);
  } catch {
    return null;
  } finally {
    channel.close();
  }
}

/** True while a coordinator process is still serving (used to confirm the 0-RAM idle invariant). */
export async function isCoordinatorRunning() {
  const conn = await tryConnect(300);
  if (!conn) return false;
  conn.destroy();
  return true;
}
