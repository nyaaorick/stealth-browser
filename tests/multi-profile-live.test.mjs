// Live multi-profile control with real headed Chrome: concurrent batch RPC, `sb ps`, serialized
// mutations, native geo/WebRTC parity, and cross-profile memory governance down to 0 RAM.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

import { PKG_ROOT } from '../src/runtime.mjs';
import { inspectProcess } from '../src/engine-guard.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.join(PKG_ROOT, 'bin', 'cli.mjs');

function makeEnv(t, extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-live-home-'));
  const sock = fs.mkdtempSync('/tmp/sb-live-');
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    SB_HOME: home,
    SB_SOCKET_DIR: sock,
    SB_VDISPLAY_SIZE: process.env.SB_VDISPLAY_SIZE || "",
    ...extra,
  };
  t.after(async () => {
    await sb(env, ['stop', '--all', '--json']);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(sock, { recursive: true, force: true });
  });
  return { home, env };
}

/** Run the CLI and return { code, stdout, stderr } without throwing on non-zero exit. */
async function sb(env, args, timeoutMs = 60000) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      cwd: PKG_ROOT, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    return { code: err.code, stdout: String(err.stdout || '').trim(), stderr: String(err.stderr || '').trim() };
  }
}

async function sbJson(env, args, timeoutMs) {
  const res = await sb(env, args, timeoutMs);
  assert.equal(res.code, 0, `sb ${args.join(' ')} failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function startPages() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(req.url.startsWith('/secret')
      ? '<!doctype html><title>Secret</title><form><input type="password" value="typed-but-unsaved"></form>'
      : `<!doctype html><title>Page ${req.url}</title><body style="height:2000px"><h1>${req.url}</h1></body>`);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://localhost:${server.address().port}`,
      close: () => new Promise((done) => server.close(() => done())),
    }));
  });
}

