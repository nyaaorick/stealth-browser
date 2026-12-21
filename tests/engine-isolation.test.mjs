import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

import {
  launch,
  buildScopedChromeEnv,
  closeBrowserGracefully,
} from '../index.mjs';
import {
  PKG_ROOT,
  HOST_PLIST_JOURNAL_PATH,
  isSubPath,
  resolveBundledKernel,
} from '../src/runtime.mjs';
import {
  applyManagedPreferences,
  parseThemeColorHex,
  beginHostChromePlistTransaction,
  reconcileHostChromePlist,
  endHostChromePlistTransaction,
  readHostChromeBundlePath,
  isStealthBrowserChromePath,
} from '../src/chrome-prefs.mjs';
import {
  validateProfileName,
  displaySerialForPool,
  resolveProfilePaths,
  createProfile,
} from '../src/profiles.mjs';
import {
  ENGINE_GUARD_BIN,
  hasEngineGuardBinary,
  checkForcedChromePolicy,
  inspectProcess,
  acquireProfileLease,
  withProfileLease,
  excludeFromTimeMachine,
} from '../src/engine-guard.mjs';
import { unregisterFromLaunchServices } from '../src/codesign.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.join(PKG_ROOT, 'bin', 'cli.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runNodeEvalInCleanEnv(script, env) {
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: PKG_ROOT,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR || os.tmpdir(),
      ...env,
    },
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('resolveBundledKernel rejects absolute paths, traversals, version drift, and symlink escapes with external kernel + lock', (t) => {
  const tmp = makeTempDir('sb-manifest-sec-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const contentsDir = path.join(tmp, 'Contents');
  const resourcesDir = path.join(contentsDir, 'Resources');
  const kernelDir = path.join(tmp, 'external-kernel');
  const kernelRoot = path.join(kernelDir, 'engine.noindex');
  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.mkdirSync(kernelRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const outsideBin = path.join(outsideDir, 'Google Chrome');
  fs.writeFileSync(outsideBin, '#!/bin/sh\necho hi\n');
  fs.chmodSync(outsideBin, 0o755);

  const validApp = path.join(kernelRoot, 'Google Chrome.app', 'Contents', 'MacOS');
  fs.mkdirSync(validApp, { recursive: true });
  const validBin = path.join(validApp, 'Google Chrome');
  fs.writeFileSync(validBin, '#!/bin/sh\necho ok\n');
  fs.chmodSync(validBin, 0o755);

  const hexA = 'a'.repeat(64);
  const hexB = 'b'.repeat(64);
  const hexC = 'c'.repeat(64);
  const hexD = 'd'.repeat(64);
  const hexE = 'e'.repeat(64);
  fs.writeFileSync(
    path.join(resourcesDir, 'kernel-lock.json'),
    JSON.stringify({
      schemaVersion: 1,
      engine: 'chrome',
      product: 'Google Chrome',
      platform: 'darwin',
      arch: 'arm64',
      version: '159.0.8154.108',
      bundleVersion: '8154.108',
      bundleId: 'com.google.Chrome',
      teamIdentifier: 'EQHXZ8M8AV',
      dmg: { filename: 'GoogleChrome-159.0.8154.108.dmg', size: 100, sha256: hexA },
      primary: { urls: ['https://dl.google.com/release2/chrome/test/GoogleChrome-159.0.8154.108.dmg'] },
      fallback: {
        provider: 'github-release',
        repo: 'nyaaorick/stealth-browser',
        tag: 'chrome-159.0.8154.108-darwin-universal',
        parts: [
          {
            name: 'GoogleChrome-159.0.8154.108.dmg.part00',
            url: 'https://github.com/nyaaorick/stealth-browser/releases/download/chrome-159.0.8154.108-darwin-universal/GoogleChrome-159.0.8154.108.dmg.part00',
            size: 100,
            sha256: hexA,
          },
        ],
      },
      integrity: {
        provisionProfileSha256: hexB,
        mainBinarySha256: hexC,
        widevineSha256: hexD,
        bundleInventorySha256: hexE,
      },
    }),
  );

  const manifestPath = path.join(kernelDir, 'manifest.json');
  const baseManifest = {
    engine: 'chrome',
    product: 'Google Chrome',
    version: '159.0.8154.108',
    bundleVersion: '8154.108',
  };

  const env = { SB_PACKAGED: '1', SB_APP_CONTENTS: contentsDir, SB_KERNEL_DIR: kernelDir };

  // 1. Absolute path rejection
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ ...baseManifest, appDir: '/Applications/Google Chrome.app', binary: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }),
  );
  assert.throws(() => runNodeEvalInCleanEnv("import { resolveBundledKernel } from './src/runtime.mjs'; resolveBundledKernel();", env));

  // 2. Traversal rejection
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ ...baseManifest, appDir: '../outside', binary: '../../../outside/Google Chrome' }),
  );
  assert.throws(() => runNodeEvalInCleanEnv("import { resolveBundledKernel } from './src/runtime.mjs'; resolveBundledKernel();", env));

  // 3. Symlink escape inside engine.noindex (LinkChrome.app -> outside)
  const linkApp = path.join(kernelRoot, 'LinkChrome.app');
  fs.symlinkSync(outsideDir, linkApp);
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ ...baseManifest, appDir: 'engine.noindex/LinkChrome.app', binary: 'engine.noindex/LinkChrome.app/Google Chrome' }),
  );
  assert.throws(() => runNodeEvalInCleanEnv("import { resolveBundledKernel } from './src/runtime.mjs'; resolveBundledKernel();", env));

  // 4. Version drift rejection vs Resources/kernel-lock.json
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      ...baseManifest,
      version: '159.0.8154.107',
      bundleVersion: '8154.107',
      appDir: 'engine.noindex/Google Chrome.app',
      binary: 'engine.noindex/Google Chrome.app/Contents/MacOS/Google Chrome',
    }),
  );
  assert.throws(() => runNodeEvalInCleanEnv("import { resolveBundledKernel } from './src/runtime.mjs'; resolveBundledKernel();", env));

  // 5. Canonical external path acceptance & lock digest pinning
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      ...baseManifest,
      appDir: 'engine.noindex/Google Chrome.app',
      binary: 'engine.noindex/Google Chrome.app/Contents/MacOS/Google Chrome',
    }),
  );
  const resolvedOut = runNodeEvalInCleanEnv(
    "import { resolveBundledKernel } from './src/runtime.mjs'; console.log(JSON.stringify(resolveBundledKernel()));",
    env,
  ).trim();
  const parsed = JSON.parse(resolvedOut);
  assert.equal(fs.realpathSync(parsed.binary), fs.realpathSync(validBin));
  assert.equal(parsed.appDir, 'engine.noindex/Google Chrome.app');
  assert.equal(parsed.version, '159.0.8154.108');
  assert.equal(parsed.bundleInventorySha256, hexE);

  // 6. Symlinked Google Chrome.app escape rejection
  const realKernelSub = makeTempDir('sb-manifest-sym-');
  t.after(() => fs.rmSync(realKernelSub, { recursive: true, force: true }));
  const symKernelDir = path.join(realKernelSub, 'kernel');
  const symKernelRoot = path.join(symKernelDir, 'engine.noindex');
  fs.mkdirSync(symKernelRoot, { recursive: true });
  fs.mkdirSync(path.join(outsideDir, 'Contents', 'MacOS'), { recursive: true });
  const outsideMacBin = path.join(outsideDir, 'Contents', 'MacOS', 'Google Chrome');
  fs.writeFileSync(outsideMacBin, '#!/bin/sh\necho sym\n');
  fs.chmodSync(outsideMacBin, 0o755);
  fs.symlinkSync(outsideDir, path.join(symKernelRoot, 'Google Chrome.app'));
  fs.writeFileSync(
    path.join(symKernelDir, 'manifest.json'),
    JSON.stringify({
      ...baseManifest,
      appDir: 'engine.noindex/Google Chrome.app',
      binary: 'engine.noindex/Google Chrome.app/Contents/MacOS/Google Chrome',
    }),
  );
  assert.throws(() =>
    runNodeEvalInCleanEnv("import { resolveBundledKernel } from './src/runtime.mjs'; resolveBundledKernel();", {
      SB_PACKAGED: '1',
      SB_APP_CONTENTS: contentsDir,
      SB_KERNEL_DIR: symKernelDir,
    }),
  );
});

