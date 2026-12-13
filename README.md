# stealth-browser

**An agent-first CLI browser & automation runtime — real headed Chrome on an offscreen virtual display, low-leakage driver, full-chain fingerprint alignment, and zero-RAM auto-sleep.**

![stealth-browser demo](./assets/demo.gif)

> **Disclaimer**
>
> This project is provided **strictly for educational, research, and authorized testing purposes** (browser automation architecture, Client Hints, and fingerprint consistency testing). Do not use it to violate any website's Terms of Service, bypass security controls, or perform unauthorized automation. You are solely responsible for how you use this tool.

---

## Why stealth-browser?

Most everyday web tasks for AI agents break on brittle headless browsers or interrupt your desktop with pop-up Chrome windows. `stealth-browser` (`sb`) gives coding agents and automation scripts a clean, reliable browser that stays completely out of your way:

- **Agent-First CLI for Daily Web Work**
  Zero-dependency CLI (`bin/cli.mjs`) designed for shell-driven agents and scripts: navigate pages, extract compact structured `snapshot`s (headings, interactive selectors, visible text), click, fill/type forms, press keys, run JS, manage background tabs, inspect cookies, and capture screenshots with persistent sessions.
- **True Headed Mode on an Offscreen Virtual Display**
  On macOS, a prebuilt `CGVirtualDisplay` helper (`./runtime/bin/vdisplay`, 53 KB) attaches an invisible offscreen monitor (`1440x900@2x`). Chrome runs in **real headed mode** — hardware Metal GPU, Retina DPR=2, Display P3, genuine window chrome (`inner < outer`), and Widevine CDM — with **zero popups on your main screen and zero focus stealing**, avoiding headless-browser artifacts and reducing false-positive bot flags on routine sites.
- **Low-Leakage Driver + Full-Chain Fingerprint Alignment**
  Driven by `patchright-core` (Playwright-compatible API with the main-frame `Runtime.enable` leak patched out), combined with minimal CDP gap-fills:
  - Browser-level `Emulation.setUserAgentOverride` aligns User-Agent and Client Hints (`Google Chrome` + Chromium GREASE brands, `formFactors: ["Desktop"]`, host `platformVersion`/arch) consistently across **pages, OOPIFs, popups, DedicatedWorkers, SharedWorkers, and ServiceWorkers**.
  - Host-faithful Chrome defaults and natural window geometry.
  - Background tab creation via CDP `Target.createTarget({ background: true })` and graceful teardown via `Browser.close`.
- **Multi-Profile Isolation (L1 + L2)**
  Run multiple independent accounts concurrently with zero state bleed. Each profile gets its own isolated Chromium `user-data/` directory (cookies, history, logins, storage), Unix domain socket, daemon process, and distinct macOS `CGVirtualDisplay` serial (**L1**), plus per-profile proxy, IANA timezone, BCP-47 locale, and window size (**L2**).
- **Live Terminal Viewer (`sb watch`)**
  Attach a lightweight, read-only terminal preview (`ANSI` TrueColor half-blocks by default, or optional Kitty graphics via `--proto kitty`) to observe what an agent is doing offscreen in real time. Pressing `q`, `Esc`, or `Ctrl+C` detaches immediately without closing the browser.
- **Human-in-the-Loop Takeover (`sb show` / `sb hide`)**
  Pull the real Chrome window from its offscreen virtual display onto your main screen whenever manual password, passkey, or 2FA input is needed, then push it right back offscreen with `sb hide`.
- **Lazy-Start, Auto-Sleep Daemon (0 RAM Idle)**
  The CLI talks to a lightweight per-profile background daemon over a Unix Domain Socket (`./runtime/profiles/<name>/daemon.sock`). It starts lazily on the first browser command and automatically closes Chrome, destroys the virtual display, and exits back to **0 RAM** after 10 minutes of inactivity (paused while a `watch` viewer is attached).
