#!/usr/bin/env node
// bin/cli.mjs — Ultra-light zero-dependency CLI client for stealth-browser.
// Talks to per-profile lazy auto-sleep daemons over Unix Domain Sockets.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import {
  verifySignature,
  describeSignature,
  findAppBundle,
  hasProvisioningProfile,
  verifyKernelBundleIntegrity,
} from '../src/codesign.mjs';
import {
  IS_PACKAGED,
  PKG_ROOT,
  ASSET_ROOT,
  STATE_ROOT,
  SOCKET_ROOT,
  KERNEL_DIR,
  KERNEL_MANIFEST_PATH,
  KERNEL_LOCK_PATH,
  VDISPLAY_BIN,
  ENGINE_GUARD_BIN,
  HOST_PLIST_JOURNAL_PATH,
  DAEMON_SOCK,
  PROFILES_DIR,
  isExecutable,
  hasEngineGuardBinary,
  readKernelLock,
  resolveBundledKernel,
} from '../src/runtime.mjs';
import {
  ensureKernelInstalled,
  isKernelInstalled,
  uninstallKernel,
} from '../src/kernel-fetch.mjs';
import {
  DEFAULT_PROFILE_NAME,
  validateProfileName,
  getActiveProfileName,
  setActiveProfileName,
  resolveProfilePaths,
  ensureDefaultProfile,
  ensureProfile,
  profileExists,
  getProfile,
  createProfile,
  updateProfile,
  listProfiles,
  cloneProfile,
  deleteProfile,
  validateGrantOrigin,
} from '../src/profiles.mjs';
import {
  GeoError,
  resolveProfileGeo,
  refreshGeoStateForConfig,
  storedGeoSnapshot,
  toGeoSnapshot,
  formatGeoRegion,
} from '../src/geo.mjs';
import { coordinatorStats, isCoordinatorRunning } from '../src/coordinator-client.mjs';
import { runWatch } from '../src/watch.mjs';
import { resolveCallerMeta } from '../src/caller.mjs';
import {
  parsePrefAssignment,
  setPrefByPath,
  readHostChromeBundlePath,
  isStealthBrowserChromePath,
  reconcileHostChromePlist,
} from '../src/chrome-prefs.mjs';
import {
  checkForcedChromePolicy,
  measureProcessTrees,
  withProfileLease,
} from '../src/engine-guard.mjs';
import {
  importVaultCsv,
  addVaultEntry,
  listVaultEntries,
  getVaultEntryForLogin,
  generateTotp,
  removeVaultEntry,
} from '../src/vault.mjs';
import {
  listPasskeys,
  removePasskey,
} from '../src/passkey.mjs';

const DAEMON_ENTRY = path.join(PKG_ROOT, 'src', 'daemon.mjs');

// Invalid invocation (exit code 2), as opposed to a failed target (exit code 1).
class UsageError extends Error {}

// Streaming, interactive, credential-bearing, or non-profile commands cannot fan out to several profiles.
const BATCH_UNSUPPORTED = new Set([
  'watch', 'view', 'login', 'vault', 'passkey', 'open-external', 'profile', 'kernel', 'doctor', 'ps', 'help',
]);
const BATCH_COLD_START_LIMIT = 4;
const BATCH_RPC_LIMIT = 8;

function printHelp() {
  console.log(`stealth-browser (sb) — isolated genuine Chrome kernel CLI with multi-profile (user-data-chrome/), live viewer & auto-sleep daemon

Usage:
  sb [-p <profile>] <command> [args] [--json]
  sb -p a,b,c <command> | sb --profiles a,b,c <command> | sb --all-running <command>

Global Options:
  -p, --profile <name>          Target one profile for this command without changing the active default
                                (SB_PROFILE_NAME=<name> does the same; a missing profile is an error)
  -p a,b,c | --profiles a,b,c   Run the command on several profiles in parallel (bounded: ${BATCH_COLD_START_LIMIT} cold starts / ${BATCH_RPC_LIMIT} RPCs)
  --all-running                 Run the command on every profile whose daemon is running (never wakes sleeping ones)
                                Batch output is input-ordered JSON { version, command, ok, summary, results };
                                exit 0 = all ok, 1 = a target failed, 2 = invalid usage
  --json                        Output machine-readable JSON
  -h, --help                    Show this help message

Profiles (each profile = its own Chrome data, vault.json, passkeys.json, proxy and geo settings):
  ps [--json]                   List running profiles: daemon/Chrome PID, Chrome RSS, tabs, state, geo, caller, URL
                                (plus shared coordinator / virtual display overhead; never wakes a profile)
  profile list                  List all profiles, active marker, live daemon status, and L2 settings
  profile create <name> [--proxy <url>] [--geo auto|manual|off] [--tz <iana>] [--geolocation <lat,lon>] [--locale <tag>] [--window-size <WxH>] [--download-dir <path>] [--theme-color <hex>] [--pref <k=v>] [--notes <text>] [--use]
                                Create a new isolated profile (pass --use to make it active)
  profile ensure <name> [same flags as create]
                                Create the profile only if it is missing (idempotent; never starts Chrome)
  profile update <name> [--proxy <url|none>] [--geo auto|manual|off] [--tz <iana|none>] [--geolocation <lat,lon|none>] [--locale <tag|none>] [--window-size <WxH|none>] [--download-dir <path|none>] [--theme-color <hex|none>] [--pref <k=v>] [--clear-prefs] [--notes <text|none>]
                                Update or clear ("none") L2 settings & managed Chrome prefs
  profile use <name>            Set the sticky default profile
  profile clone <src> <dst> [--include-secrets] [--include-browser-state]
                                Clone configuration only (no cookies, vault, passkeys, or proxy credentials) unless
                                --include-secrets (vault + passkeys + proxy credentials) and/or
                                --include-browser-state (Chrome user data; source must be stopped) is passed
  profile rm <name> [--force]   Stop daemon if running and delete profile (--force resets "default")

Network Location (resolved only at browser launch and on explicit "geo sync"; locale is never changed):
  geo status                    Show the profile's geo mode and last resolved region / timezone / egress IP
  geo sync                      Re-resolve the egress location through the profile's network route and apply it
                                natively (reports restartRequired when a running browser must be restarted)
  geo grant <origin>            Allow geolocation for one exact origin (default permission stays "prompt")
  geo revoke <origin>           Remove a previously granted origin

Lifecycle & Kernel Management:
  kernel status                 Show pinned Chrome kernel lock & local installation status
  kernel install [--force] [--source auto|primary|fallback] [--progress-json]
                                Fetch & cryptographically verify pinned Chrome kernel (Google CDN + GitHub mirror)
  kernel check                  Deep-verify installed Chrome kernel (EQHXZ8M8AV codesign + SHA-256 digests)
  kernel uninstall [--force]    Remove managed Chrome kernel bundle (keeps profiles, vault & passkeys)
  kernel path                   Print executable path to installed genuine Chrome binary
  doctor [--no-fetch]           Verify pinned Chrome kernel, integrity hashes, engine-guard, policies, vdisplay, profiles
  doctor --fingerprint [--local] [--strict]
                                Run in-browser fingerprint & bot-detection regression (virtual-display headed mode;
                                --local skips remote detector sites; --strict fails if any check is skipped)
  status                        Show daemon / browser / virtual-display status for target profile (never auto-starts)
  start [--visible] [--idle-ms <ms>] [--max-active-tabs <n>]
                                Start daemon + headed browser (offscreen virtual display by default; --visible for main desktop)
  stop [--all] [--force]        Close browser (CDP Browser.close), release the shared display lease, exit daemon;
                                once every profile is stopped nothing keeps running (0 RAM)

Live Preview & Human Takeover:
  watch|view [--fps <n>] [--proto ansi|kitty]
                                Attach a read-only live terminal preview of the offscreen browser (q / Esc / Ctrl+C to detach)
  show [--left N] [--top N] [--width N] [--height N]
                                Move the real Chrome window from offscreen virtual display onto the main screen for manual input
  hide                          Move the Chrome window back onto the offscreen virtual display
  open-external <url>           Atomically open an external http/https/file URL in a fresh tab and present Chrome window

Tabs (2-Tier Active + Suspended Low-RAM Management):
  tabs                          List all tabs (including [active]/[suspended] and [pinned] status)
  new-tab [url] [--foreground]  Open tab (auto-suspends oldest clean background tab beyond --max-active-tabs)
  switch <index>                Switch to tab (automatically restores [suspended] tab with scroll/session/drafts)
  close-tab [index]             Close tab (defaults to active tab)
  pin [index]                   Pin tab to protect it from automatic or manual suspension
  unpin [index]                 Unpin tab
  trim [--keep N] [--force]     Immediately suspend clean inactive tabs down to N active renderers (default 1)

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

Auth, Vault & Software Passkeys:
  login [--user <u>] [--pass <p> | --pass-stdin] [--totp <code>] [--totp-secret <s>] [--save]
        [--no-vault] [--no-passkey] [--no-auto-show] [--user-sel <css>] [--pass-sel <css>]
        [--totp-sel <css>] [--submit-sel <css>]
                                Smart single/two-step login using inline creds, local vault, software passkeys & TOTP
  vault import <csvPath>        Import Apple Passwords / Chrome / 1Password / Bitwarden CSV
  vault add <domain> --user <u> [--pass <p> | --pass-stdin] [--totp-secret <s|uri>] [--title <t>] [--notes <n>]
  vault list [domain]           List saved credentials (redacted; never prints passwords or TOTP secrets)
  vault totp <domain> [--user <u>]
                                Print current TOTP code for a saved domain
  vault rm <id|domain> [--user <u>]
  passkey enroll [--rp-id <host>] [--timeout <ms>]
                                Register a reusable software Passkey while clicking "Create Passkey" on current page
  passkey list [rpId]           List enrolled software Passkeys (private keys omitted)
  passkey rm <id|rpId>          Remove enrolled software Passkey(s)
`);
}

