// src/codesign.mjs — Bundle code-signature helpers for the bundled Chrome for Testing.
//
// Upstream CfT ships linker-signed (adhoc, no resource seal), so
// `codesign --verify --deep --strict` fails with "code has no resources but signature
// indicates they must be present". Re-signing adhoc with --deep produces the same
// structure as genuine Chrome (per-bundle CodeResources, nested seal) without touching
// any machine code — only the Mach-O header flag and the trailing signature blob change.
//
// What this does NOT and cannot fix: TeamIdentifier stays "not set" (genuine Chrome is
// EQHXZ8M8AV, which requires Google's private key).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveBundledCft } from './runtime.mjs';

// `codesign` writes all human-readable output to stderr (both for -d and --verify), so we
// always use spawnSync and read stdout + stderr together rather than execFileSync.
function codesign(args, timeout = 120000) {
  const r = spawnSync('codesign', args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) throw r.error;
  return {
    status: r.status,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    output: `${r.stdout || ''}${r.stderr || ''}`.trim(),
  };
}

export function isMacOsBundle(binaryPath) {
  return process.platform === 'darwin' && /\.app(\/|$)/.test(binaryPath);
}

/** Walk up from the executable to the enclosing .app bundle root. */
export function findAppBundle(binaryPath) {
  let cur = path.resolve(binaryPath);
  while (cur !== path.dirname(cur)) {
    if (cur.endsWith('.app') && fs.existsSync(path.join(cur, 'Contents', 'Info.plist'))) return cur;
    cur = path.dirname(cur);
  }
  return null;
}

/**
 * Verify the bundle signature with the strictest checks.
 * @returns {{ok: boolean, output: string}}
 */
export function verifySignature(appBundle) {
  const r = codesign(['--verify', '--deep', '--strict', '--verbose=2', appBundle]);
  return { ok: r.status === 0, output: r.output };
}

/**
 * Read signature metadata for a bundle or Mach-O.
 * @returns {{identifier:string|null, flags:string|null, teamIdentifier:string|null, sealedResources:string|null, signature:string|null}}
 */
export function describeSignature(target) {
  const out = codesign(['-d', '--verbose=4', target], 30000).output;
  const pick = (re) => out.match(re)?.[1] ?? null;
  return {
    identifier: pick(/^Identifier=(.+)$/m),
    flags: pick(/\bflags=([^\s]+)/),
    signature: pick(/^Signature=(.+)$/m),
    teamIdentifier: pick(/^TeamIdentifier=(.+)$/m),
    sealedResources: pick(/^Sealed Resources\s+(version=.+)$/m),
  };
}

/**
 * Re-sign the bundle adhoc in place. Idempotent unless `force`.
 * @returns {{appBundle:string, alreadySigned:boolean, verify:{ok:boolean,output:string}, signature:object}}
 */
export function resignBundle(appBundle, { force = false } = {}) {
  if (!isMacOsBundle(appBundle)) {
    throw new Error(`resignBundle requires a macOS .app bundle, got "${appBundle}"`);
  }
  if (!fs.existsSync(appBundle)) {
    throw new Error(`App bundle not found: "${appBundle}"`);
  }

  let alreadySigned = false;
  if (!force) {
    alreadySigned = verifySignature(appBundle).ok;
  }

  if (!alreadySigned) {
    const r = codesign(['--force', '--deep', '--sign', '-', '--timestamp=none', appBundle]);
    if (r.status !== 0) {
      throw new Error(`codesign --sign failed:\n${r.output}`);
    }
  }

  const verify = verifySignature(appBundle);
  if (!verify.ok) {
    throw new Error(`Re-sign completed but verification still fails:\n${verify.output}`);
  }
  return { appBundle, alreadySigned, verify, signature: describeSignature(appBundle) };
}

/** Resolve the bundled CfT and return its enclosing .app bundle (or null on non-mac). */
export function resolveBundledAppBundle() {
  if (process.platform !== 'darwin') return null;
  const cft = resolveBundledCft();
  return findAppBundle(cft.binary);
}
