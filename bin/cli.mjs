#!/usr/bin/env node
// bin/cli.mjs — Ultra-light zero-dependency CLI client for stealth-browser.
// Talks to per-profile lazy auto-sleep daemons over Unix Domain Sockets.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { verifySignature, describeSignature, findAppBundle } from '../src/codesign.mjs';
import { ensureExternalAssets, inspectExternalAssets, installGitHooks } from '../src/cft-assets.mjs';
import {
  PKG_ROOT,
  CFT_MANIFEST_PATH,
  VDISPLAY_BIN,
  DAEMON_SOCK,
  PROFILES_DIR,
  isExecutable,
} from '../src/runtime.mjs';
import {
  DEFAULT_PROFILE_NAME,
  validateProfileName,
  getActiveProfileName,
  setActiveProfileName,
  resolveProfilePaths,
  ensureDefaultProfile,
  profileExists,
  getProfile,
  createProfile,
  updateProfile,
  listProfiles,
  cloneProfile,
  deleteProfile,
} from '../src/profiles.mjs';
import { runWatch } from '../src/watch.mjs';

const DAEMON_ENTRY = path.join(PKG_ROOT, 'src', 'daemon.mjs');

function printHelp() {
  console.log(`stealth-browser (sb) — isolated bundled CfT CLI with multi-profile, live viewer & auto-sleep daemon

Usage:
  sb [-p <profile>] <command> [args] [--json]

Global Options:
  -p, --profile <name>          Target a specific profile for this command (default: active profile)
  --json                        Output machine-readable JSON
  -h, --help                    Show this help message

Profiles (L1 isolated cookies/logins + L2 proxy/timezone/locale/windowSize):
  profile list                  List all profiles, active marker, live daemon status, and L2 settings
  profile create <name> [--proxy <url>] [--tz <iana>] [--locale <tag>] [--window-size <WxH>] [--notes <text>] [--use]
                                Create a new isolated profile (pass --use to make it active)
  profile update <name> [--proxy <url|none>] [--tz <iana|none>] [--locale <tag|none>] [--window-size <WxH|none>] [--notes <text|none>]
                                Update or clear ("none") L2 settings on an existing profile
  profile use <name>            Set the sticky default profile
  profile clone <src> <dst>     Clone a stopped profile (L2 config + Chromium user-data) to a new name
  profile rm <name> [--force]   Stop daemon if running and delete profile (--force resets "default")

Lifecycle & Diagnostics:
  doctor [--no-fetch]           Sync release CfT framework (unless --no-fetch) & verify CfT, codesign, vdisplay, profiles, daemon
  doctor --fingerprint [--headless] [--local]
                                Run in-browser fingerprint & bot-detection regression (vdisplay mode by default;
                                --local skips remote detector sites)
  status                        Show daemon / browser / virtual-display status for target profile (never auto-starts)
  start [--headless|--visible] [--idle-ms <ms>]
                                Start daemon + browser explicitly
  stop [--all]                  Close browser (CDP Browser.close), destroy virtual display, exit daemon (0 RAM)

Live Preview & Human Takeover:
  watch|view [--fps <n>] [--proto ansi|kitty]
                                Attach a read-only live terminal preview of the offscreen browser (q / Esc / Ctrl+C to detach)
  show [--left N] [--top N] [--width N] [--height N]
                                Move the real Chrome window from offscreen virtual display onto the main screen for manual input
  hide                          Move the Chrome window back onto the offscreen virtual display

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

function printProfileHelp() {
  console.log(`Usage: sb profile <subcommand> [args] [--json]

Subcommands:
  list                                    List all profiles with active marker and live daemon status
  create <name> [L2 flags] [--use]        Create a new isolated profile
  update <name> [L2 flags]                Update L2 settings (pass "none" to clear a field)
  use <name>                              Set the sticky active profile
  clone <src> <dst>                       Clone a stopped profile to a new name
  rm <name> [--force]                     Stop daemon if running and delete profile

L2 Flags:
  --proxy <url|none>                      HTTP/HTTPS/SOCKS5/SOCKS4 proxy URL
  --tz, --timezone <iana|none>            IANA timezone (e.g. America/New_York, Asia/Tokyo)
  --locale <bcp47|none>                   BCP-47 locale tag (e.g. en-US, ja-JP)
  --window-size <WxH|none>                Window size (e.g. 1440x900, 1280x800)
  --notes <text|none>                     Human-readable notes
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
  if (!socketPath || !fs.existsSync(socketPath)) return false;
  try {
    await sendRpc(socketPath, 'ping', {}, 1500);
    return true;
  } catch {
    return false;
  }
}

async function probeProfileDaemon(socketPath) {
  if (!(await isDaemonAlive(socketPath))) {
    return {
      running: false,
      browserRunning: false,
      tabsCount: 0,
      mode: 'sleeping',
      windowVisible: false,
      pid: null,
    };
  }
  try {
    const st = await sendRpc(socketPath, 'status', {}, 2000);
    return {
      running: true,
      browserRunning: Boolean(st.browserRunning),
      tabsCount: Number(st.tabsCount) || 0,
      mode: st.browser?.mode || (st.browserRunning ? 'running' : 'sleeping'),
      windowVisible: Boolean(st.windowVisible),
      pid: st.pid ?? null,
    };
  } catch {
    return {
      running: false,
      browserRunning: false,
      tabsCount: 0,
      mode: 'sleeping',
      windowVisible: false,
      pid: null,
    };
  }
}

async function stopDaemonAtSocket(socketPath) {
  if (!(await isDaemonAlive(socketPath))) {
    return { stopped: true, alreadyStopped: true, socket: socketPath };
  }
  const data = await sendRpc(socketPath, 'stop', {}, 15000);
  // Wait briefly for socket unlink so daemon is fully down before returning.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && fs.existsSync(socketPath)) {
    await new Promise((r) => setTimeout(r, 80));
  }
  return { ...data, stopped: true, socket: socketPath };
}

