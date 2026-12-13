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
- **Lazy-Start, Auto-Sleep Daemon (0 RAM Idle)**
  The CLI talks to a lightweight background daemon over a Unix Domain Socket (`./runtime/daemon.sock`). It starts lazily on the first browser command and automatically closes Chrome, destroys the virtual display, and exits back to **0 RAM** after 10 minutes of inactivity.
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
```

Pass `--json` to any command for machine-readable output. You can also expose `sb` / `stealth-browser` globally with `npm link`.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `SB_IDLE_TIMEOUT_MS` | `600000` (10 min) | Idle timeout before auto-closing browser, virtual display, and daemon |
| `SB_SOCKET` | `./runtime/daemon.sock` | Custom Unix Domain Socket path |
| `SB_PROFILE` | `./runtime/profile` | Persistent Chrome user-data directory |
| `SB_SKIP_DOWNLOAD` | unset | Set to `1` to skip automatic GitHub Release asset download during `postinstall` |

---

## Node.js API

```js
import {
  launch,
  browserInfo,
  createBackgroundTab,
  closeBrowserGracefully,
} from './index.mjs';

// Automatically ensures the release-hosted CfT Framework is synced, then launches
// headed Chrome on the offscreen macOS CGVirtualDisplay (zero focus steal).
const ctx = await launch('./runtime/profile');
console.log(browserInfo());

const bgTab = await createBackgroundTab(ctx, 'https://example.com/');
console.log(await bgTab.title());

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
  clang -fobjc-arc -O2 -Wall -framework Foundation -framework CoreGraphics native/vdisplay.m -o runtime/bin/vdisplay
  ```

---

## License

[MIT](./LICENSE)
