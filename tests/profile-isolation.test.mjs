// Per-profile account isolation: profile-scoped credential stores, legacy migration, configuration-only
// clones, explicit profile targeting, schema v2 geo modes, and state-root-namespaced sockets.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import { PKG_ROOT } from '../src/runtime.mjs';
import { loadVault, listVaultEntries, addVaultEntry } from '../src/vault.mjs';
import { loadPasskeys, listPasskeys } from '../src/passkey.mjs';

const CLI_PATH = path.join(PKG_ROOT, 'bin', 'cli.mjs');

function makeEnv(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-iso-home-'));
  const sock = fs.mkdtempSync('/tmp/sb-iso-');
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(sock, { recursive: true, force: true });
  });
  return {
    home,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR || os.tmpdir(),
      SB_HOME: home,
      SB_SOCKET_DIR: sock,
    },
  };
}

function sb(env, args, extraEnv = {}) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: PKG_ROOT,
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
    timeout: 20000,
  });
  return { code: res.status, stdout: res.stdout.trim(), stderr: res.stderr.trim() };
}

function sbJson(env, args, extraEnv) {
  const res = sb(env, [...args, '--json'], extraEnv);
  assert.equal(res.code, 0, `sb ${args.join(' ')} failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function evalModule(env, script) {
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: PKG_ROOT,
    env,
    encoding: 'utf8',
    timeout: 15000,
  }).trim();
}

test('credential stores have no global default and vault/passkey commands are profile-scoped', (t) => {
  // Library APIs refuse to run without an explicit profile-scoped path.
  assert.throws(() => loadVault(), /profile-scoped vaultPath/);
  assert.throws(() => listVaultEntries(), /profile-scoped vaultPath/);
  assert.throws(() => addVaultEntry({ domain: 'example.com', username: 'u', password: 'p' }), /profile-scoped vaultPath/);
  assert.throws(() => loadPasskeys(), /profile-scoped passkeysPath/);
  assert.throws(() => listPasskeys(), /profile-scoped passkeysPath/);

  const { home, env } = makeEnv(t);
  sbJson(env, ['profile', 'create', 'work']);
  sbJson(env, ['profile', 'create', 'personal']);

  // Same domain, different accounts, resolved before dispatch through -p / SB_PROFILE_NAME.
  sbJson(env, ['-p', 'work', 'vault', 'add', 'example.com', '--user', 'work-user', '--pass', 'work-secret']);
  sbJson(env, ['vault', 'add', 'example.com', '--user', 'personal-user', '--pass', 'personal-secret'], { SB_PROFILE_NAME: 'personal' });
  const work = sbJson(env, ['-p', 'work', 'vault', 'list']);
  const personal = sbJson(env, ['-p', 'personal', 'vault', 'list']);
  assert.deepEqual(work.entries.map((e) => e.username), ['work-user']);
  assert.deepEqual(personal.entries.map((e) => e.username), ['personal-user']);
  assert.equal(sbJson(env, ['vault', 'list']).total, 0, 'default profile must stay empty');
  assert.equal(sbJson(env, ['-p', 'work', 'passkey', 'list']).total, 0);

  for (const name of ['work', 'personal']) {
    const file = path.join(home, 'profiles', name, 'vault.json');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  }
  assert.equal(fs.existsSync(path.join(home, 'vault.json')), false);
  assert.equal(fs.readFileSync(path.join(home, 'profiles', 'work', 'vault.json'), 'utf8').includes('personal-secret'), false);

  // Explicit targets must exist, and scoping never rewrites the persisted active profile.
  const missing = sb(env, ['-p', 'ghost', 'vault', 'list']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Profile "ghost" does not exist/);
  assert.equal(sb(env, ['status'], { SB_PROFILE_NAME: 'ghost' }).code, 1);
  assert.equal(fs.existsSync(path.join(home, 'profiles', 'ghost')), false);
  assert.equal(fs.existsSync(path.join(home, 'active-profile')), false);
  assert.equal(JSON.parse(sb(env, ['status'], { SB_PROFILE_NAME: 'work' }).stdout).profileName, 'work');
});

test('legacy global vault/passkeys migrate once into profiles/default and never overwrite', (t) => {
  const { home, env } = makeEnv(t);
  const legacyVault = path.join(home, 'vault.json');
  const legacyPasskeys = path.join(home, 'passkeys.json');
  const vaultBody = JSON.stringify({ version: 1, entries: [{ id: 'a1', domain: 'legacy.example', username: 'old', password: 'old-pw' }] });
  fs.writeFileSync(legacyVault, vaultBody, { mode: 0o644 });
  fs.writeFileSync(legacyPasskeys, JSON.stringify({ version: 1, credentials: [] }), { mode: 0o644 });

  // Destination passkeys.json already exists: both files must be kept untouched.
  const defaultDir = path.join(home, 'profiles', 'default');
  fs.mkdirSync(defaultDir, { recursive: true, mode: 0o700 });
  const existingPasskeys = JSON.stringify({ version: 1, credentials: [], marker: 'keep-me' });
  fs.writeFileSync(path.join(defaultDir, 'passkeys.json'), existingPasskeys, { mode: 0o600 });

  sbJson(env, ['profile', 'create', 'other']);
  // Migration targets "default" only; other profiles never fall back to the global store.
  assert.equal(sbJson(env, ['-p', 'other', 'vault', 'list']).total, 0);
  const migrated = sbJson(env, ['vault', 'list']);
  assert.deepEqual(migrated.entries.map((e) => e.domain), ['legacy.example']);

  const movedVault = path.join(defaultDir, 'vault.json');
  assert.equal(fs.existsSync(legacyVault), false, 'legacy vault must be moved');
  assert.equal(fs.readFileSync(movedVault, 'utf8'), vaultBody);
  assert.equal(fs.statSync(movedVault).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(legacyPasskeys), true, 'conflicting legacy passkeys must be kept');
  assert.equal(fs.readFileSync(path.join(defaultDir, 'passkeys.json'), 'utf8'), existingPasskeys);

  // Idempotent: a second run changes nothing.
  sbJson(env, ['vault', 'list']);
  assert.equal(fs.readFileSync(movedVault, 'utf8'), vaultBody);
  assert.equal(fs.existsSync(legacyPasskeys), true);
});

test('profile clone is configuration-only unless secrets or browser state are explicitly included', (t) => {
  const { home, env } = makeEnv(t);
  sbJson(env, ['profile', 'create', 'src', '--proxy', 'http://user:hunter2@127.0.0.1:9', '--tz', 'Asia/Tokyo', '--window-size', '1280x800', '--notes', 'source']);
  sbJson(env, ['-p', 'src', 'vault', 'add', 'example.com', '--user', 'u', '--pass', 'p']);
  const srcDir = path.join(home, 'profiles', 'src');
  fs.writeFileSync(path.join(srcDir, 'passkeys.json'), JSON.stringify({ version: 1, credentials: [] }), { mode: 0o600 });
  fs.writeFileSync(path.join(srcDir, 'user-data-chrome', 'Default', 'Cookies'), 'cookie-db');

  const plain = sbJson(env, ['profile', 'clone', 'src', 'plain']);
  assert.deepEqual(plain.included, { secrets: false, browserState: false });
  assert.equal(plain.proxyCredentialsStripped, true);
  assert.equal(plain.profile.proxy, 'http://127.0.0.1:9');
  assert.equal(plain.profile.timezoneId, 'Asia/Tokyo');
  assert.equal(plain.profile.geoMode, 'manual');
  assert.equal(plain.profile.windowSize, '1280x800');
  const plainDir = path.join(home, 'profiles', 'plain');
  assert.equal(fs.existsSync(path.join(plainDir, 'vault.json')), false);
  assert.equal(fs.existsSync(path.join(plainDir, 'passkeys.json')), false);
  assert.equal(fs.existsSync(path.join(plainDir, 'user-data-chrome', 'Default', 'Cookies')), false);
  assert.equal(fs.readFileSync(path.join(plainDir, 'profile.json'), 'utf8').includes('hunter2'), false);

  const secrets = sbJson(env, ['profile', 'clone', 'src', 'withsecrets', '--include-secrets']);
  assert.deepEqual(secrets.included, { secrets: true, browserState: false });
  const secretsDir = path.join(home, 'profiles', 'withsecrets');
  assert.equal(fs.statSync(path.join(secretsDir, 'vault.json')).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(secretsDir, 'passkeys.json')), true);
  assert.equal(fs.readFileSync(path.join(secretsDir, 'profile.json'), 'utf8').includes('hunter2'), true);
  assert.equal(fs.existsSync(path.join(secretsDir, 'user-data-chrome', 'Default', 'Cookies')), false);

  const full = sbJson(env, ['profile', 'clone', 'src', 'full', '--include-browser-state']);
  assert.deepEqual(full.included, { secrets: false, browserState: true });
  assert.equal(fs.existsSync(path.join(home, 'profiles', 'full', 'user-data-chrome', 'Default', 'Cookies')), true);
  assert.equal(fs.existsSync(path.join(home, 'profiles', 'full', 'vault.json')), false);
});

test('profile.json schema v2: geo mode defaults, v1 migration, ensure idempotency and validation', (t) => {
  const { home, env } = makeEnv(t);
  // New profiles (including a freshly created default) follow the network egress.
  assert.equal(sbJson(env, ['profile', 'ensure', 'fresh']).profile.geoMode, 'auto');
  assert.equal(sbJson(env, ['profile', 'list']).profiles.find((p) => p.name === 'default').geoMode, 'auto');
  assert.equal(sbJson(env, ['profile', 'create', 'tokyo', '--tz', 'Asia/Tokyo']).profile.geoMode, 'manual');

  // ensure: idempotent, never overwrites, never starts a daemon or Chrome.
  const again = sbJson(env, ['profile', 'ensure', 'fresh', '--tz', 'Europe/Paris']);
  assert.equal(again.created, false);
  assert.equal(again.profile.geoMode, 'auto');
  assert.equal(again.profile.timezoneId, null);
  assert.equal(sbJson(env, ['-p', 'fresh', 'status']).running, false);

  // Existing v1 profiles: explicit timezone -> manual, otherwise off (no unsolicited lookups).
  for (const [name, timezoneId] of [['v1tz', 'Europe/Berlin'], ['v1plain', null]]) {
    const dir = path.join(home, 'profiles', name);
    fs.mkdirSync(path.join(dir, 'user-data-chrome'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ version: 1, engine: 'chrome', name, timezoneId }), { mode: 0o600 });
  }
  const listed = sbJson(env, ['profile', 'list']).profiles;
  assert.equal(listed.find((p) => p.name === 'v1tz').geoMode, 'manual');
  assert.equal(listed.find((p) => p.name === 'v1plain').geoMode, 'off');
  const persisted = JSON.parse(fs.readFileSync(path.join(home, 'profiles', 'v1plain', 'profile.json'), 'utf8'));
  assert.equal(persisted.version, 2);
  assert.equal(persisted.geoMode, 'off');
  assert.equal(fs.statSync(path.join(home, 'profiles', 'v1plain', 'profile.json')).mode & 0o777, 0o600);

  // Geo never touches locale; switching modes is explicit.
  const updated = sbJson(env, ['profile', 'update', 'v1plain', '--geo', 'auto', '--locale', 'ja-JP']);
  assert.equal(updated.profile.geoMode, 'auto');
  assert.equal(updated.profile.locale, 'ja-JP');
  assert.equal(sbJson(env, ['profile', 'update', 'v1plain', '--tz', 'Asia/Seoul']).profile.geoMode, 'manual');

  // Validation: bad geo mode, authenticated SOCKS, case-insensitive name collisions.
  assert.match(sb(env, ['profile', 'create', 'bad1', '--geo', 'sometimes']).stderr, /Invalid geo mode/);
  assert.match(sb(env, ['profile', 'create', 'bad2', '--proxy', 'socks5://u:p@127.0.0.1:1080']).stderr, /cannot authenticate to SOCKS/);
  assert.equal(fs.existsSync(path.join(home, 'profiles', 'bad2')), false);
  // Case-insensitive APFS would alias "Fresh" onto "fresh": it must be rejected either way.
  assert.match(sb(env, ['profile', 'create', 'Fresh']).stderr, /already exists|collides with existing profile/);
});

test('socket paths are namespaced by the canonical state root', (t) => {
  const a = makeEnv(t);
  const b = makeEnv(t);
  const script = "import { socketPathForProfile, COORDINATOR_SOCK } from './src/runtime.mjs'; console.log(JSON.stringify([socketPathForProfile('default'), COORDINATOR_SOCK]));";
  const sharedSockDir = a.env.SB_SOCKET_DIR;
  const [sockA, coordA] = JSON.parse(evalModule({ ...a.env, SB_SOCKET_DIR: sharedSockDir }, script));
  const [sockB, coordB] = JSON.parse(evalModule({ ...b.env, SB_SOCKET_DIR: sharedSockDir }, script));
  const [sockA2] = JSON.parse(evalModule({ ...a.env, SB_SOCKET_DIR: sharedSockDir }, script));
  assert.equal(sockA, sockA2);
  assert.notEqual(sockA, sockB, 'distinct SB_HOME roots must not share a profile socket');
  assert.notEqual(coordA, coordB, 'distinct SB_HOME roots must not share a coordinator socket');
  assert.ok(Buffer.byteLength(sockA) <= 103);
});