async function ensureDaemonRunning(profilePaths, daemonFlags = []) {
  const { socketPath, pidPath, logPath, userDataDir, name } = profilePaths;
  if (await isDaemonAlive(socketPath)) return;

  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, 'a');
  const args = [
    DAEMON_ENTRY,
    '--profile-name', name,
    '--socket', socketPath,
    '--pid', pidPath,
    '--profile', userDataDir,
    ...daemonFlags,
  ];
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
    tail = fs.readFileSync(logPath, 'utf8').trim().slice(-400);
  } catch { /* ignore */ }
  throw new Error(`Daemon for profile "${name}" failed to start on ${socketPath}${tail ? `\n${tail}` : ''}`);
}

function resolveTargetProfile(flags) {
  if (flags.profile) {
    const validName = validateProfileName(flags.profile);
    return getProfile(validName);
  }
  return getProfile();
}

function formatTable(headers, rows) {
  const widths = headers.map((h, col) => {
    let w = h.length;
    for (const row of rows) {
      const cell = String(row[col] ?? '');
      if (cell.length > w) w = cell.length;
    }
    return w;
  });

  const formatRow = (cols) => cols
    .map((val, idx) => (idx === cols.length - 1 ? String(val ?? '') : String(val ?? '').padEnd(widths[idx])))
    .join('  ')
    .trimEnd();

  return [formatRow(headers), ...rows.map(formatRow)].join('\n');
}

function sanitizeProfileSummary(profile) {
  return {
    name: profile.name,
    proxy: profile.config.proxyRedacted,
    timezoneId: profile.config.timezoneId,
    locale: profile.config.locale,
    windowSize: profile.config.windowSize,
    notes: profile.config.notes,
    dir: profile.paths.dir,
  };
}

