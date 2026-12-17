// Resource coordinator: shared virtual display pool (socket-bound refcounted leases, lease-holder
// death, capacity) and the cross-profile memory governor decision logic. No Chrome is launched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

import { PKG_ROOT } from '../src/runtime.mjs';
import { inspectProcess, measureProcessTrees } from '../src/engine-guard.mjs';
import {
  DEFAULT_DISPLAY,
  baseDisplaySize,
  decideGovernorAction,
  displaySizeForRequest,
  pickCompatibleDisplay,
  poolKeyFor,
  readGovernorPolicy,
  sumTreeRss,
} from '../src/coordinator.mjs';

const MB = 1024 * 1024;

test('display pool sizing: one default-sized shared display hosts smaller windows', () => {
  assert.deepEqual({ ...DEFAULT_DISPLAY }, { width: 1440, height: 900, scale: 2 });
  assert.equal(poolKeyFor(DEFAULT_DISPLAY), '1440x900@2');
  assert.deepEqual(baseDisplaySize({}), { width: 1440, height: 900 });
  assert.deepEqual(baseDisplaySize({ SB_VDISPLAY_SIZE: '1920x1200' }), { width: 1920, height: 1200 });
  assert.deepEqual(baseDisplaySize({ SB_VDISPLAY_SIZE: '800x600' }), { width: 1440, height: 900 }, 'never below the default');

  // A smaller first request still creates the default display so later profiles can share it.
  assert.deepEqual(displaySizeForRequest({ width: 1280, height: 800, scale: 2 }), { width: 1440, height: 900, scale: 2 });
  assert.deepEqual(displaySizeForRequest({ width: 1920, height: 1080, scale: 2 }), { width: 1920, height: 1080, scale: 2 });

  const def = { key: '1440x900@2', width: 1440, height: 900, scale: 2 };
  const big = { key: '2560x1440@2', width: 2560, height: 1440, scale: 2 };
  assert.equal(pickCompatibleDisplay([big, def], { width: 1440, height: 900, scale: 2 }), def, 'exact key wins');
  assert.equal(pickCompatibleDisplay([big, def], { width: 1280, height: 800, scale: 2 }), def, 'smallest compatible display');
  assert.equal(pickCompatibleDisplay([def], { width: 1920, height: 1080, scale: 2 }), null, 'too large for the pool');
  assert.equal(pickCompatibleDisplay([def], { width: 1280, height: 800, scale: 1 }), null, 'scale must match');
  assert.equal(pickCompatibleDisplay([big], { width: 1920, height: 1080, scale: 2 }), big);
});

test('memory governor: soft threshold trims the oldest inactive profile, hard threshold hibernates LRU', () => {
  const policy = readGovernorPolicy({});
  assert.equal(policy.maxBytes, 4096 * MB);
  assert.equal(policy.softBytes, Math.floor(4096 * MB * 0.8));
  assert.equal(policy.hardBytes, Math.floor(4096 * MB * 0.95));
  assert.equal(readGovernorPolicy({ SB_MAX_TOTAL_RAM_MB: '2048' }).maxBytes, 2048 * MB);
  assert.equal(readGovernorPolicy({ SB_MAX_TOTAL_RAM_MB: 'nonsense' }).maxBytes, 4096 * MB);

  const now = 1_000_000;
  const p = (profile, idleMs, extra = {}) => ({ profile, eligible: true, lastActivityAt: now - idleMs, activeTabs: 3, ...extra });
  const profiles = [p('recent', 40_000), p('oldest', 600_000), p('middle', 120_000)];

  assert.deepEqual(decideGovernorAction({ totalBytes: policy.softBytes, policy, profiles, now }), { action: 'none', level: 'ok' });
  assert.deepEqual(
    decideGovernorAction({ totalBytes: policy.softBytes + 1, policy, profiles, now }),
    { action: 'trim', level: 'soft', profile: 'oldest' },
  );
  assert.deepEqual(
    decideGovernorAction({ totalBytes: policy.hardBytes + 1, policy, profiles, now }),
    { action: 'hibernate', level: 'hard', profile: 'oldest' },
  );

  // Protected profiles (active requests, takeover, watchers => eligible:false) and recently active
  // ones are skipped; trimming needs more than one live tab.
  const guarded = [
    p('oldest', 600_000, { eligible: false, reasons: ['human-takeover'] }),
    p('busy', 300_000, { eligible: false, reasons: ['active-requests'] }),
    p('single-tab', 200_000, { activeTabs: 1 }),
    p('middle', 120_000),
    p('just-used', 5_000),
  ];
  assert.equal(decideGovernorAction({ totalBytes: policy.softBytes + 1, policy, profiles: guarded, now }).profile, 'middle');
  assert.equal(decideGovernorAction({ totalBytes: policy.hardBytes + 1, policy, profiles: guarded, now }).profile, 'single-tab');
  assert.deepEqual(
    decideGovernorAction({ totalBytes: policy.hardBytes + 1, policy, profiles: guarded.slice(0, 2).concat(guarded[4]), now }),
    { action: 'none', level: 'hard', reason: 'no-eligible-profile' },
  );
});