test('concurrent profiles: batch start on one shared display, sb ps, input-ordered batch RPC, serialized mutations', { timeout: 150000 }, async (t) => {
  const { home, env } = makeEnv(t);
  const pages = await startPages();
  t.after(() => pages.close());

  await sbJson(env, ['profile', 'create', 'a', '--geo', 'manual', '--tz', 'Asia/Tokyo', '--geolocation', '35.68,139.69', '--json']);
  await sbJson(env, ['profile', 'create', 'b', '--geo', 'off', '--window-size', '1280x800', '--json']);
  await sbJson(env, ['profile', 'create', 'c', '--geo', 'off', '--json']);

  // --- concurrent cold start over three sockets, one shared virtual display ---
  const started = await sbJson(env, ['-p', 'a,b,c', 'start']);
  assert.equal(started.version, 1);
  assert.equal(started.command, 'start');
  assert.equal(started.ok, true);
  assert.deepEqual(started.summary, { total: 3, succeeded: 3, failed: 0 });
  assert.deepEqual(started.results.map((r) => r.profile), ['a', 'b', 'c']);
  const displays = started.results.map((r) => r.data.browser.vdisplay);
  assert.equal(new Set(displays.map((d) => d.displayId)).size, 1, 'all profiles must share one virtual display');
  assert.equal(new Set(displays.map((d) => d.pid)).size, 1);
  assert.ok(displays.every((d) => d.shared === true && d.hiDPI === true && d.scale === 2));
  assert.equal(new Set(started.results.map((r) => r.data.browser.pid)).size, 3, 'each profile has its own Chrome');

  // --- sb ps: per-profile PIDs / memory / tabs / state / geo, shared overhead reported separately ---
  const ps = await sbJson(env, ['ps', '--json']);
  assert.deepEqual(ps.profiles.map((p) => p.profile), ['a', 'b', 'c']);
  for (const row of ps.profiles) {
    assert.ok(row.daemonPid > 0 && row.chromePid > 0 && row.daemonPid !== row.chromePid);
    assert.ok(row.chromeMemBytes > 20 * 1024 * 1024, `expected Chrome memory for ${row.profile}`);
    assert.ok(row.chromeRssBytes >= row.chromeMemBytes / 4);
    assert.ok(row.chromeProcesses >= 3);
    assert.equal(row.state, 'idle');
    assert.deepEqual(row.tabs, { total: 1, active: 1, suspended: 0 });
    assert.equal(typeof row.url, 'string');
    assert.equal(row.displayId, displays[0].displayId);
  }
  const rowA = ps.profiles.find((p) => p.profile === 'a');
  assert.equal(rowA.geo.mode, 'manual');
  assert.equal(rowA.geo.timezoneId, 'Asia/Tokyo');
  assert.equal(ps.profiles.find((p) => p.profile === 'b').geo.mode, 'off');
  assert.equal(ps.coordinator.running, true);
  assert.ok(ps.coordinator.pid > 0 && ps.coordinator.rssBytes > 0);
  assert.equal(ps.coordinator.displays.length, 1);
  assert.equal(ps.coordinator.displays[0].leases, 3);
  assert.equal(ps.totals.running, 3);
  assert.equal(ps.totals.chromeMemBytes, ps.profiles.reduce((s, p) => s + p.chromeMemBytes, 0));
  assert.match((await sb(env, ['ps'])).stdout, /PROFILE\s+DAEMON\s+CHROME\s+MEM\s+RSS\s+TABS A\/S\s+STATE\s+REGION\s+TIMEZONE\s+EGRESS\s+CALLER\s+URL/);

  // --- batch RPC: input order, --profiles, --all-running, partial failure, usage errors ---
  const ordered = await sbJson(env, ['-p', 'c,a', 'status']);
  assert.deepEqual(ordered.results.map((r) => r.profile), ['c', 'a']);
  assert.ok(ordered.results.every((r) => r.ok && r.data.browserRunning && Number.isInteger(r.durationMs)));
  assert.equal(ordered.results[1].data.geo.timezoneId, 'Asia/Tokyo');
  const single = await sbJson(env, ['--profiles', 'b', 'url']);
  assert.deepEqual(single.summary, { total: 1, succeeded: 1, failed: 0 });
  await sbJson(env, ['profile', 'create', 'asleep', '--geo', 'off', '--json']);
  const running = await sbJson(env, ['--all-running', 'title']);
  assert.deepEqual(running.results.map((r) => r.profile), ['a', 'b', 'c'], 'sleeping profiles are neither listed nor woken');
  assert.equal((await sbJson(env, ['-p', 'asleep', 'status', '--json'])).running, false);

  const partial = await sb(env, ['-p', 'a,ghost,c', 'title']);
  assert.equal(partial.code, 1);
  const partialJson = JSON.parse(partial.stdout);
  assert.equal(partialJson.ok, false);
  assert.deepEqual(partialJson.summary, { total: 3, succeeded: 2, failed: 1 });
  assert.deepEqual(partialJson.results.map((r) => [r.profile, r.ok]), [['a', true], ['ghost', false], ['c', true]]);
  assert.equal(partialJson.results[1].error.code, 'PROFILE_NOT_FOUND');
  assert.equal(fs.existsSync(path.join(home, 'profiles', 'ghost')), false);

  for (const bad of [
    ['-p', 'a,b', 'watch'],
    ['-p', 'a,b', 'login', '--user', 'u'],
    ['-p', 'a,a', 'status'],
    ['-p', 'a', '--all-running', 'status'],
    ['-p', 'a,b', 'screenshot', '/tmp/one-file.png'],
    ['-p', 'a,b', 'definitely-not-a-command'],
  ]) {
    assert.equal((await sb(env, bad)).code, 2, `expected usage error (2) for: sb ${bad.join(' ')}`);
  }
  assert.equal(fs.existsSync(path.join(home, 'active-profile')), false, 'targeting must never change the active default');

  // --- distinct credentials and native timezone / geolocation / WebRTC parity per profile ---
  await sbJson(env, ['-p', 'a', 'vault', 'add', 'example.com', '--user', 'account-a', '--pass', 'pw-a', '--json']);
  assert.equal((await sbJson(env, ['-p', 'b', 'vault', 'list', '--json'])).total, 0);
  const tzExpr = 'JSON.stringify({ language: navigator.language, locale: Intl.DateTimeFormat().resolvedOptions().locale, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, off: new Date(2026, 0, 1).getTimezoneOffset(), dpr: devicePixelRatio, size: [outerWidth, outerHeight] })';
  const evals = await sbJson(env, ['-p', 'a,b', 'eval', tzExpr]);
  const [pageA, pageB] = evals.results.map((r) => JSON.parse(r.data.result));
  for (const page of [pageA, pageB]) {
    assert.deepEqual([page.language, page.locale], ['en-US', 'en-US']);
  }
  assert.deepEqual([pageA.tz, pageA.off], ['Asia/Tokyo', -540]);
  assert.equal(pageB.tz, Intl.DateTimeFormat().resolvedOptions().timeZone, 'geo "off" keeps the host timezone');
  assert.equal(pageA.dpr, 2);
  assert.deepEqual([pageB.size[0], pageA.size[0]], [1280, 1440], 'each profile keeps its own window size on the shared display');
  for (const name of ['a', 'b', 'c']) {
    const prefs = JSON.parse(fs.readFileSync(path.join(home, 'profiles', name, 'user-data-chrome', 'Default', 'Preferences'), 'utf8'));
    assert.equal(prefs.webrtc.ip_handling_policy, 'disable_non_proxied_udp');
  }

  // Geolocation stays "prompt" until an exact origin is granted for that profile only.
  await sbJson(env, ['-p', 'a,b', 'open', `${pages.url}/geo`]);
  const permExpr = '(async () => (await navigator.permissions.query({ name: "geolocation" })).state)()';
  assert.equal((await sbJson(env, ['-p', 'a', 'eval', permExpr, '--json'])).result, 'prompt');
  const grant = await sbJson(env, ['-p', 'a', 'geo', 'grant', pages.url, '--json']);
  assert.deepEqual(grant.geoGrants, [pages.url]);
  assert.equal((await sbJson(env, ['-p', 'a', 'eval', permExpr, '--json'])).result, 'granted');
  assert.equal((await sbJson(env, ['-p', 'b', 'eval', permExpr, '--json'])).result, 'prompt');
  const posExpr = '(async () => new Promise((res) => navigator.geolocation.getCurrentPosition((p) => res([p.coords.latitude, p.coords.longitude]), (e) => res(String(e.message)), { timeout: 5000 })))()';
  assert.deepEqual((await sbJson(env, ['-p', 'a', 'eval', posExpr, '--json'])).result, [35.68, 139.69]);
  const sync = await sbJson(env, ['-p', 'a', 'geo', 'sync', '--json']);
  assert.equal(sync.applied, true);
  assert.equal(sync.restartRequired, false);
  assert.deepEqual(sync.consistency.stale, []);
  assert.equal((await sb(env, ['-p', 'b', 'geo', 'sync'])).code, 1, 'geo sync on mode "off" must fail explicitly');

  // --- mutating commands from concurrent agents are serialized per daemon ---
  const spanExpr = '(async () => { const s = Date.now(); await new Promise((r) => setTimeout(r, 300)); document.body.dataset.spans = (document.body.dataset.spans || "") + s + "-" + Date.now() + ";"; return 1; })()';
  await Promise.all([1, 2, 3].map(() => sbJson(env, ['-p', 'c', 'eval', spanExpr, '--json'])));
  const spans = (await sbJson(env, ['-p', 'c', 'eval', 'document.body.dataset.spans', '--json'])).result
    .split(';').filter(Boolean).map((s) => s.split('-').map(Number)).sort((x, y) => x[0] - y[0]);
  assert.equal(spans.length, 3);
  for (let i = 1; i < spans.length; i++) {
    assert.ok(spans[i][0] >= spans[i - 1][1], `mutations overlapped: ${JSON.stringify(spans)}`);
  }

  // --- stop --all: nothing keeps running ---
  const pids = [
    ...started.results.flatMap((r) => [r.data.pid, r.data.browser.pid]),
    displays[0].pid,
    ps.coordinator.pid,
  ];
  const stopAll = await sbJson(env, ['stop', '--all', '--json']);
  assert.deepEqual(stopAll.stopped, ['a', 'b', 'c']);
  assert.equal(stopAll.coordinatorStopped, true);
  assert.deepEqual(pids.filter((pid) => inspectProcess(pid).alive), [], '0-RAM invariant after stop --all');
  const guards = execFileSync('ps', ['-ax', '-o', 'command='], { encoding: 'utf8' }).split('\n')
    .filter((line) => line.includes('engine-guard') && started.results.some((r) => line.includes(`--daemon-pid ${r.data.pid}`)));
  assert.deepEqual(guards, []);
  assert.deepEqual((await sbJson(env, ['ps', '--json'])).profiles, []);
});