function printVaultHelp() {
  console.log(`Usage: sb vault <subcommand> [args] [--json]

Subcommands:
  import <csvPath>              Import Apple Passwords / Chrome / 1Password / Bitwarden CSV
  add <domain> --user <u> [--pass <p> | --pass-stdin] [--totp-secret <s|uri>] [--title <t>] [--notes <n>]
  list [domain]                 List stored vault entries (passwords & secrets redacted)
  totp <domain> [--user <u>]    Compute live TOTP code for a stored entry
  rm <id|domain> [--user <u>]   Remove vault entry by ID or domain
`);
}

function printPasskeyHelp() {
  console.log(`Usage: sb passkey <subcommand> [args] [--json]

Subcommands:
  enroll [--rp-id <host>] [--timeout <ms>]  Wait for WebAuthn registration on active tab and save software Passkey
  list [rpId]                               List saved software Passkeys (private keys redacted)
  rm <id|rpId>                              Remove saved software Passkey(s)
`);
}

function readPasswordFromStdin() {
  return fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
}

async function handleVaultCommand(rest, flags) {
  const [subcmd, ...args] = rest;
  if (!subcmd || subcmd === 'help') {
    printVaultHelp();
    return;
  }
  // Vaults are strictly per profile: resolve the target profile before touching any store.
  const { vaultPath } = resolveTargetProfile(flags).paths;

  switch (subcmd) {
    case 'import': {
      const csvPath = args[0];
      if (!csvPath) throw new Error('Usage: sb vault import <csvPath>');
      const res = importVaultCsv(csvPath, { vaultPath });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(`Imported ${res.imported}, updated ${res.updated}, skipped ${res.skipped} (total in vault: ${res.total}).`);
      return;
    }

    case 'add': {
      const target = args[0];
      if (!target) {
        throw new Error('Usage: sb vault add <domain-or-url> --user <u> [--pass <p> | --pass-stdin] [--totp-secret <s|uri>]');
      }
      if (flags.passStdin && flags.pass !== undefined) {
        throw new Error('Pass either --pass or --pass-stdin, not both.');
      }
      const password = flags.passStdin ? readPasswordFromStdin() : flags.pass;
      const isUrl = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(target);
      const added = addVaultEntry({
        domain: isUrl ? undefined : target,
        url: flags.url || (isUrl ? target : undefined),
        title: flags.title,
        username: flags.user,
        password,
        totpSecret: flags.totpSecret,
        notes: flags.notes,
      }, { vaultPath });
      if (flags.json) {
        console.log(JSON.stringify(added, null, 2));
        return;
      }
      console.log(`Saved vault entry for "${added.domain}" (user=${added.username || '-'}, totp=${added.hasTotp ? 'yes' : 'no'}).`);
      return;
    }

    case 'list':
    case 'ls': {
      const entries = listVaultEntries({ domain: args[0], vaultPath });
      if (flags.json) {
        console.log(JSON.stringify({ entries, total: entries.length }, null, 2));
        return;
      }
      if (entries.length === 0) {
        console.log('Vault is empty.');
        return;
      }
      const rows = entries.map((e) => [
        e.id.slice(0, 8),
        e.domain,
        e.username || '-',
        e.hasPassword ? 'yes' : 'no',
        e.hasTotp ? 'yes' : 'no',
        e.title || '-',
      ]);
      console.log(formatTable(['ID', 'DOMAIN', 'USER', 'PASS', 'TOTP', 'TITLE'], rows));
      return;
    }

    case 'totp': {
      const target = args[0];
      if (!target) throw new Error('Usage: sb vault totp <domain-or-url> [--user <u>]');
      const { entry } = getVaultEntryForLogin(target, { username: flags.user, vaultPath });
      if (!entry) {
        throw new Error(`No vault entry matched "${target}"${flags.user ? ` for user "${flags.user}"` : ''}.`);
      }
      if (!entry.totpSecret) {
        throw new Error(`Vault entry for "${entry.domain}" (user=${entry.username || '-'}) has no TOTP secret configured.`);
      }
      const totp = generateTotp(entry.totpSecret);
      const payload = { domain: entry.domain, username: entry.username || null, ...totp };
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      console.log(`${totp.code} (${totp.remainingSec}s remaining) [${entry.domain} / ${entry.username || '-'}]`);
      return;
    }

    case 'rm':
    case 'delete':
    case 'remove': {
      const selector = args[0];
      if (!selector) throw new Error('Usage: sb vault rm <id-or-domain> [--user <u>]');
      const res = removeVaultEntry(selector, { username: flags.user, vaultPath });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(`Removed ${res.removedCount} vault entry/entries.`);
      return;
    }

    default:
      throw new Error(`Unknown vault subcommand "${subcmd}". Run "sb vault help" for usage.`);
  }
}

async function handlePasskeyLocalCommand(rest, flags) {
  const [subcmd, ...args] = rest;
  if (!subcmd || subcmd === 'help') {
    printPasskeyHelp();
    return;
  }
  const { passkeysPath } = resolveTargetProfile(flags).paths;

  switch (subcmd) {
    case 'list':
    case 'ls': {
      const passkeys = listPasskeys({ rpId: args[0], passkeysPath });
      if (flags.json) {
        console.log(JSON.stringify({ passkeys, total: passkeys.length }, null, 2));
        return;
      }
      if (passkeys.length === 0) {
        console.log('No enrolled software Passkeys.');
        return;
      }
      const rows = passkeys.map((p) => [
        p.id.slice(0, 8),
        p.rpId,
        p.userName || p.userDisplayName || '-',
        String(p.signCount ?? 0),
        p.lastUsedAt || '-',
      ]);
      console.log(formatTable(['ID', 'RP_ID', 'USER', 'SIGN_COUNT', 'LAST_USED'], rows));
      return;
    }

    case 'rm':
    case 'delete':
    case 'remove': {
      const target = args[0];
      if (!target) throw new Error('Usage: sb passkey rm <id-or-rpId>');
      const res = removePasskey(target, { passkeysPath });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(`Removed ${res.removedCount} enrolled software Passkey(s).`);
      return;
    }

    default:
      throw new Error(`Unknown passkey subcommand "${subcmd}". Run "sb passkey help" for usage.`);
  }
}

function printProfileHelp() {
  console.log(`Usage: sb profile <subcommand> [args] [--json]

Subcommands:
  list                                    List all profiles with active marker and live daemon status
  create <name> [L2 flags] [--use]        Create a new isolated profile
  ensure <name> [L2 flags] [--use]        Create the profile only if missing (idempotent; never starts Chrome)
  update <name> [L2 flags]                Update L2 settings (pass "none" to clear a field)
  use <name>                              Set the sticky active profile
  clone <src> <dst> [--include-secrets] [--include-browser-state]
                                          Clone configuration only by default (separate account identity);
                                          --include-secrets copies vault, passkeys and proxy credentials,
                                          --include-browser-state copies Chrome user data (stopped source only)
  rm <name> [--force]                     Stop daemon if running and delete profile

L2 Flags:
  --proxy <url|none>                      HTTP/HTTPS proxy URL (credentials allowed) or unauthenticated SOCKS5/SOCKS4
  --geo <auto|manual|off>                 auto = follow the network egress (default for new profiles),
                                          manual = use --tz / --geolocation, off = host-native
  --tz, --timezone <iana|none>            IANA timezone (e.g. America/New_York, Asia/Tokyo); implies --geo manual
  --geolocation <lat,lon[,acc]|none>      Manual coordinates (geo mode "manual")
  --locale <bcp47|none>                   BCP-47 locale tag (e.g. en-US, ja-JP)
  --window-size <WxH|none>                Window size (e.g. 1440x900, 1280x800)
  --download-dir <path|none>              Default download directory for Chrome Default/Preferences
  --theme-color <hex|none>                Profile Chrome theme hex color (#RRGGBB) or "none"
  --pref <dot.path=value>                 Set managed Chrome Default/Preferences entry (repeatable)
  --clear-prefs                           Clear custom --pref overrides on this profile
  --notes <text|none>                     Human-readable notes
`);
}