- **Self-Contained Single-Kernel Runtime**
  Ships a locked Chrome for Testing `159.0.8154.6` (Playwright rev `1255`) declared in [`runtime/cft/manifest.json`](./runtime/cft/manifest.json) — no host Chrome scanning and no Xcode/clang compilation required. Only the single >100 MB `Google Chrome for Testing Framework` binary (244.6 MiB, adhoc sealed for `codesign --verify --deep --strict`) is `.gitignore`d and hosted as a gzipped GitHub Release asset (~113 MiB), automatically downloaded and SHA-256 verified to its exact path on `npm install`, `git pull` (via `.githooks`), `npm run doctor`, or first launch.

---

## Installation

Requires **Node.js >= 20** (macOS Apple Silicon `darwin/arm64` for the bundled CfT + `CGVirtualDisplay` virtual-display mode).

```sh
git clone https://github.com/nyaaorick/stealth-browser.git
cd stealth-browser
npm install
npm run doctor
```

`npm install` installs `patchright-core`, automatically downloads and SHA-256 verifies the release-hosted `Google Chrome for Testing Framework` into its exact `.app` bundle path, and configures local `.githooks` so future `git pull` / `git checkout` / `git rebase` operations stay in sync automatically.

---

## CLI Usage

```sh
# Diagnose bundled CfT, release asset SHA-256, codesign --strict seal, vdisplay, and daemon (no browser launch)
node bin/cli.mjs doctor

# Run the in-browser fingerprint & bot-detection regression suite (virtual-display headed by default)
node bin/cli.mjs doctor --fingerprint          # full suite (36 checks; unreachable remote sites are skipped)
node bin/cli.mjs doctor --fingerprint --local  # local + httpbin checks only (23 checks)

# Check daemon/browser status without triggering lazy-start
node bin/cli.mjs status

# Navigate and inspect (first command lazily boots daemon + offscreen virtual display + CfT)
node bin/cli.mjs open https://news.ycombinator.com
node bin/cli.mjs snapshot --max-chars 1500
node bin/cli.mjs text "h1"
node bin/cli.mjs html "main"

# Open a background tab without stealing focus
node bin/cli.mjs new-tab https://example.com
node bin/cli.mjs tabs
node bin/cli.mjs switch 0
node bin/cli.mjs close-tab 1

# Interact, evaluate JS, inspect cookies, and take screenshots
node bin/cli.mjs click "a"
node bin/cli.mjs fill "input[name='q']" "hello world"
node bin/cli.mjs type "textarea" "agent input"
node bin/cli.mjs press Enter
node bin/cli.mjs wait 500
node bin/cli.mjs eval "navigator.userAgentData.brands"
node bin/cli.mjs cookies
node bin/cli.mjs screenshot ./page.png --full

# Gracefully close Chrome (CDP Browser.close), tear down virtual display, and exit daemon (0 RAM)
node bin/cli.mjs stop
node bin/cli.mjs stop --all                    # stop all running profile daemons
```

### Multi-Profile Isolation (L1 + L2)

Each profile isolates both browser state (cookies, logins, cache, daemon, and offscreen virtual display) and Playwright-native environment settings (proxy, timezone, locale, window size):

```sh
# Create isolated profiles with optional L2 settings
node bin/cli.mjs profile create work --tz America/New_York --locale en-US --window-size 1440x900 --notes "Work account"
node bin/cli.mjs profile create jp-shop --proxy socks5://user:pass@127.0.0.1:1080 --tz Asia/Tokyo --locale ja-JP

# List profiles (* = active, live daemon status, redacted proxy credentials)
node bin/cli.mjs profile list

# Switch the sticky default profile, or target any profile ad hoc with -p / --profile
node bin/cli.mjs profile use work
node bin/cli.mjs -p jp-shop open https://example.com
node bin/cli.mjs -p jp-shop status

# Update or clear ("none") L2 settings, clone a stopped profile, or delete one
node bin/cli.mjs profile update jp-shop --proxy none --window-size 1280x800
node bin/cli.mjs profile clone work work-staging
node bin/cli.mjs profile rm work-staging

# Stop a single profile or every running profile at once
node bin/cli.mjs -p jp-shop stop
node bin/cli.mjs stop --all
```

