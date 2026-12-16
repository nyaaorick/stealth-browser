#!/usr/bin/env node
// scripts/fetch-kernel.mjs — CLI wrapper to fetch, verify, or check the pinned Google Chrome kernel.
// Usage:
//   node scripts/fetch-kernel.mjs [--force] [--source auto|primary|fallback] [--check] [--json]

import {
  ensureKernelInstalled,
  isKernelInstalled,
} from '../src/kernel-fetch.mjs';

function parseArgs(argv) {
  let checkOnly = false;
  let force = false;
  let json = false;
  let source = 'auto';

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') {
      checkOnly = true;
    } else if (a === '--force' || a === '-f') {
      force = true;
    } else if (a === '--json') {
      json = true;
    } else if (a === '--source' && argv[i + 1]) {
      source = argv[++i];
    } else if (a.startsWith('--source=')) {
      source = a.slice('--source='.length);
    } else if (a === '-h' || a === '--help') {
      console.log(`Usage:
  node scripts/fetch-kernel.mjs [--force] [--source auto|primary|fallback] [--json]
  node scripts/fetch-kernel.mjs --check [--json]`);
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  return { checkOnly, force, json, source };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.checkOnly) {
    const status = isKernelInstalled({ deep: true });
    if (opts.json) {
      console.log(JSON.stringify(status, null, 2));
    } else if (status.ok) {
      console.log(
        `✅ Chrome kernel OK: v${status.version} (build ${status.bundleVersion}, source=${status.installedFrom || 'unknown'}) -> ${status.binary}`,
      );
    } else {
      console.error(`❌ Chrome kernel missing or invalid: ${status.error}`);
    }
    if (!status.ok) process.exit(1);
    return;
  }

  const res = await ensureKernelInstalled({
    force: opts.force,
    source: opts.source,
    silent: opts.json,
  });
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(
      `✅ Chrome kernel ready: v${res.version} (build ${res.bundleVersion}, source=${res.sourceUsed}, downloaded=${res.downloaded}) -> ${res.binary}`,
    );
  }
}

main().catch((err) => {
  console.error(`fetch-kernel failed: ${err?.message || err}`);
  process.exit(1);
});
