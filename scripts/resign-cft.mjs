#!/usr/bin/env node
// scripts/resign-cft.mjs — Re-sign the bundled Chrome for Testing so that
// `codesign --verify --deep --strict` passes (upstream CfT is only linker-signed).
//
// Run this ONCE after replacing ./runtime/cft/ with a new CfT build. Idempotent.
// Changes only Mach-O header flags + the trailing signature blob; machine code is untouched
// and the Widevine CDM (which carries Google's own signature) is left alone by --deep.

import { resignBundle, resolveBundledAppBundle, verifySignature, describeSignature } from '../src/codesign.mjs';
import { inspectExternalAssets } from '../src/cft-assets.mjs';

const force = process.argv.includes('--force');
const checkOnly = process.argv.includes('--check');

const appBundle = resolveBundledAppBundle();
if (!appBundle) {
  console.error(`resign-cft: not a macOS .app bundle (platform=${process.platform}); nothing to do.`);
  process.exit(process.platform === 'darwin' ? 1 : 0);
}

if (checkOnly) {
  const v = verifySignature(appBundle);
  console.log(`${v.ok ? '✅' : '❌'} codesign --verify --deep --strict`);
  if (!v.ok) console.log(v.output);
  process.exit(v.ok ? 0 : 1);
}

if (force) {
  console.log('forcing re-sign (--force)...');
}

const result = resignBundle(appBundle, { force });
const sig = describeSignature(appBundle);

console.log(`bundle   : ${result.appBundle}`);
console.log(result.alreadySigned && !force ? 'status  : already properly signed (nothing to do)' : 'status  : re-signed adhoc');
console.log(`verify   : ${result.verify.ok ? '✅ codesign --verify --deep --strict PASS' : '❌ FAIL'}`);
console.log(`sealed   : ${sig.sealedResources}`);
console.log(`flags    : ${sig.flags}`);
console.log(`teamId   : ${sig.teamIdentifier}  (genuine Chrome: EQHXZ8M8AV — not forgeable without Google's key)`);

const assetCheck = await inspectExternalAssets({ verifyHash: true });
if (!assetCheck.ok) {
  console.log('\n⚠️  External release asset hash/size changed after resign.');
  console.log('   Run `npm run cft:release` to publish the updated Framework binary and refresh runtime/cft/manifest.json.');
}
process.exit(result.verify.ok ? 0 : 1);
