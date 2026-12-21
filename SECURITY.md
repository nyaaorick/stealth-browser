# Security Policy

## Scope & Threat Model

**Stealth Pilot** runs locally on macOS and isolates per-profile data (`user-data-chrome/`, `vault.json`, `passkeys.json`, `geo-state.json`, `session-tabs.json`) with `0700` directories and `0600` files, strips sensitive environment variables before spawning Chrome (`buildScopedChromeEnv`), verifies Chrome kernel SHA-256 digests and Apple Developer signatures (`EQHXZ8M8AV`), and isolates host `com.google.Chrome` defaults via a transactional journal.

## Supported Versions

Only the latest release on `main` (currently **v2.1.x**) receives security fixes.

## Reporting a Vulnerability

Please **do not** open a public GitHub Issue for security vulnerabilities (such as privilege escalation, TCC/keychain bypass, secret leakage, or kernel verification bypass).

Instead:

1. Use **GitHub Private Vulnerability Reporting** on `nyaaorick/stealth-browser` (Security → Advisories → Report a vulnerability), or
2. Contact the maintainer directly via the profile contact listed on GitHub (`@nyaaorick`) with:
   - Affected component (`Stealth Pilot.app`, `sb` CLI, `src/daemon.mjs`, `src/kernel-fetch.mjs`, `native/engine-guard.m`, etc.)
   - Minimal reproduction steps or proof of concept
   - Expected vs. actual impact

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.
