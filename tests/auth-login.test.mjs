import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

import { PKG_ROOT } from '../src/runtime.mjs';
import {
  generateTotp,
  parseTotpSecret,
  parsePasswordsCsv,
  importVaultCsv,
  addVaultEntry,
  listVaultEntries,
  getVaultEntryForLogin,
  removeVaultEntry,
} from '../src/vault.mjs';
import { listPasskeys } from '../src/passkey.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.join(PKG_ROOT, 'bin', 'cli.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runSbWithEnv(args, env, stdinText = null, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [CLI_PATH, ...args],
      { cwd: PKG_ROOT, env, encoding: 'utf8', timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      },
    );
    if (stdinText !== null && child.stdin) {
      child.stdin.end(stdinText);
    }
  });
}

function startLocalAuthServer() {
  const challengeB64 = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
  const userIdB64 = Buffer.from('pkuser-id-01').toString('base64url');
  const totpSecret = 'JBSWY3DPEHPK3PXP';
  let captchaClicks = 0;

  const isValidTotp = (code) => {
    const now = Date.now();
    for (const delta of [-30000, 0, 30000]) {
      if (generateTotp(totpSecret, { timestampMs: now + delta }).code === String(code || '').trim()) {
        return true;
      }
    }
    return false;
  };

  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && urlObj.pathname === '/login-single') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Single Login</title></head><body>
        <h1>Sign in</h1>
        <form method="POST" action="/do-login-single">
          <input type="email" name="email" autocomplete="username" placeholder="Email" required />
          <input type="password" name="password" autocomplete="current-password" placeholder="Password" required />
          <button type="submit">Sign In</button>
        </form>
      </body></html>`);
      return;
    }

    if (req.method === 'POST' && urlObj.pathname === '/do-login-single') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const email = params.get('email') || '';
        const pw = params.get('password') || '';
        if ((email === 'alice@example.com' && pw === 'S3cret-Pass!99')
            || (email === 'iframe@example.com' && pw === 'IframeSecret#2')) {
          res.writeHead(302, { Location: `/dashboard?user=${encodeURIComponent(email)}` });
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body><div role="alert">Invalid credentials</div></body></html>');
        }
      });
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/login-twostep') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Two-Step Login</title></head><body>
        <h1>Sign in</h1>
        <div id="step1">
          <input id="ident" name="identifier" type="text" autocomplete="username" placeholder="Email" />
          <button id="nextBtn" type="button">Next</button>
        </div>
        <form id="step2" method="POST" action="/do-twostep-pw" style="display:none">
          <input id="hiddenUser" type="hidden" name="username" />
          <input id="pw" name="password" type="password" autocomplete="current-password" placeholder="Password" />
          <button id="pwBtn" type="submit">Continue</button>
        </form>
        <script>
          document.getElementById('nextBtn').addEventListener('click', () => {
            const val = document.getElementById('ident').value;
            if (!val) return;
            document.getElementById('hiddenUser').value = val;
            document.getElementById('step1').style.display = 'none';
            document.getElementById('step2').style.display = 'block';
          });
        </script>
      </body></html>`);
      return;
    }

    if (req.method === 'POST' && urlObj.pathname === '/do-twostep-pw') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        if (params.get('username') === 'bob@example.com' && params.get('password') === 'SuperTwoStep#1') {
          res.writeHead(302, { Location: '/otp-step' });
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body><div role="alert">Wrong password</div></body></html>');
        }
      });
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/otp-step') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>2FA Verification</title></head><body>
        <h1>Two-factor verification</h1>
        <form method="POST" action="/do-otp">
          <input name="otp" autocomplete="one-time-code" inputmode="numeric" placeholder="6-digit code" />
          <button type="submit">Verify</button>
        </form>
      </body></html>`);
      return;
    }

    if (req.method === 'POST' && urlObj.pathname === '/do-otp') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        if (isValidTotp(params.get('otp'))) {
          res.writeHead(302, { Location: '/dashboard?step=2fa-ok' });
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body><div role="alert">Invalid code</div></body></html>');
        }
      });
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/login-iframe-host') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Iframe Login</title></head><body>
        <h1>Embedded Auth</h1>
        <iframe src="/login-single" width="500" height="400"></iframe>
      </body></html>`);
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/login-captcha') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Challenge</title></head><body>
        <form method="POST" action="/do-login-single">
          <input type="email" name="email" autocomplete="username" />
          <input type="password" name="password" autocomplete="current-password" />
          <div class="g-recaptcha" style="width:300px;height:80px;display:block">
            Verify you are human
            <button id="capBtn" type="button" onclick="fetch('/captcha-clicked')">I am human</button>
          </div>
          <button type="submit">Sign In</button>
        </form>
      </body></html>`);
      return;
    }

    if (urlObj.pathname === '/captcha-clicked') {
      captchaClicks += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('clicked');
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/passkey-enroll') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Enroll Passkey</title></head><body>
        <h1>Security Settings</h1>
        <button id="enrollBtn" type="button">Create Passkey</button>
        <div id="status"></div>
        <script>
          const b64ToBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
          document.getElementById('enrollBtn').addEventListener('click', async () => {
            const cred = await navigator.credentials.create({
              publicKey: {
                challenge: b64ToBuf('${challengeB64}'),
                rp: { name: 'LocalTest', id: 'localhost' },
                user: { id: b64ToBuf('${userIdB64}'), name: 'pkuser@localhost', displayName: 'PK User' },
                pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
                authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
                timeout: 15000
              }
            });
            document.getElementById('status').textContent = cred ? 'ENROLLED:' + cred.id : 'FAILED';
          });
        </script>
      </body></html>`);
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/passkey-login') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Passkey Sign In</title></head><body>
        <h1>Sign in</h1>
        <button id="pkLoginBtn" type="button">Sign in with a Passkey</button>
        <script>
          const b64ToBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
          document.getElementById('pkLoginBtn').addEventListener('click', async () => {
            const assertion = await navigator.credentials.get({
              publicKey: {
                challenge: b64ToBuf('${challengeB64}'),
                rpId: 'localhost',
                userVerification: 'required',
                timeout: 10000
              }
            });
            if (assertion && assertion.id) {
              window.location.href = '/dashboard?passkey=ok';
            }
          });
        </script>
      </body></html>`);
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/dashboard') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Dashboard</title></head><body><h1>Welcome home</h1><a href="/logout">Sign out</a></body></html>');
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        baseUrl: `http://localhost:${port}`,
        getCaptchaClicks: () => captchaClicks,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('vault parses TOTP/otpauth, imports Apple & Chrome CSVs, isolates domains, and keeps 0600 redaction', (t) => {
  const tmp = makeTempDir('sb-vault-unit-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const vaultPath = path.join(tmp, 'vault.json');

  // RFC 6238 SHA1 & SHA256 vectors at t=59s
  const sha1 = generateTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', { timestampMs: 59000 });
  assert.equal(sha1.code, '287082'); // wait: check digits=8 vs 6!
  const sha1Eight = generateTotp('otpauth://totp/Test:a?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8', { timestampMs: 59000 });
  assert.equal(sha1Eight.code, '94287082');
  const sha256Eight = generateTotp(
    'otpauth://totp/Test:a?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA====&algorithm=SHA256&digits=8',
    { timestampMs: 59000 },
  );
  assert.equal(sha256Eight.code, '46119246');

  const parsedOtp = parseTotpSecret('otpauth://totp/Google:me@example.com?secret=jbsw y3dp-ehpk3pxp&period=30&digits=6');
  assert.equal(parsedOtp.secret, 'JBSWY3DPEHPK3PXP');
  assert.equal(parsedOtp.digits, 6);

  // Apple Passwords + Chrome CSV formats
  const appleCsv = '\uFEFFTitle,URL,Username,Password,Notes,OTPAuth\n'
    + '"Google, Work",https://accounts.google.com/signin,alice@corp.com,"pw,with""quote",note1,otpauth://totp/Google:alice?secret=JBSWY3DPEHPK3PXP\n';
  const chromeCsv = 'name,url,username,password,note\nGitHub,https://github.com/login,octo,gh-secret-1,dev\n';
  assert.equal(parsePasswordsCsv(appleCsv).length, 1);
  assert.equal(parsePasswordsCsv(chromeCsv).length, 1);

  const csvFile = path.join(tmp, 'apple.csv');
  fs.writeFileSync(csvFile, appleCsv, 'utf8');
  const imp1 = importVaultCsv(csvFile, { vaultPath });
  assert.equal(imp1.imported, 1);
  assert.equal(fs.statSync(vaultPath).mode & 0o777, 0o600);
  assert.equal(imp1.entries[0].password, undefined);
  assert.equal(imp1.entries[0].totpSecret, undefined);
  assert.equal(imp1.entries[0].hasPassword, true);
  assert.equal(imp1.entries[0].hasTotp, true);

  const imp2 = importVaultCsv(csvFile, { vaultPath });
  assert.equal(imp2.updated, 1);
  assert.equal(imp2.total, 1);

  addVaultEntry({ domain: 'google.com', username: 'parent@google.com', password: 'parent-pw' }, { vaultPath });
  assert.equal(getVaultEntryForLogin('https://evilgoogle.com/login', { vaultPath }).entry, null);
  assert.equal(getVaultEntryForLogin('https://mail.google.com/', { vaultPath }).entry.username, 'parent@google.com');
  assert.equal(getVaultEntryForLogin('https://accounts.google.com/v3/signin', { vaultPath }).entry.username, 'alice@corp.com');

  const listed = listVaultEntries({ vaultPath });
  assert.equal(listed.length, 2);
  for (const e of listed) {
    assert.equal(e.password, undefined);
    assert.equal(e.totpSecret, undefined);
  }

  const rmRes = removeVaultEntry('accounts.google.com', { username: 'alice@corp.com', vaultPath });
  assert.equal(rmRes.removedCount, 1);
  assert.equal(rmRes.removed[0].password, undefined);
});

test('end-to-end sb login, vault import/save, TOTP, iframe, CAPTCHA halt, and WebAuthn software Passkey', { timeout: 120000 }, async (t) => {
  const srv = await startLocalAuthServer();
  const tmpHome = makeTempDir('sb-auth-home-');
  const tmpSock = fs.mkdtempSync('/tmp/sb-auth-sock-');
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    SB_HOME: tmpHome,
    SB_SOCKET_DIR: tmpSock,
  };

  t.after(async () => {
    await runSbWithEnv(['stop', '--all', '--json'], env).catch(() => {});
    await srv.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpSock, { recursive: true, force: true });
  });

  // Deterministic launch (no GeoIP lookups) plus a second profile to prove account isolation.
  await runSbWithEnv(['profile', 'update', 'default', '--geo', 'off', '--json'], env);
  await runSbWithEnv(['profile', 'create', 'other', '--geo', 'off', '--json'], env);

  // 1. Single-step login with --pass-stdin + --save
  await runSbWithEnv(['open', `${srv.baseUrl}/login-single`, '--json'], env);
  const s1 = JSON.parse(
    (await runSbWithEnv(
      ['login', '--user', 'alice@example.com', '--pass-stdin', '--save', '--json'],
      env,
      'S3cret-Pass!99\n',
    )).stdout,
  );
  assert.equal(s1.ok, true);
  assert.equal(s1.stage, 'logged_in');
  assert.equal(s1.saved, true);
  assert.equal(s1.source, 'inline');

  // Saved credentials land in the profile-local vault, never in a global store.
  const vaultFile = path.join(tmpHome, 'profiles', 'default', 'vault.json');
  assert.equal(fs.statSync(vaultFile).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(tmpHome, 'vault.json')), false);
  const otherVault = JSON.parse((await runSbWithEnv(['-p', 'other', 'vault', 'list', '--json'], env)).stdout);
  assert.equal(otherVault.total, 0, 'another profile must not see this profile\'s vault');

  const vaultList = JSON.parse((await runSbWithEnv(['vault', 'list', '--json'], env)).stdout);
  assert.equal(vaultList.total, 1);
  assert.equal(vaultList.entries[0].username, 'alice@example.com');
  assert.equal(JSON.stringify(vaultList).includes('S3cret-Pass!99'), false);

  // 2. Zero-arg sb login from saved vault
  await runSbWithEnv(['open', `${srv.baseUrl}/login-single`, '--json'], env);
  const s2 = JSON.parse((await runSbWithEnv(['login', '--json'], env)).stdout);
  assert.equal(s2.ok, true);
  assert.equal(s2.stage, 'logged_in');
  assert.equal(s2.source, 'vault');

  // 3. Two-step + live TOTP in single sb login call
  await runSbWithEnv(['open', `${srv.baseUrl}/login-twostep`, '--json'], env);
  const s3 = JSON.parse(
    (await runSbWithEnv(
      ['login', '--user', 'bob@example.com', '--pass', 'SuperTwoStep#1', '--totp-secret', 'JBSWY3DPEHPK3PXP', '--json'],
      env,
    )).stdout,
  );
  assert.equal(s3.ok, true);
  assert.equal(s3.stage, 'logged_in');
  for (const step of ['filled_username', 'submitted_identifier', 'filled_password', 'submitted_password', 'filled_totp', 'submitted_totp']) {
    assert.ok(s3.steps.includes(step), `Expected step ${step} in ${JSON.stringify(s3.steps)}`);
  }

  // 4. Iframe login form
  await runSbWithEnv(['open', `${srv.baseUrl}/login-iframe-host`, '--json'], env);
  const s4 = JSON.parse(
    (await runSbWithEnv(
      ['login', '--user', 'iframe@example.com', '--pass', 'IframeSecret#2', '--no-vault', '--json'],
      env,
    )).stdout,
  );
  assert.equal(s4.ok, true);
  assert.equal(s4.stage, 'logged_in');

  // 5. CAPTCHA halts immediately without clicking challenge
  await runSbWithEnv(['open', `${srv.baseUrl}/login-captcha`, '--json'], env);
  const s5 = JSON.parse(
    (await runSbWithEnv(
      ['login', '--user', 'bot@example.com', '--pass', 'AnyPass123', '--no-auto-show', '--no-vault', '--json'],
      env,
    )).stdout,
  );
  assert.equal(s5.ok, false);
  assert.equal(s5.stage, 'needs_human');
  assert.equal(s5.reason, 'captcha_detected');
  assert.equal(srv.getCaptchaClicks(), 0);

  // 6. WebAuthn software Passkey enroll -> list (redacted, 0600) -> fresh-page login
  await runSbWithEnv(['open', `${srv.baseUrl}/passkey-enroll`, '--json'], env);
  const enrollPromise = runSbWithEnv(['passkey', 'enroll', '--rp-id', 'localhost', '--timeout', '20000', '--json'], env);
  await new Promise((r) => setTimeout(r, 350));
  await runSbWithEnv(['click', '#enrollBtn', '--json'], env);
  const enrollRes = JSON.parse((await enrollPromise).stdout);
  assert.equal(enrollRes.enrolled, true);
  assert.equal(enrollRes.passkey.rpId, 'localhost');
  assert.equal(enrollRes.passkey.privateKey, undefined);

  const pkFile = path.join(tmpHome, 'profiles', 'default', 'passkeys.json');
  assert.equal(fs.statSync(pkFile).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(tmpHome, 'passkeys.json')), false);
  const otherPk = JSON.parse((await runSbWithEnv(['-p', 'other', 'passkey', 'list', '--json'], env)).stdout);
  assert.equal(otherPk.total, 0, 'another profile must not see this profile\'s passkeys');
  const pkListed = listPasskeys({ passkeysPath: pkFile });
  assert.equal(pkListed.length, 1);
  assert.equal(pkListed[0].privateKey, undefined);
  const pkCliList = JSON.parse((await runSbWithEnv(['passkey', 'list', '--json'], env)).stdout);
  assert.equal(pkCliList.total, 1);
  assert.equal(pkCliList.passkeys[0].privateKey, undefined);

  await runSbWithEnv(['open', `${srv.baseUrl}/passkey-login`, '--json'], env);
  const pkLoginRes = JSON.parse((await runSbWithEnv(['login', '--no-vault', '--json'], env)).stdout);
  assert.equal(pkLoginRes.ok, true);
  assert.equal(pkLoginRes.stage, 'logged_in');
  assert.equal(pkLoginRes.passkeyUsed, true);
  assert.match(pkLoginRes.url, /\/dashboard\?passkey=ok/);

  const pkCliAfter = JSON.parse((await runSbWithEnv(['passkey', 'list', '--json'], env)).stdout);
  assert.ok(pkCliAfter.passkeys[0].signCount >= 2, `Expected incremented signCount, got ${pkCliAfter.passkeys[0].signCount}`);

  // 7. Activity telemetry never leaks plaintext passwords or TOTP secrets
  const statusRes = JSON.parse((await runSbWithEnv(['status', '--json'], env)).stdout);
  const telemetryStr = JSON.stringify({
    recentActivity: statusRes.recentActivity,
    lastCaller: statusRes.lastCaller,
  });
  for (const secret of ['S3cret-Pass!99', 'SuperTwoStep#1', 'IframeSecret#2', 'JBSWY3DPEHPK3PXP']) {
    assert.equal(telemetryStr.includes(secret), false, `Telemetry leaked secret "${secret}"!`);
  }

  await runSbWithEnv(['stop', '--all', '--json'], env);
});
