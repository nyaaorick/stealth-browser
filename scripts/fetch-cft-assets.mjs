#!/usr/bin/env node
// scripts/fetch-cft-assets.mjs — Fetch & SHA-256 verify release-hosted CfT assets declared in
// ./runtime/cft/manifest.json into their exact paths inside ./runtime/cft/.
//
// Usage:
//   node scripts/fetch-cft-assets.mjs                  # ensure assets are present & valid
//   node scripts/fetch-cft-assets.mjs --install-hooks  # also configure local .githooks for `git pull`
//   node scripts/fetch-cft-assets.mjs --if-needed      # silent when already valid; log only if downloading
//   node scripts/fetch-cft-assets.mjs --check          # inspect only (no download); exit 1 if missing/mismatch
//   node scripts/fetch-cft-assets.mjs --force          # force re-download & verify

import {
  ensureExternalAssets,
  inspectExternalAssets,
  installGitHooks,
} from '../src/cft-assets.mjs';

const args = new Set(process.argv.slice(2));
const checkOnly = args.has('--check');
const force = args.has('--force');
const quiet = args.has('--quiet');
const ifNeeded = args.has('--if-needed');
const doInstallHooks = args.has('--install-hooks');

async function main() {
  if (doInstallHooks) {
    installGitHooks({ quiet: quiet || ifNeeded });
  }

  if (checkOnly) {
    const report = await inspectExternalAssets({ verifyHash: true });
    for (const a of report.assets) {
      if (!quiet) {
        const icon = a.ok ? '✅' : '❌';
        const detail = a.ok
          ? `${(a.actualSize / (1024 * 1024)).toFixed(1)} MiB, sha256 verified`
          : `${a.reason}${a.actualSize != null ? ` (got ${a.actualSize} bytes, expected ${a.expectedSize})` : ''}`;
        console.log(`${icon} ${a.path} — ${detail}`);
      }
    }
    process.exit(report.ok ? 0 : 1);
  }

  const res = await ensureExternalAssets({
    force,
    verifyHash: true,
    quiet,
  });

  if (res.skipped) {
    if (!quiet && !ifNeeded) {
      console.log(`[stealth-browser] release asset sync skipped (${res.reason})`);
    }
    return;
  }

  for (const a of res.assets) {
    if (a.status === 'present') {
      if (!quiet && !ifNeeded) {
        console.log(`✅ CfT release asset up to date (${(a.size / (1024 * 1024)).toFixed(1)} MiB): ${a.path}`);
      }
    } else if (a.status === 'chmod-fixed') {
      if (!quiet) {
        console.log(`✅ Restored executable permissions on ${a.path}`);
      }
    } else if (a.status === 'downloaded' && !quiet) {
      console.log(`✅ Synced CfT release asset -> ${a.path}`);
    }
  }
}

main().catch((err) => {
  console.error(`[stealth-browser] failed to sync CfT release assets: ${err?.message || err}`);
  process.exit(1);
});
