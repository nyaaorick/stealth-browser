# stealth-browser

**An agent-first macOS browser engine & menu bar shell — unmodified genuine Google Chrome running strictly headed in two modes: default offscreen virtual-display background mode, or foreground `--visible` mode.**

![stealth-browser demo](./assets/demo.gif)

> **Disclaimer**
>
> This project is provided **strictly for personal research, browser automation, and authorized testing**. Do not use it to violate any website's Terms of Service, bypass security controls, or perform unauthorized automation. You are solely responsible for how you use this tool.

---

## Architecture

`stealth-browser` (`sb`) wraps an **unmodified genuine Google Chrome** bundle (`EQHXZ8M8AV`, with `Contents/embedded.provisionprofile` and Widevine CDM intact) inside a lightweight Swift/AppKit menu bar shell and per-profile Unix-socket daemons:

- **Pure Two Headed Modes (No Headless Mode, Zero UA/JS Spoofing)**
  - **Virtual-Display Background Mode (default)**: leases an offscreen macOS `CGVirtualDisplay` (`runtime/bin/vdisplay`, `1440x900@2x`, Display P3, 60 Hz) from the shared display pool so genuine Google Chrome runs headed in the background with hardware Metal WebGL, Retina DPR=2, genuine window chrome (`inner < outer`), zero main-screen popups, and zero focus stealing.
  - **Foreground Mode (`--visible` / `visible: true`)**: launches directly onto your main desktop without a virtual display.
  - Headless mode and legacy CfT/UA-CH/init-script spoofing layers have been removed; websites see unmodified native Chrome.
- **Unmodified Chrome Passkeys & Security**
  - Preserves Apple iCloud Keychain / Passwords, local Touch ID (`uvpaa` + conditional mediation), Google Cloud Passkeys / Chrome Sync, and iPhone QR / hardware security keys, while keeping host `com.google.Chrome` plist isolation via a transactional host-plist journal (`LastRunAppBundlePath` restoration), Crashpad isolation (`BREAKPAD_DUMP_LOCATION`), scoped process env (no leaked shell secrets), and a `.noindex` dev kernel path + `lsregister -u` deduplication.
