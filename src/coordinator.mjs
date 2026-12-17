#!/usr/bin/env node
// src/coordinator.mjs — On-demand resource coordinator shared by all profile daemons of one STATE_ROOT.
//
//   * Shared Virtual Display Pool: one CGVirtualDisplay helper per resolution/scale key, handed out
//     as socket-bound refcounted leases so any number of profiles share a display instead of
//     exhausting Apple Silicon's display limit. Only the coordinator owns the helper's stdin, so a
//     dying daemon can never take down a display other profiles still use.
//   * Cross-Profile Memory Governor: samples Chrome process-tree RSS per leased profile and asks the
//     oldest inactive daemons to trim tabs (soft threshold) or checkpoint + hibernate (hard threshold).
//
// Spawned lazily by the first browser launch (src/coordinator-client.mjs) and exits as soon as the
// last lease is gone: 0 RAM at rest, no LaunchAgent.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COORDINATOR_SOCK,
  COORDINATOR_PID,
  displaySerialForPool,
  ensureSecureDir,
} from './runtime.mjs';
import { startVirtualDisplay } from './vdisplay.mjs';
import { measureProcessTrees, sumTreeRss } from './engine-guard.mjs';

export { sumTreeRss };

export const PROTOCOL_VERSION = 1;
// Default shared display (Display P3 HiDPI). `SB_VDISPLAY_SIZE=WxH` enlarges it so bigger profile
// windows still fit on the single shared display.
export const DEFAULT_DISPLAY = Object.freeze({ width: 1440, height: 900, scale: 2 });
const EXIT_GRACE_MS = 250;
const DISPLAY_CREATE_ATTEMPTS = 2;
const MB = 1024 * 1024;

function envNumber(name, fallback, min = 0) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

export function readGovernorPolicy(env = process.env) {
  const num = (name, fallback, min) => {
    const n = Number(env[name]);
    return Number.isFinite(n) && n >= min ? n : fallback;
  };
  const maxBytes = num('SB_MAX_TOTAL_RAM_MB', 4096, 64) * MB;
  return {
    maxBytes,
    softBytes: Math.floor(maxBytes * 0.8),
    hardBytes: Math.floor(maxBytes * 0.95),
    sampleMs: num('SB_GOVERNOR_INTERVAL_MS', 5000, 100),
    minIdleMs: num('SB_GOVERNOR_MIN_IDLE_MS', 30000, 0),
  };
}

// ---------- pure helpers (unit tested) ----------

export function poolKeyFor({ width, height, scale }) {
  return `${width}x${height}@${scale}`;
}

/** Parse `SB_VDISPLAY_SIZE` ("WxH"); the shared display is never smaller than the default. */
export function baseDisplaySize(env = process.env) {
  const m = String(env.SB_VDISPLAY_SIZE || '').trim().match(/^(\d{3,5})[xX](\d{3,5})$/);
  return {
    width: Math.max(DEFAULT_DISPLAY.width, m ? Number(m[1]) : 0),
    height: Math.max(DEFAULT_DISPLAY.height, m ? Number(m[2]) : 0),
  };
}

/**
 * Size of the display to create for a request no existing display can host: at least the base
 * size, so differently sized profile windows keep landing on one shared display (a second virtual
 * display is only needed for windows larger than the base and may lose Display P3 on some Macs).
 */
export function displaySizeForRequest(req, base = DEFAULT_DISPLAY) {
  return {
    width: Math.max(req.width, base.width),
    height: Math.max(req.height, base.height),
    scale: req.scale,
  };
}

/**
 * Pick the display a request should share: the exact resolution/scale key, else the smallest
 * larger display with the same scale (a smaller window simply sits inside it), else null.
 */
export function pickCompatibleDisplay(displays, req) {
  const key = poolKeyFor(req);
  let best = null;
  for (const d of displays) {
    if (d.key === key) return d;
    if (d.scale !== req.scale || d.width < req.width || d.height < req.height) continue;
    if (!best || d.width * d.height < best.width * best.height) best = d;
  }
  return best;
}

