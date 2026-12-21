#!/usr/bin/env node
// scripts/release-macos.mjs — Build/notarize Stealth-Pilot-<version>-arm64.dmg, sign Sparkle
// EdDSA enclosure, generate & validate appcast.xml + Homebrew Cask, and optionally publish.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PKG_ROOT } from '../src/runtime.mjs';
import { computeAppBuildVersion } from './build-macos-app.mjs';
import { ensureSparkle } from './fetch-sparkle.mjs';

const REPO = 'nyaaorick/stealth-browser';
const TAP_REPO = 'nyaaorick/homebrew-tap';
const DEFAULT_NOTARY_PROFILES = ['StealthBrowser-Notary', 'macdrive-notary'];

export function resolveDefaultNotaryProfile() {
  const envProfile = process.env.SB_NOTARY_PROFILE?.trim();
  if (envProfile) return envProfile;
  for (const candidate of DEFAULT_NOTARY_PROFILES) {
    try {
      execFileSync('xcrun', ['notarytool', 'history', '--keychain-profile', candidate], {
        stdio: 'ignore',
      });
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return DEFAULT_NOTARY_PROFILES[0];
}

function xmlEscape(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

export function renderAppcastXml({
  version,
  buildVersion,
  dmgName,
  edSignature,
  byteLength,
  pubDate = new Date().toUTCString(),
}) {
  const releaseTagUrl = `https://github.com/${REPO}/releases/tag/v${version}`;
  const downloadUrl = `https://github.com/${REPO}/releases/download/v${version}/${dmgName}`;
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Stealth Pilot Updates</title>
    <link>https://nyaaorick.github.io/stealth-browser/</link>
    <description>Updates for Stealth Pilot.</description>
    <language>en</language>
    <item>
      <title>Version ${xmlEscape(version)}</title>
      <link>${xmlEscape(releaseTagUrl)}</link>
      <pubDate>${xmlEscape(pubDate)}</pubDate>
      <sparkle:version>${xmlEscape(buildVersion)}</sparkle:version>
      <sparkle:shortVersionString>${xmlEscape(version)}</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>13.0</sparkle:minimumSystemVersion>
      <sparkle:releaseNotesLink>${xmlEscape(releaseTagUrl)}</sparkle:releaseNotesLink>
      <enclosure url="${xmlEscape(downloadUrl)}"
                 sparkle:edSignature="${xmlEscape(edSignature)}"
                 length="${xmlEscape(byteLength)}"
                 type="application/octet-stream" />
    </item>
  </channel>
</rss>
`;
}

export function renderHomebrewCask({ version, sha256 }) {
  return `cask "stealth-pilot" do
  version "${version}"
  sha256 "${sha256}"

  url "https://github.com/${REPO}/releases/download/v#{version}/Stealth-Pilot-#{version}-arm64.dmg"
  name "Stealth Pilot"
  desc "Invisible native Chrome browser runtime for AI agents"
  homepage "https://nyaaorick.github.io/stealth-browser/"

  livecheck do
    url "https://nyaaorick.github.io/stealth-browser/appcast.xml"
    strategy :sparkle, &:short_version
  end

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: :ventura

  app "Stealth Pilot.app"
  binary "#{appdir}/Stealth Pilot.app/Contents/MacOS/sb"

  zap trash: [
    "~/Library/Application Support/StealthBrowser",
    "~/Library/Caches/com.pixelpsyche.stealthbrowser",
    "~/Library/Preferences/com.pixelpsyche.stealthbrowser.plist",
  ]
end
`;
}

export function parseSignUpdateOutput(output) {
  const sigMatch = output.match(/sparkle:edSignature="([^"]+)"/);
  const lenMatch = output.match(/length="(\d+)"/);
  if (!sigMatch || !lenMatch) {
    throw new Error(`Unexpected sign_update output: ${output.trim()}`);
  }
  return {
    edSignature: sigMatch[1],
    length: Number(lenMatch[1]),
  };
}

function parseArgs(argv) {
  const opts = {
    notarizeRequested: false,
    notarizeProfile: null,
    skipBuild: false,
    localOnly: false,
    skipGate: false,
    publish: false,
    allowUnnotarized: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--notarize') {
      opts.notarizeRequested = true;
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        opts.notarizeProfile = next;
        i += 1;
      }
    } else if (arg === '--skip-build') {
      opts.skipBuild = true;
    } else if (arg === '--local-only') {
      opts.localOnly = true;
    } else if (arg === '--skip-gate') {
      opts.skipGate = true;
    } else if (arg === '--publish') {
      opts.publish = true;
    } else if (arg === '--allow-unnotarized') {
      opts.allowUnnotarized = true;
    } else if (arg === '-h' || arg === '--help') {
      console.log(`Usage: scripts/release-macos.mjs [options]
  --notarize [profile]   Notarize & staple via xcrun notarytool (default: ${DEFAULT_NOTARY_PROFILES.join(' / ')})
  --skip-build           Reuse existing dist/Stealth-Pilot-<version>-arm64.dmg
  --local-only           Forward --local-only to scripts/build-dmg.sh
  --skip-gate            Forward --skip-gate to scripts/build-dmg.sh
  --publish              Publish GitHub Release, docs/appcast.xml, and Homebrew Cask (requires --notarize)
  --allow-unnotarized    Allow --publish without Apple Notarization`);
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (opts.notarizeRequested && !opts.notarizeProfile) {
    opts.notarizeProfile = resolveDefaultNotaryProfile();
  }
  return opts;
}

function publishGitHubRelease({ version, dmgPath, shaSumsPath }) {
  const tag = `v${version}`;
  let exists = false;
  try {
    execFileSync('gh', ['release', 'view', tag, '--repo', REPO], { stdio: 'ignore' });
    exists = true;
  } catch {
    exists = false;
  }

  if (exists) {
    console.log(`[release] uploading assets to existing release ${tag}...`);
    execFileSync('gh', ['release', 'upload', tag, dmgPath, shaSumsPath, '--clobber', '--repo', REPO], {
      stdio: 'inherit',
      cwd: PKG_ROOT,
    });
  } else {
    console.log(`[release] creating release ${tag}...`);
    const notes = `Stealth Pilot ${tag} (Apple Silicon arm64, Developer ID signed & Apple Notarized, Sparkle auto-updates enabled).`;
    execFileSync(
      'gh',
      ['release', 'create', tag, dmgPath, shaSumsPath, '--title', `Stealth Pilot ${tag}`, '--notes', notes, '--repo', REPO],
      { stdio: 'inherit', cwd: PKG_ROOT },
    );
  }
}

function publishAppcast({ version, distAppcastPath }) {
  const docsAppcastPath = path.join(PKG_ROOT, 'docs', 'appcast.xml');
  fs.copyFileSync(distAppcastPath, docsAppcastPath);
  execFileSync('xmllint', ['--noout', docsAppcastPath], { stdio: 'inherit' });

  const dirty = execFileSync('git', ['status', '--porcelain', '--', 'docs/appcast.xml'], {
    cwd: PKG_ROOT,
    encoding: 'utf8',
  }).trim();

  if (dirty) {
    execFileSync('git', ['add', 'docs/appcast.xml'], { cwd: PKG_ROOT, stdio: 'inherit' });
    execFileSync(
      'git',
      ['commit', '-m', `chore: update Sparkle appcast for v${version}`, '--', 'docs/appcast.xml'],
      { cwd: PKG_ROOT, stdio: 'inherit' },
    );
    execFileSync('git', ['push', 'origin', 'HEAD:main'], { cwd: PKG_ROOT, stdio: 'inherit' });
  } else {
    console.log('[release] docs/appcast.xml already up to date.');
  }
}

function publishHomebrewTap({ version, caskContent }) {
  let existingSha = null;
  try {
    existingSha = execFileSync(
      'gh',
      ['api', `repos/${TAP_REPO}/contents/Casks/stealth-pilot.rb`, '--jq', '.sha'],
      { encoding: 'utf8' },
    ).trim();
  } catch {
    existingSha = null;
  }

  const payload = {
    message: `chore: bump stealth-pilot to ${version}`,
    content: Buffer.from(caskContent, 'utf8').toString('base64'),
  };
  if (existingSha) payload.sha = existingSha;

  console.log(`[release] updating ${TAP_REPO}/Casks/stealth-pilot.rb -> ${version}`);
  execFileSync(
    'gh',
    ['api', '--method', 'PUT', `repos/${TAP_REPO}/contents/Casks/stealth-pilot.rb`, '--input', '-'],
    { input: JSON.stringify(payload), stdio: ['pipe', 'inherit', 'inherit'] },
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.publish && !opts.notarizeProfile && !opts.allowUnnotarized) {
    throw new Error(
      'Refusing to publish unnotarized DMG with --publish. Pass --notarize [profile] (or --allow-unnotarized to override).',
    );
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
  const version = String(pkg.version || '').trim();
  const buildVersion = computeAppBuildVersion(version);
  const dmgName = `Stealth-Pilot-${version}-arm64.dmg`;
  const distDir = path.join(PKG_ROOT, 'dist');
  const dmgPath = path.join(distDir, dmgName);
  const shaSumsPath = path.join(distDir, 'SHA256SUMS.txt');

  const sparkle = await ensureSparkle();

  if (!opts.skipBuild) {
    const buildArgs = [path.join(PKG_ROOT, 'scripts', 'build-dmg.sh')];
    if (opts.notarizeProfile) buildArgs.push('--notarize', opts.notarizeProfile);
    if (opts.localOnly) buildArgs.push('--local-only');
    if (opts.skipGate) buildArgs.push('--skip-gate');
    console.log(`[release] running scripts/build-dmg.sh ${buildArgs.slice(1).join(' ')}`);
    execFileSync('bash', buildArgs, { cwd: PKG_ROOT, stdio: 'inherit' });
  }

  if (!fs.existsSync(dmgPath)) {
    throw new Error(`Expected DMG missing at ${dmgPath}`);
  }

  if (opts.publish && !opts.allowUnnotarized) {
    console.log('[release] verifying Apple notarization staple on DMG before publishing...');
    execFileSync('xcrun', ['stapler', 'validate', dmgPath], { stdio: 'inherit' });
  }

  const stat = fs.statSync(dmgPath);
  const sha256 = sha256File(dmgPath);
  fs.writeFileSync(shaSumsPath, `${sha256}  ${dmgName}\n`, 'utf8');

  const signOut = execFileSync(
    sparkle.signUpdateBin,
    ['--account', sparkle.account, dmgPath],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const { edSignature, length } = parseSignUpdateOutput(signOut);
  if (length !== stat.size) {
    throw new Error(`DMG length mismatch from sign_update (${length} vs ${stat.size})`);
  }

  const appcastXml = renderAppcastXml({
    version,
    buildVersion,
    dmgName,
    edSignature,
    byteLength: stat.size,
  });
  const distAppcastPath = path.join(distDir, 'appcast.xml');
  fs.writeFileSync(distAppcastPath, appcastXml, 'utf8');
  execFileSync('xmllint', ['--noout', distAppcastPath], { stdio: 'inherit' });

  const caskContent = renderHomebrewCask({ version, sha256 });
  const distCaskPath = path.join(distDir, 'stealth-pilot.rb');
  fs.writeFileSync(distCaskPath, caskContent, 'utf8');
  execFileSync('ruby', ['-c', distCaskPath], { stdio: 'inherit' });

  console.log(`✅ Release artifacts generated cleanly:`);
  console.log(`   DMG:     ${dmgPath} (${stat.size} bytes, sha256=${sha256})`);
  console.log(`   Appcast: ${distAppcastPath} (edSignature=${edSignature.slice(0, 16)}…)`);
  console.log(`   Cask:    ${distCaskPath}`);

  if (opts.publish) {
    publishGitHubRelease({ version, dmgPath, shaSumsPath });
    publishAppcast({ version, distAppcastPath });
    publishHomebrewTap({ version, caskContent });
    console.log(`✅ Published Stealth Pilot v${version} to GitHub Releases, GitHub Pages appcast.xml, and ${TAP_REPO}`);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(`release-macos failed: ${err?.message || err}`);
    process.exit(1);
  });
}
