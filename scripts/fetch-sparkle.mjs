#!/usr/bin/env node
// scripts/fetch-sparkle.mjs — Fetch, SHA-256 verify, and stage Sparkle 2 framework & signing tools
// into gitignored vendor/sparkle/<version>/.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PKG_ROOT } from '../src/runtime.mjs';

export const SPARKLE_VERSION = '2.11.0';
export const SPARKLE_URL = `https://github.com/sparkle-project/Sparkle/releases/download/${SPARKLE_VERSION}/Sparkle-${SPARKLE_VERSION}.tar.xz`;
export const SPARKLE_ACCOUNT = 'com.pixelpsyche.stealthbrowser';
export const SPARKLE_LOCK_PATH = path.join(PKG_ROOT, 'scripts', 'sparkle-lock.json');

export function getSparklePaths(version = SPARKLE_VERSION, account = SPARKLE_ACCOUNT) {
  const rootDir = path.join(PKG_ROOT, 'vendor', 'sparkle', version);
  const binDir = path.join(rootDir, 'bin');
  return {
    version,
    account,
    rootDir,
    frameworkDir: rootDir,
    frameworkPath: path.join(rootDir, 'Sparkle.framework'),
    binDir,
    generateKeysBin: path.join(binDir, 'generate_keys'),
    signUpdateBin: path.join(binDir, 'sign_update'),
    generateAppcastBin: path.join(binDir, 'generate_appcast'),
  };
}

export function readSparkleLock(lockPath = SPARKLE_LOCK_PATH) {
  if (!fs.existsSync(lockPath)) return null;
  const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  if (!raw || typeof raw !== 'object') {
    throw new Error(`Invalid sparkle lock JSON at ${lockPath}`);
  }
  const version = String(raw.version || '').trim();
  const url = String(raw.url || '').trim();
  const sha256 = String(raw.sha256 || '').trim().toLowerCase();
  const account = String(raw.account || SPARKLE_ACCOUNT).trim();
  if (!version || !url || !/^[a-f0-9]{64}$/.test(sha256) || !account) {
    throw new Error(`Malformed sparkle lock fields at ${lockPath}`);
  }
  return { version, url, sha256, account };
}

function isExecutableFile(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isSparkleReady(paths) {
  return fs.existsSync(path.join(paths.frameworkPath, 'Sparkle'))
    && isExecutableFile(paths.generateKeysBin)
    && isExecutableFile(paths.signUpdateBin);
}

async function downloadFile(url, destPath) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS Sparkle download URL: ${url}`);
  }
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`Failed downloading Sparkle archive (${res.status} ${res.statusText}): ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(destPath, buf);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function ensureSparkle() {
  const lock = readSparkleLock();
  const version = lock?.version || SPARKLE_VERSION;
  const url = lock?.url || SPARKLE_URL;
  const account = lock?.account || SPARKLE_ACCOUNT;
  const paths = getSparklePaths(version, account);

  if (lock && isSparkleReady(paths)) {
    return paths;
  }

  const vendorBase = path.dirname(paths.rootDir);
  fs.mkdirSync(vendorBase, { recursive: true });
  const stageDir = path.join(vendorBase, `.stage-${version}-${process.pid}`);
  const archivePath = path.join(stageDir, `Sparkle-${version}.tar.xz`);
  const extractDir = path.join(stageDir, 'extracted');

  try {
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.mkdirSync(extractDir, { recursive: true });

    console.log(`[sparkle] downloading ${url}`);
    const actualSha = await downloadFile(url, archivePath);
    if (lock && actualSha !== lock.sha256) {
      throw new Error(
        `Sparkle SHA-256 mismatch! expected=${lock.sha256} actual=${actualSha}`,
      );
    }

    console.log(`[sparkle] extracting Sparkle-${version}.tar.xz (sha256=${actualSha.slice(0, 12)}…)`);
    execFileSync('tar', ['-xJf', archivePath, '-C', extractDir], { stdio: 'inherit' });

    const stagedFramework = path.join(extractDir, 'Sparkle.framework');
    const stagedGenerateKeys = path.join(extractDir, 'bin', 'generate_keys');
    const stagedSignUpdate = path.join(extractDir, 'bin', 'sign_update');
    if (!fs.existsSync(stagedFramework) || !isExecutableFile(stagedGenerateKeys) || !isExecutableFile(stagedSignUpdate)) {
      throw new Error(`Extracted Sparkle archive at ${extractDir} is missing Sparkle.framework or signing tools`);
    }

    try {
      execFileSync('xattr', ['-cr', extractDir], { stdio: 'ignore' });
    } catch { /* ignore */ }

    fs.rmSync(paths.rootDir, { recursive: true, force: true });
    fs.renameSync(extractDir, paths.rootDir);

    if (!lock) {
      const nextLock = {
        schemaVersion: 1,
        version,
        url,
        sha256: actualSha,
        account,
      };
      fs.writeFileSync(SPARKLE_LOCK_PATH, `${JSON.stringify(nextLock, null, 2)}\n`, 'utf8');
      console.log(`[sparkle] wrote ${path.relative(PKG_ROOT, SPARKLE_LOCK_PATH)} (sha256=${actualSha})`);
    }
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  return paths;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  ensureSparkle()
    .then((paths) => {
      console.log(`✅ Sparkle ${paths.version} ready at ${paths.rootDir}`);
    })
    .catch((err) => {
      console.error(`fetch-sparkle failed: ${err?.message || err}`);
      process.exit(1);
    });
}
