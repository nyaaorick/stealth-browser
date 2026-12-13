#!/usr/bin/env node
// bin/cli.mjs — Ultra-light zero-dependency CLI client for stealth-browser.
// Talks to the lazy auto-sleep daemon over Unix Domain Socket (./runtime/daemon.sock).

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifySignature, describeSignature, findAppBundle } from '../src/codesign.mjs';
import { ensureExternalAssets, inspectExternalAssets, installGitHooks } from '../src/cft-assets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const RUNTIME_DIR = path.join(PKG_ROOT, 'runtime');
const CFT_DIR = path.join(RUNTIME_DIR, 'cft');
const CFT_MANIFEST = path.join(CFT_DIR, 'manifest.json');
const VDISPLAY_BIN = path.join(RUNTIME_DIR, 'bin', 'vdisplay');
const DAEMON_ENTRY = path.join(PKG_ROOT, 'src', 'daemon.mjs');
const DAEMON_SOCK = process.env.SB_SOCKET ? path.resolve(process.env.SB_SOCKET) : path.join(RUNTIME_DIR, 'daemon.sock');
const DAEMON_PID = process.env.SB_PID_FILE ? path.resolve(process.env.SB_PID_FILE) : path.join(RUNTIME_DIR, 'daemon.pid');
const DAEMON_LOG = path.join(RUNTIME_DIR, 'daemon.log');

