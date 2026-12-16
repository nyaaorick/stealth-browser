import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  KERNEL_LOCK_PATH,
  readKernelLock,
} from '../src/runtime.mjs';
import {
  downloadDmgFromPrimary,
  downloadDmgFromFallback,
  ensureKernelInstalled,
  isKernelInstalled,
  uninstallKernel,
} from '../src/kernel-fetch.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('readKernelLock validates schema, HTTPS, trusted hosts, team ID, part sizes, and symlinks', (t) => {
  const tmp = makeTempDir('sb-lock-schema-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const validLock = JSON.parse(fs.readFileSync(KERNEL_LOCK_PATH, 'utf8'));

  const validFile = path.join(tmp, 'valid-lock.json');
  fs.writeFileSync(validFile, JSON.stringify(validLock));
  assert.equal(readKernelLock(validFile).version, validLock.version);

  // Reject symlinked lockfile
  const linkFile = path.join(tmp, 'link-lock.json');
  fs.symlinkSync(validFile, linkFile);
  assert.throws(() => readKernelLock(linkFile), /regular non-symlink/);

  // Reject non-HTTPS primary URL
  const httpLock = structuredClone(validLock);
  httpLock.primary.urls = ['http://dl.google.com/release2/chrome/test/GoogleChrome.dmg'];
  const httpFile = path.join(tmp, 'http-lock.json');
  fs.writeFileSync(httpFile, JSON.stringify(httpLock));
  assert.throws(() => readKernelLock(httpFile), /HTTPS is required/);

  // Reject untrusted host in fallback parts
  const evilHostLock = structuredClone(validLock);
  evilHostLock.fallback.parts[0].url = 'https://evil.example.com/part00';
  const evilFile = path.join(tmp, 'evil-lock.json');
  fs.writeFileSync(evilFile, JSON.stringify(evilHostLock));
  assert.throws(() => readKernelLock(evilFile), /Untrusted kernel lock host/);

  // Reject wrong Team ID
  const teamLock = structuredClone(validLock);
  teamLock.teamIdentifier = '3K364SBQT3';
  const teamFile = path.join(tmp, 'team-lock.json');
  fs.writeFileSync(teamFile, JSON.stringify(teamLock));
  assert.throws(() => readKernelLock(teamFile), /EQHXZ8M8AV/);

  // Reject mismatched fallback chunk size total vs dmg.size
  const sizeMismatchLock = structuredClone(validLock);
  sizeMismatchLock.fallback.parts[0].size -= 1;
  const sizeFile = path.join(tmp, 'size-lock.json');
  fs.writeFileSync(sizeFile, JSON.stringify(sizeMismatchLock));
  assert.throws(() => readKernelLock(sizeFile), /sum of fallback part sizes/);
});

