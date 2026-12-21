import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';

import { PKG_ROOT } from '../src/runtime.mjs';
import { inspectProcess } from '../src/engine-guard.mjs';
import { captureTabSnapshot } from '../src/tabs.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.join(PKG_ROOT, 'bin', 'cli.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function runSb(args, env, timeoutMs = 45000) {
  const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
    cwd: PKG_ROOT,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  return stdout.trim();
}

function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname.startsWith('/page/')) {
      const id = url.pathname.slice('/page/'.length);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <head><title>Page ${id}</title></head>
  <body style="margin:0;height:3200px;">
    <h1>Fixture Page ${id}</h1>
    <input id="note" name="note" type="text" placeholder="Draft note" />
    <div id="payload"></div>
    <script>
      document.getElementById('payload').textContent = 'Item-${id}-' + 'x'.repeat(512);
    </script>
  </body>
</html>`);
      return;
    }

    if (url.pathname === '/dirty-pw') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
  <head><title>Account Form</title></head>
  <body style="height:1800px;">
    <h1>Credential Form</h1>
    <form>
      <input id="publicNote" name="publicNote" type="text" value="safe-note-123" />
      <input id="secretPw" name="password" type="password" value="UltraSecretPw!99" />
      <input id="otpBox" autocomplete="one-time-code" value="654321" />
      <input id="cardBox" autocomplete="cc-number" value="4111222233334444" />
    </form>
  </body>
</html>`);
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        baseUrl: `http://localhost:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function measureProfileTreeMemory(profileHome, daemonPid) {
  const rows = execFileSync('ps', ['-ax', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  const pids = new Set([daemonPid]);
  const renderers = [];
  const pageRenderers = [];
  for (let pass = 0; pass < 3; pass++) {
    for (const line of rows) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const cmd = m[3];
      if (pids.has(ppid) || cmd.includes(profileHome)) {
        pids.add(pid);
      }
    }
  }
  for (const line of rows) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const cmd = m[3];
    if (pids.has(pid) && cmd.includes('--type=renderer')) {
      renderers.push(pid);
      if (!cmd.includes('--extension-process') && !cmd.includes('--top-chrome-webui')) {
        pageRenderers.push(pid);
      }
    }
  }

  const pidCsv = [...pids].join(',');
  const topOut = execFileSync('top', ['-l', '1', '-stats', 'pid,command,mem', '-o', 'pid'], { encoding: 'utf8' });
  const parseMemToMb = (token) => {
    const match = token.match(/^(\d+(?:\.\d+)?)([KMG])/i);
    if (!match) return 0;
    const val = Number(match[1]);
    const unit = match[2].toUpperCase();
    if (unit === 'K') return val / 1024;
    if (unit === 'M') return val;
    if (unit === 'G') return val * 1024;
    return 0;
  };
  let totalMb = 0;
  const breakdown = [];
  for (const line of topOut.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.+?)\s+(\d+(?:\.\d+)?[KMG])[+-]?\s*$/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!pids.has(pid)) continue;
    const mb = parseMemToMb(m[3]);
    totalMb += mb;
    breakdown.push({ pid, cmd: m[2], mem: m[3], mb: Number(mb.toFixed(1)) });
  }
  return {
    totalMb: Number(totalMb.toFixed(1)),
    rendererCount: renderers.length,
    pageRendererCount: pageRenderers.length,
    pidsCount: pids.size,
    breakdown,
  };
}

test('2-tier low-RAM tabs cap 10 pages, restore scroll/session/drafts, protect dirty/pinned tabs, and sleep/restore', { timeout: 120000 }, async (t) => {
  const srv = await startFixtureServer();
  const tmpHome = makeTempDir('sb-ram-home-');
  const tmpSock = fs.mkdtempSync('/tmp/sb-ram-sock-');
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    SB_HOME: tmpHome,
    SB_SOCKET_DIR: tmpSock,
    SB_VDISPLAY_SIZE: process.env.SB_VDISPLAY_SIZE || "",
  };

  t.after(async () => {
    await runSb(['stop', '--all', '--json'], env).catch(() => {});
    await srv.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpSock, { recursive: true, force: true });
  });

  await runSb(['profile', 'update', 'default', '--geo', 'off', '--json'], env); // no GeoIP lookups in this suite

  // 1. Verify standby watch boots daemon with --max-old-space-size=96 and 0 Chrome/tab load
  const watchChild = spawn(process.execPath, [CLI_PATH, 'watch'], {
    cwd: PKG_ROOT,
    env,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  let standbyStatus = null;
  for (let i = 0; i < 40; i++) {
    try {
      const raw = await runSb(['status', '--json'], env, 3000);
      const parsed = JSON.parse(raw);
      if (parsed.running) {
        standbyStatus = parsed;
        break;
      }
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(standbyStatus && standbyStatus.running, 'Standby daemon failed to start');
  assert.equal(standbyStatus.browserRunning, false);
  assert.equal(standbyStatus.tabsCount, 0);
  const daemonCmd = execFileSync('ps', ['-p', String(standbyStatus.pid), '-o', 'command='], { encoding: 'utf8' });
  assert.match(daemonCmd, /--max-old-space-size=96/);
  const standbyMem = measureProfileTreeMemory(tmpHome, standbyStatus.pid);
  console.log(`[low-ram standby measurement] daemonMb=${standbyMem.totalMb}MB procs=${standbyMem.pidsCount}`);
  watchChild.kill('SIGINT');
  await new Promise((r) => watchChild.once('exit', r));

  // 2. Open 10 pages with maxActiveTabs=2 -> active stays 2, suspended = 8
  await runSb(['open', `${srv.baseUrl}/page/0`, '--json'], env);
  await runSb(['fill', '#note', 'my-form-draft', '--json'], env);
  await runSb(['eval', "sessionStorage.setItem('sbDraft', 'persisted-42'); window.scrollTo(0, 420);", '--json'], env);

  for (let i = 1; i < 10; i++) {
    await runSb(['new-tab', `${srv.baseUrl}/page/${i}`, '--json'], env);
  }

  const tabs10 = JSON.parse(await runSb(['tabs', '--json'], env));
  assert.equal(tabs10.total, 10);
  assert.equal(tabs10.active, 2);
  assert.equal(tabs10.suspended, 8);
  assert.equal(tabs10.tabs[0].state, 'suspended');
  assert.equal(tabs10.tabs[8].state, 'active');
  assert.equal(tabs10.tabs[9].state, 'active');

  const status10 = JSON.parse(await runSb(['status', '--json'], env));
  assert.equal(status10.tabsCount, 10);
  assert.equal(status10.activeTabsCount, 2);
  assert.equal(status10.suspendedTabsCount, 8);

  const mem10 = measureProfileTreeMemory(tmpHome, status10.pid);
  assert.ok(
    mem10.pageRendererCount <= 4,
    `Expected bounded page renderers (<= 4) for 10 logical tabs, saw ${mem10.pageRendererCount} (totalRenderers=${mem10.rendererCount})`,
  );
  console.log(
    `[low-ram 10-tabs measurement] total=${mem10.totalMb}MB pageRenderers=${mem10.pageRendererCount} totalRenderers=${mem10.rendererCount} procs=${mem10.pidsCount}`,
  );

  // 3. Switch back to suspended tab 0 and verify enhanced snapshot restore (sessionStorage + scrollY + form draft)
  const sw0 = JSON.parse(await runSb(['switch', '0', '--json'], env));
  assert.equal(sw0.restored, true);
  const restoredState = JSON.parse(
    await runSb(
      ['eval', 'JSON.stringify({ draft: sessionStorage.getItem("sbDraft"), y: window.scrollY, note: document.getElementById("note").value })', '--json'],
      env,
    ),
  ).result;
  const parsedRestored = JSON.parse(restoredState);
  assert.equal(parsedRestored.draft, 'persisted-42');
  assert.ok(parsedRestored.y >= 350, `Expected restored scrollY >= 350, got ${parsedRestored.y}`);
  assert.equal(parsedRestored.note, 'my-form-draft');

  // 4. Verify pin/unpin/trim + dirty password protection & zero password persistence
  await runSb(['pin', '0', '--json'], env);
  const trimWithPin = JSON.parse(await runSb(['trim', '--keep', '1', '--json'], env));
  const afterTrimPin = JSON.parse(await runSb(['tabs', '--json'], env));
  assert.equal(afterTrimPin.tabs[0].pinned, true);
  assert.equal(afterTrimPin.tabs[0].state, 'active');
  assert.ok(afterTrimPin.active >= 1, `Trim result invalid: ${JSON.stringify(trimWithPin)}`);

  // Open a dirty page containing password + one-time-code + cc-number + non-secret note
  await runSb(['new-tab', `${srv.baseUrl}/dirty-pw`, '--json'], env);
  const tabsBeforeDirty = JSON.parse(await runSb(['tabs', '--json'], env));
  const dirtyIdx = tabsBeforeDirty.tabs.length - 1;
  // Open 2 more clean tabs so dirty tab becomes older than maxActiveTabs=2; dirty guard must preserve it active!
  await runSb(['new-tab', `${srv.baseUrl}/page/extra1`, '--json'], env);
  await runSb(['new-tab', `${srv.baseUrl}/page/extra2`, '--json'], env);
  const tabsAfterDirty = JSON.parse(await runSb(['tabs', '--json'], env));
  assert.equal(
    tabsAfterDirty.tabs[dirtyIdx].state,
    'active',
    'Expected /dirty-pw with visible password field NOT to be auto-suspended',
  );

  // Verify unpin allows trim on pinned tab 0 while keeping active >= 1
  await runSb(['unpin', '0', '--json'], env);
  await runSb(['trim', '--keep', '1', '--json'], env);
  const afterUnpinTrim = JSON.parse(await runSb(['tabs', '--json'], env));
  assert.equal(afterUnpinTrim.tabs[0].state, 'suspended');
  assert.ok(afterUnpinTrim.active >= 1);

  await runSb(['stop', '--all', '--json'], env);

  // 5. Idle sleep session save (0600, excluding passwords) & wake restore on isolated profile
  await runSb(['profile', 'create', 'idlecheck', '--geo', 'off', '--json'], env);
  await runSb(['-p', 'idlecheck', 'start', '--idle-ms', '2500', '--json'], env);
  await runSb(['-p', 'idlecheck', 'open', `${srv.baseUrl}/page/0`, '--json'], env);
  await runSb(['-p', 'idlecheck', 'new-tab', `${srv.baseUrl}/page/1`, '--json'], env);
  await runSb(['-p', 'idlecheck', 'new-tab', `${srv.baseUrl}/page/2`, '--json'], env);
  await runSb(['-p', 'idlecheck', 'new-tab', `${srv.baseUrl}/dirty-pw`, '--json'], env);

  const stBeforeIdle = JSON.parse(await runSb(['-p', 'idlecheck', 'status', '--json'], env));
  const idleDaemonPid = stBeforeIdle.pid;
  const idleChromePid = stBeforeIdle.browser.pid;
  const idleVdisplayPid = stBeforeIdle.browser.vdisplay.pid;
  const psBeforeIdle = JSON.parse(await runSb(['ps', '--json'], env));
  assert.equal(psBeforeIdle.coordinator.running, true);
  const idleCoordinatorPid = psBeforeIdle.coordinator.pid;

  // Wait up to 25s (parallel suite headroom) for 2.5s idle timeout to save session-tabs.json and exit to 0 RAM
  const sessionFile = path.join(tmpHome, 'profiles', 'idlecheck', 'session-tabs.json');
  const idleDeadline = Date.now() + 25000;
  let slept = false;
  while (Date.now() < idleDeadline) {
    if (!inspectProcess(idleDaemonPid).alive && !inspectProcess(idleChromePid).alive) {
      slept = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(
    slept,
    true,
    `Expected idlecheck daemon + Chrome to auto-sleep within 25s (daemonAlive=${inspectProcess(idleDaemonPid).alive}, chromeAlive=${inspectProcess(idleChromePid).alive}, sessionExists=${fs.existsSync(sessionFile)}, idleTimeoutMs=${stBeforeIdle.idleTimeoutMs})`,
  );
  assert.ok(fs.existsSync(sessionFile), 'Expected session-tabs.json to be written on idle sleep');

  // 0-RAM idle invariant: once the only profile sleeps, the coordinator, its virtual display
  // helper and the engine-guard watchdog are gone too.
  const zeroDeadline = Date.now() + 5000;
  const leftovers = () => {
    const guardLines = execFileSync('ps', ['-ax', '-o', 'command='], { encoding: 'utf8' })
      .split('\n')
      .filter((line) => line.includes('engine-guard') && line.includes(`--daemon-pid ${idleDaemonPid}`));
    return {
      coordinator: inspectProcess(idleCoordinatorPid).alive,
      vdisplay: inspectProcess(idleVdisplayPid).alive,
      engineGuard: guardLines.length,
    };
  };
  let left = leftovers();
  while (Date.now() < zeroDeadline && (left.coordinator || left.vdisplay || left.engineGuard)) {
    await new Promise((r) => setTimeout(r, 150));
    left = leftovers();
  }
  assert.deepEqual(left, { coordinator: false, vdisplay: false, engineGuard: 0 });
  assert.equal(JSON.parse(await runSb(['ps', '--json'], env)).coordinator.running, false);
  assert.equal(fs.statSync(sessionFile).mode & 0o777, 0o600);
  const rawSession = fs.readFileSync(sessionFile, 'utf8');
  for (const secret of ['UltraSecretPw!99', '654321', '4111222233334444']) {
    assert.equal(rawSession.includes(secret), false, `Session file leaked secret field "${secret}"!`);
  }
  assert.equal(rawSession.includes('safe-note-123'), true);

  // Wake profile via `tabs` and confirm all 4 tabs restored (1 active + 3 suspended) without spurious extra renderers
  const wokenTabs = JSON.parse(await runSb(['-p', 'idlecheck', 'tabs', '--json'], env));
  assert.equal(wokenTabs.total, 4);
  assert.equal(wokenTabs.active, 1);
  assert.equal(wokenTabs.suspended, 3);
  assert.equal(fs.existsSync(sessionFile), false, 'Expected consumed session-tabs.json to be removed after restore');

  await runSb(['stop', '--all', '--json'], env);
  assert.equal(typeof captureTabSnapshot, 'function');
});
