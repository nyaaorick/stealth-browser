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
  - **Virtual-Display Background Mode (default)**: attaches an offscreen macOS `CGVirtualDisplay` (`runtime/bin/vdisplay`, `1440x900@2x`, Display P3, 60 Hz) so genuine Google Chrome runs headed in the background with hardware Metal WebGL, Retina DPR=2, genuine window chrome (`inner < outer`), zero main-screen popups, and zero focus stealing.
  - **Foreground Mode (`--visible` / `visible: true`)**: launches directly onto your main desktop without a virtual display.
  - Headless mode and legacy CfT/UA-CH/init-script spoofing layers have been removed; websites see unmodified native Chrome.
- **Unmodified Chrome Passkeys & Security**
  - Preserves Apple iCloud Keychain / Passwords, local Touch ID (`uvpaa` + conditional mediation), Google Cloud Passkeys / Chrome Sync, and iPhone QR / hardware security keys, while keeping host `com.google.Chrome` plist isolation via a transactional host-plist journal (`LastRunAppBundlePath` restoration), Crashpad isolation (`BREAKPAD_DUMP_LOCATION`), scoped process env (no leaked shell secrets), and a `.noindex` dev kernel path + `lsregister -u` deduplication.
- **Swift Menu Bar + Floating ScreenCaptureKit Monitor (`StealthBrowser.app`)**
  - Passive virtual-display monitoring via `ScreenCaptureKit` (`SCContentFilter` scoped strictly to each profile's Chrome PID — zero extra CDP attachment), real-time caller attribution (`Claude Code`, `Codex`, `Antigravity`, `Cursor`, `OpenCode`, shells), one-click **Show / Hide** takeover, **Stop All**, **Install sb CLI**, Dock activation surfacing, and macOS default-browser link routing (`sb open-external`).
- **Native Engine Guard & Lifecycle Resilience (`runtime/bin/engine-guard`)**
  - Detached `kqueue()` watchdog cleans up orphaned Chrome/`vdisplay` processes and reconciles host plist even after daemon `SIGKILL`; POSIX `flock` leases serialize profile mutations; `URL` / `NSURLIsExcludedFromBackupKey` marks Crashpad and caches excluded from Time Machine; `--check-policy` surfaces forced Chrome enterprise policies.
- **Two-Tier Low-RAM Tab Lifecycle + Auto-Sleep (`0 RAM` Idle)**
  - Only the active tab + recent active budget (default `<= 2` active renderers) stay live inside Chrome; excess clean background tabs are automatically **suspended** (`url`, `title`, scroll position, same-origin `sessionStorage`, and non-password form drafts captured cleanly while protecting active logins, `onbeforeunload`, playing media, and pinned tabs).
  - Chrome native Memory Saver (`high_efficiency_mode`) and disabled background preloading (`net.network_prediction_options = 2`) curb background renderer bloat; `daemon.mjs` lazy-loads `patchright-core` with `--max-old-space-size=96` and auto-saves tabs to `0600` `session-tabs.json` on 3-minute idle sleep (0 RAM idle). Use `sb trim` / `sb pin` / `sb unpin` for manual control.
- **Isolated Multi-Profile Storage (`user-data-chrome/`)**
  - Each profile isolates L1 state (`user-data-chrome/`, `crashpad/`, `downloads/`, `.profile.lock`, `daemon.pid`, `profile.json`, namespaced `CGVirtualDisplay` serial) and L2 settings (`proxy`, `tz`, `locale`, `windowSize`, `downloadDir`, `themeColor`, managed `Default/Preferences` / `Local State`).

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

# Gracefully close Chrome, teardown virtual display, restore host plist, exit daemon (0 RAM)
sb stop
sb stop --all
```

### Multi-Profile Management (`sb profile`)

```sh
sb profile list
sb profile create work --tz America/New_York --locale en-US --window-size 1440x900 --theme-color '#2A6FDB' --notes "Work"
sb profile create jp-shop --proxy socks5://user:pass@127.0.0.1:1080 --tz Asia/Tokyo --locale ja-JP --download-dir ~/Downloads/jp
sb profile use work
sb -p jp-shop open https://example.com
sb profile update jp-shop --proxy none --theme-color none --pref browser.show_home_button=true
sb profile clone work work-staging
sb profile rm work-staging
```

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `SB_HOME` | `~/Library/Application Support/StealthBrowser` (packaged) / `./runtime` (dev) | Override writable state root |
| `SB_SOCKET_DIR` | `/tmp/sb-<uid>` (packaged) / `<SB_HOME>/profiles` (dev) | Override Unix socket root (< 104 UTF-8 bytes) |
| `SB_IDLE_TIMEOUT_MS` | `180000` (3 min) | Idle timeout before saving session tabs (`0600`) and exiting to 0 RAM |
| `SB_MAX_ACTIVE_TABS` | `2` | Maximum live Chrome tab renderers before oldest clean tabs auto-suspend |
| `SB_PROFILE_NAME` | active profile (`default`) | Override target profile name |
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

// Launches headed genuine Chrome on offscreen macOS CGVirtualDisplay by default (pass { visible: true } for main screen)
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

# Run isolation, manifest security, flock, host plist, headless-removal & SIGKILL watchdog fault-injection tests
npm test

# Build StealthBrowser.app, sign outer binaries (3K364SBQT3 + Hardened Runtime) while preserving Chrome (EQHXZ8M8AV),
# run full 46-check fingerprint release gate, and output signed dist/StealthBrowser.dmg
npm run build:dmg
```

---

## License

[MIT](./LICENSE)