function sendRpc(socketPath, cmd, params = {}, timeoutMs = 60000, meta = undefined) {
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
      const payload = { id: `${process.pid}-${Date.now().toString(36)}`, cmd, params, ...(meta ? { meta } : {}) };
      conn.write(`${JSON.stringify(payload)}\n`);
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
      displayId: null,
      takeoverActive: false,
      lastCaller: null,
      activeRequests: [],
      pid: null,
    };
  }
  try {
    const st = await sendRpc(socketPath, 'status', {}, 2000);
    return {
      running: true,
      status: st,
      geo: st.geo || null,
      browserRunning: Boolean(st.browserRunning),
      tabsCount: Number(st.tabsCount) || 0,
      mode: st.browser?.mode || (st.browserRunning ? 'running' : 'sleeping'),
      windowVisible: Boolean(st.windowVisible),
      displayId: st.browser?.vdisplay?.displayId ?? null,
      takeoverActive: Boolean(st.takeoverActive),
      lastCaller: st.lastCaller || null,
      activeRequests: Array.isArray(st.activeRequests) ? st.activeRequests : [],
      pid: st.pid ?? null,
    };
  } catch {
    return {
      running: false,
      browserRunning: false,
      tabsCount: 0,
      mode: 'sleeping',
      windowVisible: false,
      displayId: null,
      takeoverActive: false,
      lastCaller: null,
      activeRequests: [],
      pid: null,
    };
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function stopDaemonAtSocket(socketPath, { force = false } = {}) {
  if (!(await isDaemonAlive(socketPath))) {
    return { stopped: true, alreadyStopped: true, socket: socketPath };
  }
  const data = await sendRpc(socketPath, 'stop', force ? { force: true } : {}, 15000, resolveCallerMeta());
  const pid = Number.isInteger(data?.pid) && data.pid > 0 ? data.pid : null;
  // Wait for both socket unlink and daemon PID exit so Chrome close & host plist restore complete.
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && (fs.existsSync(socketPath) || (pid && isPidAlive(pid)))) {
    await new Promise((r) => setTimeout(r, 80));
  }
  if (fs.existsSync(socketPath) || (pid && isPidAlive(pid))) {
    throw new Error(
      `Timed out waiting for daemon shutdown at "${socketPath}"${pid ? ` (pid=${pid} still alive)` : ''}.`,
    );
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
    '--max-old-space-size=96',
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
    geoMode: profile.config.geoMode,
    timezoneId: profile.config.timezoneId,
    geolocation: profile.config.geolocation,
    geoGrants: profile.config.geoGrants,
    locale: profile.config.locale,
    windowSize: profile.config.windowSize,
    downloadDir: profile.config.downloadDir,
    themeColor: profile.config.themeColor,
    prefs: profile.config.prefs,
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
          displayId: live.displayId,
          takeoverActive: live.takeoverActive,
          lastCaller: live.lastCaller,
          activeRequests: live.activeRequests,
          socketPath: p.paths.socketPath,
          pid: live.pid,
          proxy: p.config.proxyRedacted,
          geoMode: p.config.geoMode,
          geo: live.geo || storedGeoSnapshot(p.config, p.paths.geoStatePath),
          timezoneId: p.config.timezoneId,
          locale: p.config.locale,
          windowSize: p.config.windowSize,
          downloadDir: p.config.downloadDir,
          themeColor: p.config.themeColor,
          prefs: p.config.prefs,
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
        item.geoMode,
        item.geo?.timezoneId || item.timezoneId || '-',
        item.locale || '-',
        item.windowSize || '-',
        item.notes || '-',
      ]);
      console.log(formatTable(
        [' ', 'NAME', 'STATUS', 'PROXY', 'GEO', 'TIMEZONE', 'LOCALE', 'WINDOW', 'NOTES'],
        tableRows,
      ));
      return;
    }

    case 'create':
    case 'ensure': {
      const name = args[0];
      if (!name) {
        throw new Error(`Usage: sb profile ${subcmd} <name> [--proxy <url>] [--geo auto|manual|off] [--tz <iana>] [--geolocation <lat,lon>] [--locale <tag>] [--window-size <WxH>] [--download-dir <path>] [--theme-color <hex>] [--pref <k=v>] [--notes <text>] [--use]`);
      }
      let initialPrefs = null;
      if (flags.prefAssignments?.length) {
        initialPrefs = {};
        for (const rawAssign of flags.prefAssignments) {
          const { dotPath, value } = parsePrefAssignment(rawAssign);
          setPrefByPath(initialPrefs, dotPath, value);
        }
      }
      const createOpts = {
        proxy: flags.proxy,
        geoMode: flags.geoMode,
        timezoneId: flags.timezoneId,
        geolocation: flags.geolocation,
        locale: flags.locale,
        windowSize: flags.windowSize,
        downloadDir: flags.downloadDir,
        themeColor: flags.themeColor,
        prefs: initialPrefs,
        notes: flags.notes,
      };
      // `ensure` is idempotent: an existing profile is returned untouched and Chrome is never started.
      const existed = subcmd === 'ensure' && profileExists(validateProfileName(name));
      const created = subcmd === 'ensure' ? ensureProfile(name, createOpts) : createProfile(name, createOpts);
      let active = getActiveProfileName() === created.name;
      if (flags.use) {
        setActiveProfileName(created.name);
        active = true;
      }

      const payload = {
        ...(subcmd === 'ensure' ? { ensured: created.name, created: !existed } : { created: created.name }),
        active,
        profile: sanitizeProfileSummary(created),
      };
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      if (existed) {
        console.log(`Profile "${created.name}" already exists${active ? ' (active)' : ''}.`);
        return;
      }
      console.log(`Created profile "${created.name}"${active ? ' (now active)' : ''}.`);
      const cfg = created.config;
      const details = [
        cfg.proxyRedacted ? `proxy=${cfg.proxyRedacted}` : null,
        `geo=${cfg.geoMode}`,
        cfg.timezoneId ? `tz=${cfg.timezoneId}` : null,
        cfg.locale ? `locale=${cfg.locale}` : null,
        cfg.windowSize ? `window=${cfg.windowSize}` : null,
        cfg.downloadDir ? `downloadDir=${cfg.downloadDir}` : null,
        cfg.themeColor ? `themeColor=${cfg.themeColor}` : null,
        cfg.prefs ? `prefs=${Object.keys(cfg.prefs).length} key(s)` : null,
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
        throw new Error('Usage: sb profile update <name> [--proxy <url|none>] [--geo auto|manual|off] [--tz <iana|none>] [--geolocation <lat,lon|none>] [--locale <tag|none>] [--window-size <WxH|none>] [--download-dir <path|none>] [--theme-color <hex|none>] [--pref <k=v>] [--clear-prefs] [--notes <text|none>]');
      }
      const validName = validateProfileName(name);
      const targetPaths = resolveProfilePaths(validName);
      const patch = {};
      if (flags.hasProxy) patch.proxy = flags.proxy;
      if (flags.geoMode !== undefined) patch.geoMode = flags.geoMode;
      if (flags.hasGeolocation) patch.geolocation = flags.geolocation;
      if (flags.hasTimezoneId) patch.timezoneId = flags.timezoneId;
      if (flags.hasLocale) patch.locale = flags.locale;
      if (flags.hasWindowSize) patch.windowSize = flags.windowSize;
      if (flags.hasDownloadDir) patch.downloadDir = flags.downloadDir;
      if (flags.hasThemeColor) patch.themeColor = flags.themeColor;
      if (flags.hasNotes) patch.notes = flags.notes;
      if (flags.hasPrefs || flags.prefAssignments?.length || flags.clearPrefs) {
        patch.hasPrefMutation = true;
      }

      if (Object.keys(patch).length === 0) {
        throw new Error('Nothing to update. Provide at least one of: --proxy, --geo, --tz, --geolocation, --locale, --window-size, --download-dir, --theme-color, --pref, --clear-prefs, --notes.');
      }

      const updated = await withProfileLease(targetPaths.lockPath, async () => {
        const finalPatch = { ...patch };
        delete finalPatch.hasPrefMutation;
        if (flags.hasPrefs) {
          const existingProfile = getProfile(validName);
          const basePrefs = flags.clearPrefs ? {} : { ...(existingProfile.config.prefs || {}) };
          for (const rawAssign of flags.prefAssignments || []) {
            const { dotPath, value } = parsePrefAssignment(rawAssign);
            setPrefByPath(basePrefs, dotPath, value);
          }
          finalPatch.prefs = Object.keys(basePrefs).length > 0 ? basePrefs : null;
        }
        return updateProfile(validName, finalPatch);
      });
      const running = await isDaemonAlive(updated.paths.socketPath);
      // Keep the persisted geo metadata coherent with the new mode (file write only; no lookup).
      if (!running) {
        try {
          refreshGeoStateForConfig(updated.config, updated.paths.geoStatePath);
        } catch { /* best effort */ }
      }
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
        `  proxy=${cfg.proxyRedacted || '-'}  geo=${cfg.geoMode}  tz=${cfg.timezoneId || '-'}  locale=${cfg.locale || '-'}  window=${cfg.windowSize || '-'}  downloadDir=${cfg.downloadDir || '-'}  themeColor=${cfg.themeColor || '-'}  notes=${cfg.notes || '-'}`,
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
        throw new Error('Usage: sb profile clone <src> <dst> [--include-secrets] [--include-browser-state]');
      }
      const validSrc = validateProfileName(srcName);
      const validDst = validateProfileName(dstName);
      if (validSrc === validDst) {
        throw new Error(`Source and destination profiles must be distinct ("${validSrc}").`);
      }
      if (validSrc === DEFAULT_PROFILE_NAME) {
        ensureDefaultProfile();
      } else if (!profileExists(validSrc)) {
        throw new Error(`Source profile "${validSrc}" does not exist.`);
      }

      const srcPaths = resolveProfilePaths(validSrc);
      const dstPaths = resolveProfilePaths(validDst);
      const sortedLocks = [srcPaths.lockPath, dstPaths.lockPath].sort();
      const cloneOpts = {
        includeSecrets: Boolean(flags.includeSecrets),
        includeBrowserState: Boolean(flags.includeBrowserState),
      };
      const cloned = await withProfileLease(sortedLocks[0], () =>
        withProfileLease(sortedLocks[1], async () => {
          // Only a browser-state copy needs a quiescent source; a configuration clone is always safe.
          if (cloneOpts.includeBrowserState && await isDaemonAlive(srcPaths.socketPath)) {
            throw new Error(`Cannot clone browser state of running profile "${validSrc}". Stop it first: sb -p ${validSrc} stop`);
          }
          return cloneProfile(validSrc, validDst, cloneOpts);
        }),
      );
      const payload = {
        clonedFrom: validSrc,
        name: cloned.name,
        included: cloned.included,
        proxyCredentialsStripped: cloned.proxyCredentialsStripped,
        profile: sanitizeProfileSummary(cloned),
      };
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      const scope = [
        'configuration',
        cloned.included.secrets ? 'vault + passkeys + proxy credentials' : null,
        cloned.included.browserState ? 'Chrome browser state' : null,
      ].filter(Boolean).join(', ');
      console.log(`Cloned profile "${validSrc}" -> "${cloned.name}" (${scope}).`);
      if (cloned.proxyCredentialsStripped) {
        console.log(`Note: proxy credentials were not copied; set them with: sb profile update ${cloned.name} --proxy <url>`);
      }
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
      let wasRunning = await isDaemonAlive(paths.socketPath);
      if (wasRunning) {
        await stopDaemonAtSocket(paths.socketPath, { force: true });
      }

      const result = await withProfileLease(paths.lockPath, async () => {
        if (await isDaemonAlive(paths.socketPath)) {
          wasRunning = true;
          await stopDaemonAtSocket(paths.socketPath, { force: true });
        }
        return deleteProfile(validName, { force: Boolean(flags.force) });
      });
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