/**
 * Decide the single governor action for one sampling tick.
 *   profiles: [{ profile, eligible, lastActivityAt, activeTabs, ... }] (inspection results)
 * Above the hard threshold the least-recently-used eligible profile is hibernated; above the soft
 * threshold the oldest inactive profile with background tabs is trimmed. Ineligible profiles
 * (active requests, human takeover, watchers, recently active) are never touched. `refused` holds
 * "<action>:<profile>" attempts a daemon already declined this tick (e.g. uncheckpointable state),
 * so the next candidate in LRU order is chosen instead.
 */
export function decideGovernorAction({ totalBytes, policy, profiles = [], refused = new Set(), now = Date.now() }) {
  if (totalBytes <= policy.softBytes) return { action: 'none', level: 'ok' };
  const level = totalBytes > policy.hardBytes ? 'hard' : 'soft';
  const idle = profiles
    .filter((p) => p.eligible && now - (p.lastActivityAt || 0) >= policy.minIdleMs)
    .sort((a, b) => (a.lastActivityAt || 0) - (b.lastActivityAt || 0));
  if (level === 'hard') {
    const target = idle.find((p) => !refused.has(`hibernate:${p.profile}`));
    if (target) return { action: 'hibernate', level, profile: target.profile };
  }
  const trimTarget = idle.find((p) => (p.activeTabs || 0) > 1 && !refused.has(`trim:${p.profile}`));
  if (trimTarget) return { action: 'trim', level, profile: trimTarget.profile };
  return { action: 'none', level, reason: 'no-eligible-profile' };
}