test('chunked fallback downloads & reassembles when primary fails and rejects corrupt chunks', async (t) => {
  const payload = crypto.randomBytes(180 * 1024);
  const fullSha = sha256Hex(payload);
  const chunk1 = payload.subarray(0, 65 * 1024);
  const chunk2 = payload.subarray(65 * 1024, 130 * 1024);
  const chunk3 = payload.subarray(130 * 1024);

  const badChunk2 = Buffer.from(chunk2);
  badChunk2[123] ^= 0xff;

  const srv = http.createServer((req, res) => {
    if (req.url === '/primary.dmg') {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('unavailable');
      return;
    }
    if (req.url === '/part00') {
      res.writeHead(200, { 'Content-Length': String(chunk1.length) });
      res.end(chunk1);
      return;
    }
    if (req.url === '/part01') {
      res.writeHead(200, { 'Content-Length': String(chunk2.length) });
      res.end(chunk2);
      return;
    }
    if (req.url === '/part02') {
      res.writeHead(200, { 'Content-Length': String(chunk3.length) });
      res.end(chunk3);
      return;
    }
    if (req.url === '/bad-part01') {
      res.writeHead(200, { 'Content-Length': String(badChunk2.length) });
      res.end(badChunk2);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const workDir = makeTempDir('sb-fallback-mock-');

  t.after(async () => {
    await new Promise((r) => srv.close(r));
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const mockLock = {
    dmg: { filename: 'GoogleChrome-mock.dmg', size: payload.length, sha256: fullSha },
    primary: { urls: [`${baseUrl}/primary.dmg`] },
    fallback: {
      tag: 'chrome-mock',
      parts: [
        { name: 'mock.part00', url: `${baseUrl}/part00`, size: chunk1.length, sha256: sha256Hex(chunk1) },
        { name: 'mock.part01', url: `${baseUrl}/part01`, size: chunk2.length, sha256: sha256Hex(chunk2) },
        { name: 'mock.part02', url: `${baseUrl}/part02`, size: chunk3.length, sha256: sha256Hex(chunk3) },
      ],
    },
  };

  await assert.rejects(
    () => downloadDmgFromPrimary(mockLock, workDir, { allowHttpForTests: true }),
    /HTTP 503/,
  );

  const progressEvents = [];
  const reassembled = await downloadDmgFromFallback(mockLock, workDir, {
    allowHttpForTests: true,
    onProgress: (ev) => progressEvents.push(ev),
  });
  assert.equal(reassembled.size, payload.length);
  assert.equal(reassembled.sha256, fullSha);
  assert.equal(Buffer.compare(fs.readFileSync(reassembled.dmgPath), payload), 0);

  const dlEvents = progressEvents.filter((e) => e.phase === 'downloading');
  assert.ok(dlEvents.length >= 3, `Expected >= 3 download progress events, got ${dlEvents.length}`);
  for (let i = 1; i < dlEvents.length; i++) {
    assert.ok(dlEvents[i].bytesReceived >= dlEvents[i - 1].bytesReceived);
    assert.ok(dlEvents[i].percent >= dlEvents[i - 1].percent);
  }
  assert.ok(progressEvents.some((e) => e.phase === 'reassembling' && e.percent === 100));

  // Corrupted chunk SHA-256 fails fast and refuses to assemble
  const badDir = path.join(workDir, 'bad');
  const badLock = structuredClone(mockLock);
  badLock.fallback.parts[1].url = `${baseUrl}/bad-part01`;
  await assert.rejects(
    () => downloadDmgFromFallback(badLock, badDir, { allowHttpForTests: true }),
    /SHA-256 mismatch/,
  );
  assert.equal(fs.existsSync(path.join(badDir, 'GoogleChrome-mock.dmg')), false);
});

test('uninstallKernel removes Chrome bundle & manifest while preserving lockfile and sibling profiles', async (t) => {
  const tmpRoot = makeTempDir('sb-kernel-uninst-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const kernelDir = path.join(tmpRoot, 'kernel');
  const appBin = path.join(kernelDir, 'engine.noindex', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome');
  const manifestFile = path.join(kernelDir, 'manifest.json');
  const lockFile = path.join(kernelDir, 'kernel-lock.json');
  const siblingCookie = path.join(tmpRoot, 'profiles', 'default', 'Cookies');

  fs.mkdirSync(path.dirname(appBin), { recursive: true });
  fs.mkdirSync(path.dirname(siblingCookie), { recursive: true });
  fs.writeFileSync(appBin, '#!/bin/sh\necho chrome\n');
  fs.writeFileSync(manifestFile, JSON.stringify({ version: '159.0.8154.108' }));
  fs.writeFileSync(lockFile, JSON.stringify({ version: '159.0.8154.108' }));
  fs.writeFileSync(siblingCookie, 'cookie-data-intact');

  const res1 = await uninstallKernel({ kernelDir });
  assert.equal(res1.uninstalled, true);
  assert.equal(res1.removedApp, true);
  assert.equal(res1.removedManifest, true);
  assert.equal(fs.existsSync(path.join(kernelDir, 'engine.noindex', 'Google Chrome.app')), false);
  assert.equal(fs.existsSync(manifestFile), false);
  assert.equal(fs.existsSync(lockFile), true);
  assert.equal(fs.readFileSync(siblingCookie, 'utf8'), 'cookie-data-intact');

  const res2 = await uninstallKernel({ kernelDir });
  assert.equal(res2.uninstalled, false);
  assert.equal(res2.alreadyAbsent, true);
});

test('live primary Google CDN HEAD & zero-auth GitHub Release fallback reassemble + deep verify Chrome 159.0.8154.108', { timeout: 180000 }, async (t) => {
  const lock = readKernelLock(KERNEL_LOCK_PATH);

  // 1. Live primary Google CDN availability check
  const headRes = await fetch(lock.primary.urls[0], { method: 'HEAD' });
  assert.equal(headRes.status, 200, `Expected 200 from Google primary ${lock.primary.urls[0]}`);
  assert.equal(Number(headRes.headers.get('content-length')), lock.dmg.size);

  // 2. Live zero-auth public GitHub Release chunked fallback fetch + mount + EQHXZ8M8AV verification
  const prevGhToken = process.env.GITHUB_TOKEN;
  const prevGhCliToken = process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_TOKEN;

  const tmpKernelDir = makeTempDir('sb-live-fallback-');
  t.after(() => {
    if (prevGhToken !== undefined) process.env.GITHUB_TOKEN = prevGhToken;
    if (prevGhCliToken !== undefined) process.env.GH_TOKEN = prevGhCliToken;
    fs.rmSync(tmpKernelDir, { recursive: true, force: true });
  });

  const installed = await ensureKernelInstalled({
    source: 'fallback',
    force: true,
    silent: true,
    kernelDir: tmpKernelDir,
    lockPath: KERNEL_LOCK_PATH,
  });

  assert.equal(installed.installed, true);
  assert.equal(installed.downloaded, true);
  assert.equal(installed.version, lock.version);
  assert.match(installed.sourceUsed, /^fallback:github-release:/);
  assert.equal(
    installed.binary,
    path.join(tmpKernelDir, 'engine.noindex', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
  );

  const check = isKernelInstalled({
    kernelDir: tmpKernelDir,
    lockPath: KERNEL_LOCK_PATH,
    deep: true,
  });
  assert.equal(check.ok, true, check.error || 'deep verification failed');
  assert.equal(check.version, '159.0.8154.108');
  assert.equal(check.integrity.teamIdentifier, 'EQHXZ8M8AV');
  assert.equal(check.integrity.signatureOk, true);
  assert.equal(check.integrity.bundleInventorySha256, lock.integrity.bundleInventorySha256);
});
