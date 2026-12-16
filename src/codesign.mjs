// src/codesign.mjs — Code-signature & provisioning verification helpers.
// Preserves genuine Google Chrome's EQHXZ8M8AV signature & embedded.provisionprofile untouched.

import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSubPath, resolveBundledKernel } from './runtime.mjs';

export const LSREGISTER_BIN = '/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister';

const WIDEVINE_REL = path.join(
  'Libraries',
  'WidevineCdm',
  '_platform_specific',
  'mac_arm64',
  'libwidevinecdm.dylib',
);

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

/** Return true if a macOS .app bundle includes an embedded Apple provisioning profile. */
export function hasProvisioningProfile(appBundle) {
  if (!appBundle) return false;
  return fs.existsSync(path.join(appBundle, 'Contents', 'embedded.provisionprofile'));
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

/** Resolve the bundled Chrome kernel and return its enclosing .app bundle (or null on non-mac). */
export function resolveBundledAppBundle() {
  if (process.platform !== 'darwin') return null;
  const kernel = resolveBundledKernel();
  return findAppBundle(kernel.binary);
}

/**
 * Compute lowercase hex SHA-256 digest of a regular file using chunked streaming I/O.
 */
export function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(filePath, 'r');
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Compute a deterministic SHA-256 digest over the complete normalized contents of a .app bundle
 * (sorted relative paths, entry types, symlink targets with escape validation, file sizes,
 * executable flags, and SHA-256 digests of every regular file).
 */
export function computeBundleInventoryDigest(bundlePath) {
  if (typeof bundlePath !== 'string' || !bundlePath.trim()) {
    throw new Error('Bundle path must be a non-empty string.');
  }
  const resolvedBundle = path.resolve(bundlePath);
  const rootStat = fs.lstatSync(resolvedBundle);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Bundle root must be a regular directory (not a symlink): ${resolvedBundle}`);
  }
  const realBundle = fs.realpathSync(resolvedBundle);
  const records = [];

  function walk(dir, relBase) {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (
      Buffer.compare(Buffer.from(a.name, 'utf8'), Buffer.from(b.name, 'utf8'))
    ));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
      const lst = fs.lstatSync(fullPath);

      if (lst.isSymbolicLink()) {
        const target = fs.readlinkSync(fullPath);
        if (target.includes('\0') || path.isAbsolute(target)) {
          throw new Error(`Unsafe absolute or NUL symlink inside bundle (${relPath} -> ${target})`);
        }
        const lexicalTarget = path.resolve(path.dirname(fullPath), target);
        if (lexicalTarget !== resolvedBundle && !isSubPath(lexicalTarget, resolvedBundle)) {
          throw new Error(`Symlink escape inside bundle (${relPath} -> ${target})`);
        }
        if (fs.existsSync(fullPath)) {
          const realTarget = fs.realpathSync(fullPath);
          if (realTarget !== realBundle && !isSubPath(realTarget, realBundle)) {
            throw new Error(`Resolved symlink escape inside bundle (${relPath} -> ${realTarget})`);
          }
        }
        records.push({ rel: relPath, line: `l\t${relPath}\t${target}\n` });
      } else if (lst.isDirectory()) {
        records.push({ rel: relPath, line: `d\t${relPath}\n` });
        walk(fullPath, relPath);
      } else if (lst.isFile()) {
        const execFlag = (lst.mode & 0o111) !== 0 ? 'x' : '-';
        const digest = sha256File(fullPath);
        records.push({ rel: relPath, line: `f\t${relPath}\t${lst.size}\t${execFlag}\t${digest}\n` });
      } else {
        throw new Error(`Unexpected non-regular entry inside bundle: ${relPath}`);
      }
    }
  }

  walk(resolvedBundle, '');
  records.sort((a, b) => Buffer.compare(Buffer.from(a.rel, 'utf8'), Buffer.from(b.rel, 'utf8')));

  const hash = crypto.createHash('sha256');
  hash.update('sb-kernel-inventory-v1\n');
  for (const rec of records) {
    hash.update(rec.line);
  }
  return hash.digest('hex');
}

/**
 * Verify bundled genuine Google Chrome integrity: canonical structure, Team ID EQHXZ8M8AV,
 * embedded.provisionprofile presence & SHA-256, main binary SHA-256, Widevine CDM SHA-256,
 * full deterministic bundle inventory digest, Passkey entitlement, and strict codesign verification.
 */
export function verifyKernelBundleIntegrity(bundlePath, expected = null) {
  const errors = [];
  const result = {
    ok: false,
    bundlePath: typeof bundlePath === 'string' && bundlePath.trim() ? path.resolve(bundlePath) : null,
    identifier: null,
    teamIdentifier: null,
    sealedResources: null,
    version: null,
    bundleVersion: null,
    activeVersion: null,
    hasProvisioningProfile: false,
    hasWebAuthnEntitlement: false,
    provisionProfileSha256: null,
    mainBinarySha256: null,
    widevineSha256: null,
    bundleInventorySha256: null,
    signatureOk: false,
    signatureOutput: '',
    errors,
    error: null,
  };

  if (typeof bundlePath !== 'string' || !bundlePath.trim()) {
    errors.push('Kernel bundle path must be a non-empty string.');
    result.error = errors.join('; ');
    return result;
  }

  const resolvedBundle = path.resolve(bundlePath);
  if (!resolvedBundle.endsWith('.app')) {
    errors.push(`Kernel bundle is not a .app bundle: ${resolvedBundle}`);
    result.error = errors.join('; ');
    return result;
  }

  let bundleStat;
  try {
    bundleStat = fs.lstatSync(resolvedBundle);
  } catch (err) {
    errors.push(`Kernel bundle not accessible: ${err.message}`);
    result.error = errors.join('; ');
    return result;
  }
  if (bundleStat.isSymbolicLink() || !bundleStat.isDirectory()) {
    errors.push(`Kernel bundle must be a regular directory (not a symlink): ${resolvedBundle}`);
    result.error = errors.join('; ');
    return result;
  }

  const infoPlist = path.join(resolvedBundle, 'Contents', 'Info.plist');
  try {
    const st = fs.lstatSync(infoPlist);
    if (st.isSymbolicLink() || !st.isFile()) {
      errors.push(`Invalid Contents/Info.plist: ${infoPlist}`);
    }
  } catch {
    errors.push(`Missing Contents/Info.plist: ${infoPlist}`);
  }

  const profPath = path.join(resolvedBundle, 'Contents', 'embedded.provisionprofile');
  try {
    const st = fs.lstatSync(profPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      errors.push(`Invalid Contents/embedded.provisionprofile (not a regular file): ${profPath}`);
    } else {
      result.hasProvisioningProfile = true;
      result.provisionProfileSha256 = sha256File(profPath);
      if (expected?.provisionProfileSha256 && result.provisionProfileSha256 !== String(expected.provisionProfileSha256).toLowerCase()) {
        errors.push(`embedded.provisionprofile SHA-256 mismatch (expected ${expected.provisionProfileSha256}, got ${result.provisionProfileSha256})`);
      }
    }
  } catch {
    errors.push(`Missing Contents/embedded.provisionprofile: ${profPath}`);
  }

  const mainBin = path.join(resolvedBundle, 'Contents', 'MacOS', 'Google Chrome');
  try {
    const st = fs.lstatSync(mainBin);
    if (st.isSymbolicLink() || !st.isFile()) {
      errors.push(`Invalid main Chrome binary (not a regular file): ${mainBin}`);
    } else {
      if (process.platform !== 'win32') {
        fs.accessSync(mainBin, fs.constants.X_OK);
      }
      result.mainBinarySha256 = sha256File(mainBin);
      if (expected?.mainBinarySha256 && result.mainBinarySha256 !== String(expected.mainBinarySha256).toLowerCase()) {
        errors.push(`Main binary SHA-256 mismatch (expected ${expected.mainBinarySha256}, got ${result.mainBinarySha256})`);
      }
    }
  } catch (err) {
    errors.push(`Main Chrome binary missing or not executable: ${mainBin} (${err.message})`);
  }

  const fwVersionsDir = path.join(
    resolvedBundle,
    'Contents',
    'Frameworks',
    'Google Chrome Framework.framework',
    'Versions',
  );
  try {
    const currentLink = path.join(fwVersionsDir, 'Current');
    const activeVer = fs.readlinkSync(currentLink);
    if (!/^[A-Za-z0-9._-]+$/.test(activeVer) || activeVer === '.' || activeVer === '..') {
      errors.push(`Unsafe Framework Versions/Current symlink target: "${activeVer}"`);
    } else {
      result.activeVersion = activeVer;
      if (!expected?.allowExtraVersions) {
        const versionEntries = fs.readdirSync(fwVersionsDir).filter((n) => n !== 'Current' && n !== activeVer);
        if (versionEntries.length > 0) {
          errors.push(`Extra obsolete framework versions present in Versions/: ${versionEntries.join(', ')}`);
        }
      }
      const activeVerDir = path.join(fwVersionsDir, activeVer);
      const activeStat = fs.lstatSync(activeVerDir);
      if (activeStat.isSymbolicLink() || !activeStat.isDirectory()) {
        errors.push(`Active framework version directory missing or symlinked: ${activeVerDir}`);
      } else {
        const widevinePath = path.join(activeVerDir, WIDEVINE_REL);
        const wvStat = fs.lstatSync(widevinePath);
        if (wvStat.isSymbolicLink() || !wvStat.isFile()) {
          errors.push(`Invalid Widevine CDM (not a regular file): ${widevinePath}`);
        } else {
          result.widevineSha256 = sha256File(widevinePath);
          if (expected?.widevineSha256 && result.widevineSha256 !== String(expected.widevineSha256).toLowerCase()) {
            errors.push(`Widevine CDM SHA-256 mismatch (expected ${expected.widevineSha256}, got ${result.widevineSha256})`);
          }
        }
      }
    }
  } catch (err) {
    errors.push(`Widevine CDM or Framework Versions/Current verification failed: ${err.message}`);
  }

  try {
    result.bundleInventorySha256 = computeBundleInventoryDigest(resolvedBundle);
    if (expected?.bundleInventorySha256 && result.bundleInventorySha256 !== String(expected.bundleInventorySha256).toLowerCase()) {
      errors.push(`Bundle inventory SHA-256 mismatch (expected ${expected.bundleInventorySha256}, got ${result.bundleInventorySha256})`);
    }
  } catch (err) {
    errors.push(`Bundle inventory verification failed: ${err.message}`);
  }

  if (process.platform === 'darwin') {
    try {
      const shortVer = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', infoPlist], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      const bVer = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleVersion', infoPlist], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      result.version = shortVer || null;
      result.bundleVersion = bVer || null;
      if (expected?.version && result.version && result.version !== String(expected.version)) {
        errors.push(`Version mismatch (expected ${expected.version}, got ${result.version})`);
      }
      if (expected?.bundleVersion && result.bundleVersion && result.bundleVersion !== String(expected.bundleVersion)) {
        errors.push(`BundleVersion mismatch (expected ${expected.bundleVersion}, got ${result.bundleVersion})`);
      }
    } catch (err) {
      errors.push(`Failed reading Info.plist version metadata: ${err.message}`);
    }

    try {
      const desc = describeSignature(resolvedBundle);
      result.identifier = desc.identifier;
      result.teamIdentifier = desc.teamIdentifier;
      result.sealedResources = desc.sealedResources;
      const expectedBundleId = expected?.bundleId || 'com.google.Chrome';
      const expectedTeamId = expected?.teamIdentifier || 'EQHXZ8M8AV';
      if (desc.identifier !== expectedBundleId || desc.identifier !== 'com.google.Chrome') {
        errors.push(`Unexpected bundle identifier "${desc.identifier}" (expected com.google.Chrome)`);
      }
      if (desc.teamIdentifier !== expectedTeamId || desc.teamIdentifier !== 'EQHXZ8M8AV') {
        errors.push(`Unexpected TeamIdentifier "${desc.teamIdentifier}" (expected EQHXZ8M8AV)`);
      }
      if (desc.signature === 'adhoc') {
        errors.push('Kernel bundle has forbidden ad-hoc signature');
      }
    } catch (err) {
      errors.push(`Failed inspecting bundle signature: ${err.message}`);
    }

    try {
      const entOut = codesign(['-d', '--entitlements', '-', resolvedBundle], 30000).output;
      result.hasWebAuthnEntitlement = entOut.includes('com.apple.developer.web-browser.public-key-credential');
      if (!result.hasWebAuthnEntitlement) {
        errors.push('Missing com.apple.developer.web-browser.public-key-credential entitlement');
      }
    } catch (err) {
      errors.push(`Failed reading kernel entitlements: ${err.message}`);
    }

    try {
      const sig = verifySignature(resolvedBundle);
      let sigOk = sig.ok;
      let sigOutput = sig.output;
      if (!sigOk && expected?.allowExtraVersions && /embedded framework contains modified or invalid version/.test(sigOutput)) {
        const exeCheck = codesign(['--verify', '--verbose=2', mainBin]);
        const fwCheck = codesign(['--verify', '--deep', '--strict', '--verbose=2', path.join(fwVersionsDir, 'Current')]);
        sigOk = exeCheck.status === 0 && fwCheck.status === 0;
        if (!sigOk) {
          sigOutput = `${exeCheck.output}\n${fwCheck.output}`.trim();
        }
      }
      result.signatureOk = sigOk;
      result.signatureOutput = sigOutput;
      if (!sigOk) {
        errors.push(`codesign --verify --deep --strict failed: ${sigOutput.split('\n')[0] || 'unknown error'}`);
      }
    } catch (err) {
      errors.push(`codesign verification threw: ${err.message}`);
    }
  } else {
    result.signatureOk = true;
  }

  result.ok = errors.length === 0;
  result.error = result.ok ? null : errors.join('; ');
  return result;
}

/**
 * Best-effort LaunchServices unregistration for an embedded Chrome kernel bundle.
 * Never throws if lsregister is missing, non-macOS, or returns non-zero.
 * @returns {{ok: boolean, status: number|null, output: string, skipped?: boolean}}
 */
export function unregisterFromLaunchServices(bundlePath) {
  if (process.platform !== 'darwin' || typeof bundlePath !== 'string' || !bundlePath.trim()) {
    return { ok: false, status: null, output: '', skipped: true };
  }
  if (!fs.existsSync(LSREGISTER_BIN)) {
    return { ok: false, status: null, output: 'lsregister missing', skipped: true };
  }
  try {
    const resolved = path.resolve(bundlePath);
    const r = spawnSync(LSREGISTER_BIN, ['-u', resolved], {
      encoding: 'utf8',
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (r.error) {
      return { ok: false, status: null, output: r.error.message || String(r.error) };
    }
    const output = `${r.stdout || ''}${r.stderr || ''}`.trim();
    return { ok: r.status === 0, status: r.status, output };
  } catch (err) {
    return { ok: false, status: null, output: err?.message || String(err) };
  }
}