async function stopAllProfileDaemons() {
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
  // `stop --all` is the explicit global off switch: it also ends human takeovers.
  await Promise.all(targets.map(async (target) => {
    if (await isDaemonAlive(target.socketPath)) {
      const res = await stopDaemonAtSocket(target.socketPath, { force: true });
      stoppedNames.push(target.name);
      results.push({ profile: target.name, ...res });
    }
  }));
  // 0-RAM invariant: the coordinator (and its virtual displays) exits with the last lease.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && await isCoordinatorRunning()) {
    await new Promise((r) => setTimeout(r, 60));
  }
  const coordinatorStopped = !(await isCoordinatorRunning());
  stoppedNames.sort();
  results.sort((a, b) => a.profile.localeCompare(b.profile));
  return { stoppedNames, results, coordinatorStopped };
}

function printKernelHelp() {
  console.log(`Usage: sb kernel <subcommand> [options]

Subcommands:
  status [--json]               Show pinned kernel lock version, download sources, and local install status
  install [--force] [--source auto|primary|fallback] [--progress-json] [--json]
                                Fetch pinned Google Chrome DMG (dl.google.com primary + GitHub Release fallback)
  check [--json]                Verify installed Chrome bundle signature, provisioning profile, and SHA-256 digests
  uninstall [--force] [--json]  Remove managed Google Chrome.app bundle & manifest (preserves profiles, vault & passkeys)
  path                          Print path to installed Google Chrome binary (exits non-zero if missing)
`);
}

async function handleKernelCommand(rest, flags) {
  const [subcmd = 'status'] = rest;
  if (subcmd === 'help') {
    printKernelHelp();
    return;
  }

  switch (subcmd) {
    case 'status': {
      let lock = null;
      let lockError = null;
      try {
        lock = readKernelLock(KERNEL_LOCK_PATH);
      } catch (err) {
        lockError = err?.message || String(err);
      }
      const probe = isKernelInstalled({ deep: false });
      const payload = {
        ok: probe.ok,
        installed: probe.ok,
        kernelDir: KERNEL_DIR,
        lockPath: KERNEL_LOCK_PATH,
        lockVersion: lock?.version || null,
        lockBundleVersion: lock?.bundleVersion || null,
        lockError,
        installedVersion: probe.version || null,
        installedBundleVersion: probe.bundleVersion || null,
        source: probe.installedFrom || null,
        installedAt: probe.installedAt || null,
        path: probe.binary || null,
        appPath: probe.appPath || null,
        primaryUrls: lock?.primary?.urls || [],
        fallbackRepo: lock?.fallback?.repo || null,
        fallbackTag: lock?.fallback?.tag || null,
        fallbackParts: lock?.fallback?.parts?.length || 0,
        error: probe.error || null,
      };
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      console.log(`Chrome Kernel Status:`);
      console.log(`  Lock Version   : ${payload.lockVersion ? `${payload.lockVersion} (build ${payload.lockBundleVersion})` : `MISSING (${lockError})`}`);
      console.log(`  Lock File      : ${payload.lockPath}`);
      console.log(`  Kernel Dir     : ${payload.kernelDir}`);
      console.log(`  Installed      : ${payload.installed ? `yes -> v${payload.installedVersion} (${payload.source || 'cached'})` : `no (${payload.error})`}`);
      if (payload.path) console.log(`  Binary         : ${payload.path}`);
      if (payload.fallbackTag) console.log(`  Fallback Mirror: ${payload.fallbackRepo}@${payload.fallbackTag} (${payload.fallbackParts} parts)`);
      return;
    }

    case 'install': {
      const emitProgressJson = Boolean(flags.progressJson);
      const res = await ensureKernelInstalled({
        force: Boolean(flags.force),
        source: flags.source || 'auto',
        noFetch: Boolean(flags.noFetch),
        silent: Boolean(flags.json) || emitProgressJson,
        onProgress: emitProgressJson
          ? (ev) => process.stderr.write(`${JSON.stringify(ev)}\n`)
          : null,
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `✅ Chrome kernel ready: v${res.version} (build ${res.bundleVersion}, source=${res.sourceUsed}, downloaded=${res.downloaded}) -> ${res.binary}`,
        );
      }
      return;
    }

    case 'check': {
      const status = isKernelInstalled({ deep: true });
      if (flags.json) {
        console.log(JSON.stringify(status, null, 2));
      } else if (status.ok) {
        console.log(
          `✅ Chrome kernel OK: v${status.version} (build ${status.bundleVersion}, team=${status.integrity?.teamIdentifier}, inventory=${status.integrity?.bundleInventorySha256?.slice(0, 12)}…)`,
        );
        console.log(`   path: ${status.binary}`);
      } else {
        console.error(`❌ Chrome kernel check failed: ${status.error}`);
      }
      if (!status.ok) process.exit(1);
      return;
    }

    case 'uninstall': {
      let stoppedProfiles = [];
      if (flags.force) {
        const stopped = await stopAllProfileDaemons();
        stoppedProfiles = stopped.stoppedNames;
      }
      const res = await uninstallKernel();
      const payload = { ...res, stoppedProfiles };
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
      } else if (res.uninstalled) {
        console.log(`✅ Uninstalled Chrome kernel at ${res.kernelDir} (profiles, vault & passkeys preserved).`);
      } else {
        console.log(`Chrome kernel was not installed at ${res.kernelDir}.`);
      }
      return;
    }

    case 'path': {
      const status = isKernelInstalled({ deep: false });
      if (!status.ok || !status.binary) {
        throw new Error(status.error || 'Chrome kernel is not installed. Run "sb kernel install".');
      }
      console.log(status.binary);
      return;
    }

    default:
      throw new Error(`Unknown kernel subcommand "${subcmd}". Run "sb kernel help" for usage.`);
  }
}