### Live Terminal Viewer (`sb watch`)

Stream a lightweight, read-only live preview of what an agent is doing on the offscreen virtual display directly inside your terminal (alias: `sb view`):

```sh
# Watch the active profile (or target one with -p <name>)
node bin/cli.mjs watch
node bin/cli.mjs -p work watch --fps 6 --proto ansi   # default TrueColor half-block renderer
node bin/cli.mjs -p work watch --proto kitty          # Kitty Graphics Protocol (Ghostty / Kitty / WezTerm)
```

`sb watch` connects without waking Chrome if the profile is sleeping and automatically starts streaming frames as soon as an agent opens a page or switches tabs. Press `q`, `Esc`, or `Ctrl+C` to detach without interrupting the browser.

### Human-in-the-Loop Takeover (`sb show` / `sb hide`)

Need to enter a password, hardware key, or 2FA code manually? Move the real Chrome window from its offscreen virtual display onto your main desktop, interact normally, and send it back offscreen when done:

```sh
# Bring the real Chrome window onto the main screen and focus it
node bin/cli.mjs show
node bin/cli.mjs -p work show

# Push the Chrome window back onto the offscreen virtual display
node bin/cli.mjs hide
node bin/cli.mjs -p work hide
```

Pass `--json` to any command for machine-readable output. You can also expose `sb` / `stealth-browser` globally with `npm link`.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `SB_IDLE_TIMEOUT_MS` | `600000` (10 min) | Idle timeout before auto-closing browser, virtual display, and daemon |
| `SB_PROFILE_NAME` | active profile (`default`) | Override the default profile name for CLI invocations |
| `SB_PROFILES_DIR` | `./runtime/profiles` | Base directory for isolated L1/L2 profiles |
| `SB_WATCH_PROTO` | `ansi` | Default terminal protocol for `sb watch` (`ansi` or `kitty`) |
| `SB_SOCKET` | per-profile `daemon.sock` | Legacy override for Unix Domain Socket path (when `-p` is omitted) |
| `SB_PROFILE` | per-profile `user-data` | Legacy override for Chrome user-data directory (when `-p` is omitted) |
| `SB_SKIP_DOWNLOAD` | unset | Set to `1` to skip automatic GitHub Release asset download during `postinstall` |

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

// Automatically ensures the release-hosted CfT Framework is synced, then launches
// headed Chrome on the offscreen macOS CGVirtualDisplay (zero focus steal).
const ctx = await launch('./runtime/profiles/default/user-data');
console.log(browserInfo());

const bgTab = await createBackgroundTab(ctx, 'https://example.com/');
console.log(await bgTab.title());

// Optional human-in-the-loop takeover: move Chrome onto the main screen, then back offscreen.
await showBrowserWindow(ctx);
await hideBrowserWindow(ctx);

// Sends CDP Browser.close and tears down the virtual display (0 RAM).
await closeBrowserGracefully(ctx);
```

---

## Maintenance & Kernel Upgrades

- **Sync or re-verify the release-hosted Framework binary manually:**
  ```sh
  npm run fetch-cft
  ```
- **Upgrade bundled Chrome for Testing:**
  1. Replace `./runtime/cft/` with the new build and update `./runtime/cft/manifest.json`.
  2. Re-sign the bundle adhoc so `codesign --verify --deep --strict` passes:
     ```sh
     npm run resign
     ```
  3. Compress and publish the signed Framework binary to GitHub Releases and refresh `manifest.json` metadata:
     ```sh
     npm run cft:release
     ```
- **Rebuild the macOS virtual-display helper** (only needed if you edit [`native/vdisplay.m`](./native/vdisplay.m)):
  ```sh
  clang -fobjc-arc -O2 -Wall -framework Foundation -framework CoreGraphics -framework AppKit native/vdisplay.m -o runtime/bin/vdisplay
  ```

---

## License

[MIT](./LICENSE)