test('buildScopedChromeEnv passes safe runtime vars + BREAKPAD_DUMP_LOCATION and strips secrets', (t) => {
  const prev = {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    SB_HOME: process.env.SB_HOME,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-secret';
  process.env.OPENAI_API_KEY = 'sk-openai-test-secret';
  process.env.GITHUB_TOKEN = 'ghp_test_secret';
  process.env.AWS_SECRET_ACCESS_KEY = 'aws_test_secret';
  process.env.NODE_OPTIONS = '--max-old-space-size=4096';
  process.env.SB_HOME = '/tmp/sb-secret-home';

  const cpDir = path.join(os.tmpdir(), 'sb-env-crashpad');
  const scoped = buildScopedChromeEnv(cpDir);
  assert.equal(scoped.BREAKPAD_DUMP_LOCATION, path.resolve(cpDir));
  assert.equal(scoped.PATH, process.env.PATH);
  assert.equal(scoped.HOME, process.env.HOME);
  for (const forbidden of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS', 'SB_HOME']) {
    assert.equal(Object.prototype.hasOwnProperty.call(scoped, forbidden), false, `Expected ${forbidden} to be stripped`);
  }
});

test('applyManagedPreferences backs up corrupt JSON before throwing and preserves existing webauthn/exit_type state', (t) => {
  const tmp = makeTempDir('sb-prefs-test-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Corrupt Default/Preferences test
  const corruptDir = path.join(tmp, 'corrupt-user-data');
  const corruptDefault = path.join(corruptDir, 'Default');
  fs.mkdirSync(corruptDefault, { recursive: true });
  const corruptPrefsFile = path.join(corruptDefault, 'Preferences');
  fs.writeFileSync(corruptPrefsFile, '{"broken": [unterminated');

  assert.throws(
    () => applyManagedPreferences(corruptDir, { downloadDir: path.join(tmp, 'dl') }),
    /corrupt|invalid json/i,
  );
  const backups = fs.readdirSync(corruptDefault).filter((f) => f.startsWith('Preferences.corrupt.'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(corruptDefault, backups[0]), 'utf8'), '{"broken": [unterminated');

  // Corrupt Local State test
  const corruptLsDir = path.join(tmp, 'corrupt-ls');
  fs.mkdirSync(corruptLsDir, { recursive: true });
  fs.writeFileSync(path.join(corruptLsDir, 'Local State'), '{bad_ls');
  assert.throws(
    () => applyManagedPreferences(corruptLsDir, { downloadDir: path.join(tmp, 'dl') }),
    /corrupt|invalid json/i,
  );
  assert.ok(fs.readdirSync(corruptLsDir).some((f) => f.startsWith('Local State.corrupt.')));

  // Fresh profile seeding test
  const freshDir = path.join(tmp, 'fresh-user-data');
  const dlDir = path.join(tmp, 'downloads');
  assert.equal(parseThemeColorHex('2b7cff'), '#2B7CFF');
  assert.equal(parseThemeColorHex('none'), null);
  assert.throws(() => parseThemeColorHex('#12345'));

  applyManagedPreferences(freshDir, {
    downloadDir: dlDir,
    themeColor: '#336699',
    preferences: { intl: { accept_languages: 'en-US,en' } },
  });

  assert.ok(fs.existsSync(path.join(freshDir, 'First Run')));
  const seededPrefs = JSON.parse(fs.readFileSync(path.join(freshDir, 'Default', 'Preferences'), 'utf8'));
  assert.equal(seededPrefs.profile?.exit_type, 'Normal');
  assert.equal(seededPrefs.profile?.exited_cleanly, true);
  assert.equal(seededPrefs.download?.default_directory, path.resolve(dlDir));
  assert.equal(typeof seededPrefs.browser?.theme?.user_color2, 'number');
  assert.equal(typeof seededPrefs.autogenerated?.theme?.color, 'number');
  assert.equal(seededPrefs.intl?.accept_languages, 'en-US,en');

  const localState = JSON.parse(fs.readFileSync(path.join(freshDir, 'Local State'), 'utf8'));
  assert.equal(localState.background_mode?.enabled, false);

  // Existing profile preserves webauthn.touchid.metadata_secret & Crashed exit_type
  seededPrefs.webauthn = { touchid: { metadata_secret: 'keep-me-intact' } };
  seededPrefs.intl = { accept_languages: 'zh-CN,zh', selected_languages: 'zh-CN,zh' };
  seededPrefs.profile.exit_type = 'Crashed';
  fs.writeFileSync(path.join(freshDir, 'Default', 'Preferences'), JSON.stringify(seededPrefs));

  localState.os_crypt = { preserved: true };
  fs.writeFileSync(path.join(freshDir, 'Local State'), JSON.stringify(localState));

  applyManagedPreferences(freshDir, { downloadDir: dlDir, themeColor: null });
  const updatedPrefs = JSON.parse(fs.readFileSync(path.join(freshDir, 'Default', 'Preferences'), 'utf8'));
  assert.equal(updatedPrefs.intl.accept_languages, 'en-US,en');
  assert.equal(updatedPrefs.intl.selected_languages, 'en-US,en');
  assert.equal(updatedPrefs.webauthn?.touchid?.metadata_secret, 'keep-me-intact');
  assert.equal(updatedPrefs.profile?.exit_type, 'Crashed');
  assert.equal(updatedPrefs.browser?.theme, undefined);
  assert.equal(updatedPrefs.autogenerated, undefined);
  const updatedLs = JSON.parse(fs.readFileSync(path.join(freshDir, 'Local State'), 'utf8'));
  assert.equal(updatedLs.os_crypt?.preserved, true);
  assert.equal(updatedLs.background_mode?.enabled, false);
});

test('host plist transaction journal tracks refcounts and recovers from dead PIDs cleanly', (t) => {
  const tmp = makeTempDir('sb-journal-test-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const journalPath = path.join(tmp, 'host-plist.journal.json');
  const kernelBundle = path.join(PKG_ROOT, 'browser', 'kernel', 'engine.noindex', 'Google Chrome.app');

  const beforeHost = readHostChromeBundlePath();
  assert.equal(isStealthBrowserChromePath(beforeHost, kernelBundle), false);

  const b1 = beginHostChromePlistTransaction('sess-1', kernelBundle, journalPath);
  assert.equal(b1.activeSessions, 1);
  assert.ok(fs.existsSync(journalPath));

  const b2 = beginHostChromePlistTransaction('sess-2', kernelBundle, journalPath);
  assert.equal(b2.activeSessions, 2);

  // Inject a dead session entry and confirm reconcile prunes only the dead one
  const raw = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  raw.sessions['dead-sess'] = { startedAt: new Date().toISOString(), pid: 9999999 };
  fs.writeFileSync(journalPath, JSON.stringify(raw, null, 2));

  const rec = reconcileHostChromePlist(kernelBundle, journalPath, { pruneDead: true });
  assert.equal(rec.activeSessions, 2);

  const e1 = endHostChromePlistTransaction('sess-1', kernelBundle, journalPath);
  assert.equal(e1.activeSessions, 1);
  assert.ok(fs.existsSync(journalPath));

  const e2 = endHostChromePlistTransaction('sess-2', kernelBundle, journalPath);
  assert.equal(e2.activeSessions, 0);
  assert.equal(fs.existsSync(journalPath), false);

  const afterHost = readHostChromeBundlePath();
  assert.equal(afterHost, beforeHost);
});

test('engine-guard binary handles policy, libproc, flock leases, and Time Machine exclusions', async (t) => {
  assert.equal(hasEngineGuardBinary(), true, `missing engine-guard at ${ENGINE_GUARD_BIN}`);

  const policy = checkForcedChromePolicy();
  assert.equal(policy.ok, true);
  assert.ok(Array.isArray(policy.forcedKeys));

  const selfInfo = inspectProcess(process.pid);
  assert.equal(selfInfo.alive, true);
  assert.equal(selfInfo.pid, process.pid);
  assert.ok(Number.isInteger(selfInfo.startSec) && selfInfo.startSec > 0);
  assert.ok(typeof selfInfo.executablePath === 'string' && selfInfo.executablePath.length > 0);

  const deadInfo = inspectProcess(9999999);
  assert.equal(deadInfo.alive, false);

  const tmp = makeTempDir('sb-guard-unit-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const excludedDir = path.join(tmp, 'cache');
  fs.mkdirSync(excludedDir, { recursive: true });
  assert.equal(excludeFromTimeMachine(excludedDir), true);
  const tmOut = execFileSync('tmutil', ['isexcluded', excludedDir], { encoding: 'utf8' });
  assert.match(tmOut, /\[Excluded\]/);

  const lockFile = path.join(tmp, 'test.lock');
  const lease1 = await acquireProfileLease(lockFile, { timeoutMs: 2000 });
  try {
    await assert.rejects(
      () => acquireProfileLease(lockFile, { timeoutMs: 120 }),
      /timed out|lock/i,
    );
  } finally {
    await lease1.release();
  }

  // Re-acquirable via withProfileLease even after previous callback throws
  await assert.rejects(
    () => withProfileLease(lockFile, async () => { throw new Error('boom'); }, { timeoutMs: 1000 }),
    /boom/,
  );
  const ranAfterThrow = await withProfileLease(lockFile, async () => 'acquired', { timeoutMs: 1000 });
  assert.equal(ranAfterThrow, 'acquired');
});

test('fixed per-resolution shared-display serials and profile path-safety guards isolate roots and block traversal', (t) => {
  const s1 = displaySerialForPool('1440x900@2', '/tmp/root-a');
  const s2 = displaySerialForPool('1440x900@2', '/tmp/root-b');
  const s1Again = displaySerialForPool('1440x900@2');
  assert.equal(s1, s2);
  assert.equal(s1, s1Again);
  assert.notEqual(s1, displaySerialForPool('1920x1200@2', '/tmp/root-a'));
  assert.ok(s1 >= 2 && s1 <= 0xffffffff);
  assert.ok(s2 >= 2 && s2 <= 0xffffffff);

  assert.equal(isSubPath('/a/b/c', '/a/b'), true);
  assert.equal(isSubPath('/a/bc', '/a/b'), false);

  for (const badName of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'bad name']) {
    assert.throws(() => validateProfileName(badName));
  }

  const tmpHome = makeTempDir('sb-profile-paths-');
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const out = runNodeEvalInCleanEnv(
    `import { createProfile, resolveProfilePaths } from './src/profiles.mjs';
     const created = createProfile('alpha', { themeColor: '112233' });
     const paths = resolveProfilePaths('alpha');
     console.log(JSON.stringify({ created, paths }));`,
    { SB_HOME: tmpHome },
  ).trim();
  const parsed = JSON.parse(out);
  assert.equal(parsed.created.config.themeColor, '#112233');
  assert.ok(isSubPath(parsed.paths.crashpadDir, parsed.paths.dir));
  assert.ok(isSubPath(parsed.paths.downloadsDir, parsed.paths.dir));
  assert.ok(isSubPath(parsed.paths.userDataDir, parsed.paths.dir));
  assert.match(parsed.paths.lockPath, /\.profile\.lock$/);
  // Credential stores and geo state are strictly profile-local.
  for (const key of ['vaultPath', 'passkeysPath', 'geoStatePath']) {
    assert.ok(isSubPath(parsed.paths[key], parsed.paths.dir), `${key} must live inside the profile dir`);
  }
  assert.equal(parsed.paths.serial, undefined);

  assert.equal(typeof unregisterFromLaunchServices, 'function');
  assert.equal(typeof HOST_PLIST_JOURNAL_PATH, 'string');
});

test('SIGKILL daemon fault injection kills only its own Chrome, keeps the shared display for survivors, and recovers', { timeout: 90000 }, async (t) => {
  const tmpHome = makeTempDir('sb-fi-home-');
  const tmpSock = fs.mkdtempSync('/tmp/sb-fi-');
  const sentinelSecret = 'sk-ant-test-secret-must-not-leak-to-chrome';
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    SB_HOME: tmpHome,
    SB_SOCKET_DIR: tmpSock,
    ANTHROPIC_API_KEY: sentinelSecret,
  };

  const runSb = async (args) => {
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      cwd: PKG_ROOT,
      env,
      encoding: 'utf8',
      timeout: 30000,
    });
    return stdout.trim();
  };

  let stoppedCleanly = false;
  t.after(async () => {
    if (!stoppedCleanly) {
      await runSb(['stop', '--all', '--json']).catch(() => {});
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpSock, { recursive: true, force: true });
  });

  // Two profiles share one virtual display (geo off: no external network required).
  await runSb(['profile', 'create', 'faulttest', '--theme-color', '#2A6FDB', '--geo', 'off', '--use', '--json']);
  await runSb(['profile', 'create', 'survivor', '--geo', 'off', '--window-size', '1280x800', '--json']);
  await runSb(['-p', 'faulttest', 'open', 'data:text/html,<title>FaultTestOne</title><h1>one</h1>', '--json']);
  await runSb(['-p', 'survivor', 'open', 'data:text/html,<title>Survivor</title><h1>two</h1>', '--json']);

  const survivorStatus = JSON.parse(await runSb(['-p', 'survivor', 'status', '--json']));
  const statusRaw = await runSb(['-p', 'faulttest', 'status', '--json']);
  const status = JSON.parse(statusRaw);
  assert.equal(status.browser.vdisplay.shared, true);
  assert.equal(status.browser.vdisplay.displayId, survivorStatus.browser.vdisplay.displayId);
  assert.equal(status.browser.vdisplay.pid, survivorStatus.browser.vdisplay.pid);
  assert.equal(status.browser.vdisplay.hiDPI, true);
  assert.equal(status.running, true);
  assert.equal(status.browserRunning, true);
  const daemonPid = status.pid;
  const chromePid = status.browser?.pid;
  const vdisplayPid = status.browser?.vdisplay?.pid;
  const expectedCrashpadDir = status.browser?.crashpadDir;

  assert.ok(Number.isInteger(daemonPid) && daemonPid > 0);
  assert.ok(Number.isInteger(chromePid) && chromePid > 0);
  assert.ok(Number.isInteger(vdisplayPid) && vdisplayPid > 0);
  assert.ok(expectedCrashpadDir && fs.existsSync(expectedCrashpadDir));

  // Verify Crashpad Time Machine exclusion, scoped Chrome env (no API keys), and BREAKPAD_DUMP_LOCATION
  const tmOut = execFileSync('tmutil', ['isexcluded', expectedCrashpadDir], { encoding: 'utf8' });
  assert.match(tmOut, /\[Excluded\]/);

  const psEnvOut = execFileSync('ps', ['eww', '-p', String(chromePid), '-o', 'command='], { encoding: 'utf8' });
  assert.ok(!psEnvOut.includes(sentinelSecret), 'Secret ANTHROPIC_API_KEY must not leak into Chrome process environment');

  // Verify chrome_crashpad_handler child --database matches profile crashpadDir
  const realCrashpadDir = fs.realpathSync(expectedCrashpadDir);
  const allPs = execFileSync('ps', ['-ax', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n');
  const crashpadLines = allPs.filter(
    (line) => line.includes('chrome_crashpad_handler') && line.includes(`--database=${realCrashpadDir}`),
  );
  assert.ok(
    crashpadLines.length >= 1,
    `Expected chrome_crashpad_handler with --database=${realCrashpadDir}, saw: ${allPs.filter((l) => l.includes('chrome_crashpad_handler')).join(' | ')}`,
  );

  // Verify host Chrome plist is clean while running. Each Chrome launch may rewrite
  // LastRunAppBundlePath shortly after startup; the journaled restore timers repair it within seconds.
  const kernelBundle = path.join(PKG_ROOT, 'browser', 'kernel', 'engine.noindex', 'Google Chrome.app');
  const plistDeadline = Date.now() + 8000;
  while (Date.now() < plistDeadline && isStealthBrowserChromePath(readHostChromeBundlePath(), kernelBundle)) {
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(isStealthBrowserChromePath(readHostChromeBundlePath(), kernelBundle), false);

  // Inject SIGKILL directly into daemon process!
  process.kill(daemonPid, 'SIGKILL');

  // The watchdog must kill only the orphaned Chrome of the dead daemon within <= 8s. The shared
  // virtual display belongs to the coordinator and must keep serving the surviving profile.
  const journalPath = path.join(tmpHome, 'host-chrome-plist.journal.json');
  const deadline = Date.now() + 8000;
  let chromeDead = false;
  while (Date.now() < deadline) {
    chromeDead = !inspectProcess(chromePid).alive;
    if (chromeDead) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(chromeDead, true, `Chrome pid=${chromePid} survived daemon SIGKILL past 8s`);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(inspectProcess(vdisplayPid).alive, true, 'shared vdisplay must survive one daemon crash');
  assert.equal(inspectProcess(survivorStatus.browser.pid).alive, true, 'surviving profile Chrome must keep running');
  const survivorAfter = JSON.parse(await runSb(['-p', 'survivor', 'status', '--json']));
  assert.equal(survivorAfter.browserRunning, true);
  assert.equal(survivorAfter.browser.vdisplay.displayId, survivorStatus.browser.vdisplay.displayId);
  assert.equal(JSON.parse(await runSb(['-p', 'survivor', 'title', '--json'])).title, 'Survivor');
  assert.equal(isStealthBrowserChromePath(readHostChromeBundlePath(), kernelBundle), false);

  // Immediate restart after SIGKILL crash must self-heal SingletonLock and succeed
  const reopenRaw = await runSb(['-p', 'faulttest', 'open', 'data:text/html,<title>RestartRecovered</title>', '--json']);
  const reopened = JSON.parse(reopenRaw);
  assert.equal(reopened.title, 'RestartRecovered');

  const statusAfter = JSON.parse(await runSb(['-p', 'faulttest', 'status', '--json']));
  assert.equal(statusAfter.browserRunning, true);
  assert.notEqual(statusAfter.browser?.pid, chromePid);

  // The restarted profile rejoins the same shared display.
  assert.equal(statusAfter.browser.vdisplay.pid, vdisplayPid);

  // Stopping one profile keeps the display; stopping all leaves zero processes and no journal.
  await runSb(['-p', 'faulttest', 'stop', '--json']);
  assert.equal(inspectProcess(statusAfter.pid).alive, false);
  assert.equal(inspectProcess(statusAfter.browser.pid).alive, false);
  assert.equal(inspectProcess(vdisplayPid).alive, true);

  const stopAll = JSON.parse(await runSb(['stop', '--all', '--json']));
  stoppedCleanly = true;
  assert.equal(stopAll.coordinatorStopped, true);
  assert.equal(inspectProcess(survivorStatus.pid).alive, false);
  assert.equal(inspectProcess(survivorStatus.browser.pid).alive, false);
  assert.equal(inspectProcess(vdisplayPid).alive, false);
  assert.equal(fs.existsSync(journalPath), false, `Host plist journal ${journalPath} survived stop --all`);
  assert.equal(isStealthBrowserChromePath(readHostChromeBundlePath(), kernelBundle), false);
});

test('headless mode is completely removed across launch() and CLI flags', async (t) => {
  const tmpDir = makeTempDir('sb-no-headless-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  await assert.rejects(
    () => launch(tmpDir, { headless: true }),
    /headless.*removed/i,
  );
  await assert.rejects(
    () => launch(tmpDir, { contextOptions: { headless: true } }),
    /headless.*removed/i,
  );
  await assert.rejects(
    () => launch(tmpDir, { args: ['--headless=new'] }),
    /headless.*removed/i,
  );

  let stderr = '';
  let exitCode = 0;
  try {
    execFileSync(process.execPath, [CLI_PATH, 'start', '--headless'], {
      cwd: PKG_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
  } catch (err) {
    exitCode = err.status;
    stderr = `${err.stdout || ''}\n${err.stderr || ''}`;
  }
  assert.notEqual(exitCode, 0);
  assert.match(stderr, /--headless.*removed/i);
  assert.match(stderr, /--visible|virtual-display/i);
});