async function runDoctor(jsonMode, opts = {}) {
  const allProfiles = listProfiles();
  const activeProfileName = getActiveProfileName();
  const activePaths = resolveProfilePaths();

  const report = {
    ok: true,
    packaged: IS_PACKAGED,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    pkgRoot: PKG_ROOT,
    assetRoot: ASSET_ROOT,
    stateRoot: STATE_ROOT,
    socketRoot: SOCKET_ROOT,
    kernelDir: KERNEL_DIR,
    kernel: {
      ok: false,
      engine: 'chrome',
      path: null,
      version: null,
      bundleVersion: null,
      bundleId: null,
      teamIdentifier: null,
      hasProvisioningProfile: false,
      error: null,
    },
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
      kernel: null,
      outerApp: null,
    },
    engineGuard: {
      required: process.platform === 'darwin',
      ok: process.platform !== 'darwin',
      path: ENGINE_GUARD_BIN,
      sizeBytes: null,
      policy: null,
    },
    hostPlist: {
      ok: true,
      leakedBefore: false,
      autoReconciled: false,
      lastRunAppBundlePath: null,
    },
  };

  // 1. Auto-fetch pinned Chrome kernel if missing (unless --no-fetch), then verify manifest & executable
  let fetchError = null;
  if (!opts.noFetch && !isKernelInstalled({ deep: false }).ok) {
    try {
      await ensureKernelInstalled({ silent: Boolean(jsonMode) });
    } catch (err) {
      fetchError = err?.message || String(err);
    }
  }

  let resolvedKernel = null;
  let lockVersion = null;
  try {
    lockVersion = readKernelLock(KERNEL_LOCK_PATH).version;
  } catch { /* ignore */ }
  try {
    resolvedKernel = resolveBundledKernel();
    const kernelBundle = findAppBundle(resolvedKernel.binary);
    const profPresent = process.platform !== 'darwin' || hasProvisioningProfile(kernelBundle);
    report.kernel = {
      ok: Boolean(kernelBundle) && profPresent,
      engine: resolvedKernel.engine,
      path: resolvedKernel.binary,
      version: resolvedKernel.version,
      bundleVersion: resolvedKernel.bundleVersion,
      lockVersion,
      lockPath: KERNEL_LOCK_PATH,
      bundleId: resolvedKernel.bundleId,
      teamIdentifier: resolvedKernel.teamIdentifier,
      hasProvisioningProfile: profPresent,
      bundleInventorySha256: resolvedKernel.bundleInventorySha256 || null,
      error: !kernelBundle
        ? 'kernel binary not inside a .app bundle'
        : (!profPresent ? 'missing Contents/embedded.provisionprofile' : null),
    };
  } catch (err) {
    report.kernel.lockVersion = lockVersion;
    report.kernel.lockPath = KERNEL_LOCK_PATH;
    report.kernel.error = fetchError || err?.message || String(err);
  }
  if (!report.kernel.ok) report.ok = false;

  // 1b. Signature & cryptographic integrity (macOS): verify nested genuine Chrome bundle (EQHXZ8M8AV)
  // and, when packaged, verify outer StealthBrowser.app (3K364SBQT3).
  if (process.platform === 'darwin' && report.kernel.ok) {
    const kernelBundle = findAppBundle(report.kernel.path);
    const integrity = verifyKernelBundleIntegrity(kernelBundle, resolvedKernel);
    const kernelSigOk = integrity.ok;

    report.codesign.kernel = {
      ok: kernelSigOk,
      appBundle: kernelBundle,
      identifier: integrity.identifier,
      teamIdentifier: integrity.teamIdentifier,
      sealedResources: integrity.sealedResources,
      hasProvisioningProfile: integrity.hasProvisioningProfile,
      hasWebAuthnEntitlement: integrity.hasWebAuthnEntitlement,
      provisionProfileSha256: integrity.provisionProfileSha256,
      mainBinarySha256: integrity.mainBinarySha256,
      widevineSha256: integrity.widevineSha256,
      bundleInventorySha256: integrity.bundleInventorySha256,
      output: kernelSigOk ? null : (integrity.error || integrity.signatureOutput?.split('\n')[0] || 'integrity check failed'),
    };

    let outerSigOk = true;
    if (IS_PACKAGED) {
      const outerApp = findAppBundle(ASSET_ROOT);
      if (outerApp) {
        const ov = verifySignature(outerApp);
        const osig = describeSignature(outerApp);
        outerSigOk = ov.ok && osig.teamIdentifier === '3K364SBQT3';
        report.codesign.outerApp = {
          ok: outerSigOk,
          appBundle: outerApp,
          identifier: osig.identifier,
          teamIdentifier: osig.teamIdentifier,
          sealedResources: osig.sealedResources,
          output: ov.ok ? null : ov.output.split('\n')[0],
        };
      } else {
        outerSigOk = false;
        report.codesign.outerApp = { ok: false, output: 'outer StealthBrowser.app not found' };
      }
    }

    report.codesign.ok = kernelSigOk && outerSigOk;
    if (!report.codesign.ok) {
      report.codesign.output = report.codesign.kernel.output
        || report.codesign.outerApp?.output
        || 'codesign or team check failed';
      report.ok = false;
    }
  } else if (process.platform === 'darwin') {
    report.codesign = {
      required: true,
      ok: false,
      output: report.kernel.error || 'skipped (Chrome kernel missing)',
      kernel: null,
      outerApp: null,
    };
    report.ok = false;
  }

  // 1c. Check ./runtime/bin/engine-guard, forced Chrome enterprise policies, and host plist hygiene
  if (process.platform === 'darwin') {
    const guardPresent = hasEngineGuardBinary();
    const policy = guardPresent ? checkForcedChromePolicy() : null;
    report.engineGuard = {
      required: true,
      ok: guardPresent,
      path: ENGINE_GUARD_BIN,
      sizeBytes: guardPresent ? fs.statSync(ENGINE_GUARD_BIN).size : null,
      policy,
    };
    if (!guardPresent) report.ok = false;

    const kernelBundle = report.kernel.path ? findAppBundle(report.kernel.path) : null;
    const beforeHostPath = readHostChromeBundlePath();
    const leakedBefore = Boolean(beforeHostPath && isStealthBrowserChromePath(beforeHostPath, kernelBundle));
    let autoReconciled = false;
    if (leakedBefore) {
      const rec = reconcileHostChromePlist(kernelBundle, HOST_PLIST_JOURNAL_PATH);
      autoReconciled = Boolean(rec?.restored);
    }
    const afterHostPath = readHostChromeBundlePath();
    const leakedAfter = Boolean(afterHostPath && isStealthBrowserChromePath(afterHostPath, kernelBundle));
    report.hostPlist = {
      ok: !leakedAfter,
      leakedBefore,
      autoReconciled,
      lastRunAppBundlePath: afterHostPath,
    };
    if (!report.hostPlist.ok) report.ok = false;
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
    console.log(`${icon(report.kernel.ok)} Chrome Kernel     : ${report.kernel.ok ? `${report.kernel.version} (build ${report.kernel.bundleVersion}) -> ${report.kernel.path}` : `${report.kernel.error || 'MISSING'} (see ${KERNEL_MANIFEST_PATH})`}`);
    if (report.codesign.required) {
      const k = report.codesign.kernel;
      if (k?.ok) {
        console.log(`✅ Kernel codesign   : team=${k.teamIdentifier}, embedded.provisionprofile=present, ${k.sealedResources}`);
      } else {
        console.log(`❌ Kernel codesign   : ${report.codesign.output || k?.output || 'failed'}  → fix: sb kernel install --force`);
      }
      if (IS_PACKAGED && report.codesign.outerApp) {
        const o = report.codesign.outerApp;
        if (o.ok) {
          console.log(`✅ Outer app codesign: team=${o.teamIdentifier}, ${o.sealedResources}`);
        } else {
          console.log(`❌ Outer app codesign: ${o.output || `team=${o.teamIdentifier}`}`);
        }
      }
    }
    if (report.vdisplay.required) {
      const kb = report.vdisplay.sizeBytes ? `${Math.round(report.vdisplay.sizeBytes / 1024)}KB` : '-';
      console.log(`${icon(report.vdisplay.ok)} macOS vdisplay  : ${report.vdisplay.ok ? `${report.vdisplay.path} (${kb})` : report.vdisplay.error}`);
    } else {
      console.log(`➖ macOS vdisplay  : skipped on ${process.platform}`);
    }
    if (report.engineGuard.required) {
      const kb = report.engineGuard.sizeBytes ? `${Math.round(report.engineGuard.sizeBytes / 1024)}KB` : '-';
      console.log(`${icon(report.engineGuard.ok)} macOS guard     : ${report.engineGuard.ok ? `${report.engineGuard.path} (${kb})` : 'MISSING binary'}`);
      const forced = report.engineGuard.policy?.forcedKeys || [];
      console.log(`${forced.length > 0 ? '⚠️ ' : '✅'} Chrome policies : ${forced.length > 0 ? `forced [${forced.join(', ')}]` : 'none forced'}`);
      console.log(`${icon(report.hostPlist.ok)} Host Chrome plist: ${report.hostPlist.lastRunAppBundlePath || '(unset)'}${report.hostPlist.autoReconciled ? ' (auto-reconciled)' : ''}`);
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
    else if (opt === '--headless') {
      throw new Error(
        'Option "--headless" has been removed. StealthBrowser runs headed Chrome in offscreen virtual-display mode by default, or pass "--visible" for foreground desktop mode.',
      );
    }
    else if (opt === '--visible') flags.visible = true;
    else if (opt === '--full' || opt === '--full-page') flags.fullPage = true;
    else if (opt === '--fingerprint') flags.fingerprint = true;
    else if (opt === '--local') flags.local = true;
    else if (opt === '--strict') flags.strict = true;
    else if (opt === '--no-fetch') flags.noFetch = true;
    else if (opt === '--progress-json') flags.progressJson = true;
    else if (opt === '--foreground') flags.foreground = true;
    else if (opt === '--all') flags.all = true;
    else if (opt === '--all-running') flags.allRunning = true;
    else if (opt === '--include-secrets') flags.includeSecrets = true;
    else if (opt === '--include-browser-state') flags.includeBrowserState = true;
    else if (opt === '--use') flags.use = true;
    else if (opt === '--force' || opt === '-f') flags.force = true;
    else if (opt === '--clear-prefs') { flags.clearPrefs = true; flags.hasPrefs = true; }
    else if (opt === '--pass-stdin') flags.passStdin = true;
    else if (opt === '--save') flags.save = true;
    else if (opt === '--no-vault') flags.noVault = true;
    else if (opt === '--no-passkey') flags.noPasskey = true;
    else if (opt === '--no-auto-show') flags.noAutoShow = true;
    else if (opt === '-h' || opt === '--help') flags.help = true;
    else if (opt === '-p' || opt === '--profile') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.profile = value;
    } else if (opt === '--profiles') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.profiles = value;
    } else if (opt === '--geo') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.geoMode = value;
    } else if (opt === '--geolocation') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.geolocation = value;
      flags.hasGeolocation = true;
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
    } else if (opt === '--download-dir') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.downloadDir = value;
      flags.hasDownloadDir = true;
    } else if (opt === '--theme-color') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.themeColor = value;
      flags.hasThemeColor = true;
    } else if (opt === '--pref') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      if (!flags.prefAssignments) flags.prefAssignments = [];
      flags.prefAssignments.push(value);
      flags.hasPrefs = true;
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
    } else if (opt === '--source') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.source = value;
    } else if (opt === '--idle-ms') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.idleMs = parseNumberFlag(opt, value, { positive: true });
    } else if (opt === '--max-active-tabs') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.maxActiveTabs = parseNumberFlag(opt, value, { positive: true });
    } else if (opt === '--keep') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.keep = parseNumberFlag(opt, value, { positive: true });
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
    } else if (opt === '--user') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.user = value;
    } else if (opt === '--pass') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.pass = value;
    } else if (opt === '--totp') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.totp = value;
    } else if (opt === '--totp-secret') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.totpSecret = value;
    } else if (opt === '--user-sel') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.userSel = value;
    } else if (opt === '--pass-sel') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.passSel = value;
    } else if (opt === '--totp-sel') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.totpSel = value;
    } else if (opt === '--submit-sel') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.submitSel = value;
    } else if (opt === '--rp-id') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.rpId = value;
    } else if (opt === '--url') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.url = value;
    } else if (opt === '--title') {
      const { value, consumed } = takeValue(opt, inlineVal, i + 1);
      if (consumed) i++;
      flags.title = value;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function sleepingStatus(targetProfile) {
  const { config, paths } = targetProfile;
  return {
    profile: targetProfile.name,
    profileName: targetProfile.name,
    running: false,
    browserRunning: false,
    state: 'sleeping',
    windowVisible: false,
    tabsCount: 0,
    activeTabsCount: 0,
    suspendedTabsCount: 0,
    ramBytes: 0,
    socket: paths.socketPath,
    geo: storedGeoSnapshot(config, paths.geoStatePath),
    config: {
      proxy: config.proxyRedacted,
      geoMode: config.geoMode,
      timezoneId: config.timezoneId,
      locale: config.locale,
      windowSize: config.windowSize,
      downloadDir: config.downloadDir,
      themeColor: config.themeColor,
      prefs: config.prefs,
    },
  };
}

/** `sb [-p <name>] geo status|sync|grant|revoke` — the only user-facing geo triggers besides launch. */
async function runGeoCommand(targetProfile, rest, flags) {
  const action = rest[0] || 'status';
  const { name, paths, config } = targetProfile;
  const alive = await isDaemonAlive(paths.socketPath);
  switch (action) {
    case 'status': {
      if (!alive) return { profileName: name, browserRunning: false, geo: storedGeoSnapshot(config, paths.geoStatePath) };
      const st = await sendRpc(paths.socketPath, 'status', {}, 5000);
      return { profileName: name, browserRunning: Boolean(st.browserRunning), geo: st.geo };
    }
    case 'sync': {
      if (alive) {
        return sendRpc(paths.socketPath, 'geo', { action, ...(flags.force ? { force: true } : {}) }, 45000, resolveCallerMeta());
      }
      // Sleeping profile: resolve and persist only (the next launch applies it natively).
      if (config.geoMode === 'off') {
        throw new GeoError('GEO_DISABLED', `Profile "${name}" has geo mode "off"; run "sb profile update ${name} --geo auto" first.`);
      }
      const { state } = await resolveProfileGeo({
        profileConfig: config,
        geoStatePath: paths.geoStatePath,
        bypassCache: true,
        strict: true,
      });
      return {
        profileName: name,
        synced: true,
        applied: false,
        browserRunning: false,
        restartRequired: false,
        geo: toGeoSnapshot(state),
      };
    }
    case 'grant':
    case 'revoke': {
      if (!rest[1]) throw new UsageError(`Usage: sb [-p <profile>] geo ${action} <origin>`);
      const origin = validateGrantOrigin(rest[1]);
      if (alive) {
        return sendRpc(paths.socketPath, 'geo', { action, origin, ...(flags.force ? { force: true } : {}) }, 20000, resolveCallerMeta());
      }
      const updated = await withProfileLease(paths.lockPath, async () => {
        const grants = new Set(getProfile(name).config.geoGrants);
        if (action === 'grant') grants.add(origin);
        else grants.delete(origin);
        return updateProfile(name, { geoGrants: [...grants] });
      });
      return {
        profileName: name,
        [action === 'grant' ? 'granted' : 'revoked']: origin,
        geoGrants: updated.config.geoGrants,
        applied: false,
      };
    }
    default:
      throw new UsageError(`Unknown geo subcommand "${action}". Use: geo status | sync | grant <origin> | revoke <origin>.`);
  }
}

/** Translate a browser command line into its daemon RPC. Throws UsageError for unknown commands. */
function buildRpcRequest(cmd, rest, flags, { profileName = null, batch = false } = {}) {
  let rpcCmd = cmd;
  let params = { timeout: flags.timeout };
  switch (cmd) {
    case 'start':
      params = {
        visible: flags.visible,
        idleMs: flags.idleMs,
        ...(flags.maxActiveTabs !== undefined ? { maxActiveTabs: flags.maxActiveTabs } : {}),
      };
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
    case 'open-external':
      params = { url: rest[0], waitUntil: flags.waitUntil, timeout: flags.timeout };
      break;
    case 'new-tab':
      params = { url: rest[0] || 'about:blank', background: !flags.foreground, waitUntil: flags.waitUntil };
      break;
    case 'switch':
    case 'close-tab':
    case 'pin':
    case 'unpin':
      params = { index: rest[0] };
      break;
    case 'trim':
      params = { ...(flags.keep !== undefined ? { keep: flags.keep } : {}) };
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
    case 'click':
      params = { selector: rest[0], timeout: flags.timeout };
      break;
    case 'snapshot':
      params = { maxChars: flags.maxChars };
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
    case 'screenshot': {
      let outPath = rest[0];
      if (batch && outPath) {
        // Several profiles must never overwrite one file: require a per-profile placeholder.
        if (!outPath.includes('{profile}')) {
          throw new UsageError('Batch screenshots need a unique path per profile: use "{profile}" in the file name or omit the path.');
        }
        outPath = outPath.replaceAll('{profile}', profileName || 'profile');
      }
      params = { path: outPath, cwd: process.cwd(), fullPage: Boolean(flags.fullPage) };
      break;
    }
    case 'cookies':
      params = { urls: rest };
      break;
    case 'login': {
      if (flags.passStdin && flags.pass !== undefined) {
        throw new Error('Pass either --pass or --pass-stdin, not both.');
      }
      const pass = flags.passStdin ? readPasswordFromStdin() : flags.pass;
      params = {
        user: flags.user,
        pass,
        totp: flags.totp,
        totpSecret: flags.totpSecret,
        save: Boolean(flags.save),
        useVault: !flags.noVault,
        usePasskey: !flags.noPasskey,
        autoShow: !flags.noAutoShow,
        userSelector: flags.userSel,
        passSelector: flags.passSel,
        totpSelector: flags.totpSel,
        submitSelector: flags.submitSel,
        timeout: flags.timeout,
      };
      break;
    }
    case 'passkey':
      rpcCmd = 'passkey-enroll';
      params = { rpId: flags.rpId, timeout: flags.timeout };
      break;
    default:
      throw new UsageError(`Unknown command "${cmd}". Run "sb --help" for usage.`);
  }
  // --force overrides human-takeover protection for mutating commands (and forces `trim`).
  if (flags.force) params.force = true;
  return { rpcCmd, params };
}

/**
 * Execute one command against one profile and return its data (never prints).
 * `profileName === null` targets the active profile (SB_PROFILE_NAME -> active-profile -> default);
 * an explicitly named profile that does not exist is an error and nothing is ever created for it.
 */
async function runProfileCommand(profileName, cmd, rest, flags, { batch = false } = {}) {
  const targetProfile = profileName ? getProfile(validateProfileName(profileName)) : getProfile();
  const { paths: profilePaths } = targetProfile;

  if (cmd === 'status') {
    if (!(await isDaemonAlive(profilePaths.socketPath))) return sleepingStatus(targetProfile);
    const data = await sendRpc(profilePaths.socketPath, 'status');
    return { profile: data.profileName || targetProfile.name, ...data };
  }
  if (cmd === 'stop') {
    const res = await stopDaemonAtSocket(profilePaths.socketPath, { force: Boolean(flags.force) });
    return { profile: targetProfile.name, ...res };
  }
  if (cmd === 'geo') return runGeoCommand(targetProfile, rest, flags);

  const { rpcCmd, params } = buildRpcRequest(cmd, rest, flags, { profileName: targetProfile.name, batch });
  const daemonFlags = [];
  if (flags.visible) daemonFlags.push('--visible');
  if (flags.idleMs) daemonFlags.push('--idle-ms', String(flags.idleMs));
  if (flags.maxActiveTabs) daemonFlags.push('--max-active-tabs', String(flags.maxActiveTabs));

  // Lazy-start the daemon for any valid browser command.
  await ensureDaemonRunning(profilePaths, daemonFlags);
  const defaultRpcTimeout = rpcCmd === 'passkey-enroll' ? 110000 : 60000;
  return sendRpc(
    profilePaths.socketPath,
    rpcCmd,
    params,
    Math.max(defaultRpcTimeout, (flags.timeout || 0) + 15000),
    resolveCallerMeta(),
  );
}

function parseProfileList(raw, flagName) {
  const names = String(raw).split(',').map((s) => s.trim());
  const seen = new Set();
  for (const name of names) {
    if (!name) throw new UsageError(`Option "${flagName}" contains an empty profile name.`);
    try {
      validateProfileName(name);
    } catch (err) {
      throw new UsageError(err.message);
    }
    if (seen.has(name)) throw new UsageError(`Option "${flagName}" lists profile "${name}" more than once.`);
    seen.add(name);
  }
  return names;
}

async function listRunningProfileNames() {
  const profiles = listProfiles();
  const alive = await Promise.all(profiles.map((p) => isDaemonAlive(p.paths.socketPath)));
  return profiles.filter((_, i) => alive[i]).map((p) => p.name);
}

/** Resolve the target selector: explicit CLI selector -> SB_PROFILE_NAME -> active-profile -> default. */
async function resolveTargets(flags) {
  const selectors = [flags.profile !== undefined, flags.profiles !== undefined, Boolean(flags.allRunning)]
    .filter(Boolean).length;
  if (selectors > 1) throw new UsageError('Use only one of -p/--profile, --profiles, or --all-running.');
  if (flags.allRunning) return { batch: true, names: await listRunningProfileNames() };
  if (flags.profiles !== undefined) return { batch: true, names: parseProfileList(flags.profiles, '--profiles') };
  if (typeof flags.profile === 'string' && flags.profile.includes(',')) {
    return { batch: true, names: parseProfileList(flags.profile, '-p') };
  }
  return { batch: false, names: [flags.profile ?? null] };
}

function createLimiter(max) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= max || waiting.length === 0) return;
    active += 1;
    const { fn, resolve, reject } = waiting.shift();
    fn().then(resolve, reject).finally(() => {
      active -= 1;
      next();
    });
  };
  return (fn) => new Promise((resolve, reject) => {
    waiting.push({ fn, resolve, reject });
    next();
  });
}

