#!/usr/bin/env node
// check.mjs — self-check browser fingerprint & automation flags (for learning and testing only).
// Usage: node bin/check.mjs [--headless]   or   npx stealth-check [--headless]
import { launch, browserInfo } from '../index.mjs';
import fs from 'node:fs';

const headless = process.argv.includes('--headless');
const info = browserInfo();
console.log(`browser : ${info.binary}`);
console.log(`version : ${info.version} (real Chrome: ${info.realChrome ? 'yes' : 'no — Chrome for Testing'})`);
console.log(`mode    : ${headless ? 'headless' : 'headed'}\n`);

fs.mkdirSync('data', { recursive: true });
const ctx = await launch('./data/stealth_profile', { headless });
const page = ctx.pages()[0] || (await ctx.newPage());
page.setDefaultTimeout(45000);

const checks = [];
const ck = (name, ok, detail = '') => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? `  (${detail})` : ''}`);
};

// ---------- 1. core fingerprint on a plain https page ----------
await page.goto('https://example.com/', { waitUntil: 'domcontentloaded' });
const fp = await page.evaluate(async () => {
  const uad = navigator.userAgentData;
  const heg = uad ? await uad.getHighEntropyValues(['platform', 'platformVersion', 'architecture', 'uaFullVersion', 'fullVersionList']).catch(() => null) : null;
  const gl = document.createElement('canvas').getContext('webgl');
  const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
  const webglRenderer = gl ? (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) : null;
  return {
    webdriver: navigator.webdriver,
    ua: navigator.userAgent,
    brands: uad ? uad.brands : null,
    heg,
    hasChrome: typeof window.chrome === 'object' && window.chrome !== null,
    hasRuntime: !!(window.chrome && window.chrome.runtime),
    webglRenderer,
    colorGamutP3: matchMedia('(color-gamut: p3)').matches,
    plugins: navigator.plugins.length,
    notif: Notification.permission,
    notifQuery: (await navigator.permissions.query({ name: 'notifications' }).catch(() => ({}))).state,
    outer: [window.outerWidth, window.outerHeight],
    inner: [window.innerWidth, window.innerHeight],
    dpr: devicePixelRatio,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    secure: isSecureContext,
  };
});

console.log('--- 基础指纹 ---');
console.log(JSON.stringify(fp, null, 1), '\n');

ck('navigator.webdriver === false', fp.webdriver === false, String(fp.webdriver));
ck('UA has no "Headless"', !/Headless/.test(fp.ua), fp.ua.replace(/\(.*?\)/, '(...)'));
ck('window.chrome present', fp.hasChrome);
ck('WebGL renderer is not SwiftShader', !fp.webglRenderer || !/SwiftShader/i.test(fp.webglRenderer), String(fp.webglRenderer));
ck('UA-CH advertises Google Chrome', !!fp.brands?.some((b) => b.brand === 'Google Chrome'), JSON.stringify(fp.brands));
const uaMajor = fp.ua.match(/Chrome\/(\d+)/)?.[1];
const hintMajor = fp.brands?.find((b) => b.brand === 'Google Chrome')?.version;
ck('UA version == UA-CH version (no contradiction)', !!uaMajor && uaMajor === hintMajor, `${uaMajor} vs ${hintMajor}`);
ck('plugins non-empty', fp.plugins >= 3, String(fp.plugins));
ck('notification permission is prompt/default', ['default', 'prompt'].includes(fp.notif), fp.notif);
ck('inner < outer (real window chrome)', fp.inner[1] < fp.outer[1], `${fp.inner[1]} < ${fp.outer[1]}`);
ck('devicePixelRatio sane', fp.dpr >= 1, String(fp.dpr));

// ---------- 2. bot.sannysoft.com ----------
console.log('\n--- bot.sannysoft.com ---');
await page.goto('https://bot.sannysoft.com/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(4000);
const sanny = await page.evaluate(() =>
  [...document.querySelectorAll('table tr')]
    .map((tr) => [...tr.cells].map((c) => c.innerText.trim()))
    .filter((r) => r.length >= 2 && r[0])
    .map(([name, value, result]) => {
      const failed = /warning/i.test(value) || /failed/i.test(value) || (result || '').toLowerCase().includes('fail');
      return { name, value, failed };
    }),
);
for (const r of sanny) console.log(`${r.failed ? '⚠️ ' : '   '}${r.name}: ${r.value.replace(/\s+/g, ' ').slice(0, 80)}`);
const bad = sanny.filter((r) => r.failed);
ck('sannysoft: no warning/failed rows', bad.length === 0, bad.map((r) => r.name).join(', ') || 'clean');
await page.screenshot({ path: 'data/stealth_sannysoft.png', fullPage: true });

// ---------- 3. Google accounts ----------
console.log('\n--- accounts.google.com ---');
await page.goto('https://accounts.google.com/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(4000);
const google = await page.evaluate(() => {
  const text = document.body.innerText.replace(/\s+/g, ' ').slice(0, 300);
  const secureError = /may not be secure|couldn.?t sign you in/i.test(document.body.innerText);
  return { text, secureError, url: location.href, hasGoogleGlobal: typeof window.google !== 'undefined' };
});
console.log('URL :', google.url);
console.log('TEXT:', google.text);
ck('accounts.google.com loads normally', /sign in|create account|使用|登录/i.test(google.text));
ck('no "may not be secure" banner yet', !google.secureError);
await page.screenshot({ path: 'data/stealth_google.png' });

await ctx.close();

const failed = checks.filter((c) => !c.ok);
console.log(`\n${failed.length ? '❌' : '✅'} ${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length ? 1 : 0);