// ---------- coordinator server ----------

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function canConnect(sockPath, timeoutMs = 400) {
  return new Promise((resolve) => {
    const s = net.createConnection(sockPath);
    const done = (ok) => {
      clearTimeout(timer);
      s.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** O_EXCL pidfile singleton: returns false when another live coordinator already serves this root. */
async function acquireSingleton() {
  ensureSecureDir(path.dirname(COORDINATOR_PID));
  ensureSecureDir(path.dirname(COORDINATOR_SOCK));
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const fd = fs.openSync(COORDINATOR_PID, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
    let holder = NaN;
    try {
      holder = Number.parseInt(fs.readFileSync(COORDINATOR_PID, 'utf8'), 10);
    } catch { /* raced with removal */ }
    if (isPidAlive(holder) && holder !== process.pid && attempt < 59) {
      if (await canConnect(COORDINATOR_SOCK)) return false;
      await sleep(50); // holder is still starting or shutting down
      continue;
    }
    try { fs.rmSync(COORDINATOR_PID, { force: true }); } catch { /* ignore */ }
  }
  return false;
}

function rpcDaemon(socketPath, action, timeoutMs) {
  return new Promise((resolve) => {
    const conn = net.createConnection(socketPath);
    let buf = '';
    const done = (val) => {
      clearTimeout(timer);
      conn.destroy();
      resolve(val);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    conn.setEncoding('utf8');
    conn.once('connect', () => conn.write(`${JSON.stringify({ id: 1, cmd: 'governor', params: { action } })}\n`));
    conn.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      try {
        const res = JSON.parse(buf.slice(0, nl));
        done(res.ok ? res.data : null);
      } catch {
        done(null);
      }
    });
    conn.once('error', () => done(null));
  });
}

async function runCoordinator() {
  if (!(await acquireSingleton())) return;

  const policy = readGovernorPolicy();
  const maxDisplays = Math.max(1, Math.floor(envNumber('SB_MAX_VDISPLAYS', 2, 1)));
  const baseSize = baseDisplaySize();
  const displays = new Map(); // key -> { key, width, height, scale, ready, handle, leases:Set }
  const clients = new Set(); // lease-holding connections
  let leaseSeq = 0;
  let exitTimer = null;
  let governorTimer = null;
  let governorBusy = false;
  let lastGovernor = { action: 'none', level: 'ok', at: null };
  let shuttingDown = false;

  const log = (msg) => console.error(`[coordinator ${new Date().toISOString()}] ${msg}`);

  async function destroyDisplay(entry) {
    if (displays.get(entry.key) === entry) displays.delete(entry.key);
    const handle = entry.handle || await entry.ready.catch(() => null);
    await handle?.stop().catch(() => {});
  }

  function createDisplay(req) {
    const key = poolKeyFor(req);
    const entry = { key, width: req.width, height: req.height, scale: req.scale, handle: null, leases: new Set() };
    // macOS occasionally brings a new virtual display up as sRGB / non-HiDPI (or refuses to create
    // one right after another was destroyed). The helper verifies the live mode, so a degraded
    // display is recreated once before it is handed out. The serial is fixed per resolution (one
    // stable ColorSync profile), so only one state root can own a given shared display at a time.
    entry.ready = (async () => {
      let handle = null;
      let lastErr = null;
      for (let attempt = 1; attempt <= DISPLAY_CREATE_ATTEMPTS; attempt++) {
        try {
          handle = await startVirtualDisplay({
            width: req.width,
            height: req.height,
            scale: req.scale,
            name: `Stealth Shared Display ${req.width}x${req.height}`,
            serial: displaySerialForPool(key),
          });
          lastErr = null;
        } catch (err) {
          handle = null;
          lastErr = err;
        }
        const healthy = handle && handle.hiDPI !== false && handle.wideGamut !== false;
        if (healthy || attempt === DISPLAY_CREATE_ATTEMPTS) break;
        log(`display ${key} attempt ${attempt} ${handle ? `degraded (hiDPI=${handle.hiDPI}, wideGamut=${handle.wideGamut})` : `failed (${lastErr?.message})`}; recreating`);
        await handle?.stop().catch(() => {});
        await sleep(500 * attempt);
      }
      if (!handle) {
        throw new Error(
          `Could not create the shared virtual display ${key} (${lastErr?.message || 'unknown error'}). `
          + 'If another StealthBrowser state root is running, stop it first ("sb stop --all").',
        );
      }
      entry.handle = handle;
      if (handle.hiDPI === false || handle.wideGamut === false) {
        log(`display ${key} stays degraded (hiDPI=${handle.hiDPI}, wideGamut=${handle.wideGamut})`);
      }
      handle.onGeometry((geometry) => {
        for (const client of entry.leases) client.send({ event: 'display-geometry', ...geometry });
      });
      handle.exited.then(() => {
        if (displays.get(key) !== entry) return;
        // The helper died underneath live leases: tell every holder so it can sleep cleanly.
        displays.delete(key);
        for (const client of entry.leases) client.send({ event: 'display-lost', reason: 'helper-exited' });
      });
      return handle;
    })();
    entry.ready.catch(() => {
      if (displays.get(key) === entry) displays.delete(key);
    });
    displays.set(key, entry);
    return entry;
  }

  async function acquire(client, msg) {
    const req = {
      width: Number.isInteger(msg.width) && msg.width > 0 ? msg.width : DEFAULT_DISPLAY.width,
      height: Number.isInteger(msg.height) && msg.height > 0 ? msg.height : DEFAULT_DISPLAY.height,
      scale: msg.scale === 1 ? 1 : 2,
    };
    if (client.lease) throw Object.assign(new Error('Connection already holds a display lease.'), { code: 'LEASE_EXISTS' });
    let entry = pickCompatibleDisplay([...displays.values()], req);
    if (!entry) {
      if (displays.size >= maxDisplays) {
        throw Object.assign(
          new Error(`No shared virtual display fits ${poolKeyFor(req)} and the pool is at capacity (${maxDisplays}). Use a window size that fits an existing display or raise SB_MAX_VDISPLAYS.`),
          { code: 'DISPLAY_CAPACITY' },
        );
      }
      entry = createDisplay(displaySizeForRequest(req, baseSize));
    }
    // Reserve synchronously so a concurrent release cannot tear the display down mid-acquire.
    entry.leases.add(client);
    client.lease = { leaseId: `L${process.pid}-${++leaseSeq}`, entry };
    client.profile = typeof msg.profile === 'string' ? msg.profile.slice(0, 64) : null;
    client.daemonPid = Number.isInteger(msg.daemonPid) ? msg.daemonPid : null;
    client.daemonSocket = typeof msg.daemonSocket === 'string' ? msg.daemonSocket : null;
    clients.add(client);
    clearTimeout(exitTimer);
    exitTimer = null;
    let handle;
    try {
      handle = await entry.ready;
    } catch (err) {
      release(client);
      throw err;
    }
    if (client.closed) throw new Error('Client disconnected during acquire.');
    startGovernor();
    const { stop: _stop, exited: _exited, onGeometry: _onGeometry, ...geometry } = handle;
    return { leaseId: client.lease.leaseId, poolKey: entry.key, shared: true, ...geometry };
  }

  function release(client) {
    const lease = client.lease;
    client.lease = null;
    clients.delete(client);
    if (lease) {
      lease.entry.leases.delete(client);
      if (lease.entry.leases.size === 0) destroyDisplay(lease.entry).catch(() => {});
    }
    if (clients.size === 0) scheduleExit();
  }

  // Idempotent: lease-less connections (stats / liveness probes) must never postpone the exit.
  function scheduleExit() {
    if (exitTimer || shuttingDown) return;
    exitTimer = setTimeout(() => {
      exitTimer = null;
      if (clients.size === 0) shutdown('idle');
    }, EXIT_GRACE_MS);
  }

  async function sampleUsage() {
    const holders = [...clients];
    const helperPids = [...displays.values()].map((d) => d.handle?.pid).filter(Boolean);
    const trees = await measureProcessTrees([...holders.map((c) => c.browserPid).filter(Boolean), ...helperPids]);
    const empty = { processes: 0, rssBytes: 0, footprintBytes: null, memBytes: 0 };
    const profiles = holders.map((c) => ({
      profile: c.profile,
      daemonPid: c.daemonPid,
      browserPid: c.browserPid ?? null,
      poolKey: c.lease?.entry.key ?? null,
      ...(trees.get(c.browserPid) || empty),
    }));
    const displayStats = [...displays.values()].map((d) => ({
      poolKey: d.key,
      displayId: d.handle?.displayId ?? null,
      helperPid: d.handle?.pid ?? null,
      leases: d.leases.size,
      hiDPI: d.handle?.hiDPI ?? null,
      wideGamut: d.handle?.wideGamut ?? null,
      memBytes: trees.get(d.handle?.pid)?.memBytes ?? 0,
    }));
    return {
      profiles,
      displays: displayStats,
      // Only Chrome process trees count against the budget; coordinator / display helpers are
      // reported separately so shared overhead is never attributed to (or double-counted for) a profile.
      totalBytes: profiles.reduce((sum, p) => sum + p.memBytes, 0),
    };
  }

  async function governorTick() {
    if (governorBusy || shuttingDown || clients.size === 0) return;
    governorBusy = true;
    try {
      const usage = await sampleUsage();
      if (usage.totalBytes <= policy.softBytes) {
        lastGovernor = { action: 'none', level: 'ok', at: Date.now() };
        return;
      }
      const inspected = await Promise.all([...clients]
        .filter((c) => c.daemonSocket && c.browserPid)
        .map(async (c) => {
          const info = await rpcDaemon(c.daemonSocket, 'inspect', 2000);
          return info ? { ...info, profile: c.profile, socket: c.daemonSocket } : null;
        }));
      const candidates = inspected.filter(Boolean);
      // Walk candidates in LRU order: a profile that refuses (uncheckpointable state, became
      // active) must not shield the next eligible one from being trimmed / hibernated.
      const refused = new Set();
      for (;;) {
        const decision = decideGovernorAction({
          totalBytes: usage.totalBytes,
          policy,
          profiles: candidates,
          refused,
        });
        lastGovernor = { ...decision, at: Date.now() };
        if (decision.action === 'none') break;
        const target = candidates.find((p) => p.profile === decision.profile);
        const res = await rpcDaemon(target.socket, decision.action, 20000);
        lastGovernor.result = res;
        log(`${decision.level} pressure ${(usage.totalBytes / MB).toFixed(0)}MB/${(policy.maxBytes / MB).toFixed(0)}MB -> ${decision.action} "${decision.profile}": ${JSON.stringify(res)}`);
        if (res?.hibernated || res?.trimmed) break;
        refused.add(`${decision.action}:${decision.profile}`);
      }
    } catch (err) {
      log(`governor tick failed: ${err?.message || err}`);
    } finally {
      governorBusy = false;
    }
  }

  function startGovernor() {
    if (governorTimer) return;
    governorTimer = setInterval(governorTick, policy.sampleMs);
    governorTimer.unref();
  }

  async function stats() {
    const usage = await sampleUsage();
    return {
      protocolVersion: PROTOCOL_VERSION,
      coordinator: { pid: process.pid, rssBytes: process.memoryUsage().rss },
      maxDisplays,
      displays: usage.displays,
      profiles: usage.profiles,
      budget: {
        maxBytes: policy.maxBytes,
        softBytes: policy.softBytes,
        hardBytes: policy.hardBytes,
        totalBytes: usage.totalBytes,
      },
      governor: lastGovernor,
    };
  }

  async function shutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(governorTimer);
    clearTimeout(exitTimer);
    server.close();
    for (const client of clients) client.conn.destroy();
    await Promise.allSettled([...displays.values()].map((d) => destroyDisplay(d)));
    try { fs.rmSync(COORDINATOR_SOCK, { force: true }); } catch { /* ignore */ }
    try {
      if (Number.parseInt(fs.readFileSync(COORDINATOR_PID, 'utf8'), 10) === process.pid) {
        fs.rmSync(COORDINATOR_PID, { force: true });
      }
    } catch { /* ignore */ }
    void reason;
    process.exit(0);
  }

  const server = net.createServer((conn) => {
    const client = {
      conn,
      lease: null,
      closed: false,
      send(obj) {
        if (!conn.destroyed && conn.writable) conn.write(`${JSON.stringify(obj)}\n`);
      },
    };
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('error', () => {});
    conn.once('close', () => {
      client.closed = true;
      release(client);
    });
    conn.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > 64 * 1024) {
        conn.destroy();
        return;
      }
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          client.send({ ok: false, error: 'Invalid JSON' });
          continue;
        }
        Promise.resolve()
          .then(() => {
            if (shuttingDown) throw Object.assign(new Error('Coordinator is shutting down.'), { code: 'SHUTTING_DOWN' });
            switch (msg.op) {
              case 'acquire': return acquire(client, msg);
              case 'attach':
                client.browserPid = Number.isInteger(msg.browserPid) && msg.browserPid > 0 ? msg.browserPid : null;
                return { attached: Boolean(client.browserPid) };
              case 'stats': return stats();
              case 'ping': return { pong: true, pid: process.pid, protocolVersion: PROTOCOL_VERSION };
              default: throw new Error(`Unknown op "${msg.op}"`);
            }
          })
          .then((data) => client.send({ id: msg.id ?? null, ok: true, data }))
          .catch((err) => client.send({ id: msg.id ?? null, ok: false, error: err?.message || String(err), code: err?.code || null }));
      }
    });
  });

  try { fs.rmSync(COORDINATOR_SOCK, { force: true }); } catch { /* ignore */ }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(COORDINATOR_SOCK, () => {
      try { fs.chmodSync(COORDINATOR_SOCK, 0o600); } catch { /* ignore */ }
      resolve();
    });
  });
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  scheduleExit(); // exit again if the spawning client never takes a lease
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCoordinator().catch((err) => {
    console.error(`[coordinator] fatal: ${err?.message || err}`);
    try {
      if (Number.parseInt(fs.readFileSync(COORDINATOR_PID, 'utf8'), 10) === process.pid) {
        fs.rmSync(COORDINATOR_PID, { force: true });
      }
    } catch { /* ignore */ }
    process.exit(1);
  });
}