function batchErrorCode(err) {
  if (err instanceof UsageError) return 'INVALID_USAGE';
  if (typeof err?.code === 'string' && /^[A-Z_]+$/.test(err.code)) return err.code;
  const msg = String(err?.message || err);
  if (/does not exist/i.test(msg)) return 'PROFILE_NOT_FOUND';
  if (/takeover/i.test(msg)) return 'PROFILE_BUSY';
  if (/timed out|timeout/i.test(msg)) return 'TIMEOUT';
  return 'COMMAND_FAILED';
}

/**
 * Run one command on several profiles in parallel over their own Unix sockets.
 * Cold starts (daemon not yet running) and plain RPCs use separate bounded lanes, results keep the
 * input order, and a failing profile never affects the others.
 */
async function runBatch(names, cmd, rest, flags) {
  if (BATCH_UNSUPPORTED.has(cmd)) {
    throw new UsageError(`Command "${cmd}" cannot target several profiles; run it with a single -p <profile>.`);
  }
  if (!['status', 'stop', 'geo'].includes(cmd)) {
    buildRpcRequest(cmd, rest, flags, { profileName: 'validate', batch: true }); // reject bad usage before any side effect
    await ensureKernelInstalled({ noFetch: Boolean(flags.noFetch), silent: true }); // single-flight provisioning
  }
  const coldLane = createLimiter(BATCH_COLD_START_LIMIT);
  const rpcLane = createLimiter(BATCH_RPC_LIMIT);

  const results = await Promise.all(names.map(async (name) => {
    const started = Date.now();
    try {
      let alive = false;
      try {
        alive = await isDaemonAlive(resolveProfilePaths(name).socketPath);
      } catch { /* reported by runProfileCommand below */ }
      const lane = alive || cmd === 'status' || cmd === 'stop' ? rpcLane : coldLane;
      const data = await lane(() => runProfileCommand(name, cmd, rest, flags, { batch: true }));
      return { profile: name, ok: true, durationMs: Date.now() - started, data };
    } catch (err) {
      return {
        profile: name,
        ok: false,
        durationMs: Date.now() - started,
        error: { code: batchErrorCode(err), message: err?.message || String(err) },
      };
    }
  }));

  const succeeded = results.filter((r) => r.ok).length;
  return {
    version: 1,
    command: cmd,
    ok: succeeded === results.length,
    summary: { total: results.length, succeeded, failed: results.length - succeeded },
    results,
  };
}

