# Contributing to Stealth Pilot

Thank you for your interest in contributing to **Stealth Pilot** (`stealth-browser`)!

## Prerequisites

- macOS on Apple Silicon (`darwin/arm64`)
- **Node.js >= 20**
- **Xcode Command Line Tools** (`clang`, `swiftc`)
- `/Applications/Google Chrome.app` (for syncing a local unmodified kernel during development)

## Local Setup

```sh
git clone https://github.com/nyaaorick/stealth-browser.git
cd stealth-browser
npm install
npm run sync-chrome -- --force
npm run doctor
```

## Running Tests

Before opening a pull request, stop any running Stealth Pilot app/daemons so extra virtual displays do not affect Display P3 checks, then run the full test suite:

```sh
/usr/local/bin/sb stop --all || true
pkill -x StealthBrowser || true
npm test
```

If you modify Swift sources under `macos/`, verify they compile cleanly with warnings as errors:

```sh
node --test tests/monitor-window.test.mjs
```

## Architecture Principles

- **Zero Chrome Binary Modification**: Never patch, re-sign, or strip `Google Chrome.app`. All outer Stealth Pilot binaries sign under our Developer ID while Chrome retains `EQHXZ8M8AV` and its `embedded.provisionprofile`.
- **No Headless Mode / No JS Spoofing**: Stealth Pilot relies on genuine headed Chrome over an offscreen `CGVirtualDisplay`. Do not reintroduce `--headless` flags or `Object.defineProperty` / `navigator` spoofing shims.
- **Strict Per-Profile Isolation**: Credential stores (`vault.json`, `passkeys.json`), `geo-state.json`, `session-tabs.json`, and `user-data-chrome/` stay strictly inside each profile directory (`0700` dirs / `0600` files). Never commit `runtime/profiles/`, `dist/`, or `browser/kernel/engine.noindex/`.

## Submitting Changes

1. Fork the repository and create a feature branch from `main`.
2. Keep changes focused and add/update tests in `tests/`.
3. Open a pull request describing the change and the verification commands you ran.
