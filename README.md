<div align="center">

<img src="./assets/icon.png" width="92" alt="Stealth Pilot" />

# Stealth Pilot

**An agent-first macOS browser engine & menu bar shell — unmodified genuine Google Chrome running on an offscreen virtual display, with ScreenCaptureKit live preview, instant human takeover, and 0 MB idle sleep.**

[![Release](https://img.shields.io/github/v/release/nyaaorick/stealth-browser?style=flat-square&color=FF703D&labelColor=1B2029)](https://github.com/nyaaorick/stealth-browser/releases/latest)
[![Apple Notarized](https://img.shields.io/badge/Apple-Notarized%20%26%20Stapled-1B2029?style=flat-square&labelColor=1B2029&color=1B2029)](https://github.com/nyaaorick/stealth-browser/releases/latest)
[![Homebrew Cask](https://img.shields.io/badge/Homebrew-Cask-FF703D?style=flat-square&labelColor=1B2029)](https://github.com/nyaaorick/homebrew-tap)
[![Platform](https://img.shields.io/badge/macOS-Apple%20Silicon-1B2029?style=flat-square&labelColor=1B2029)](https://github.com/nyaaorick/stealth-browser/releases/latest)
[![Engine](https://img.shields.io/badge/Engine-Genuine%20Chrome-1B2029?style=flat-square&labelColor=1B2029)](#architecture)
[![License](https://img.shields.io/badge/License-MIT-1B2029?style=flat-square&labelColor=1B2029)](./LICENSE)
[![Stars](https://img.shields.io/github/stars/nyaaorick/stealth-browser?style=flat-square&color=1B2029&labelColor=1B2029)](https://github.com/nyaaorick/stealth-browser/stargazers)

[Download macOS DMG](https://github.com/nyaaorick/stealth-browser/releases/latest) · [Homebrew Cask](https://github.com/nyaaorick/homebrew-tap) · [Website](https://nyaaorick.github.io/stealth-browser/) · [Quick Start](#quick-start) · [Use with AI Agents](#use-with-ai-agents) · [Architecture](#architecture) · [简体中文](./README.zh-CN.md)

<br />

<img src="./assets/demo.gif" width="820" alt="Stealth Pilot CLI and menu bar demo" />

</div>

---

## Why Stealth Pilot?

Most browser automation setups force an ugly trade-off: **headless browsers** leak automation signals, break WebGL/Passkeys, and run blind; **headed automation** steals your keyboard focus and covers your screen; **cloud browser SaaS** adds latency, remote billing, and credential exposure.

**Stealth Pilot (`sb`)** runs an **unmodified genuine Google Chrome** binary (`EQHXZ8M8AV`, with `embedded.provisionprofile` and Widevine CDM intact) on a shared offscreen macOS `CGVirtualDisplay` (`1440×900@2x`, Display P3) — strictly local, zero UA/JS spoofing, and zero MB when idle.

| Capability | Stealth Pilot | Headless Playwright / Puppeteer | Cloud Browser SaaS |
| --- | --- | --- | --- |
| **Browser Binary & GPU** | Unmodified Google Chrome + Metal Display P3 (`DPR=2`) | Headless shell / stripped flags / software WebGL | Remote container Chrome |
| **Screen & Focus Stealing** | Zero popups — parked on offscreen `CGVirtualDisplay` | None, or pops windows over your desktop | Remote only |
| **Live Preview** | Passive `ScreenCaptureKit` menu bar / floating window (0 CDP attach) | Manual screenshots or DevTools | WebRTC / VNC stream |
| **Passkeys, Touch ID & Media** | Apple iCloud Keychain, Touch ID (`uvpaa`), Mic & Camera | Broken / mocked keychain | No local Touch ID / iCloud |
| **Human Takeover (2FA / Captcha)** | 1-click **Show on Desktop** or **Take Over on Virtual Display** | Restart headed or complex workarounds | Slow browser relay |
| **Profile & Geo Isolation** | Strictly scoped `profiles/<name>/` + egress Geo/Timezone/WebRTC sync | Manual `userDataDir` plumbing | Per-session billing |
| **Idle Memory & Privacy** | Auto-checkpoints tabs and exits to **0 MB RAM** · 100% local MIT | Long-lived Node / Chromium processes | Hosted / usage-based |

---

## Quick Start

### Option 1: Homebrew Cask (Recommended)

Install **`Stealth Pilot.app`** and link the **`sb`** CLI automatically in one command:

```sh
brew install --cask nyaaorick/tap/stealth-pilot
```

Launch **Stealth Pilot** from `/Applications`, open the **Gear** menu → **Install Chrome Kernel** (or run any `sb` command) to fetch and SHA-256 verify genuine Google Chrome (`EQHXZ8M8AV`), and use **Gear menu → Check for Updates…** for built-in **Sparkle 2** automatic updates.

```sh
sb open https://example.com
sb snapshot --max-chars 1500
sb show          # bring Chrome onto your desktop for 2FA / Passkeys
sb hide          # return Chrome to the offscreen virtual display
sb stop          # checkpoint tabs and exit to 0 MB RAM
```

### Option 2: Direct macOS DMG

1. Download the latest DMG (`Stealth-Pilot-*-arm64.dmg` / `Stealth Pilot.dmg`) from [**GitHub Releases**](https://github.com/nyaaorick/stealth-browser/releases/latest).
2. Drag **`Stealth Pilot.app`** into `/Applications` and launch it from the menu bar.
3. Click the **Gear** menu → **Install sb CLI** to link `/usr/local/bin/sb`.

> **Note:** `Stealth Pilot.app` and the release DMG are Developer ID signed (`3K364SBQT3`) with Hardened Runtime, Apple Notarized & Stapled for Gatekeeper, and Sparkle Ed25519 verified for automatic updates.

### Option 3: From Source

Requires **Node.js >= 20**, **Xcode Command Line Tools** (`clang`, `swiftc`), and `/Applications/Google Chrome.app` on macOS Apple Silicon (`darwin/arm64`).

```sh
git clone https://github.com/nyaaorick/stealth-browser.git
cd stealth-browser
npm install
npm run sync-chrome -- --force   # stages unmodified Google Chrome.app into browser/kernel/engine.noindex/
npm run doctor
```

---

## Use with AI Agents

`sb` is built for coding and computer-use agents (**Claude Code**, **Codex**, **Cursor**, **OpenCode**, **Antigravity**). Drop this snippet into your `CLAUDE.md` or `AGENTS.md`:

```markdown
## Browser Automation (`sb`)
- Use `sb open <url>` to navigate (lazily starts Chrome on an offscreen virtual display).
- Inspect pages with `sb snapshot --max-chars 1500`, `sb text <selector>`, or `sb screenshot ./shot.png`.
- Interact via `sb click <selector>`, `sb fill <selector> <value>`, `sb type`, `sb press <key>`.
- For manual 2FA, login, or Passkey prompts, run `sb show` (and `sb hide` when done).
- Run `sb stop` (or `sb stop --all`) after finishing to save session tabs and return to 0 MB RAM.
```

The menu bar monitor automatically attributes live commands back to their caller (`Claude Code`, `Codex`, `Antigravity`, `Cursor`, `OpenCode`, or shell), lets you pause automation for **Show on Desktop** or **Take Over on Virtual Display**, and protects active human input from accidental agent mutations.

---

## Architecture

```mermaid
flowchart LR
  Agents["AI Agents & CLI<br/>Claude Code · Codex · Cursor · sb"] -->|"Unix Socket NDJSON RPC"| Daemon["Per-Profile Daemon<br/>src/daemon.mjs (Lazy Auto-Sleep)"]
  Daemon -->|"Lease Virtual Display + RAM Budget"| Coord["Resource Coordinator<br/>src/coordinator.mjs + vdisplay"]
  Daemon -->|"patchright-core (No Runtime.enable Leak)"| Chrome["Unmodified Google Chrome<br/>EQHXZ8M8AV · Metal Display P3"]
  Guard["Native Engine Guard<br/>kqueue Watchdog + flock"] -.->|"Reaps Orphans & Restores Host Plist"| Chrome
  App["Stealth Pilot.app<br/>SwiftUI Menu Bar + Floating Panel"] -->|"ScreenCaptureKit (0 CDP Attach)"| Chrome
```

- **Two Pure Headed Modes (Zero UA/JS Spoofing)**: Defaults to an offscreen `CGVirtualDisplay` (`1440×900@2x`, Display P3, 60 Hz) for real Metal WebGL, Retina `DPR=2`, and natural window chrome (`inner < outer`) without stealing focus; pass `--visible` / `visible: true` to launch directly on your desktop. Headless mode and legacy JS spoofing layers are completely removed.
- **Unmodified Chrome Passkeys, Media & Host Isolation**: Preserves Apple iCloud Keychain / Passwords, local Touch ID (`uvpaa`), Google Cloud Passkeys / Chrome Sync, and macOS TCC Microphone & Camera access (`audio-input` / `camera` entitlements), while isolating `com.google.Chrome` (`LastRunAppBundlePath` transactional journal), Crashpad (`BREAKPAD_DUMP_LOCATION`), and scoped env vars (never leaking shell API keys).
- **Floating ScreenCaptureKit Monitor & Virtual Takeover**: Passive `SCContentFilter` preview verified against the profile's exact Chrome PID and kernel executable (zero CDP attachment). Supports **Show on Desktop**, **Take Over on Virtual Display** (seamless mouse warping and Cadence/ABC input-source switching inside the preview), profile switching, and default-browser link routing (`sb open-external`).
- **Shared Virtual Display Pool & Memory Governor**: `src/coordinator.mjs` shares one HiDPI Display P3 virtual display across concurrent profiles (avoiding Apple Silicon display limits) and tracks Chrome process-tree footprint (`SB_MAX_TOTAL_RAM_MB`, default `4096`): trims clean background tabs above 80% and checkpoints + hibernates idle profiles above 95%. Exits to **0 processes** when all profiles sleep.
- **Two-Tier Low-RAM Tabs & 0 MB Idle Sleep**: Keeps at most 2 active renderers live by default (`SB_MAX_ACTIVE_TABS`); suspends excess clean tabs with state capture (protecting logins, forms, `onbeforeunload`, playing media, and pinned tabs), and auto-checkpoints to `0600` `session-tabs.json` on 3-minute idle sleep.
- **Strict Per-Profile Isolation & Native Geo/WebRTC Sync**: Each profile stores its own `user-data-chrome/`, `vault.json` (passwords + TOTP), software `passkeys.json`, `geo-state.json`, `session-tabs.json`, `crashpad/`, and `downloads/` under `0700`/`0600` permissions. `geoMode: auto` probes egress IP through the profile's proxy/VPN route at launch (or `sb geo sync`) and applies native timezone + geolocation across frames and workers while enforcing `webrtc.ip_handling_policy = disable_non_proxied_udp`.

---

## Reference & Guides

<details>
<summary><strong>Full CLI Command Reference (<code>sb</code>)</strong></summary>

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

</details>

<details>
<summary><strong>Multi-Profile Concurrency, Batch RPC & Geo Management</strong></summary>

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

Batch commands print input-ordered JSON `{ version: 1, command, ok, summary: { total, succeeded, failed }, results: [{ profile, ok, durationMs, data | error }] }` and exit `0` (all ok), `1` (a target failed) or `2` (invalid usage). Streaming, interactive and credential commands (`watch`, `login`, `vault`, `passkey`, `open-external`) are single-profile only. Mutating commands are serialized per profile. Desktop takeover accepts `--force`; in-preview virtual takeover blocks agent mutations even with `--force` (except an explicit forced stop).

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

</details>

<details>
<summary><strong>Environment Variables</strong></summary>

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

</details>

<details>
<summary><strong>Node.js API</strong></summary>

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

</details>

<details>
<summary><strong>Build, Test & DMG Packaging</strong></summary>

```sh
# Fetch pinned Sparkle 2 framework & signing tools
npm run sparkle:fetch

# Sync & cryptographically verify unmodified Chrome kernel
npm run sync-chrome
npm run sync-chrome:check

# Run isolation, credential migration, batch RPC / sb ps, shared display pool + watchdog survival,
# geo route / cache / native worker consistency, WebRTC prefs, memory governor and 0-RAM sleep tests
npm test

# Build Stealth Pilot.app (with Sparkle.framework), sign outer binaries (3K364SBQT3 + Hardened Runtime)
# while preserving Chrome (EQHXZ8M8AV), run the strict fingerprint gate, and output Stealth-Pilot-<version>-arm64.dmg.
# Stop running profiles and the menu bar app first so extra virtual displays cannot cost Display P3:
/usr/local/bin/sb stop --all || true; pkill -x StealthBrowser || true
npm run build:dmg

# Store Apple notarization credentials once, then build + notarize + sign appcast + publish release + bump Homebrew tap:
xcrun notarytool store-credentials "StealthBrowser-Notary" --apple-id "<apple-id>" --team-id "3K364SBQT3"
npm run release:macos -- --notarize --publish
```

</details>

---

## Contributing & Security

Contributions, bug reports, and ideas are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) and [SECURITY.md](./SECURITY.md).

> **Disclaimer:** This project is provided **strictly for personal research, browser automation, and authorized testing**. Do not use it to violate any website's Terms of Service, bypass security controls, or perform unauthorized automation. You are solely responsible for how you use this tool.

Licensed under the [MIT License](./LICENSE).