function formatMb(bytes) {
  return Number.isFinite(bytes) && bytes > 0 ? `${Math.round(bytes / (1024 * 1024))}MB` : '-';
}

/** `sb ps`: running profiles only, gathered from passive status RPCs and one process snapshot. */
async function collectPs() {
  const profiles = listProfiles();
  const probes = await Promise.all(profiles.map((p) => probeProfileDaemon(p.paths.socketPath)));
  const live = profiles
    .map((p, i) => ({ profile: p, st: probes[i].running ? probes[i].status : null }))
    .filter((entry) => entry.st);
  const chromePidOf = (st) => (st.browserRunning ? (st.browser?.pid ?? null) : null);
  const trees = await measureProcessTrees(live.flatMap(({ st }) => [st.pid, chromePidOf(st)]));
  const none = { processes: 0, rssBytes: 0, footprintBytes: null, memBytes: 0 };

  const rows = live.map(({ profile, st }) => {
    const chromePid = chromePidOf(st);
    const chrome = trees.get(chromePid) || none;
    const daemonTree = trees.get(st.pid) || none; // includes the Chrome child tree
    const activeReq = Array.isArray(st.activeRequests) ? st.activeRequests[0] : null;
    return {
      profile: profile.name,
      active: profile.active,
      state: st.state || (st.browserRunning ? 'idle' : 'sleeping'),
      daemonPid: st.pid ?? null,
      daemonMemBytes: Math.max(0, daemonTree.memBytes - chrome.memBytes),
      chromePid,
      // memBytes = physical footprint (what Activity Monitor shows); rssBytes = summed RSS, which
      // counts pages shared between Chrome helper processes several times.
      chromeMemBytes: chrome.memBytes,
      chromeRssBytes: chrome.rssBytes,
      chromeProcesses: chrome.processes,
      tabs: {
        total: st.tabsCount ?? 0,
        active: st.activeTabsCount ?? 0,
        suspended: st.suspendedTabsCount ?? 0,
      },
      takeoverActive: Boolean(st.takeoverActive),
      idleRemainingMs: st.idleRemainingMs ?? null,
      geo: st.geo || null,
      caller: activeReq?.caller?.label || st.lastCaller?.label || null,
      activeCommand: activeReq?.summary || null,
      url: st.activeUrlSanitized || null,
      displayId: st.browser?.vdisplay?.displayId ?? null,
    };
  });

  const stats = await coordinatorStats();
  return {
    version: 1,
    profiles: rows,
    totals: {
      running: rows.length,
      chromeMemBytes: rows.reduce((sum, r) => sum + r.chromeMemBytes, 0),
      chromeRssBytes: rows.reduce((sum, r) => sum + r.chromeRssBytes, 0),
    },
    // Shared overhead is reported separately so it is never double-counted per profile.
    coordinator: stats
      ? {
          running: true,
          pid: stats.coordinator.pid,
          rssBytes: stats.coordinator.rssBytes,
          displays: stats.displays,
          budget: stats.budget,
          governor: stats.governor,
        }
      : { running: false, pid: null, rssBytes: 0, displays: [], budget: null, governor: null },
  };
}