async function handleProfileCommand(rest, flags) {
  const [subcmd, ...args] = rest;
  if (!subcmd || subcmd === 'help') {
    printProfileHelp();
    return;
  }

  switch (subcmd) {
    case 'list':
    case 'ls': {
      const profiles = listProfiles();
      const activeName = getActiveProfileName();
      const liveStates = await Promise.all(profiles.map((p) => probeProfileDaemon(p.paths.socketPath)));

      const items = profiles.map((p, i) => {
        const live = liveStates[i];
        let statusText = 'sleeping (0 RAM)';
        if (live.running) {
          const tabLabel = live.tabsCount === 1 ? 'tab' : 'tabs';
          statusText = live.browserRunning
            ? `running (${live.tabsCount} ${tabLabel})`
            : 'running (0 tabs, sleeping)';
        }
        return {
          name: p.name,
          active: p.active,
          status: statusText,
          running: live.running,
          browserRunning: live.browserRunning,
          tabsCount: live.tabsCount,
          windowVisible: live.windowVisible,
          pid: live.pid,
          proxy: p.config.proxyRedacted,
          timezoneId: p.config.timezoneId,
          locale: p.config.locale,
          windowSize: p.config.windowSize,
          notes: p.config.notes,
          dir: p.paths.dir,
        };
      });

      if (flags.json) {
        console.log(JSON.stringify({ activeProfile: activeName, profiles: items }, null, 2));
        return;
      }

      const tableRows = items.map((item) => [
        item.active ? '*' : ' ',
        item.name,
        item.status,
        item.proxy || '-',
        item.timezoneId || '-',
        item.locale || '-',
        item.windowSize || '-',
        item.notes || '-',
      ]);
      console.log(formatTable(
        [' ', 'NAME', 'STATUS', 'PROXY', 'TIMEZONE', 'LOCALE', 'WINDOW', 'NOTES'],
        tableRows,
      ));
      return;
    }

    case 'create': {
      const name = args[0];
      if (!name) {
        throw new Error('Usage: sb profile create <name> [--proxy <url>] [--tz <iana>] [--locale <tag>] [--window-size <WxH>] [--notes <text>] [--use]');
      }
      const created = createProfile(name, {
        proxy: flags.proxy,
        timezoneId: flags.timezoneId,
        locale: flags.locale,
        windowSize: flags.windowSize,
        notes: flags.notes,
      });
      let active = getActiveProfileName() === created.name;
      if (flags.use) {
        setActiveProfileName(created.name);
        active = true;
      }

      const payload = {
        created: created.name,
        active,
        profile: sanitizeProfileSummary(created),
      };
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      console.log(`Created profile "${created.name}"${active ? ' (now active)' : ''}.`);
      const cfg = created.config;
      const details = [
        cfg.proxyRedacted ? `proxy=${cfg.proxyRedacted}` : null,
        cfg.timezoneId ? `tz=${cfg.timezoneId}` : null,
        cfg.locale ? `locale=${cfg.locale}` : null,
        cfg.windowSize ? `window=${cfg.windowSize}` : null,
        cfg.notes ? `notes="${cfg.notes}"` : null,
      ].filter(Boolean);
      if (details.length > 0) {
        console.log(`  ${details.join('  ')}`);
      }
      return;
    }

    case 'update': {
      const name = args[0];
      if (!name) {
        throw new Error('Usage: sb profile update <name> [--proxy <url|none>] [--tz <iana|none>] [--locale <tag|none>] [--window-size <WxH|none>] [--notes <text|none>]');
      }
      const patch = {};
      if (flags.hasProxy) patch.proxy = flags.proxy;
      if (flags.hasTimezoneId) patch.timezoneId = flags.timezoneId;
      if (flags.hasLocale) patch.locale = flags.locale;
      if (flags.hasWindowSize) patch.windowSize = flags.windowSize;
      if (flags.hasNotes) patch.notes = flags.notes;

      if (Object.keys(patch).length === 0) {
        throw new Error('Nothing to update. Provide at least one of: --proxy, --tz, --locale, --window-size, --notes.');
      }

      const updated = updateProfile(name, patch);
      const running = await isDaemonAlive(updated.paths.socketPath);
      const payload = {
        updated: updated.name,
        restartRequired: running,
        profile: sanitizeProfileSummary(updated),
      };
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      console.log(`Updated profile "${updated.name}".`);
      const cfg = updated.config;
      console.log(
        `  proxy=${cfg.proxyRedacted || '-'}  tz=${cfg.timezoneId || '-'}  locale=${cfg.locale || '-'}  window=${cfg.windowSize || '-'}  notes=${cfg.notes || '-'}`,
      );
      if (running) {
        console.log(`Note: profile "${updated.name}" is currently running; restart it (sb -p ${updated.name} stop) for changes to take effect.`);
      }
      return;
    }

    case 'use': {
      const name = args[0];
      if (!name) {
        throw new Error('Usage: sb profile use <name>');
      }
      const activeProfile = setActiveProfileName(name);
      if (flags.json) {
        console.log(JSON.stringify({ activeProfile }, null, 2));
        return;
      }
      console.log(`Active profile set to "${activeProfile}".`);
      return;
    }

    case 'clone': {
      const [srcName, dstName] = args;
      if (!srcName || !dstName) {
        throw new Error('Usage: sb profile clone <src> <dst>');
      }
      const validSrc = validateProfileName(srcName);
      const validDst = validateProfileName(dstName);
      if (validSrc === DEFAULT_PROFILE_NAME) {
        ensureDefaultProfile();
      } else if (!profileExists(validSrc)) {
        throw new Error(`Source profile "${validSrc}" does not exist.`);
      }

      const srcPaths = resolveProfilePaths(validSrc);
      if (await isDaemonAlive(srcPaths.socketPath)) {
        throw new Error(`Cannot clone running profile "${validSrc}". Stop profile "${validSrc}" first: sb -p ${validSrc} stop`);
      }

      const cloned = cloneProfile(validSrc, validDst);
      const payload = {
        clonedFrom: validSrc,
        name: cloned.name,
        profile: sanitizeProfileSummary(cloned),
      };
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      console.log(`Cloned profile "${validSrc}" -> "${cloned.name}".`);
      return;
    }

    case 'rm':
    case 'delete':
    case 'remove': {
      const name = args[0];
      if (!name) {
        throw new Error('Usage: sb profile rm <name> [--force]');
      }
      const validName = validateProfileName(name);
      if (validName === DEFAULT_PROFILE_NAME && !flags.force) {
        throw new Error('Refusing to delete the "default" profile. Pass --force to reset it cleanly.');
      }
      if (validName !== DEFAULT_PROFILE_NAME && !profileExists(validName)) {
        throw new Error(`Profile "${validName}" does not exist.`);
      }

      const paths = resolveProfilePaths(validName);
      const wasRunning = await isDaemonAlive(paths.socketPath);
      if (wasRunning) {
        await stopDaemonAtSocket(paths.socketPath);
      }

      const result = deleteProfile(validName, { force: Boolean(flags.force) });
      const payload = { ...result, stoppedDaemon: wasRunning };
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      if (result.reset) {
        console.log(`Reset profile "${validName}" to a clean state.`);
      } else {
        console.log(`Deleted profile "${validName}". Active profile: "${result.activeProfile}".`);
      }
      return;
    }

    default:
      throw new Error(`Unknown profile subcommand "${subcmd}". Run "sb profile help" for usage.`);
  }
}