test('memory governor hibernates LRU inactive profiles to 0 RAM and protects busy / uncheckpointable ones', { timeout: 120000 }, async (t) => {
  // A 64 MB budget puts any running Chrome above the hard threshold on every 400 ms sample;
  // profiles become eligible after 6 s without activity.
  const { home, env } = makeEnv(t, {
    SB_MAX_TOTAL_RAM_MB: '64',
    SB_GOVERNOR_INTERVAL_MS: '400',
    SB_GOVERNOR_MIN_IDLE_MS: '6000',
  });
  const pages = await startPages();
  t.after(() => pages.close());

  const before = {};
  const startProfile = async (name, urls) => {
    await sbJson(env, ['profile', 'create', name, '--geo', 'off', '--json']);
    before[name] = await sbJson(env, ['-p', name, 'start', '--idle-ms', '600000', '--json']);
    await sbJson(env, ['-p', name, 'open', `${pages.url}${urls[0]}`, '--json']);
    for (const extra of urls.slice(1)) await sbJson(env, ['-p', name, 'new-tab', `${pages.url}${extra}`, '--json']);
  };
  await startProfile('dirty', ['/secret']);
  await startProfile('lru', ['/lru-one', '/lru-two']);
  await startProfile('busy', ['/busy']);

  const coordinatorPid = (await sbJson(env, ['ps', '--json'])).coordinator.pid;
  const vdisplayPid = before.lru.browser.vdisplay.pid;
  const alive = (name) => inspectProcess(before[name].pid).alive || inspectProcess(before[name].browser.pid).alive;
  const waitUntil = async (fn, ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await fn()) return true;
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  };

  // "busy" holds an active request for 12 s; "lru" goes idle and must be checkpointed + hibernated.
  const busyWork = sb(env, ['-p', 'busy', 'wait', '12000', '--json']);
  assert.equal(await waitUntil(() => !alive('lru'), 11000), true, 'idle LRU profile must be hibernated under memory pressure');
  const sessionFile = path.join(home, 'profiles', 'lru', 'session-tabs.json');
  assert.ok(fs.existsSync(sessionFile), 'hibernation must checkpoint session-tabs.json first');
  assert.equal(fs.statSync(sessionFile).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).tabs.length, 2);
  assert.equal(alive('busy'), true, 'a profile with an active request is protected');
  assert.equal(alive('dirty'), true, 'a profile with uncheckpointable state is protected');
  assert.equal(inspectProcess(vdisplayPid).alive, true, 'shared display stays for the remaining profiles');

  // Once "busy" finishes and goes idle it is hibernated too; "dirty" (visible password field) never is.
  assert.equal((await busyWork).code, 0);
  assert.equal(await waitUntil(() => !alive('busy'), 15000), true, 'profile must be hibernated once it becomes idle');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(alive('dirty'), true);
  const ps = await sbJson(env, ['ps', '--json']);
  assert.deepEqual(ps.profiles.map((p) => p.profile), ['dirty']);
  assert.equal(ps.coordinator.governor.level, 'hard');
  assert.ok(ps.coordinator.budget.totalBytes > ps.coordinator.budget.hardBytes);

  // Releasing the last protected profile reaches the 0-RAM idle state without any explicit stop --all.
  await sbJson(env, ['-p', 'dirty', 'stop', '--json']);
  assert.equal(
    await waitUntil(() => !inspectProcess(coordinatorPid).alive && !inspectProcess(vdisplayPid).alive, 5000),
    true,
    '0 coordinator and 0 vdisplay once every profile sleeps',
  );

  // Waking the hibernated profile restores its checkpointed tabs.
  const woken = await sbJson(env, ['-p', 'lru', 'tabs', '--json']);
  assert.equal(woken.total, 2);
  assert.deepEqual(woken.tabs.map((tab) => new URL(tab.url).pathname).sort(), ['/lru-one', '/lru-two']);
});