function printPs(ps) {
  if (ps.profiles.length === 0) {
    console.log('No running profiles (0 RAM).');
    return;
  }
  const rows = ps.profiles.map((r) => [
    `${r.profile}${r.active ? '*' : ''}`,
    r.daemonPid ?? '-',
    r.chromePid ?? '-',
    formatMb(r.chromeMemBytes),
    formatMb(r.chromeRssBytes),
    `${r.tabs.active}/${r.tabs.suspended}`,
    r.state,
    formatGeoRegion(r.geo),
    r.geo?.timezoneId || '-',
    r.geo?.ip || '-',
    r.caller || '-',
    r.url || '-',
  ]);
  console.log(formatTable(
    ['PROFILE', 'DAEMON', 'CHROME', 'MEM', 'RSS', 'TABS A/S', 'STATE', 'REGION', 'TIMEZONE', 'EGRESS', 'CALLER', 'URL'],
    rows,
  ));
  const c = ps.coordinator;
  if (c.running) {
    const displays = c.displays
      .map((d) => `${d.poolKey} #${d.displayId ?? '?'} x${d.leases} (${formatMb(d.memBytes)})`)
      .join(', ');
    console.log(`\nShared: coordinator pid ${c.pid} ${formatMb(c.rssBytes)} | displays: ${displays || 'none'} | Chrome total ${formatMb(ps.totals.chromeMemBytes)} of ${formatMb(c.budget?.maxBytes)} budget`);
  }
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
      const tags = [t.state === 'suspended' ? 'suspended' : 'active'];
      if (t.pinned) tags.push('pinned');
      console.log(`${t.active ? '*' : ' '} [${t.index}] [${tags.join(',')}] ${t.title || '(untitled)'} — ${t.url}`);
    }
    return;
  }
  if (cmd === 'geo' && data.geo) {
    const g = data.geo;
    const place = [g.city, g.region, g.countryCode].filter(Boolean).join(', ') || '-';
    console.log(`${data.profileName}: mode=${g.mode} status=${g.status} region=${place} timezone=${g.timezoneId || '-'} egress=${g.ip || '-'} route=${g.routeKind || '-'}`);
    if (data.restartRequired) {
      console.log(`Restart required: run "sb -p ${data.profileName} stop" and start it again so every tab and worker uses the new timezone.`);
    }
    return;
  }
  console.log(JSON.stringify(data, null, 2));
}

async function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const [cmd, ...rest] = positional;

  if (!cmd || cmd === 'help' || (flags.help && !['profile', 'vault', 'passkey', 'kernel'].includes(cmd))) {
    printHelp();
    process.exit(0);
  }

  if (cmd === 'kernel') {
    if (flags.help) {
      printKernelHelp();
      return;
    }
    await handleKernelCommand(rest, flags);
    return;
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
      if (!flags.noFetch) {
        await ensureKernelInstalled({ silent: Boolean(flags.json) });
      }
      const { runFingerprint } = await import('../src/fingerprint.mjs');
      const summary = await runFingerprint({
        remote: !flags.local,
        strict: Boolean(flags.strict),
        json: Boolean(flags.json),
      });
      if (flags.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        const { passed, failed, skipped } = summary;
        console.log(`\n${summary.ok ? '✅' : '❌'} ${passed} passed, ${failed} failed, ${skipped} skipped${skipped ? '  (⏭️  = site unreachable)' : ''}`);
      }
      process.exit(summary.ok ? 0 : 1);
    }
    await runDoctor(Boolean(flags.json), { noFetch: Boolean(flags.noFetch) });
    return;
  }

  if (cmd === 'ps') {
    const ps = await collectPs();
    if (flags.json) console.log(JSON.stringify(ps, null, 2));
    else printPs(ps);
    return;
  }

  if (cmd === 'stop' && flags.all) {
    const { stoppedNames, results, coordinatorStopped } = await stopAllProfileDaemons();

    const payload = {
      stoppedAll: true,
      count: stoppedNames.length,
      stopped: stoppedNames,
      coordinatorStopped,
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

  const targets = await resolveTargets(flags);
  if (targets.batch) {
    const report = await runBatch(targets.names, cmd, rest, flags);
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  }

  // ----- single-profile commands -----
  if (cmd === 'vault') {
    if (flags.help) {
      printVaultHelp();
      return;
    }
    await handleVaultCommand(rest, flags);
    return;
  }

  if (cmd === 'passkey' && rest[0] !== 'enroll') {
    if (flags.help) {
      printPasskeyHelp();
      return;
    }
    await handlePasskeyLocalCommand(rest, flags);
    return;
  }

  if (cmd === 'watch' || cmd === 'view') {
    if (flags.proto && flags.proto !== 'ansi' && flags.proto !== 'kitty') {
      throw new Error(`Invalid --proto "${flags.proto}": expected "ansi" or "kitty".`);
    }
    const targetProfile = resolveTargetProfile(flags);
    const daemonFlags = [];
    if (flags.visible) daemonFlags.push('--visible');
    if (flags.idleMs) daemonFlags.push('--idle-ms', String(flags.idleMs));
    if (flags.maxActiveTabs) daemonFlags.push('--max-active-tabs', String(flags.maxActiveTabs));
    // Ensure lightweight daemon is running in standby without waking Chrome if sleeping.
    await ensureDaemonRunning(targetProfile.paths, daemonFlags);
    await runWatch({
      socketPath: targetProfile.paths.socketPath,
      profileName: targetProfile.name,
      proto: flags.proto,
      maxFps: flags.fps,
    });
    return;
  }

  if (cmd === 'passkey' && flags.help) {
    printPasskeyHelp();
    return;
  }

  if (!['status', 'stop', 'geo'].includes(cmd)) {
    buildRpcRequest(cmd, rest, { ...flags, passStdin: false }, {}); // validate the command before any side effect
    // Ensure pinned Chrome kernel is installed & verified before starting daemon or launching Chrome.
    await ensureKernelInstalled({
      noFetch: Boolean(flags.noFetch),
      silent: Boolean(flags.json),
    });
  }

  const data = await runProfileCommand(targets.names[0], cmd, rest, flags);
  if (cmd === 'status' && data.running === false) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  printResult(cmd === 'passkey' ? 'passkey-enroll' : cmd, data, Boolean(flags.json));
}

main().catch((err) => {
  console.error(`Error: ${err?.message || err}`);
  process.exit(err instanceof UsageError ? 2 : 1);
});