async function runDoctor(jsonMode, { noFetch = false } = {}) {
  const allProfiles = listProfiles();
  const activeProfileName = getActiveProfileName();
  const activePaths = resolveProfilePaths();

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
    profiles: {
      active: activeProfileName,
      total: allProfiles.length,
      running: 0,
      dir: PROFILES_DIR,
    },
    daemon: {
      profile: activeProfileName,
      running: false,
      socket: activePaths.socketPath,
      pid: null,
    },
    codesign: {
      required: process.platform === 'darwin',
      ok: process.platform !== 'darwin',
      output: null,
      sealedResources: null,
      teamIdentifier: null,
    },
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
    if (fs.existsSync(CFT_MANIFEST_PATH)) {
      const m = JSON.parse(fs.readFileSync(CFT_MANIFEST_PATH, 'utf8'));
      const abs = path.isAbsolute(m.binary) ? m.binary : path.resolve(PKG_ROOT, m.binary);
      if (isExecutable(abs)) {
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
    if (isExecutable(VDISPLAY_BIN)) {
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

  // 4. Probe profiles & active daemon without auto-starting
  const profileProbes = await Promise.all(allProfiles.map((p) => probeProfileDaemon(p.paths.socketPath)));
  report.profiles.running = profileProbes.filter((s) => s.running).length;

  const activeLive = await probeProfileDaemon(activePaths.socketPath);
  if (activeLive.running) {
    report.daemon = {
      profile: activeProfileName,
      running: true,
      socket: activePaths.socketPath,
      pid: activeLive.pid,
      browserRunning: activeLive.browserRunning,
      mode: activeLive.mode,
      windowVisible: activeLive.windowVisible,
      tabsCount: activeLive.tabsCount,
    };
  }

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const icon = (v) => (v ? '✅' : '❌');
    console.log(`stealth-browser doctor (${report.platform}, Node ${report.node})\n`);
    console.log(`${icon(report.cft.ok)} Bundled CfT     : ${report.cft.ok ? `${report.cft.version} (rev ${report.cft.revision}) -> ${report.cft.path}` : `MISSING / not executable (see ${CFT_MANIFEST_PATH})`}`);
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
    console.log(`ℹ️  Profiles        : ${report.profiles.total} total, active="${report.profiles.active}"${report.profiles.running ? ` (${report.profiles.running} running)` : ''}`);
    console.log(`ℹ️  Daemon          : ${report.daemon.running ? `running [profile=${report.daemon.profile}] (pid=${report.daemon.pid}, browser=${report.daemon.browserRunning ? report.daemon.mode : 'sleeping'}, tabs=${report.daemon.tabsCount})` : `stopped [profile=${report.daemon.profile}] (0 RAM)`}`);
  }
  process.exit(report.ok ? 0 : 1);
}

function parseNumberFlag(flagName, rawValue, { positive = false } = {}) {
  const n = Number(rawValue);
  if (!Number.isFinite(n) || (positive && n <= 0)) {
    throw new Error(`Invalid value "${rawValue}" for ${flagName}: expected a ${positive ? 'positive ' : ''}number.`);
  }
  return n;
}

function parseFlags(rawArgs) {
  const positional = [];
  const flags = {};

  const takeValue = (flagName, inlineVal, nextIdx) => {
    if (inlineVal !== null) return { value: inlineVal, consumed: false };
    if (nextIdx >= rawArgs.length) {
      throw new Error(`Option "${flagName}" requires a value.`);
    }
    return { value: rawArgs[nextIdx], consumed: true };
  };

  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === '--') {
      positional.push(...rawArgs.slice(i + 1));
      break;
    }

    let opt = a;
    let inlineVal = null;
    if (a.startsWith('-')) {
      const eqIdx = a.indexOf('=');
      if (eqIdx > 1) {
        opt = a.slice(0, eqIdx);
        inlineVal = a.slice(eqIdx + 1);
      }
    }

    if (opt === '--json') flags.json = true;
    else if (opt === '--headless') flags.headless = true;
    else if (opt === '--visible') flags.visible = true;
    else if (opt === '--full' || opt === '--full-page') flags.fullPage = true;
    else if (opt === '--fingerprint') flags.fingerprint = true;
    else if (opt === '--local') flags.local = true;
    else if (opt === '--no-fetch') flags.noFetch = true;
    else if (opt === '--foreground') flags.foreground = true;
    else if (opt === '--all') flags.all = true;
    else if (opt === '--use') flags.use = true;
    else if (opt === '--force' || opt === '-f') flags.force = true;
    else if (opt === '-h' || opt === '--help') flags.help = true;
    else if (opt === '-p' || opt === '--profile') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.profile = value;
    } else if (opt === '--proxy') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.proxy = value;
      flags.hasProxy = true;
    } else if (opt === '--tz' || opt === '--timezone') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.timezoneId = value;
      flags.hasTimezoneId = true;
    } else if (opt === '--locale') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.locale = value;
      flags.hasLocale = true;
    } else if (opt === '--window-size') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.windowSize = value;
      flags.hasWindowSize = true;
    } else if (opt === '--notes') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.notes = value;
      flags.hasNotes = true;
    } else if (opt === '--fps') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.fps = parseNumberFlag(opt, value, { positive: true });
    } else if (opt === '--proto') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.proto = value;
    } else if (opt === '--idle-ms') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.idleMs = parseNumberFlag(opt, value, { positive: true });
    } else if (opt === '--timeout') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.timeout = parseNumberFlag(opt, value, { positive: true });
    } else if (opt === '--max-chars') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.maxChars = parseNumberFlag(opt, value, { positive: true });
    } else if (opt === '--wait-until') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.waitUntil = value;
    } else if (opt === '--left') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.left = parseNumberFlag(opt, value);
    } else if (opt === '--top') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.top = parseNumberFlag(opt, value);
    } else if (opt === '--width') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.width = parseNumberFlag(opt, value, { positive: true });
    } else if (opt === '--height') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.height = parseNumberFlag(opt, value, { positive: true });
    } else {
      positional.push(a);
    }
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

  if (!cmd || cmd === 'help' || (flags.help && cmd !== 'profile')) {
    printHelp();
    process.exit(0);
  }

  if (cmd === 'profile') {
    if (flags.help) {
      printProfileHelp();
      return;
    }
    await handleProfileCommand(rest, flags);
    return;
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

  if (cmd === 'stop' && flags.all) {
    const profiles = listProfiles();
    const seenSockets = new Set();
    const targets = [];
    for (const p of profiles) {
      seenSockets.add(p.paths.socketPath);
      targets.push({ name: p.name, socketPath: p.paths.socketPath });
    }
    if (!seenSockets.has(DAEMON_SOCK) && fs.existsSync(DAEMON_SOCK)) {
      targets.push({ name: 'legacy', socketPath: DAEMON_SOCK });
    }

    const stoppedNames = [];
    const results = [];
    for (const target of targets) {
      if (await isDaemonAlive(target.socketPath)) {
        const res = await stopDaemonAtSocket(target.socketPath);
        stoppedNames.push(target.name);
        results.push({ profile: target.name, ...res });
      }
    }

    const payload = {
      stoppedAll: true,
      count: stoppedNames.length,
      stopped: stoppedNames,
      results,
    };
    if (flags.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else if (stoppedNames.length === 0) {
      console.log('All profiles are already stopped (0 RAM).');
    } else {
      console.log(`Stopped ${stoppedNames.length} profile(s): ${stoppedNames.join(', ')}`);
    }
    return;
  }

  const targetProfile = resolveTargetProfile(flags);
  const { paths: profilePaths } = targetProfile;

  if (cmd === 'status') {
    if (!(await isDaemonAlive(profilePaths.socketPath))) {
      const stopped = {
        profile: targetProfile.name,
        profileName: targetProfile.name,
        running: false,
        browserRunning: false,
        windowVisible: false,
        ramBytes: 0,
        socket: profilePaths.socketPath,
        config: {
          proxy: targetProfile.config.proxyRedacted,
          timezoneId: targetProfile.config.timezoneId,
          locale: targetProfile.config.locale,
          windowSize: targetProfile.config.windowSize,
        },
      };
      console.log(JSON.stringify(stopped, null, 2));
      return;
    }
    const data = await sendRpc(profilePaths.socketPath, 'status');
    printResult(cmd, { profile: data.profileName || targetProfile.name, ...data }, Boolean(flags.json));
    return;
  }

  if (cmd === 'stop') {
    const res = await stopDaemonAtSocket(profilePaths.socketPath);
    printResult(cmd, { profile: targetProfile.name, ...res }, Boolean(flags.json));
    return;
  }

  const daemonFlags = [];
  if (flags.headless) daemonFlags.push('--headless');
  if (flags.visible) daemonFlags.push('--visible');
  if (flags.idleMs) daemonFlags.push('--idle-ms', String(flags.idleMs));

  if (cmd === 'watch' || cmd === 'view') {
    if (flags.proto && flags.proto !== 'ansi' && flags.proto !== 'kitty') {
      throw new Error(`Invalid --proto "${flags.proto}": expected "ansi" or "kitty".`);
    }
    // Ensure lightweight daemon is running in standby without waking Chrome if sleeping.
    await ensureDaemonRunning(profilePaths, daemonFlags);
    await runWatch({
      socketPath: profilePaths.socketPath,
      profileName: targetProfile.name,
      proto: flags.proto,
      maxFps: flags.fps,
    });
    return;
  }

  let params = { timeout: flags.timeout };
  switch (cmd) {
    case 'start':
      params = { headless: flags.headless, visible: flags.visible, idleMs: flags.idleMs };
      break;
    case 'show':
      params = {
        ...(flags.left !== undefined ? { left: flags.left } : {}),
        ...(flags.top !== undefined ? { top: flags.top } : {}),
        ...(flags.width !== undefined ? { width: flags.width } : {}),
        ...(flags.height !== undefined ? { height: flags.height } : {}),
      };
      break;
    case 'hide':
      params = {};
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

  // Lazy-start daemon for any valid browser command.
  await ensureDaemonRunning(profilePaths, daemonFlags);

  const data = await sendRpc(profilePaths.socketPath, cmd, params, Math.max(60000, (flags.timeout || 0) + 15000));
  printResult(cmd, data, Boolean(flags.json));
}

main().catch((err) => {
  console.error(`Error: ${err?.message || err}`);
  process.exit(1);
});
