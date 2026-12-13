// src/runtime.mjs — Single source of truth for package-local runtime paths.
// Everything ships inside the package: ./runtime/cft/ (full Chrome for Testing) and
// ./runtime/bin/vdisplay (prebuilt macOS virtual display helper). Nothing is downloaded,
// compiled, or resolved from the host at install or run time.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
export const RUNTIME_DIR = path.join(PKG_ROOT, 'runtime');
export const CFT_DIR = path.join(RUNTIME_DIR, 'cft');
export const CFT_MANIFEST_PATH = path.join(CFT_DIR, 'manifest.json');
export const VDISPLAY_BIN = path.join(RUNTIME_DIR, 'bin', 'vdisplay');
export const DEFAULT_PROFILE_DIR = process.env.SB_PROFILE
  ? path.resolve(process.env.SB_PROFILE)
  : path.join(RUNTIME_DIR, 'profile');
export const DAEMON_SOCK = process.env.SB_SOCKET
  ? path.resolve(process.env.SB_SOCKET)
  : path.join(RUNTIME_DIR, 'daemon.sock');
export const DAEMON_PID = process.env.SB_PID_FILE
  ? path.resolve(process.env.SB_PID_FILE)
  : path.join(RUNTIME_DIR, 'daemon.pid');
export const DAEMON_LOG = path.join(RUNTIME_DIR, 'daemon.log');
export const PROFILES_DIR = process.env.SB_PROFILES_DIR
  ? path.resolve(process.env.SB_PROFILES_DIR)
  : path.join(RUNTIME_DIR, 'profiles');
export const ACTIVE_PROFILE_FILE = process.env.SB_ACTIVE_PROFILE_FILE
  ? path.resolve(process.env.SB_ACTIVE_PROFILE_FILE)
  : path.join(RUNTIME_DIR, 'active-profile');
export const LEGACY_PROFILE_DIR = path.join(RUNTIME_DIR, 'profile');

export function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function readCftManifest() {
  const raw = JSON.parse(fs.readFileSync(CFT_MANIFEST_PATH, 'utf8'));
  if (!raw || typeof raw !== 'object' || typeof raw.binary !== 'string') {
    throw new Error(`Invalid bundled CfT manifest at "${CFT_MANIFEST_PATH}"`);
  }
  return raw;
}

/**
 * Resolve the bundled Chrome for Testing binary declared in ./runtime/cft/manifest.json.
 * The manifest is the only source of truth — no host scanning, no env overrides.
 */
export function resolveBundledCft() {
  const manifest = readCftManifest();
  const binary = path.resolve(PKG_ROOT, manifest.binary);
  if (!isExecutable(binary)) {
    throw new Error(`Bundled Chrome for Testing binary is missing or not executable: "${binary}"`);
  }
  if (Array.isArray(manifest.externalAssets)) {
    for (const asset of manifest.externalAssets) {
      if (!asset?.path) continue;
      const absAsset = path.resolve(PKG_ROOT, asset.path);
      if (!fs.existsSync(absAsset)) {
        throw new Error(
          `Release-hosted CfT asset is missing: "${absAsset}". Run "npm run fetch-cft" (or "npm run doctor") to download it from GitHub Releases.`,
        );
      }
    }
  }
  return {
    binary,
    revision: manifest.revision ? String(manifest.revision) : null,
    version: manifest.version ? String(manifest.version) : null,
  };
}

export function hasVdisplayBinary() {
  return process.platform === 'darwin' && isExecutable(VDISPLAY_BIN);
}