test('process-tree memory: descendants are summed once and footprint is preferred over RSS', async () => {
  const table = ['  10   1  1000', '  11  10  2000', '  12  11   500', '  20   1  4000', '  21  20   100'].join('\n');
  assert.deepEqual(sumTreeRss(table, 10), { rssBytes: 3500 * 1024, processes: 3 });
  assert.deepEqual(sumTreeRss(table, 20), { rssBytes: 4100 * 1024, processes: 2 });
  assert.deepEqual(sumTreeRss(table, 999), { rssBytes: 0, processes: 0 });

  const trees = await measureProcessTrees([process.pid, process.pid, 0]);
  assert.equal(trees.size, 1);
  const self = trees.get(process.pid);
  assert.ok(self.processes >= 1 && self.rssBytes > 0);
  assert.ok(self.footprintBytes > 0, 'native helper reports physical footprint');
  assert.equal(self.memBytes, self.footprintBytes);
});

test('shared display pool: leases share one HiDPI display, survive a dead holder, and exit to 0 RAM', { timeout: 60000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-coord-home-'));
  const sock = fs.mkdtempSync('/tmp/sb-coord-');
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    SB_HOME: home,
    SB_SOCKET_DIR: sock,
    SB_MAX_VDISPLAYS: '1',
  };
  const holders = [];
  t.after(() => {
    for (const h of holders) {
      try { h.kill('SIGKILL'); } catch { /* ignore */ }
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(sock, { recursive: true, force: true });
  });

  const run = (script, args = []) => execFileSync(process.execPath, ['--input-type=module', '-e', script, ...args], {
    cwd: PKG_ROOT, env, encoding: 'utf8', timeout: 20000,
  }).trim();
  const stats = () => JSON.parse(run(
    "import { coordinatorStats } from './src/coordinator-client.mjs'; console.log(JSON.stringify(await coordinatorStats()));",
  ));
  // A holder process keeps one lease until it is killed, like a profile daemon.
  const hold = (width, height, profile) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { acquireDisplayLease } from './src/coordinator-client.mjs';
      const [width, height, profile] = process.argv.slice(1);
      try {
        const lease = await acquireDisplayLease({ width: Number(width), height: Number(height), profile });
        const { attach, release, ...geometry } = lease;
        console.log(JSON.stringify(geometry));
        setInterval(() => {}, 1000);
      } catch (err) {
        console.log(JSON.stringify({ error: err.message, code: err.code || null }));
        process.exit(0);
      }`, String(width), String(height), profile], { cwd: PKG_ROOT, env, stdio: ['ignore', 'pipe', 'inherit'] });
    holders.push(child);
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl !== -1) resolve({ child, info: JSON.parse(buf.slice(0, nl)) });
    });
    child.once('error', reject);
  });

  assert.equal(stats(), null, 'reading stats must not start the coordinator');

  // Concurrent acquisition by three "profiles" with different window sizes -> one display.
  const [a, b, c] = await Promise.all([hold(1280, 800, 'a'), hold(1440, 900, 'b'), hold(1200, 800, 'c')]);
  for (const h of [a, b, c]) {
    assert.equal(h.info.error, undefined);
    assert.equal(h.info.poolKey, '1440x900@2');
    assert.equal(h.info.shared, true);
    assert.equal(h.info.displayId, a.info.displayId);
    assert.equal(h.info.pid, a.info.pid);
    assert.equal(h.info.hiDPI, true);
    assert.equal(h.info.scale, 2);
    assert.deepEqual([h.info.pixelWidth, h.info.pixelHeight], [2880, 1800]);
  }
  // Display P3 is verified natively and reported; whether macOS grants it is enforced by the
  // `doctor --fingerprint --strict` release gate, not by this unit test.
  assert.equal(typeof a.info.wideGamut, 'boolean');
  assert.equal(new Set([a, b, c].map((h) => h.info.wideGamut)).size, 1);
  assert.equal(new Set([a, b, c].map((h) => h.info.leaseId)).size, 3);
  const helperPid = a.info.pid;

  const full = stats();
  const coordinatorPid = full.coordinator.pid;
  assert.equal(full.displays.length, 1);
  assert.equal(full.displays[0].leases, 3);
  assert.equal(full.displays[0].wideGamut, a.info.wideGamut);
  assert.deepEqual(full.profiles.map((p) => p.profile).sort(), ['a', 'b', 'c']);
  assert.ok(full.coordinator.rssBytes > 0);

  // Pool at capacity: an oversized window fails closed instead of silently getting another display.
  const tooBig = await hold(2560, 1440, 'big');
  assert.equal(tooBig.info.code, 'DISPLAY_CAPACITY');

  // SIGKILL one holder: its lease is released exactly once, the display stays for the survivors.
  a.child.kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 600));
  const afterKill = stats();
  assert.equal(afterKill.displays.length, 1);
  assert.equal(afterKill.displays[0].leases, 2);
  assert.equal(afterKill.displays[0].helperPid, helperPid);
  assert.equal(inspectProcess(helperPid).alive, true);

  // Last leases gone: display helper and coordinator exit on their own.
  b.child.kill('SIGKILL');
  c.child.kill('SIGKILL');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && (inspectProcess(coordinatorPid).alive || inspectProcess(helperPid).alive)) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(inspectProcess(helperPid).alive, false, 'virtual display helper must exit with the last lease');
  assert.equal(inspectProcess(coordinatorPid).alive, false, 'coordinator must exit with the last lease');
  assert.equal(stats(), null);
  assert.equal(fs.existsSync(path.join(home, 'coordinator.pid')), false);
  assert.deepEqual(fs.readdirSync(sock).filter((f) => f.startsWith('coordinator-')), []);
});

test('coordinator death: the display helper exits on stdin EOF and lease holders are told the display is lost', { timeout: 60000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-coord-kill-'));
  const sock = fs.mkdtempSync('/tmp/sb-coordk-');
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR || os.tmpdir(), SB_HOME: home, SB_SOCKET_DIR: sock };
  let holder = null;
  t.after(() => {
    try { holder?.kill('SIGKILL'); } catch { /* ignore */ }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(sock, { recursive: true, force: true });
  });

  const lines = [];
  holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { acquireDisplayLease, coordinatorStats } from './src/coordinator-client.mjs';
    const lease = await acquireDisplayLease({ profile: 'solo', onLost: (reason) => { console.log(JSON.stringify({ lost: reason })); process.exit(0); } });
    const stats = await coordinatorStats();
    console.log(JSON.stringify({ helperPid: lease.pid, coordinatorPid: stats.coordinator.pid }));
    setInterval(() => {}, 1000);`], { cwd: PKG_ROOT, env, stdio: ['ignore', 'pipe', 'inherit'] });
  holder.stdout.setEncoding('utf8');
  holder.stdout.on('data', (chunk) => lines.push(...chunk.split('\n').filter(Boolean).map((l) => JSON.parse(l))));
  const waitFor = async (pred, ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };
  assert.equal(await waitFor(() => lines.length >= 1, 15000), true, 'lease holder failed to start');
  const { helperPid, coordinatorPid } = lines[0];
  assert.equal(inspectProcess(helperPid).alive, true);

  // Let the helper run long enough that its teardown sources must still be alive, then kill its owner.
  await new Promise((r) => setTimeout(r, 6000));
  process.kill(coordinatorPid, 'SIGKILL');
  assert.equal(await waitFor(() => !inspectProcess(helperPid).alive, 4000), true, 'vdisplay must exit when its coordinator dies');
  assert.equal(await waitFor(() => lines.length >= 2, 4000), true, 'lease holder must be notified');
  assert.equal(lines[1].lost, 'coordinator-exited');
});