function isExec(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function printHelp() {
  console.log(`stealth-browser (sb) — isolated bundled CfT CLI with virtual-display & auto-sleep daemon

Usage:
  sb <command> [args] [--json]

Lifecycle & Diagnostics:
  doctor [--no-fetch]           Sync release CfT framework (unless --no-fetch) & verify CfT, codesign, vdisplay, daemon
  doctor --fingerprint [--headless] [--local]
                                Run in-browser fingerprint & bot-detection regression (vdisplay mode by default;
                                --local skips remote detector sites)
  status                        Show daemon / browser / virtual-display status (never auto-starts)
  start [--headless|--visible] [--idle-ms <ms>]   Start daemon + browser explicitly
  stop                          Close browser (CDP Browser.close), destroy virtual display, exit daemon (0 RAM)

Tabs:
  tabs                          List open tabs
  new-tab [url] [--foreground]  Open tab (background via CDP Target.createTarget by default)
  switch <index>                Switch active tab
  close-tab [index]             Close tab (defaults to active tab)

Navigation & Inspection (patchright-core):
  open|goto <url>               Navigate active tab
  back | forward | reload       History / reload
  url | title                   Print active tab URL or title
  text [selector]               Extract visible text (default: body)
  html [selector]               Extract HTML
  snapshot [--max-chars N]      Agent-friendly page snapshot (headings, interactive elements, text)
  screenshot [file] [--full]    Save PNG screenshot
  cookies                       Dump context cookies

Interaction:
  click <selector>              Click element
  fill <selector> <value>       Fill input / textarea
  type <selector> <text>        Type sequentially
  press <key> [selector]        Press keyboard key
  wait <selector|ms>            Wait for selector visible or N milliseconds
  eval <js>                     Evaluate JS expression in active tab
`);
}

function sendRpc(socketPath, cmd, params = {}, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    conn.setEncoding('utf8');
    let buf = '';
    let done = false;

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      conn.destroy();
      reject(new Error(`Daemon RPC "${cmd}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    conn.once('connect', () => {
      conn.write(`${JSON.stringify({ id: 1, cmd, params })}\n`);
    });

    conn.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      done = true;
      clearTimeout(timer);
      conn.end();
      try {
        const res = JSON.parse(line);
        if (!res.ok) reject(new Error(res.error || `Command "${cmd}" failed`));
        else resolve(res.data);
      } catch (err) {
        reject(new Error(`Invalid daemon response: ${err.message}`));
      }
    });

    conn.once('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function isDaemonAlive(socketPath) {
  if (!fs.existsSync(socketPath)) return false;
  try {
    await sendRpc(socketPath, 'ping', {}, 1500);
    return true;
  } catch {
    return false;
  }
}

async function ensureDaemonRunning(socketPath, daemonFlags = []) {
  if (await isDaemonAlive(socketPath)) return;

  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const logFd = fs.openSync(DAEMON_LOG, 'a');
  const args = [DAEMON_ENTRY, '--socket', socketPath, '--pid', DAEMON_PID, ...daemonFlags];
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: process.env,
  });
  child.unref();
  fs.closeSync(logFd);

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await isDaemonAlive(socketPath)) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  let tail = '';
  try {
    tail = fs.readFileSync(DAEMON_LOG, 'utf8').trim().slice(-400);
  } catch { /* ignore */ }
  throw new Error(`Daemon failed to start on ${socketPath}${tail ? `\n${tail}` : ''}`);
}

async function runDoctor(jsonMode, { noFetch = false } = {}) {
  const report = {
    ok: true,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    pkgRoot: PKG_ROOT,
    cft: { ok: false, path: null, version: null, revision: null },
    releaseAssets: { ok: true, items: [], error: null },
    vdisplay: {
      ok: process.platform !== 'darwin',
      required: process.platform === 'darwin',
      path: VDISPLAY_BIN,
      sizeBytes: null,
      probe: null,
    },
    playwrightCore: { ok: false, version: null },
    daemon: { running: false, socket: DAEMON_SOCK, pid: null },
    codesign: { required: process.platform === 'darwin', ok: process.platform !== 'darwin', output: null, sealedResources: null, teamIdentifier: null },
  };

  // 0. Ensure local git hooks (.githooks) are wired and release-hosted CfT assets are present.
  installGitHooks({ quiet: true });
  try {
    if (noFetch) {
      const inspected = await inspectExternalAssets({ verifyHash: true });
      report.releaseAssets = { ok: inspected.ok, items: inspected.assets, error: null };
      if (!inspected.ok) report.ok = false;
    } else {
      const synced = await ensureExternalAssets({ verifyHash: true, quiet: jsonMode });
      report.releaseAssets = { ok: synced.ok, skipped: Boolean(synced.skipped), items: synced.assets, error: null };
    }
  } catch (err) {
    report.releaseAssets = { ok: false, items: [], error: err?.message || String(err) };
    report.ok = false;
  }

  // 1. Check ./runtime/cft/
  try {
    if (fs.existsSync(CFT_MANIFEST)) {
      const m = JSON.parse(fs.readFileSync(CFT_MANIFEST, 'utf8'));
      const abs = path.isAbsolute(m.binary) ? m.binary : path.resolve(PKG_ROOT, m.binary);
      if (isExec(abs)) {
        report.cft = { ok: true, path: abs, version: m.version || null, revision: m.revision || null };
      }
    }
  } catch { /* handled below */ }
  if (!report.cft.ok) report.ok = false;

  // 1b. Signature integrity (macOS): upstream CfT is linker-signed and fails --strict.
  //     Must stay properly sealed, otherwise a CfT upgrade silently regressed the bundle.
  if (process.platform === 'darwin' && report.cft.ok && report.releaseAssets.ok) {
    const appBundle = findAppBundle(report.cft.path);
    if (appBundle) {
      const v = verifySignature(appBundle);
      const sig = describeSignature(appBundle);
      report.codesign = {
        required: true,
        ok: v.ok,
        output: v.ok ? null : v.output.split('\n')[0],
        sealedResources: sig.sealedResources,
        teamIdentifier: sig.teamIdentifier,
        appBundle,
      };
      if (!v.ok) report.ok = false;
    } else {
      report.codesign = { required: true, ok: false, output: 'not inside a .app bundle' };
      report.ok = false;
    }
  } else if (process.platform === 'darwin' && !report.releaseAssets.ok) {
    report.codesign = { required: true, ok: false, output: 'skipped (release asset missing or invalid)' };
    report.ok = false;
  }

  // 2. Check ./runtime/bin/vdisplay (macOS)
  if (process.platform === 'darwin') {
    if (isExec(VDISPLAY_BIN)) {
      const st = fs.statSync(VDISPLAY_BIN);
      try {
        const out = execFileSync(VDISPLAY_BIN, ['--probe'], { encoding: 'utf8', timeout: 3000 }).trim();
        const probe = JSON.parse(out);
        report.vdisplay = { ok: Boolean(probe.ok), required: true, path: VDISPLAY_BIN, sizeBytes: st.size, probe };
      } catch (err) {
        report.vdisplay = { ok: false, required: true, path: VDISPLAY_BIN, sizeBytes: st.size, error: err.message };
        report.ok = false;
      }
    } else {
      report.vdisplay = { ok: false, required: true, path: VDISPLAY_BIN, sizeBytes: null, error: 'missing binary' };
      report.ok = false;
    }
  }

  // 3. Check patchright-core (Playwright-compatible driver with Runtime.enable patched out)
  const pwPkg = path.join(PKG_ROOT, 'node_modules', 'patchright-core', 'package.json');
  if (fs.existsSync(pwPkg)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pwPkg, 'utf8'));
      report.playwrightCore = { ok: true, version: parsed.version };
    } catch { /* ignore */ }
  }
  if (!report.playwrightCore.ok) report.ok = false;

  // 4. Check daemon without auto-starting
  if (await isDaemonAlive(DAEMON_SOCK)) {
    try {
      const st = await sendRpc(DAEMON_SOCK, 'status', {}, 2000);
      report.daemon = {
        running: true,
        socket: DAEMON_SOCK,
        pid: st.pid,
        browserRunning: st.browserRunning,
        mode: st.browser?.mode || null,
        tabsCount: st.tabsCount,
      };
    } catch { /* ignore */ }
  }

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const icon = (v) => (v ? '✅' : '❌');
    console.log(`stealth-browser doctor (${report.platform}, Node ${report.node})\n`);
    console.log(`${icon(report.cft.ok)} Bundled CfT     : ${report.cft.ok ? `${report.cft.version} (rev ${report.cft.revision}) -> ${report.cft.path}` : `MISSING / not executable (see ${CFT_MANIFEST})`}`);
    if (report.releaseAssets.items.length > 0 || !report.releaseAssets.ok) {
      if (report.releaseAssets.ok) {
        const summary = report.releaseAssets.items
          .map((a) => `${path.basename(a.path)} (${((a.size ?? a.actualSize ?? 0) / (1024 * 1024)).toFixed(1)} MiB, ${a.status || 'verified'})`)
          .join(', ');
        console.log(`✅ Release asset   : ${summary}`);
      } else {
        const reason = report.releaseAssets.error
          || report.releaseAssets.items.filter((a) => !a.ok).map((a) => `${path.basename(a.path)}: ${a.reason}`).join(', ');
        console.log(`❌ Release asset   : ${reason}  → fix: npm run fetch-cft`);
      }
    }
    if (report.codesign.required) {
      if (report.codesign.ok) {
        console.log(`✅ codesign --strict: ${report.codesign.sealedResources}`);
      } else {
        console.log(`❌ codesign --strict: ${report.codesign.output}  → fix: npm run resign`);
      }
    }
    if (report.vdisplay.required) {
      const kb = report.vdisplay.sizeBytes ? `${Math.round(report.vdisplay.sizeBytes / 1024)}KB` : '-';
      console.log(`${icon(report.vdisplay.ok)} macOS vdisplay  : ${report.vdisplay.ok ? `${report.vdisplay.path} (${kb})` : report.vdisplay.error}`);
    } else {
      console.log(`➖ macOS vdisplay  : skipped on ${process.platform}`);
    }
    console.log(`${icon(report.playwrightCore.ok)} patchright-core : ${report.playwrightCore.ok ? `v${report.playwrightCore.version} (Runtime.enable patched)` : 'MISSING (run: npm install)'}`);
    console.log(`ℹ️  Daemon          : ${report.daemon.running ? `running (pid=${report.daemon.pid}, browser=${report.daemon.browserRunning ? report.daemon.mode : 'sleeping'}, tabs=${report.daemon.tabsCount})` : 'stopped (0 RAM)'}`);
  }
  process.exit(report.ok ? 0 : 1);
}

function parseFlags(rawArgs) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === '--json') flags.json = true;
    else if (a === '--headless') flags.headless = true;
    else if (a === '--visible') flags.visible = true;
    else if (a === '--full' || a === '--full-page') flags.fullPage = true;
    else if (a === '--fingerprint') flags.fingerprint = true;
    else if (a === '--local') flags.local = true;
    else if (a === '--no-fetch') flags.noFetch = true;
    else if (a === '--foreground') flags.foreground = true;
    else if (a === '--idle-ms' && rawArgs[i + 1]) flags.idleMs = Number(rawArgs[++i]);
    else if (a === '--timeout' && rawArgs[i + 1]) flags.timeout = Number(rawArgs[++i]);
    else if (a === '--max-chars' && rawArgs[i + 1]) flags.maxChars = Number(rawArgs[++i]);
    else if (a === '--wait-until' && rawArgs[i + 1]) flags.waitUntil = rawArgs[++i];
    else if (a === '-h' || a === '--help') flags.help = true;
    else positional.push(a);
  }
  return { positional, flags };
}

function printResult(cmd, data, jsonMode) {
  if (jsonMode) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  if (cmd === 'url') { console.log(data.url); return; }
  if (cmd === 'title') { console.log(data.title); return; }
  if (cmd === 'text') { console.log(data.text); return; }
  if (cmd === 'html') { console.log(data.html); return; }
  if (cmd === 'eval') {
    console.log(typeof data.result === 'string' ? data.result : JSON.stringify(data.result, null, 2));
    return;
  }
  if (cmd === 'tabs') {
    for (const t of data.tabs) {
      console.log(`${t.active ? '*' : ' '} [${t.index}] ${t.title || '(untitled)'} — ${t.url}`);
    }
    return;
  }
  console.log(JSON.stringify(data, null, 2));
}

async function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const [cmd, ...rest] = positional;

  if (!cmd || flags.help || cmd === 'help') {
    printHelp();
    process.exit(0);
  }

  if (cmd === 'doctor') {
    if (flags.fingerprint) {
      const { runFingerprint } = await import('../src/fingerprint.mjs');
      const { passed, failed, skipped } = await runFingerprint({
        headless: Boolean(flags.headless),
        remote: !flags.local,
        json: Boolean(flags.json),
      });
      if (!flags.json) {
        console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed, ${skipped} skipped${skipped ? '  (⏭️  = site unreachable, not counted)' : ''}`);
      }
      process.exit(failed ? 1 : 0);
    }
    await runDoctor(Boolean(flags.json), { noFetch: Boolean(flags.noFetch) });
    return;
  }

  if (cmd === 'status') {
    if (!(await isDaemonAlive(DAEMON_SOCK))) {
      const stopped = { running: false, browserRunning: false, ramBytes: 0, socket: DAEMON_SOCK };
      console.log(JSON.stringify(stopped, null, 2));
      return;
    }
    const data = await sendRpc(DAEMON_SOCK, 'status');
    printResult(cmd, data, Boolean(flags.json));
    return;
  }

  if (cmd === 'stop') {
    if (!(await isDaemonAlive(DAEMON_SOCK))) {
      const res = { stopped: true, alreadyStopped: true };
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const data = await sendRpc(DAEMON_SOCK, 'stop', {}, 15000);
    // Wait briefly for socket unlink so daemon is fully down before returning.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && fs.existsSync(DAEMON_SOCK)) {
      await new Promise((r) => setTimeout(r, 80));
    }
    printResult(cmd, data, Boolean(flags.json));
    return;
  }

  // Lazy-start daemon for any browser command.
  const daemonFlags = [];
  if (flags.headless) daemonFlags.push('--headless');
  if (flags.visible) daemonFlags.push('--visible');
  if (flags.idleMs) daemonFlags.push('--idle-ms', String(flags.idleMs));
  await ensureDaemonRunning(DAEMON_SOCK, daemonFlags);

  let params = { timeout: flags.timeout };
  switch (cmd) {
    case 'start':
      params = { headless: flags.headless, visible: flags.visible, idleMs: flags.idleMs };
      break;
    case 'open':
    case 'goto':
      params = { url: rest[0], waitUntil: flags.waitUntil, timeout: flags.timeout };
      break;
    case 'new-tab':
      params = { url: rest[0] || 'about:blank', background: !flags.foreground, waitUntil: flags.waitUntil };
      break;
    case 'switch':
      params = { index: rest[0] };
      break;
    case 'close-tab':
      params = { index: rest[0] };
      break;
    case 'tabs':
    case 'back':
    case 'forward':
    case 'reload':
    case 'url':
    case 'title':
      break;
    case 'text':
    case 'html':
      params = { selector: rest[0], timeout: flags.timeout };
      break;
    case 'snapshot':
      params = { maxChars: flags.maxChars };
      break;
    case 'click':
      params = { selector: rest[0], timeout: flags.timeout };
      break;
    case 'fill':
      params = { selector: rest[0], value: rest.slice(1).join(' '), timeout: flags.timeout };
      break;
    case 'type':
      params = { selector: rest[0], text: rest.slice(1).join(' '), timeout: flags.timeout };
      break;
    case 'press':
      params = { key: rest[0], selector: rest[1], timeout: flags.timeout };
      break;
    case 'wait':
      if (/^\d+$/.test(rest[0] || '')) params = { ms: Number(rest[0]) };
      else params = { selector: rest[0], timeout: flags.timeout };
      break;
    case 'eval':
      params = { expr: rest.join(' ') };
      break;
    case 'screenshot':
      params = { path: rest[0], cwd: process.cwd(), fullPage: Boolean(flags.fullPage) };
      break;
    case 'cookies':
      params = { urls: rest };
      break;
    default:
      throw new Error(`Unknown command "${cmd}". Run "sb --help" for usage.`);
  }

  const data = await sendRpc(DAEMON_SOCK, cmd, params, Math.max(60000, (flags.timeout || 0) + 15000));
  printResult(cmd, data, Boolean(flags.json));
}

main().catch((err) => {
  console.error(`Error: ${err?.message || err}`);
  process.exit(1);
});