test('virtual takeover keeps Chrome offscreen and blocks automation until release', {timeout: 90000}, async t => {
  const {env} = makeEnv(t);
  await sbJson(env, ['profile','create','pilot','--geo','off','--window-size','1600x1000','--json']);
  const cli = (...args) => sbJson(env,['-p','pilot',...args,'--json']);
  const server = http.createServer((req,res) => {
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end('<body style="height:4000px;margin:0"><input style="width:240px;height:90px">');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  await cli('open', 'http://127.0.0.1:' + server.address().port + '/');
  const snap = await cli('status');
  const rpc = (cmd,params={}) => new Promise((resolve,reject) => {
    const conn = net.connect(snap.socket, () => conn.write(JSON.stringify({cmd,params})+'\n'));
    conn.on('error', reject);
    let buf = '';
    conn.on('data', data => {
      buf += data;
      if (!buf.includes('\n')) return;
      conn.end();
      const r = JSON.parse(buf);
      if (r.ok) resolve(r.data);
      else reject(new Error(r.error));
    });
  });
  const {token} = await rpc('takeover');
  const live = await rpc('status');
  assert.equal(live.takeoverActive,true);
  assert.equal(live.windowVisible,false);
  assert.equal(live.browser.vdisplay.displayId,snap.browser.vdisplay.displayId);
  await assert.rejects(rpc('eval',{expr:'1',force:true}),/takeover/i);
  await assert.rejects(rpc('open-external',{url:'https://example.com'}),/takeover/i);
  await assert.rejects(rpc('show'), /Show on Desktop/);
  await assert.rejects(rpc('preview-input',{token,kind:'text',text:'stale'}), /Unknown command/);
  await rpc('hide');
  assert.equal((await rpc('status')).takeoverActive, false);
  assert.equal((await rpc('eval', {expr:'1+1'})).result, 2);
  assert.deepEqual((await rpc('eval',{expr:'[document.querySelector("input").value,scrollY>0]'})).result,['',false]);
  const second = await rpc('takeover');
  assert.notEqual(second.token, token);
  await assert.rejects(rpc('show', {token}), /Show on Desktop/);
  const desktop = await rpc('show', {token:second.token});
  assert.equal(desktop.browserPid, snap.browser.pid);
  assert.equal((await rpc('status')).windowVisible, true);
  await rpc('hide');
  assert.equal((await rpc('status')).windowVisible, false);
  const direct = await rpc('show');
  assert.equal(direct.browserPid, snap.browser.pid);
  assert.equal(direct.takeoverActive, true);
  await rpc('hide');
  assert.equal((await rpc('status')).takeoverActive, false);
});