- **Swift Menu Bar + Floating ScreenCaptureKit Monitor (`StealthBrowser.app`)**
  - Passive virtual-display monitoring via `ScreenCaptureKit` (`SCContentFilter` scoped strictly to the selected profile's exact Chrome PID + verified managed kernel executable — zero CDP attachment, empty preview when identity cannot be verified), real-time caller attribution (`Claude Code`, `Codex`, `Antigravity`, `Cursor`, `OpenCode`, shells), one-click **Show / Hide** takeover, **Stop All**, **Install sb CLI**, Dock activation surfacing, and macOS default-browser link routing (`sb open-external`).
  - Profile pills show a live status dot (sleeping / running / working / takeover), the active default `★`, and a read-only region / timezone badge. `+` creates a profile; the actions menu offers **Edit**, **Clone** (configuration-only by default), **Delete**, **Wake / Start**, **Stop**, and **Set Active Default**. The app never triggers geo lookups.
- **Native Engine Guard & Lifecycle Resilience (`runtime/bin/engine-guard`)**
  - Detached `kqueue()` watchdog cleans up a crashed daemon's own Chrome process tree and reconciles the host plist (under the same journal lock as the JS side) even after daemon `SIGKILL` — it never touches the shared virtual display; POSIX `flock` leases serialize profile mutations; `URL` / `NSURLIsExcludedFromBackupKey` marks Crashpad and caches excluded from Time Machine; `--check-policy` surfaces forced Chrome enterprise policies; `--tree-mem` measures process-tree memory.
- **On-Demand Resource Coordinator (`src/coordinator.mjs`)**
  - **Shared virtual display pool**: one `1440x900@2x` Display P3 HiDPI display hosts every profile window (smaller windows sit inside it; `SB_VDISPLAY_SIZE=WxH` enlarges it), handed out as socket-bound refcounted leases, so 5–10+ concurrent profiles never hit Apple Silicon's display limit. Only the coordinator owns the display helper: killing one daemon cannot blank the others.
  - **Cross-profile memory governor** (`SB_MAX_TOTAL_RAM_MB`, default `4096`): sums each profile's Chrome process-tree memory (physical footprint, as in Activity Monitor; raw RSS is reported too). Above 80% it trims the oldest inactive profile's clean background tabs; above 95% it checkpoints `session-tabs.json` and hibernates the least-recently-used inactive profile. Profiles with active requests, human takeover, watchers, or uncheckpointable state (unsaved input, media, sign-in flows) are never touched, and a failed checkpoint cancels hibernation.
  - Spawned lazily by the first browser launch and exits with the last lease: after `sb stop --all` (or once every profile sleeps) **0 Chrome, 0 daemon, 0 coordinator, 0 vdisplay, 0 engine-guard** processes remain. No LaunchAgent.
- **Two-Tier Low-RAM Tab Lifecycle + Auto-Sleep (`0 RAM` Idle)**
  - Only the active tab + recent active budget (default `<= 2` active renderers) stay live inside Chrome; excess clean background tabs are automatically **suspended** (`url`, `title`, scroll position, same-origin `sessionStorage`, and non-password form drafts captured cleanly while protecting active logins, `onbeforeunload`, playing media, and pinned tabs).
  - Chrome native Memory Saver (`high_efficiency_mode`) and disabled background preloading (`net.network_prediction_options = 2`) curb background renderer bloat; `daemon.mjs` lazy-loads `patchright-core` with `--max-old-space-size=96` and auto-saves tabs to `0600` `session-tabs.json` on 3-minute idle sleep (0 RAM idle). Use `sb trim` / `sb pin` / `sb unpin` for manual control.
- **Strict Per-Profile Account Isolation**
  - Everything StealthBrowser manages lives under `profiles/<name>/` and is 100% isolated per profile: `user-data-chrome/` (cookies, storage, Chrome-saved logins), `vault.json` (passwords + TOTP), software `passkeys.json`, `geo-state.json`, `session-tabs.json`, `crashpad/`, `downloads/`, and `profile.json` (`0700` dirs, `0600` files, atomic temp+rename writes). There is no global credential store: `sb [-p <name>] vault ...` / `passkey ...` / `login` always use the target profile, and a legacy global `vault.json` / `passkeys.json` is moved once into `profiles/default/` (never overwriting an existing file).
  - **Boundary**: macOS Touch ID and Apple iCloud Keychain / Passwords are scoped to your macOS user and Apple Account, not to a StealthBrowser profile — the same is true for any Google account you sign into Chrome Sync with.
  - `sb profile clone <src> <dst>` copies configuration only; cookies, vault, passkeys and proxy credentials are copied only with `--include-secrets` and/or `--include-browser-state`.
  - Profile sockets are namespaced by the canonical state root, so separate `SB_HOME` roots never collide.
- **Network Location, Timezone & WebRTC Sync (`src/geo.mjs`)**
  - `profile.json` schema v2 adds `geoMode`: `auto` (default for new profiles) follows the network egress, `manual` uses `--tz` / `--geolocation`, `off` stays host-native. Existing v1 profiles migrate to `manual` (explicit timezone) or `off`.
  - Resolution happens **only at browser launch and on explicit `sb geo sync`** — no polling, no network-change watcher, no GUI trigger. One network plan (profile `--proxy` → `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` + `NO_PROXY` → macOS system proxy → direct/VPN) feeds both Chrome and the lookup; the egress IP is probed through that route and located via keyless HTTPS providers (`ipwho.is` → `ipapi.co` → `reallyfreegeoip.org`) with a 5-minute cache keyed by (egress IP, route). Authenticated SOCKS is rejected explicitly because Chrome cannot use it.
  - Applied natively (launch `timezoneId` + `geolocation`, CDP `Emulation.*` on sync) with zero JavaScript patching, identical in the main frame, iframes, DedicatedWorker, SharedWorker and ServiceWorker. `locale` is never changed automatically. Geolocation permission stays `prompt` unless you run `sb geo grant <origin>`. `webrtc.ip_handling_policy = disable_non_proxied_udp` is enforced after user preference merging.

---

## Requirements & Setup (Development)

Requires **Node.js >= 20**, **Xcode Command Line Tools** (`clang`, `swiftc`), and `/Applications/Google Chrome.app` on macOS Apple Silicon (`darwin/arm64`).

```sh
git clone https://github.com/nyaaorick/stealth-browser.git
cd stealth-browser
npm install
npm run sync-chrome -- --force   # stages unmodified Google Chrome.app into browser/kernel/engine.noindex/
npm run doctor
```

---

## CLI Usage (`sb`)

```sh
# Diagnose Chrome kernel integrity hashes, codesign, provisioning profile, engine-guard, policies, host plist, and vdisplay
sb doctor

# Run the in-browser fingerprint, Passkey, Widevine & bot-detection suite (virtual-display headed by default)
sb doctor --fingerprint --strict          # full local + remote detector suite
sb doctor --fingerprint --local --strict  # local checks only

# Check status without auto-starting daemon/browser
sb status

# Navigate & inspect (first command lazily boots daemon + virtual display + genuine Chrome)
sb open https://example.com
sb snapshot --max-chars 1500
sb text "h1"
sb html "main"

# Explicitly start in virtual-display background mode or foreground desktop mode
sb start
sb start --visible

# Open tabs, manage 2-tier active/suspended tabs & manually reclaim memory
sb new-tab https://example.com
sb tabs
sb switch 0
sb pin 0
sb unpin 0
sb trim --keep 1
sb close-tab 1

# Interact, evaluate JS, inspect cookies, screenshots
sb click "a"
sb fill "input[name='q']" "hello world"
sb type "textarea" "agent input"
sb press Enter
sb wait 500
sb eval "navigator.userAgentData.brands"
sb cookies
sb screenshot ./page.png --full

# Terminal live viewer (ANSI TrueColor or Kitty graphics)
sb watch --fps 6 --proto ansi

# Human-in-the-loop takeover (move window onscreen for Passkey / 2FA, or push back to virtual display)
sb show
sb hide
sb open-external https://example.com

# Smart login, local credential vault (Apple Passwords / Chrome CSV / TOTP), and software Passkeys
sb login --user me@example.com --pass "secret" --totp-secret JBSWY3DPEHPK3PXP --save
sb login                          # zero-arg auto-login via saved vault + software passkey
sb vault import ./passwords.csv   # Apple Passwords / Chrome / 1Password / Bitwarden CSV
sb vault list
sb vault totp example.com
sb passkey enroll
sb passkey list

# Gracefully close Chrome, release the shared display lease, restore host plist, exit daemon (0 RAM)
sb stop
sb stop --all
```

### Controlling One or Many Profiles

```sh
sb -p work open https://example.com          # one profile; never changes the active default
SB_PROFILE_NAME=work sb status               # same, via environment (a missing profile is an error)

sb -p a,b,c start                            # several profiles in parallel (4 cold starts / 8 RPCs at a time)
sb --profiles a,b,c tabs
sb --all-running status                      # every running profile; sleeping ones are not woken
sb -p a,b screenshot './shot-{profile}.png'  # batch screenshots need a per-profile path

sb ps                                        # running profiles: PIDs, Chrome memory, tabs, state, geo, caller, URL
sb ps --json                                 # plus shared coordinator / virtual display overhead
```

Batch commands print input-ordered JSON `{ version: 1, command, ok, summary: { total, succeeded, failed }, results: [{ profile, ok, durationMs, data | error }] }` and exit `0` (all ok), `1` (a target failed) or `2` (invalid usage). Streaming, interactive and credential commands (`watch`, `login`, `vault`, `passkey`, `open-external`) are single-profile only. Mutating commands are serialized per profile, and blocked during human takeover unless `--force` is passed.

### Multi-Profile Management (`sb profile`)

```sh
sb profile list
sb profile create work --tz America/New_York --locale en-US --window-size 1440x900 --theme-color '#2A6FDB' --notes "Work"
sb profile create jp-shop --proxy http://user:pass@127.0.0.1:8080 --geo auto --locale ja-JP --download-dir ~/Downloads/jp
sb profile ensure ci-bot --geo off            # idempotent create; never starts Chrome
sb profile use work
sb -p jp-shop open https://example.com
sb profile update jp-shop --proxy none --theme-color none --pref browser.show_home_button=true
sb profile clone work work-staging            # configuration only
sb profile clone work work-copy --include-secrets --include-browser-state
sb profile rm work-staging

sb -p jp-shop geo status                      # mode, region, timezone, egress IP (no lookup)
sb -p jp-shop geo sync                        # re-resolve now; reports restartRequired if a restart is needed
sb -p jp-shop geo grant https://maps.example.com
sb -p jp-shop geo revoke https://maps.example.com
```

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `SB_HOME` | `~/Library/Application Support/StealthBrowser` (packaged) / `./runtime` (dev) | Override writable state root |
| `SB_SOCKET_DIR` | `/tmp/sb-<uid>` (packaged) / `<SB_HOME>/profiles` (dev) | Override Unix socket root (< 104 UTF-8 bytes) |
| `SB_IDLE_TIMEOUT_MS` | `180000` (3 min) | Idle timeout before saving session tabs (`0600`) and exiting to 0 RAM |
| `SB_MAX_ACTIVE_TABS` | `2` | Maximum live Chrome tab renderers before oldest clean tabs auto-suspend |
| `SB_PROFILE_NAME` | active profile (`default`) | Override target profile name |
| `SB_MAX_TOTAL_RAM_MB` | `4096` | Cross-profile Chrome memory budget (trim above 80%, hibernate above 95%) |
| `SB_VDISPLAY_SIZE` | `1440x900` | Size of the shared virtual display (raise it for larger profile windows) |
| `SB_MAX_VDISPLAYS` | `2` | Maximum virtual displays in the pool (a second one may lose Display P3) |
| `SB_WATCH_PROTO` | `ansi` | Default terminal protocol for `sb watch` (`ansi` or `kitty`) |

---

## Node.js API

```js
import {
  launch,
  browserInfo,
  createBackgroundTab,
  showBrowserWindow,
  hideBrowserWindow,
  closeBrowserGracefully,
} from './index.mjs';

// Launches headed genuine Chrome on the shared offscreen macOS CGVirtualDisplay by default (pass { visible: true } for main screen)
const ctx = await launch('./runtime/profiles/default/user-data-chrome');
console.log(browserInfo());

const bgTab = await createBackgroundTab(ctx, 'https://example.com/');
console.log(await bgTab.title());

await showBrowserWindow(ctx);
await hideBrowserWindow(ctx);
await closeBrowserGracefully(ctx);
```

---

## Build, Test & DMG Packaging

```sh
# Sync & cryptographically verify unmodified Chrome kernel
npm run sync-chrome
npm run sync-chrome:check

# Run isolation, credential migration, batch RPC / sb ps, shared display pool + watchdog survival,
# geo route / cache / native worker consistency, WebRTC prefs, memory governor and 0-RAM sleep tests
npm test

# Build StealthBrowser.app, sign outer binaries (3K364SBQT3 + Hardened Runtime) while preserving Chrome (EQHXZ8M8AV),
# run the full strict fingerprint release gate, and output signed dist/StealthBrowser.dmg.
# Stop running profiles and the menu bar app first so extra virtual displays cannot cost Display P3:
~/.local/bin/sb stop --all || true; pkill -x StealthBrowser || true
npm run build:dmg
```

---

## License

[MIT](./LICENSE)
