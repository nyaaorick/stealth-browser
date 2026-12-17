#!/usr/bin/env node
// scripts/build-macos-app.mjs — Stage and compile StealthBrowser.app (arm64 macOS).
// Combines Swift menu-bar + ScreenCaptureKit monitor shell, native `sb` CLI launcher,
// embedded arm64 Node, `vdisplay` CGVirtualDisplay helper, allowlisted JS runtime,
// and pinned Resources/kernel-lock.json (Chrome kernel is fetched & verified on-demand outside the bundle).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  PKG_ROOT,
  KERNEL_LOCK_PATH,
  ENGINE_GUARD_BIN,
  isExecutable,
  readKernelLock,
} from '../src/runtime.mjs';

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: 'inherit', cwd: PKG_ROOT, ...opts });
}

function runCapture(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', cwd: PKG_ROOT, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function removeBundleCleanly(targetDir) {
  if (!fs.existsSync(targetDir)) return;
  try {
    execFileSync('chmod', ['-R', 'u+w', targetDir], { stdio: 'ignore' });
  } catch { /* ignore */ }
  fs.rmSync(targetDir, { recursive: true, force: true });
}

async function main() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error(`StealthBrowser.app build requires darwin/arm64 (got ${process.platform}/${process.arch})`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
  let lock;
  try {
    lock = readKernelLock(KERNEL_LOCK_PATH);
  } catch (err) {
    throw new Error(`${err?.message || err}\nRun "npm run kernel:publish" first to generate browser/kernel/kernel-lock.json.`);
  }

  const nodeBin = process.env.SB_NODE_BIN?.trim() || process.execPath;
  const nodeFileDesc = runCapture('file', [nodeBin]);
  if (!/arm64/.test(nodeFileDesc)) {
    throw new Error(`Embedded node binary must support arm64 (${nodeBin}: ${nodeFileDesc})`);
  }

  const distDir = path.join(PKG_ROOT, 'dist');
  const appDir = path.join(distDir, 'StealthBrowser.app');
  const contentsDir = path.join(appDir, 'Contents');
  const macosDir = path.join(contentsDir, 'MacOS');
  const helpersDir = path.join(contentsDir, 'Helpers');
  const resourcesDir = path.join(contentsDir, 'Resources');
  const jsDir = path.join(resourcesDir, 'js');

  console.log(`[build-app] cleaning ${appDir}`);
  removeBundleCleanly(appDir);
  fs.mkdirSync(macosDir, { recursive: true });
  fs.mkdirSync(helpersDir, { recursive: true });
  fs.mkdirSync(jsDir, { recursive: true });

  // 1. Compile native Swift CLI launcher (`sb`)
  console.log('[build-app] compiling macos/CLI/sb.swift');
  run('xcrun', [
    'swiftc', '-swift-version', '5', '-O',
    '-target', 'arm64-apple-macos13.0',
    'macos/CLI/sb.swift',
    '-o', path.join(macosDir, 'sb'),
  ]);

  // 2. Compile native Swift GUI shell (`StealthBrowser`)
  console.log('[build-app] compiling macos/App/*.swift');
  const appSwiftFiles = fs.readdirSync(path.join(PKG_ROOT, 'macos', 'App'))
    .filter((f) => f.endsWith('.swift'))
    .sort()
    .map((f) => path.join('macos', 'App', f));
  run('xcrun', [
    'swiftc', '-swift-version', '5', '-O',
    '-target', 'arm64-apple-macos13.0',
    '-warnings-as-errors',
    '-framework', 'AppKit',
    '-framework', 'SwiftUI',
    '-framework', 'ScreenCaptureKit',
    '-framework', 'CoreMedia',
    '-framework', 'CoreVideo',
    '-framework', 'IOSurface',
    '-framework', 'QuartzCore',
    '-framework', 'CryptoKit',
    ...appSwiftFiles,
    '-o', path.join(macosDir, 'StealthBrowser'),
  ]);

  // 3. Compile macOS CGVirtualDisplay helper (`vdisplay`)
  console.log('[build-app] compiling native/vdisplay.m');
  const stagedVdisplay = path.join(helpersDir, 'vdisplay');
  run('xcrun', [
    'clang', '-arch', 'arm64', '-mmacosx-version-min=13.0',
    '-fobjc-arc', '-O2', '-Wall',
    '-framework', 'Foundation',
    '-framework', 'CoreGraphics',
    '-framework', 'AppKit',
    'native/vdisplay.m',
    '-o', stagedVdisplay,
  ]);
  fs.chmodSync(stagedVdisplay, 0o755);

  // 3b. Stage or compile native lifecycle supervisor (`engine-guard`)
  const prebuiltEngineGuard = ENGINE_GUARD_BIN;
  const engineGuardSrc = path.join(PKG_ROOT, 'native', 'engine-guard.m');
  const stagedEngineGuard = path.join(helpersDir, 'engine-guard');
  const hasPrebuiltEngineGuard = isExecutable(prebuiltEngineGuard);
  const hasEngineGuardSrc = fs.existsSync(engineGuardSrc);
  // Always rebuild from source when it is available so a release can never ship a stale helper.
  const shouldBuildEngineGuard = hasEngineGuardSrc;
  if (shouldBuildEngineGuard) {
    console.log('[build-app] compiling native/engine-guard.m');
    run('xcrun', [
      'clang', '-arch', 'arm64', '-mmacosx-version-min=13.0',
      '-fobjc-arc', '-O2', '-Wall',
      '-framework', 'Foundation',
      '-framework', 'CoreFoundation',
      'native/engine-guard.m',
      '-o', stagedEngineGuard,
    ]);
  } else if (hasPrebuiltEngineGuard) {
    const prebuiltStat = fs.lstatSync(prebuiltEngineGuard);
    if (prebuiltStat.isSymbolicLink()) {
      throw new Error(`Unsafe prebuilt engine-guard symlink: ${prebuiltEngineGuard}`);
    }
    const egDesc = runCapture('file', [prebuiltEngineGuard]);
    if (!/Mach-O/.test(egDesc) || !/arm64/.test(egDesc)) {
      throw new Error(`Prebuilt engine-guard binary must be arm64 Mach-O (${prebuiltEngineGuard}: ${egDesc})`);
    }
    console.log(`[build-app] staging prebuilt engine-guard from ${prebuiltEngineGuard}`);
    fs.copyFileSync(prebuiltEngineGuard, stagedEngineGuard);
  } else {
    throw new Error(
      `engine-guard helper missing: neither "${prebuiltEngineGuard}" nor "${engineGuardSrc}" exists.`,
    );
  }
  fs.chmodSync(stagedEngineGuard, 0o755);

  // 4. Generate AppIcon.icns
  console.log('[build-app] generating AppIcon.icns');
  run('swift', ['scripts/generate-icon.swift', path.join(resourcesDir, 'AppIcon.icns')]);

  // 5. Stage embedded arm64 Node binary
  console.log(`[build-app] staging node from ${nodeBin}`);
  const stagedNode = path.join(helpersDir, 'node');
  fs.copyFileSync(nodeBin, stagedNode);
  fs.chmodSync(stagedNode, 0o755);

  // 6. Stage allowlisted JS runtime & node_modules
  console.log('[build-app] staging JS runtime -> Contents/Resources/js');
  for (const file of ['package.json', 'package-lock.json', 'index.mjs', 'LICENSE', 'README.md']) {
    const src = path.join(PKG_ROOT, file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(jsDir, file));
    }
  }
  for (const dir of ['bin', 'src', 'node_modules']) {
    run('ditto', [path.join(PKG_ROOT, dir), path.join(jsDir, dir)]);
  }

  // 7. Ship immutable kernel-lock.json + release-manifest.json in Resources/ (no embedded 755MB Chrome).
  const stagedLockPath = path.join(resourcesDir, 'kernel-lock.json');
  console.log('[build-app] staging pinned kernel-lock.json -> Contents/Resources/kernel-lock.json');
  fs.copyFileSync(KERNEL_LOCK_PATH, stagedLockPath);

  // 8. Write outer Contents/Info.plist and release-manifest.json
  const infoTemplate = fs.readFileSync(path.join(PKG_ROOT, 'macos', 'Info.plist.template'), 'utf8');
  const renderedPlist = infoTemplate
    .replaceAll('__VERSION__', String(pkg.version || '2.0.0'))
    .replaceAll('__BUILD__', String(lock.bundleVersion || '1'));
  fs.writeFileSync(path.join(contentsDir, 'Info.plist'), renderedPlist, 'utf8');

  const releaseManifest = {
    mode: 'on-demand',
    engine: 'chrome',
    product: 'Google Chrome',
    version: lock.version,
    bundleVersion: lock.bundleVersion,
    bundleId: lock.bundleId,
    teamIdentifier: lock.teamIdentifier,
    kernelLock: 'Resources/kernel-lock.json',
    platform: 'darwin',
    arch: 'arm64',
    packaged: true,
  };
  const releaseManifestPath = path.join(resourcesDir, 'release-manifest.json');
  const releaseManifestTmp = `${releaseManifestPath}.tmp.${process.pid}`;
  fs.writeFileSync(releaseManifestTmp, `${JSON.stringify(releaseManifest, null, 2)}\n`, 'utf8');
  fs.renameSync(releaseManifestTmp, releaseManifestPath);

  // Strip xattrs from StealthBrowser-owned outer files.
  for (const p of [macosDir, resourcesDir, stagedNode, stagedVdisplay, stagedEngineGuard, path.join(contentsDir, 'Info.plist')]) {
    try {
      execFileSync('xattr', ['-cr', p], { stdio: 'ignore' });
    } catch { /* ignore */ }
  }

  const sizeSummary = runCapture('du', ['-sh', appDir]);
  console.log(`✅ Built ${sizeSummary} (slim on-demand bundle from ${path.basename(KERNEL_LOCK_PATH)}, locked Chrome v${lock.version})`);
}

main().catch((err) => {
  console.error(`build-macos-app failed: ${err?.message || err}`);
  process.exit(1);
});
