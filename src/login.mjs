// src/login.mjs — Smart login state machine for stealth-browser.
// Orchestrates vault credentials, software passkeys, single-step & multi-step forms,
// TOTP 2FA, and strict CAPTCHA / anti-bot gate detection without ever bypassing challenges
// or leaking secrets.

import {
  extractDomainFromUrl,
  generateTotp,
  getVaultEntryForLogin,
  addVaultEntry,
} from './vault.mjs';
import {
  findPasskeysForHost,
  withSoftwarePasskey,
} from './passkey.mjs';

const DEFAULT_TIMEOUT_MS = 15000;
const TRANSITION_POLL_MS = 100;
const INITIAL_HYDRATE_MAX_MS = 2500;
const TWO_STEP_WAIT_MAX_MS = 6000;
const SUBMIT_SETTLE_MAX_MS = 5000;
const PASSKEY_WAIT_MAX_MS = 2500;

const CAPTCHA_URL_RE = /(?:google\.com\/recaptcha|recaptcha\.net\/recaptcha|hcaptcha\.com\/captcha|newassets\.hcaptcha\.com|challenges\.cloudflare\.com\/(?:turnstile|cdn-cgi\/challenge)|arkoselabs\.com|funcaptcha\.com|geetest\.com)/i;
const CAPTCHA_FRAME_ACTIVE_RE = /(?:(?:google\.com|recaptcha\.net)\/recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)|hcaptcha\.com\/captcha|challenges\.cloudflare\.com\/(?:turnstile|cdn-cgi\/challenge))/i;
const CAPTCHA_TITLE_RE = /^(?:just a moment\.{0,3}|attention required!\s*\|\s*cloudflare)$/i;
const CAPTCHA_TEXT_RE = /\b(?:verify\s+(?:that\s+)?you(?:'re|\s+are)\s+human|verifying\s+you\s+are\s+human|checking\s+your\s+browser|human\s+verification|i(?:'m|\s+am)\s+not\s+a\s+robot|confirm\s+you(?:'re|\s+are)\s+not\s+a\s+robot|complete\s+the\s+(?:security\s+)?(?:captcha|challenge)|solve\s+(?:the\s+|this\s+)?(?:captcha|puzzle|challenge)|press\s*&\s*hold)\b/i;

const TOTP_ATTR_RE = /(?:totp|(?<![a-z])otp(?![a-z])|2fa|(?<![a-z])mfa(?![a-z])|two.?factor|passcode|verification.?code|security.?code|one.?time.?code|auth.?code|authenticator|(?<![a-z])pin(?![a-z]))/i;
const USER_ATTR_RE = /(?:user|e-?mail|login|account|identifier|handle|phone|mobile|member|uid)/i;
const NON_LOGIN_FIELD_RE = /(?:search|filter|query|coupon|promo|newsletter|subscribe|unsubscribe|feedback|comment|zip|postal|captcha)/i;

const PASSKEY_BUTTON_RE = /(?:passkey|security\s*key|touch\s*id|face\s*id|biometric|webauthn|fido2?)/i;
const PASSKEY_ACTION_RE = /(?:sign\s*in|log\s*in|continue|use|with\s+(?:a\s+)?passkey|authenticate|verify)/i;
const PASSKEY_EXCLUDE_RE = /(?:learn\s+more|what\s+is|manage\s+passkey|add\s+(?:a\s+)?passkey|create\s+(?:a\s+)?passkey|register\s+(?:a\s+)?passkey|enroll|set\s*up)/i;
const PASSKEY_PROMPT_RE = /(?:use\s+(?:your\s+|a\s+)?passkey|sign\s*in\s+with\s+(?:your\s+|a\s+)?passkey|verify\s+(?:it'?s\s+you|with\s+(?:your\s+)?(?:passkey|touch\s*id|face\s*id|security\s*key|biometric))|use\s+your\s+security\s*key|(?:confirm|sign\s*in|authenticate|continue)\s+with\s+touch\s*id|touch\s*id\s+(?:required|or\s+passkey)|passkey\s+(?:prompt|required|authentication)|waiting\s+for\s+(?:your\s+)?(?:passkey|security\s*key))/i;
const PASSKEY_URL_RE = /(?:challenge\/pk|passkey|webauthn)/i;

const SUBMIT_TEXT_RE = /\b(?:sign\s*in|log\s*in|login|submit|next|continue|verify|confirm|authenticate|proceed|enter|go)\b/i;
const SUBMIT_EXCLUDE_RE = /\b(?:with\s+(?:google|apple|github|microsoft|facebook|twitter|x|sso|okta|saml)|passkey|security\s*key|forgot|reset|cancel|back|register|sign\s*up|create\s+account|show|hide|toggle|reveal|visibility|clear|resend|send\s+(?:another|new)\s+code|try\s+another\s+way|other\s+ways|skip|privacy|terms|help|subscribe)\b/i;

const ERROR_TEXT_RE = /\b(?:incorrect\s+password|wrong\s+password|invalid\s+(?:credentials|username|email|password|code|otp|totp|passcode|token|login)|verification\s+failed|authentication\s+failed|bad\s+credentials|login\s+failed|sign[- ]?in\s+failed|too\s+many\s+attempts|account\s+(?:locked|disabled|suspended|not\s+found)|couldn'?t\s+find\s+your\s+account)\b/i;
const ERROR_ALERT_KEYWORD_RE = /\b(?:incorrect|wrong|invalid|failed|error|denied|locked|expired|not\s+found|doesn'?t\s+match|does\s+not\s+match|try\s+again|too\s+many|unable\s+to)\b/i;

const DEVICE_APPROVAL_RE = /\b(?:approve\s+(?:the\s+|this\s+)?(?:sign-?in|login|request)|check\s+your\s+(?:phone|device|mobile|app)|open\s+(?:your\s+|the\s+)?authenticator|tap\s+yes\s+on|waiting\s+for\s+(?:your\s+)?approval|push\s+notification\s+sent)\b/i;
const TWO_FA_PROMPT_RE = /\b(?:two[- ]factor|2[- ]step\s+verification|enter\s+(?:the\s+)?(?:verification|security|one[- ]time|6[- ]digit)\s+code|we\s+sent\s+a\s+code|sent\s+a\s+(?:verification\s+)?code\s+to|check\s+your\s+(?:email|inbox|messages|sms)\s+for\s+(?:a\s+)?code)\b/i;

const AUTH_URL_RE = /(?:\/(?:login|signin|sign-in|log-in|auth|sso|oauth|challenge)(?:\/|$|\?)|[?&](?:step|mode|action)=login)/i;
const LOGOUT_RE = /\b(?:log\s*out|sign\s*out)\b/i;

function safePageUrl(page) {
  try {
    return page.url() || '';
  } catch {
    return '';
  }
}

async function safePageTitle(page) {
  try {
    return (await page.title()) || '';
  } catch {
    return '';
  }
}

function getHostnameFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

function getAccessibleFrames(page) {
  try {
    const main = page.mainFrame();
    const frames = page.frames().filter((f) => {
      try {
        return !f.isDetached();
      } catch {
        return false;
      }
    });
    if (!main) return frames;
    return [main, ...frames.filter((f) => f !== main)];
  } catch {
    return [];
  }
}

function sanitizeText(text, secrets = []) {
  if (text === undefined || text === null) return null;
  let clean = String(text).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  clean = clean.replace(/otpauth:\/\/[^\s"'<>]+/gi, '[REDACTED]');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 2) {
      clean = clean.split(secret).join('[REDACTED]');
    }
  }
  return clean.slice(0, 180);
}

function normalizeStringOpt(val, { trim = true } = {}) {
  if (typeof val !== 'string') return null;
  const out = trim ? val.trim() : val;
  return out.length > 0 ? out : null;
}

function normalizeOpts(opts = {}) {
  const timeoutRaw = Number(opts.timeoutMs);
  return {
    user: normalizeStringOpt(opts.user, { trim: true }),
    pass: normalizeStringOpt(opts.pass, { trim: false }),
    totp: typeof opts.totp === 'number'
      ? String(opts.totp)
      : normalizeStringOpt(opts.totp, { trim: true }),
    totpSecret: normalizeStringOpt(opts.totpSecret, { trim: true }),
    save: opts.save === true,
    useVault: opts.useVault !== false,
    usePasskey: opts.usePasskey !== false,
    userSelector: normalizeStringOpt(opts.userSelector, { trim: true }),
    passSelector: normalizeStringOpt(opts.passSelector, { trim: true }),
    totpSelector: normalizeStringOpt(opts.totpSelector, { trim: true }),
    submitSelector: normalizeStringOpt(opts.submitSelector, { trim: true }),
    timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : DEFAULT_TIMEOUT_MS,
    vaultPath: opts.vaultPath,
    passkeysPath: opts.passkeysPath,
  };
}

function collectSecrets(normOpts, vaultEntry, extra = []) {
  const list = [
    normOpts.pass,
    normOpts.totp,
    normOpts.totpSecret,
    vaultEntry?.password,
    vaultEntry?.totpSecret,
    ...extra,
  ];
  return [...new Set(list.filter((s) => typeof s === 'string' && s.length >= 2))];
}

async function resolveCredentials(url, domain, normOpts) {
  let vaultEntry = null;
  if (normOpts.useVault && (url || domain)) {
    // Vault read errors (missing profile path, corrupt store) propagate: never guess credentials.
    const lookup = await getVaultEntryForLogin(url || domain, {
      username: normOpts.user || undefined,
      vaultPath: normOpts.vaultPath,
    });
    vaultEntry = lookup?.entry || null;
  }

  const vaultUser = normalizeStringOpt(vaultEntry?.username, { trim: true });
  const vaultPass = normalizeStringOpt(vaultEntry?.password, { trim: false });
  const vaultTotpSecret = normalizeStringOpt(vaultEntry?.totpSecret, { trim: true });

  const effectiveUser = normOpts.user ?? vaultUser;
  const effectivePass = normOpts.pass ?? vaultPass;
  const effectiveTotpCode = normOpts.totp;
  const effectiveTotpSecret = normOpts.totpSecret ?? vaultTotpSecret;

  const usedInline = Boolean(
    normOpts.user !== null
    || normOpts.pass !== null
    || normOpts.totp !== null
    || normOpts.totpSecret !== null,
  );
  const usedVault = Boolean(
    (normOpts.user === null && vaultUser)
    || (normOpts.pass === null && vaultPass)
    || (normOpts.totp === null && normOpts.totpSecret === null && vaultTotpSecret),
  );

  let baseSource = 'none';
  if (usedInline && usedVault) baseSource = 'mixed';
  else if (usedInline) baseSource = 'inline';
  else if (usedVault) baseSource = 'vault';

  return {
    effectiveUser,
    effectivePass,
    effectiveTotpCode,
    effectiveTotpSecret,
    usedInline,
    usedVault,
    baseSource,
    secretBag: collectSecrets(normOpts, vaultEntry),
  };
}

function computeSource({ passkeyUsed, usedInline, usedVault, baseSource }) {
  if (passkeyUsed) {
    return (usedInline || usedVault) ? 'mixed' : 'passkey';
  }
  return baseSource;
}

async function resolvePasskeysForPage(page, fallbackDomain, normOpts) {
  if (!normOpts.usePasskey) return { host: fallbackDomain, passkeys: [] };
  const currentUrl = safePageUrl(page);
  const domainHost = (currentUrl ? extractDomainFromUrl(currentUrl) : null) || fallbackDomain;
  const rawHost = getHostnameFromUrl(currentUrl);

  if (domainHost) {
    const matched = await findPasskeysForHost(domainHost, { passkeysPath: normOpts.passkeysPath });
    if (Array.isArray(matched) && matched.length > 0) {
      return { host: domainHost, passkeys: matched };
    }
  }
  if (rawHost && rawHost !== domainHost) {
    const matched = await findPasskeysForHost(rawHost, { passkeysPath: normOpts.passkeysPath });
    if (Array.isArray(matched) && matched.length > 0) {
      return { host: rawHost, passkeys: matched };
    }
  }
  return { host: domainHost || rawHost || null, passkeys: [] };
}

/**
 * Inspect accessible frames and cross-origin iframe bounding boxes for any visible
 * CAPTCHA or anti-bot gate. Never clicks, interacts with, or attempts to bypass challenges.
 */
async function detectVisibleCaptcha(page) {
  const frames = getAccessibleFrames(page);
  const mainFrame = frames[0] || null;

  for (const frame of frames) {
    const frameUrl = (() => {
      try {
        return frame.url() || '';
      } catch {
        return '';
      }
    })();

    if (frame !== mainFrame && CAPTCHA_FRAME_ACTIVE_RE.test(frameUrl)) {
      const box = await frame.frameElement()
        .then(async (el) => {
          const inBadge = await el.evaluate((node) => Boolean(node.closest('.grecaptcha-badge'))).catch(() => false);
          if (inBadge && !/bframe/i.test(frameUrl)) return null;
          return el.boundingBox();
        })
        .catch(() => null);
      if (box && box.width > 0 && box.height > 0) {
        return { detected: true, kind: 'captcha_frame' };
      }
    }

    const hit = await frame.evaluate(({ urlPattern, titlePattern, textPattern }) => {
      const urlRe = new RegExp(urlPattern, 'i');
      const titleRe = new RegExp(titlePattern, 'i');
      const textRe = new RegExp(textPattern, 'i');

      const isVisible = (el) => {
        if (!el || !el.isConnected) return false;
        const st = window.getComputedStyle(el);
        if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
          return false;
        }
        if (el.getAttribute('aria-hidden') === 'true') return false;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return true;
        if (st.display === 'contents') {
          if (el.innerText && el.innerText.trim().length > 0) return true;
          if (el.shadowRoot) {
            return Array.from(el.shadowRoot.children).some((c) => {
              const cr = c.getBoundingClientRect();
              return cr.width > 0 && cr.height > 0;
            });
          }
        }
        return false;
      };

      if (titleRe.test(document.title || '')) {
        return { detected: true, kind: 'anti_bot_title' };
      }

      const iframeSel = [
        'iframe[src*="recaptcha"]',
        'iframe[src*="hcaptcha"]',
        'iframe[src*="challenges.cloudflare.com"]',
        'iframe[src*="turnstile"]',
        'iframe[src*="arkoselabs"]',
        'iframe[src*="funcaptcha"]',
        'iframe[src*="geetest"]',
        'iframe[title*="reCAPTCHA" i]',
        'iframe[title*="hCaptcha" i]',
        'iframe[title*="Cloudflare" i]',
        'iframe[title*="Turnstile" i]',
        'iframe[title*="widget containing checkbox" i]',
      ].join(',');

      for (const iframe of document.querySelectorAll(iframeSel)) {
        if (iframe.closest('.grecaptcha-badge') && !/bframe/i.test(iframe.src || '')) continue;
        if (isVisible(iframe)) {
          return { detected: true, kind: 'captcha_iframe' };
        }
      }

      const widgetSel = [
        '.g-recaptcha:not([data-size="invisible"])',
        '.h-captcha',
        '.cf-turnstile',
        'altcha-widget',
        '.altcha',
        '.frc-captcha',
        '#cf-challenge-running',
        '#challenge-form',
        '#challenge-stage',
        '[data-cf-turnstile-sitekey]',
        '[data-hcaptcha-sitekey]',
        '[data-sitekey].g-recaptcha:not([data-size="invisible"])',
        '[data-testid*="captcha" i]',
        'input[name*="captcha" i]:not([type="hidden"])',
        'img[src*="captcha" i]',
        'img[alt*="captcha" i]',
      ].join(',');

      for (const el of document.querySelectorAll(widgetSel)) {
        if (isVisible(el)) {
          return { detected: true, kind: 'captcha_widget' };
        }
      }

      const bodyText = (document.body?.innerText || '').slice(0, 6000);
      if (textRe.test(bodyText)) {
        return { detected: true, kind: 'human_verification_text' };
      }
      if (urlRe.test(window.location.href)) {
        return { detected: true, kind: 'captcha_url' };
      }
      return null;
    }, {
      urlPattern: CAPTCHA_URL_RE.source,
      titlePattern: CAPTCHA_TITLE_RE.source,
      textPattern: CAPTCHA_TEXT_RE.source,
    }).catch(() => null);

    if (hit?.detected) return hit;
  }

  return { detected: false, kind: null };
}

async function inspectOverrideLocator(frames, selector) {
  if (!selector) return null;
  for (const frame of frames) {
    const loc = frame.locator(selector).first();
    const visible = await loc.isVisible().catch(() => false);
    if (!visible) continue;
    const enabled = await loc.isEnabled().catch(() => true);
    if (!enabled) continue;
    const formIdx = await loc.evaluate((el) => {
      const f = el.closest('form');
      return f ? Array.from(document.querySelectorAll('form')).indexOf(f) : -1;
    }).catch(() => -1);
    const autocomplete = await loc.evaluate((el) => (el.getAttribute('autocomplete') || '').toLowerCase()).catch(() => '');
    const hasValue = await loc.inputValue().then((v) => v.length > 0).catch(() => false);
    return { frame, locator: loc, formIdx, autocomplete, hasValue, score: 1000 };
  }
  return null;
}

function classifyInputsInFrame(frame, inputs, { hasUserOverride, hasPassOverride, hasTotpOverride }) {
  const inputsSelector = 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="file"]):not([type="image"])';
  const baseLoc = frame.locator(inputsSelector);

  let passInput = null;
  if (!hasPassOverride) {
    const passCandidates = [];
    for (const item of inputs) {
      if (item.type !== 'password') continue;
      let score = 50;
      if (item.autocomplete.includes('current-password')) score += 30;
      if (item.autocomplete.includes('new-password')) score -= 20;
      const meta = `${item.name} ${item.id} ${item.placeholder} ${item.ariaLabel} ${item.labelText}`;
      if (/confirm|repeat|retype/i.test(meta)) score -= 25;
      if (item.formIdx >= 0) score += 10;
      passCandidates.push({ ...item, score });
    }
    passCandidates.sort((a, b) => b.score - a.score || a.index - b.index);
    if (passCandidates.length > 0) {
      const best = passCandidates[0];
      passInput = {
        frame,
        locator: baseLoc.nth(best.index),
        formIdx: best.formIdx,
        index: best.index,
        autocomplete: best.autocomplete,
        hasValue: best.hasValue,
        score: best.score,
      };
    }
  }

  let totpInput = null;
  const usedTotpIndices = new Set();
  if (!hasTotpOverride) {
    const totpCandidates = [];
    for (const item of inputs) {
      if (item.type === 'password' || item.type === 'email') continue;
      if (!['text', 'tel', 'number', ''].includes(item.type)) continue;
      const meta = `${item.name} ${item.id} ${item.placeholder} ${item.ariaLabel} ${item.dataTestId} ${item.labelText}`;
      if (NON_LOGIN_FIELD_RE.test(meta)) continue;
      let score = 0;
      if (item.autocomplete === 'one-time-code') score += 80;
      if (TOTP_ATTR_RE.test(meta)) score += 60;
      if (score <= 0) continue;
      if (item.inputMode === 'numeric' || item.type === 'tel' || item.type === 'number') score += 10;
      if (item.formIdx >= 0) score += 5;
      totpCandidates.push({ ...item, score });
    }
    totpCandidates.sort((a, b) => b.score - a.score || a.index - b.index);
    if (totpCandidates.length > 0) {
      const best = totpCandidates[0];
      let groupLocators = null;
      if (best.maxLength === 1) {
        const siblings = inputs.filter(
          (it) => it.maxLength === 1
            && it.type !== 'password'
            && it.type !== 'email'
            && it.formIdx === best.formIdx
            && it.parentTagKey === best.parentTagKey,
        );
        if (siblings.length >= 4 && siblings.length <= 8) {
          groupLocators = siblings.map((s) => baseLoc.nth(s.index));
          for (const s of siblings) usedTotpIndices.add(s.index);
        }
      }
      usedTotpIndices.add(best.index);
      totpInput = {
        frame,
        locator: baseLoc.nth(best.index),
        groupLocators,
        formIdx: best.formIdx,
        index: best.index,
        autocomplete: best.autocomplete,
        hasValue: best.hasValue,
        score: best.score,
      };
    }
  }

  const userCandidates = [];
  if (!hasUserOverride) {
    for (const item of inputs) {
      if (item.type === 'password' || usedTotpIndices.has(item.index)) continue;
      if (!['text', 'email', 'tel', ''].includes(item.type)) continue;
      const meta = `${item.name} ${item.id} ${item.placeholder} ${item.ariaLabel} ${item.dataTestId} ${item.labelText}`;
      if (NON_LOGIN_FIELD_RE.test(meta) || item.inSearchLandmark) continue;
      if (/subscribe|newsletter|search/i.test(item.formSubmitText)) continue;

      let score = 0;
      if (item.autocomplete.includes('username')) score += 60;
      if (item.autocomplete.includes('email')) score += 50;
      if (item.type === 'email') score += 45;
      if (USER_ATTR_RE.test(meta)) score += 35;
      if (item.formIdx >= 0 && passInput && item.formIdx === passInput.formIdx) {
        score += 30;
      } else if (passInput && item.index < passInput.index && !item.inHeaderOrNav && score === 0) {
        score += 5;
      }

      if (!passInput && score < 30) continue;
      if (score <= 0) continue;
      if (item.formIdx >= 0) score += 10;

      userCandidates.push({
        frame,
        locator: baseLoc.nth(item.index),
        formIdx: item.formIdx,
        index: item.index,
        autocomplete: item.autocomplete,
        hasValue: item.hasValue,
        score,
      });
    }
    userCandidates.sort((a, b) => b.score - a.score || a.index - b.index);
  }

  return {
    passInput,
    totpInput,
    userCandidates,
  };
}

async function detectPasskeyButtonInFrame(frame) {
  const btnSelector = 'button, a[href], [role="button"], input[type="button"], input[type="submit"]';
  const baseLoc = frame.locator(btnSelector);
  const candidates = await baseLoc.evaluateAll((els, { btnPattern, actionPattern, exclPattern }) => {
    const btnRe = new RegExp(btnPattern, 'i');
    const actRe = new RegExp(actionPattern, 'i');
    const exclRe = new RegExp(exclPattern, 'i');
    const out = [];

    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (!el || !el.isConnected) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const st = window.getComputedStyle(el);
      if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;

      const label = [
        el.innerText,
        el.getAttribute('value'),
        el.getAttribute('aria-label'),
        el.getAttribute('title'),
        el.id,
        el.getAttribute('name'),
        el.getAttribute('data-testid'),
      ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();

      if (!btnRe.test(label)) continue;
      if (exclRe.test(label) && !actRe.test(label)) continue;

      let score = 20;
      if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') score += 25;
      if (actRe.test(label)) score += 15;
      if (/passkey|webauthn/i.test(label)) score += 10;
      out.push({ index: i, score });
    }
    return out;
  }, {
    btnPattern: PASSKEY_BUTTON_RE.source,
    actionPattern: PASSKEY_ACTION_RE.source,
    exclPattern: PASSKEY_EXCLUDE_RE.source,
  }).catch(() => []);

  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score || a.index - b.index);
  return { frame, locator: baseLoc.nth(candidates[0].index), score: candidates[0].score };
}

async function detectFieldsInFrame(frame, opts) {
  const inputsSelector = 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="file"]):not([type="image"])';
  const inputs = await frame.locator(inputsSelector).evaluateAll((els) => {
    const forms = Array.from(document.querySelectorAll('form'));
    const out = [];
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (!el || !el.isConnected || el.disabled || el.readOnly) continue;
      const st = window.getComputedStyle(el);
      if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;

      const form = el.closest('form');
      const formIdx = form ? forms.indexOf(form) : -1;
      let formSubmitText = '';
      if (form) {
        const sub = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
        if (sub) {
          formSubmitText = (sub.innerText || sub.getAttribute('value') || sub.getAttribute('aria-label') || '').trim();
        }
      }

      const labelParts = [];
      if (el.labels) {
        for (const lbl of el.labels) {
          if (lbl.innerText) labelParts.push(lbl.innerText);
        }
      }
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        for (const idRef of labelledBy.split(/\s+/)) {
          const ref = document.getElementById(idRef);
          if (ref?.innerText) labelParts.push(ref.innerText);
        }
      }

      const parent = el.parentElement;
      const parentTagKey = parent ? `${parent.tagName}:${parent.className || ''}:${parent.id || ''}` : '';

      out.push({
        index: i,
        type: (el.getAttribute('type') || el.type || 'text').toLowerCase(),
        autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
        name: el.getAttribute('name') || '',
        id: el.id || '',
        placeholder: el.getAttribute('placeholder') || '',
        ariaLabel: el.getAttribute('aria-label') || '',
        dataTestId: el.getAttribute('data-testid') || '',
        inputMode: (el.getAttribute('inputmode') || '').toLowerCase(),
        maxLength: Number.isFinite(el.maxLength) ? el.maxLength : -1,
        hasValue: Boolean(el.value),
        labelText: labelParts.join(' ').replace(/\s+/g, ' ').trim(),
        formIdx,
        formSubmitText,
        parentTagKey,
        inSearchLandmark: Boolean(el.closest('[role="search"]')),
        inHeaderOrNav: Boolean(el.closest('header, nav')),
      });
    }
    return out;
  }).catch(() => []);

  const classified = classifyInputsInFrame(frame, inputs, {
    hasUserOverride: Boolean(opts.userSelector),
    hasPassOverride: Boolean(opts.passSelector),
    hasTotpOverride: Boolean(opts.totpSelector),
  });
  const passkeyButton = await detectPasskeyButtonInFrame(frame);

  return {
    frame,
    inputsCount: inputs.length,
    signature: inputs.map((x) => `${x.type}:${x.name}:${x.id}:${x.autocomplete}`).join('|'),
    passInput: classified.passInput,
    totpInput: classified.totpInput,
    userCandidates: classified.userCandidates,
    passkeyButton,
  };
}

async function detectFields(page, opts = {}) {
  const frames = getAccessibleFrames(page);
  const overridePass = await inspectOverrideLocator(frames, opts.passSelector);
  const overrideTotp = await inspectOverrideLocator(frames, opts.totpSelector);
  const overrideUser = await inspectOverrideLocator(frames, opts.userSelector);

  const frameResults = [];
  for (const frame of frames) {
    frameResults.push(await detectFieldsInFrame(frame, opts));
  }

  let passInput = overridePass;
  if (!passInput) {
    const allPass = frameResults.map((r) => r.passInput).filter(Boolean);
    allPass.sort((a, b) => b.score - a.score);
    passInput = allPass[0] || null;
  }

  let totpInput = overrideTotp;
  if (!totpInput) {
    const allTotp = frameResults.map((r) => r.totpInput).filter(Boolean);
    allTotp.sort((a, b) => b.score - a.score);
    totpInput = allTotp[0] || null;
  }

  let userInput = overrideUser;
  if (!userInput) {
    const allUsers = frameResults.flatMap((r) => r.userCandidates);
    if (passInput) {
      for (const candidate of allUsers) {
        if (candidate.frame === passInput.frame) candidate.score += 20;
        if (candidate.frame === passInput.frame && candidate.formIdx >= 0 && candidate.formIdx === passInput.formIdx) {
          candidate.score += 40;
        }
      }
    }
    allUsers.sort((a, b) => b.score - a.score || a.index - b.index);
    userInput = allUsers[0] || null;
  }

  const allPasskeyButtons = frameResults.map((r) => r.passkeyButton).filter(Boolean);
  allPasskeyButtons.sort((a, b) => b.score - a.score);
  const passkeyButton = allPasskeyButtons[0] || null;

  const hasConditionalWebAuthn = [userInput, passInput].some(
    (f) => f?.autocomplete && f.autocomplete.includes('webauthn'),
  );
  const signature = frameResults.map((r) => r.signature).join('||');

  return {
    userInput,
    passInput,
    totpInput,
    passkeyButton,
    hasConditionalWebAuthn,
    signature,
  };
}

async function detectPageSignals(page) {
  const frames = getAccessibleFrames(page);
  let errorText = null;
  let hasPasskeyPrompt = false;
  let has2faPrompt = false;
  let hasDeviceApproval = false;
  let hasLogoutCue = false;

  const currentUrl = safePageUrl(page);
  if (PASSKEY_URL_RE.test(currentUrl)) {
    hasPasskeyPrompt = true;
  }

  for (const frame of frames) {
    const res = await frame.evaluate(({
      errPattern,
      errAlertPattern,
      pkPromptPattern,
      devicePattern,
      twoFaPattern,
      logoutPattern,
    }) => {
      const errRe = new RegExp(errPattern, 'i');
      const errAlertRe = new RegExp(errAlertPattern, 'i');
      const pkRe = new RegExp(pkPromptPattern, 'i');
      const devRe = new RegExp(devicePattern, 'i');
      const twoFaRe = new RegExp(twoFaPattern, 'i');
      const logoutRe = new RegExp(logoutPattern, 'i');

      const isVisible = (el) => {
        if (!el || !el.isConnected) return false;
        const st = window.getComputedStyle(el);
        if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();

      let errMsg = null;
      const alertSel = '[role="alert"], .error, .error-message, .alert-danger, .alert-error, .invalid-feedback, [data-testid*="error" i]';
      for (const el of document.querySelectorAll(alertSel)) {
        if (!isVisible(el)) continue;
        const txt = clean(el.innerText || el.textContent);
        if (!txt) continue;
        const isExplicitErrClass = el.matches('.error, .error-message, .alert-danger, .alert-error, .invalid-feedback');
        if (isExplicitErrClass || errRe.test(txt) || errAlertRe.test(txt)) {
          errMsg = txt;
          break;
        }
      }

      const bodyText = clean((document.body?.innerText || '').slice(0, 6000));
      if (!errMsg) {
        const match = bodyText.match(errRe);
        if (match) errMsg = match[0];
      }

      const headingText = Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"], main, form'))
        .filter(isVisible)
        .map((el) => clean(el.innerText))
        .join(' ')
        .slice(0, 3000);

      const promptSurface = headingText || bodyText;
      const passkeyPrompt = pkRe.test(promptSurface);
      const deviceApproval = devRe.test(promptSurface);
      const twoFaPrompt = twoFaRe.test(promptSurface);

      let logoutCue = false;
      for (const el of document.querySelectorAll('a, button, [role="button"]')) {
        if (!isVisible(el)) continue;
        const txt = clean(el.innerText || el.getAttribute('aria-label') || '');
        if (txt && logoutRe.test(txt)) {
          logoutCue = true;
          break;
        }
      }

      return { errMsg, passkeyPrompt, deviceApproval, twoFaPrompt, logoutCue };
    }, {
      errPattern: ERROR_TEXT_RE.source,
      errAlertPattern: ERROR_ALERT_KEYWORD_RE.source,
      pkPromptPattern: PASSKEY_PROMPT_RE.source,
      devicePattern: DEVICE_APPROVAL_RE.source,
      twoFaPattern: TWO_FA_PROMPT_RE.source,
      logoutPattern: LOGOUT_RE.source,
    }).catch(() => null);

    if (!res) continue;
    if (!errorText && res.errMsg) errorText = res.errMsg;
    if (res.passkeyPrompt) hasPasskeyPrompt = true;
    if (res.deviceApproval) hasDeviceApproval = true;
    if (res.twoFaPrompt) has2faPrompt = true;
    if (res.logoutCue) hasLogoutCue = true;
  }

  return {
    errorText,
    hasPasskeyPrompt,
    hasDeviceApproval,
    has2faPrompt,
    hasLogoutCue,
  };
}

async function fillField(field, value, timeoutMs) {
  if (Array.isArray(field.groupLocators) && field.groupLocators.length >= 4) {
    const chars = String(value).split('');
    for (let i = 0; i < field.groupLocators.length && i < chars.length; i++) {
      await field.groupLocators[i].fill(chars[i], { timeout: timeoutMs });
    }
    return;
  }
  await field.locator.fill(String(value), { timeout: timeoutMs });
}

async function findSubmitButton(frame, inputLocator, submitSelector, frames) {
  if (submitSelector) {
    for (const f of frames) {
      const loc = f.locator(submitSelector).first();
      if (await loc.isVisible().catch(() => false)) {
        return { locator: loc, disabled: !(await loc.isEnabled().catch(() => true)) };
      }
    }
  }

  const activeFormIdx = await inputLocator.evaluate((el) => {
    const f = el.closest('form');
    return f ? Array.from(document.querySelectorAll('form')).indexOf(f) : -1;
  }).catch(() => -1);
  const activeRect = await inputLocator.boundingBox().catch(() => null);

  const btnSelector = 'button, input[type="submit"], input[type="button"], [role="button"]';
  const baseLoc = frame.locator(btnSelector);
  const candidates = await baseLoc.evaluateAll((els, {
    formIdx,
    rect,
    submitPattern,
    excludePattern,
  }) => {
    const forms = Array.from(document.querySelectorAll('form'));
    const submitRe = new RegExp(submitPattern, 'i');
    const exclRe = new RegExp(excludePattern, 'i');
    const out = [];

    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (!el || !el.isConnected) continue;
      const st = window.getComputedStyle(el);
      if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;

      const elForm = el.closest('form');
      const elFormIdx = elForm ? forms.indexOf(elForm) : -1;
      if (formIdx >= 0 && elFormIdx !== formIdx) continue;
      if (formIdx < 0 && el.closest('header, nav')) continue;

      const label = [
        el.innerText,
        el.getAttribute('value'),
        el.getAttribute('aria-label'),
        el.getAttribute('title'),
        el.getAttribute('data-testid'),
        el.id,
      ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();

      if (exclRe.test(label)) continue;

      const typeAttr = (el.getAttribute('type') || '').toLowerCase();
      if (typeAttr === 'reset') continue;

      const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
      let score = 0;
      if (typeAttr === 'submit') score += 100;
      else if (el.tagName === 'BUTTON' && !typeAttr && elFormIdx >= 0) score += 80;

      if (el.closest('#identifierNext, #passwordNext') || el.id === 'identifierNext' || el.id === 'passwordNext') {
        score += 75;
      }
      if (submitRe.test(label)) score += 60;
      if (el.getAttribute('data-testid') && /submit|next|login|signin/i.test(el.getAttribute('data-testid'))) {
        score += 45;
      }

      if (formIdx < 0 && rect) {
        if (r.top >= rect.top - 16 && r.top <= rect.bottom + 360) score += 20;
        else if (score < 60) continue;
      }

      if (score <= 0) continue;
      out.push({ index: i, score, disabled });
    }
    return out;
  }, {
    formIdx: activeFormIdx,
    rect: activeRect,
    submitPattern: SUBMIT_TEXT_RE.source,
    excludePattern: SUBMIT_EXCLUDE_RE.source,
  }).catch(() => []);

  if (!candidates.length) return null;
  candidates.sort((a, b) => Number(a.disabled) - Number(b.disabled) || b.score - a.score || a.index - b.index);
  const chosen = candidates[0];
  return { locator: baseLoc.nth(chosen.index), disabled: chosen.disabled };
}

async function submitFromInput(page, field, submitSelector, timeoutMs) {
  const frames = getAccessibleFrames(page);
  const btn = await findSubmitButton(field.frame, field.locator, submitSelector, frames);
  const clickTimeout = Math.min(5000, timeoutMs);

  if (btn) {
    if (btn.disabled) {
      await page.waitForTimeout(150).catch(() => {});
    }
    const enabled = await btn.locator.isEnabled().catch(() => false);
    if (enabled) {
      try {
        await btn.locator.click({ timeout: clickTimeout });
        return;
      } catch {
        // Fall through to Enter key if button detached/blocked mid-transition.
      }
    }
  }

  await field.locator.press('Enter', { timeout: clickTimeout }).catch(() => {});
}

async function waitForInitialUi(page, maxWaitMs, opts) {
  const deadline = Date.now() + Math.min(INITIAL_HYDRATE_MAX_MS, maxWaitMs);
  while (Date.now() <= deadline && !page.isClosed()) {
    const captcha = await detectVisibleCaptcha(page);
    if (captcha.detected) return { captcha, fields: null, signals: null };

    const fields = await detectFields(page, opts);
    const signals = await detectPageSignals(page);
    if (
      fields.userInput
      || fields.passInput
      || fields.totpInput
      || fields.passkeyButton
      || signals.errorText
      || signals.hasPasskeyPrompt
      || signals.has2faPrompt
      || signals.hasDeviceApproval
      || signals.hasLogoutCue
    ) {
      return { captcha, fields, signals };
    }
    if (Date.now() >= deadline) {
      return { captcha, fields, signals };
    }
    await page.waitForTimeout(TRANSITION_POLL_MS).catch(() => {});
  }
  return {
    captcha: await detectVisibleCaptcha(page),
    fields: await detectFields(page, opts),
    signals: await detectPageSignals(page),
  };
}

async function waitForTransition(page, beforeUrl, beforeSignature, maxWaitMs, opts, { expectStep2 = false } = {}) {
  const deadline = Date.now() + maxWaitMs;
  let urlChangedSettled = false;

  while (Date.now() < deadline && !page.isClosed()) {
    await page.waitForTimeout(TRANSITION_POLL_MS).catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 1000 }).catch(() => {});

    const captcha = await detectVisibleCaptcha(page);
    if (captcha.detected) return { trigger: 'captcha', captcha };

    const fields = await detectFields(page, opts);
    const signals = await detectPageSignals(page);
    const curUrl = safePageUrl(page);
    const urlChanged = curUrl !== beforeUrl;

    if (urlChanged && !urlChangedSettled) {
      urlChangedSettled = true;
      await page.waitForTimeout(120).catch(() => {});
      const postCaptcha = await detectVisibleCaptcha(page);
      if (postCaptcha.detected) return { trigger: 'captcha', captcha: postCaptcha };
      const postFields = await detectFields(page, opts);
      const postSignals = await detectPageSignals(page);
      const hasImmediateStep2 = Boolean(
        postSignals.errorText
        || postFields.passInput
        || postFields.totpInput
        || postFields.passkeyButton
        || postSignals.hasPasskeyPrompt
        || postSignals.has2faPrompt
        || postSignals.hasDeviceApproval
        || postSignals.hasLogoutCue,
      );
      if (!expectStep2 || hasImmediateStep2 || !isAuthPath(curUrl)) {
        return { trigger: 'url_changed', captcha: postCaptcha, fields: postFields, signals: postSignals };
      }
    }

    if (signals.errorText) {
      return { trigger: 'error', captcha, fields, signals };
    }
    if (fields.totpInput) {
      return { trigger: 'totp', captcha, fields, signals };
    }
    if (expectStep2 && (fields.passInput || fields.passkeyButton || signals.hasPasskeyPrompt)) {
      return { trigger: 'step2', captcha, fields, signals };
    }
    if (signals.has2faPrompt || signals.hasDeviceApproval || signals.hasLogoutCue) {
      return { trigger: 'signal', captcha, fields, signals };
    }
    if (fields.signature !== beforeSignature && !fields.userInput && !fields.passInput && !fields.totpInput) {
      return { trigger: 'form_gone', captcha, fields, signals };
    }
  }

  return {
    trigger: 'timeout',
    captcha: await detectVisibleCaptcha(page),
    fields: await detectFields(page, opts),
    signals: await detectPageSignals(page),
  };
}

async function waitForPasskeyAssertion(page, beforeUrl, beforeSignature, opts) {
  const deadline = Date.now() + PASSKEY_WAIT_MAX_MS;
  while (Date.now() < deadline && !page.isClosed()) {
    await page.waitForTimeout(150).catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 800 }).catch(() => {});

    const curUrl = safePageUrl(page);
    if (curUrl !== beforeUrl) return;
    const fields = await detectFields(page, opts);
    const signals = await detectPageSignals(page);
    if (
      signals.errorText
      || signals.hasLogoutCue
      || fields.totpInput
      || (!fields.passkeyButton && fields.signature !== beforeSignature)
    ) {
      return;
    }
  }
}

async function pickPasskeyTriggerButton(page, fields, opts) {
  if (fields.passkeyButton) return fields.passkeyButton;
  const frames = getAccessibleFrames(page);
  for (const frame of frames) {
    const loc = opts.submitSelector
      ? frame.locator(opts.submitSelector).first()
      : frame.locator('button[type="submit"], button').first();
    if (await loc.isVisible().catch(() => false)) {
      const label = await loc.evaluate((el) => (el.innerText || el.getAttribute('aria-label') || '').trim()).catch(() => '');
      if (!SUBMIT_EXCLUDE_RE.test(label) && (!label || PASSKEY_ACTION_RE.test(label) || /try\s+again/i.test(label))) {
        return { frame, locator: loc };
      }
    }
  }
  return null;
}

async function attemptSoftwarePasskey({ page, host, fields, effectiveUser, steps, opts }) {
  if (!host) return { used: false, clicked: false };

  if (fields.userInput && effectiveUser && !fields.userInput.hasValue) {
    await fillField(fields.userInput, effectiveUser, opts.timeoutMs);
    steps.push('filled_username');
  }

  const beforeUrl = safePageUrl(page);
  const beforeSignature = fields.signature;
  let clicked = false;

  const pkOutcome = await withSoftwarePasskey(page, host, async () => {
    const triggerBtn = await pickPasskeyTriggerButton(page, fields, opts);
    if (triggerBtn) {
      await triggerBtn.locator.click({ timeout: Math.min(5000, opts.timeoutMs) });
      clicked = true;
      steps.push('clicked_passkey');
    } else if (fields.hasConditionalWebAuthn && fields.userInput) {
      await fields.userInput.locator.focus({ timeout: Math.min(3000, opts.timeoutMs) }).catch(() => {});
    }
    await waitForPasskeyAssertion(page, beforeUrl, beforeSignature, opts);
  }, { passkeysPath: opts.passkeysPath });

  return {
    used: Boolean(pkOutcome?.used),
    clicked,
    beforeUrl,
    beforeSignature,
  };
}

async function handleTotpStep({
  page,
  totpField,
  effectiveTotpCode,
  effectiveTotpSecret,
  secretBag,
  steps,
  opts,
}) {
  let otpCode = effectiveTotpCode;
  if (!otpCode && effectiveTotpSecret) {
    try {
      const generated = await generateTotp(effectiveTotpSecret);
      otpCode = generated?.code ? String(generated.code) : null;
      if (otpCode) secretBag.push(otpCode);
    } catch (err) {
      return {
        status: 'error',
        stage: 'needs_2fa',
        reason: sanitizeText(err?.message, secretBag) || 'totp_generation_failed',
      };
    }
  }

  if (!otpCode) {
    return { status: 'missing', stage: 'needs_2fa', reason: 'totp_required' };
  }

  const beforeUrl = safePageUrl(page);
  const beforeSignature = (await detectFields(page, opts)).signature;
  await fillField(totpField, otpCode, opts.timeoutMs);
  steps.push('filled_totp');

  await submitFromInput(page, totpField, opts.submitSelector, opts.timeoutMs);
  steps.push('submitted_totp');

  await waitForTransition(
    page,
    beforeUrl,
    beforeSignature,
    Math.min(SUBMIT_SETTLE_MAX_MS, opts.timeoutMs),
    opts,
  );

  return { status: 'submitted', beforeUrl };
}

function isAuthPath(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return AUTH_URL_RE.test(`${parsed.pathname}${parsed.search}`);
  } catch {
    return AUTH_URL_RE.test(url);
  }
}

async function evaluateFinalState({
  page,
  initialUrl,
  beforeSubmitUrl,
  passkeyUsed,
  steps,
  opts,
  secretBag,
}) {
  const captcha = await detectVisibleCaptcha(page);
  if (captcha.detected) {
    return { stage: 'needs_human', reason: 'captcha_detected' };
  }

  const fields = await detectFields(page, opts);
  const signals = await detectPageSignals(page);
  const currentUrl = safePageUrl(page);

  if (signals.errorText) {
    return {
      stage: 'failed',
      reason: sanitizeText(signals.errorText, secretBag) || 'login_failed',
    };
  }

  const authInputsGone = !fields.userInput && !fields.passInput && !fields.totpInput;
  if (
    !passkeyUsed
    && !fields.passInput
    && !signals.hasLogoutCue
    && (signals.hasPasskeyPrompt || (fields.passkeyButton && authInputsGone))
    && (isAuthPath(currentUrl) || PASSKEY_URL_RE.test(currentUrl) || Boolean(fields.passkeyButton) || signals.hasPasskeyPrompt)
  ) {
    return { stage: 'needs_passkey', reason: 'native_passkey_required' };
  }

  if (signals.hasDeviceApproval) {
    return { stage: 'needs_2fa', reason: 'device_approval_required' };
  }

  if (fields.totpInput && steps.includes('filled_totp')) {
    return { stage: 'needs_2fa', reason: 'totp_not_accepted' };
  }

  if (signals.has2faPrompt && !fields.passInput && !fields.userInput) {
    return { stage: 'needs_2fa', reason: '2fa_prompt_detected' };
  }

  const urlChanged = currentUrl !== initialUrl || currentUrl !== beforeSubmitUrl;
  const leftLoginUrl = urlChanged && !isAuthPath(currentUrl) && !PASSKEY_URL_RE.test(currentUrl);
  if (authInputsGone || leftLoginUrl || signals.hasLogoutCue) {
    return { stage: 'logged_in', reason: null };
  }

  return { stage: 'submitted', reason: null };
}

async function finalizeResult({
  page,
  domain,
  effectiveUser,
  effectivePass,
  effectiveTotpSecret,
  usedInline,
  usedVault,
  baseSource,
  steps,
  passkeyUsed,
  stage,
  reason,
  opts,
  secretBag,
}) {
  const url = safePageUrl(page);
  const title = await safePageTitle(page);
  const saveDomain = domain || extractDomainFromUrl(url) || null;
  let saved = false;
  let saveError = null;

  if (
    opts.save
    && stage !== 'failed'
    && (effectiveUser || effectivePass || effectiveTotpSecret)
    && saveDomain
  ) {
    try {
      await addVaultEntry({
        domain: saveDomain,
        url,
        title,
        username: effectiveUser || undefined,
        password: effectivePass || undefined,
        totpSecret: effectiveTotpSecret || undefined,
      }, { vaultPath: opts.vaultPath });
      saved = true;
    } catch (err) {
      saved = false;
      saveError = sanitizeText(err?.message || String(err), secretBag);
    }
  }

  return {
    ok: stage === 'logged_in' || stage === 'submitted',
    stage,
    source: computeSource({ passkeyUsed, usedInline, usedVault, baseSource }),
    domain: saveDomain,
    url,
    title,
    username: effectiveUser || null,
    steps,
    passkeyUsed,
    saved,
    ...(saveError ? { saveError } : {}),
    reason: sanitizeText(reason, secretBag),
  };
}

/**
 * Perform a smart login flow on the given Playwright/Patchright page using vault
 * credentials, inline overrides, software passkeys, and TOTP 2FA while respecting
 * CAPTCHA / anti-bot gates.
 */
export async function performSmartLogin(page, opts = {}) {
  if (!page || typeof page.url !== 'function') {
    throw new TypeError('performSmartLogin(page, opts) requires a valid Playwright page');
  }

  const normOpts = normalizeOpts(opts);
  const initialUrl = safePageUrl(page);
  const domain = initialUrl ? extractDomainFromUrl(initialUrl) : null;
  const creds = await resolveCredentials(initialUrl, domain, normOpts);
  const steps = [];
  let passkeyUsed = false;
  let triedPostSubmitPasskey = false;
  let beforeSubmitUrl = initialUrl;

  const finish = (stage, reason = null) => finalizeResult({
    page,
    domain,
    effectiveUser: creds.effectiveUser,
    effectivePass: creds.effectivePass,
    effectiveTotpSecret: creds.effectiveTotpSecret,
    usedInline: creds.usedInline,
    usedVault: creds.usedVault,
    baseSource: creds.baseSource,
    steps,
    passkeyUsed,
    stage,
    reason,
    opts: normOpts,
    secretBag: creds.secretBag,
  });

  try {
    // 1. Pre-flight check & hydration wait.
    const initial = await waitForInitialUi(page, normOpts.timeoutMs, normOpts);
    if (initial.captcha?.detected) {
      return finish('needs_human', 'captcha_detected');
    }

    let fields = initial.fields;
    let signals = initial.signals;

    // 2. Software passkey priority path when enrolled passkeys match host.
    const initialPk = await resolvePasskeysForPage(page, domain, normOpts);
    const shouldTryPasskeyNow = (
      normOpts.usePasskey
      && initialPk.passkeys.length > 0
      && (!creds.effectivePass || !fields.passInput)
      && (fields.passkeyButton || signals.hasPasskeyPrompt || fields.hasConditionalWebAuthn)
    );

    if (shouldTryPasskeyNow) {
      const pkAttempt = await attemptSoftwarePasskey({
        page,
        host: initialPk.host,
        fields,
        effectiveUser: creds.effectiveUser,
        steps,
        opts: normOpts,
      });
      if (pkAttempt.used) {
        passkeyUsed = true;
        steps.push('used_passkey');
        beforeSubmitUrl = pkAttempt.beforeUrl;
        await waitForTransition(
          page,
          pkAttempt.beforeUrl,
          pkAttempt.beforeSignature,
          Math.min(4000, normOpts.timeoutMs),
          normOpts,
        );
        const postCaptcha = await detectVisibleCaptcha(page);
        if (postCaptcha.detected) return finish('needs_human', 'captcha_detected');

        fields = await detectFields(page, normOpts);
        if (fields.totpInput) {
          const otpOutcome = await handleTotpStep({
            page,
            totpField: fields.totpInput,
            effectiveTotpCode: creds.effectiveTotpCode,
            effectiveTotpSecret: creds.effectiveTotpSecret,
            secretBag: creds.secretBag,
            steps,
            opts: normOpts,
          });
          if (otpOutcome.status !== 'submitted') {
            return finish(otpOutcome.stage, otpOutcome.reason);
          }
        }
        const evalRes = await evaluateFinalState({
          page,
          initialUrl,
          beforeSubmitUrl,
          passkeyUsed,
          steps,
          opts: normOpts,
          secretBag: creds.secretBag,
        });
        return finish(evalRes.stage, evalRes.reason);
      }

      const recheckCaptcha = await detectVisibleCaptcha(page);
      if (recheckCaptcha.detected) return finish('needs_human', 'captcha_detected');
      fields = await detectFields(page, normOpts);
      signals = await detectPageSignals(page);
      if (pkAttempt.clicked && !fields.userInput && !fields.passInput && !fields.totpInput) {
        return finish('needs_passkey', 'passkey_not_completed');
      }
    }

    // 3. Direct TOTP-only screen shortcut.
    if (fields.totpInput && !fields.passInput && !fields.userInput) {
      const otpOutcome = await handleTotpStep({
        page,
        totpField: fields.totpInput,
        effectiveTotpCode: creds.effectiveTotpCode,
        effectiveTotpSecret: creds.effectiveTotpSecret,
        secretBag: creds.secretBag,
        steps,
        opts: normOpts,
      });
      if (otpOutcome.status !== 'submitted') {
        return finish(otpOutcome.stage, otpOutcome.reason);
      }
      const evalRes = await evaluateFinalState({
        page,
        initialUrl,
        beforeSubmitUrl,
        passkeyUsed,
        steps,
        opts: normOpts,
        secretBag: creds.secretBag,
      });
      return finish(evalRes.stage, evalRes.reason);
    }

    // 4. Handle non-form pages (passkey-only, 2FA-only, already logged in, or missing form).
    if (!fields.userInput && !fields.passInput && !fields.totpInput) {
      if (fields.passkeyButton || signals.hasPasskeyPrompt) {
        return finish('needs_passkey', 'native_passkey_required');
      }
      if (signals.hasDeviceApproval) return finish('needs_2fa', 'device_approval_required');
      if (signals.has2faPrompt) return finish('needs_2fa', '2fa_prompt_detected');
      if (signals.errorText) return finish('failed', signals.errorText);
      if (signals.hasLogoutCue && !isAuthPath(initialUrl)) {
        return finish('logged_in', 'already_logged_in');
      }
      return finish('failed', 'no_login_form');
    }

    // 5. Fill username if visible.
    if (fields.userInput) {
      if (creds.effectiveUser) {
        await fillField(fields.userInput, creds.effectiveUser, normOpts.timeoutMs);
        steps.push('filled_username');
      } else if (!fields.userInput.hasValue && !fields.passInput) {
        return finish('needs_human', 'missing_username');
      }
    }

    // 6. Case A (password visible on current view) vs Case B (two-step identifier flow).
    if (fields.passInput) {
      if (!creds.effectivePass) {
        return finish('needs_human', 'missing_password');
      }

      if (fields.userInput && !creds.effectiveUser && !fields.userInput.hasValue) {
        return finish('needs_human', 'missing_username');
      }

      await fillField(fields.passInput, creds.effectivePass, normOpts.timeoutMs);
      steps.push('filled_password');

      // Handle simultaneous 3-field forms (username + password + totp on one page).
      if (fields.totpInput) {
        let otpCode = creds.effectiveTotpCode;
        if (!otpCode && creds.effectiveTotpSecret) {
          try {
            const generated = await generateTotp(creds.effectiveTotpSecret);
            otpCode = generated?.code ? String(generated.code) : null;
            if (otpCode) creds.secretBag.push(otpCode);
          } catch (err) {
            return finish('needs_2fa', err?.message || 'totp_generation_failed');
          }
        }
        if (!otpCode) return finish('needs_2fa', 'totp_required');
        await fillField(fields.totpInput, otpCode, normOpts.timeoutMs);
        steps.push('filled_totp');
      }

      beforeSubmitUrl = safePageUrl(page);
      const beforeSignature = fields.signature;
      await submitFromInput(page, fields.passInput, normOpts.submitSelector, normOpts.timeoutMs);
      steps.push('submitted_password');
      if (fields.totpInput) steps.push('submitted_totp');

      await waitForTransition(
        page,
        beforeSubmitUrl,
        beforeSignature,
        Math.min(SUBMIT_SETTLE_MAX_MS, normOpts.timeoutMs),
        normOpts,
      );
    } else if (fields.userInput) {
      // Case B: Two-step flow (identifier first).
      beforeSubmitUrl = safePageUrl(page);
      const beforeSignature = fields.signature;
      await submitFromInput(page, fields.userInput, normOpts.submitSelector, normOpts.timeoutMs);
      steps.push('submitted_identifier');

      const step2 = await waitForTransition(
        page,
        beforeSubmitUrl,
        beforeSignature,
        Math.min(TWO_STEP_WAIT_MAX_MS, normOpts.timeoutMs),
        normOpts,
        { expectStep2: true },
      );

      if (step2.captcha?.detected) {
        return finish('needs_human', 'captcha_detected');
      }

      fields = step2.fields || (await detectFields(page, normOpts));
      signals = step2.signals || (await detectPageSignals(page));

      if (signals.errorText) {
        return finish('failed', signals.errorText);
      }

      const step2Pk = await resolvePasskeysForPage(page, domain, normOpts);
      const step2IsPasskeyPrompt = Boolean(fields.passkeyButton || signals.hasPasskeyPrompt || PASSKEY_URL_RE.test(safePageUrl(page)));

      if (
        normOpts.usePasskey
        && step2Pk.passkeys.length > 0
        && step2IsPasskeyPrompt
        && (!creds.effectivePass || !fields.passInput)
      ) {
        triedPostSubmitPasskey = true;
        const pkAttempt = await attemptSoftwarePasskey({
          page,
          host: step2Pk.host,
          fields,
          effectiveUser: creds.effectiveUser,
          steps,
          opts: normOpts,
        });
        if (pkAttempt.used) {
          passkeyUsed = true;
          steps.push('used_passkey');
          beforeSubmitUrl = pkAttempt.beforeUrl;
          await waitForTransition(
            page,
            pkAttempt.beforeUrl,
            pkAttempt.beforeSignature,
            Math.min(4000, normOpts.timeoutMs),
            normOpts,
          );
        } else if (!fields.passInput) {
          return finish('needs_passkey', 'native_passkey_required');
        }
      } else if (!fields.passInput && !fields.totpInput && step2IsPasskeyPrompt) {
        return finish('needs_passkey', 'native_passkey_required');
      }

      if (!passkeyUsed && fields.passInput) {
        if (!creds.effectivePass) {
          return finish('needs_human', 'missing_password');
        }
        await fillField(fields.passInput, creds.effectivePass, normOpts.timeoutMs);
        steps.push('filled_password');

        beforeSubmitUrl = safePageUrl(page);
        const passSig = fields.signature;
        await submitFromInput(page, fields.passInput, normOpts.submitSelector, normOpts.timeoutMs);
        steps.push('submitted_password');

        await waitForTransition(
          page,
          beforeSubmitUrl,
          passSig,
          Math.min(SUBMIT_SETTLE_MAX_MS, normOpts.timeoutMs),
          normOpts,
        );
      }
    }

    // 7. Post-submit evaluation & OTP step.
    const postCaptcha = await detectVisibleCaptcha(page);
    if (postCaptcha.detected) {
      return finish('needs_human', 'captcha_detected');
    }

    fields = await detectFields(page, normOpts);
    signals = await detectPageSignals(page);

    if (signals.errorText && (!fields.totpInput || /password|credentials|username|account/i.test(signals.errorText))) {
      return finish('failed', signals.errorText);
    }

    if (fields.totpInput && !steps.includes('filled_totp')) {
      const otpOutcome = await handleTotpStep({
        page,
        totpField: fields.totpInput,
        effectiveTotpCode: creds.effectiveTotpCode,
        effectiveTotpSecret: creds.effectiveTotpSecret,
        secretBag: creds.secretBag,
        steps,
        opts: normOpts,
      });
      if (otpOutcome.status !== 'submitted') {
        return finish(otpOutcome.stage, otpOutcome.reason);
      }
    }

    // Handle post-password WebAuthn 2FA challenge if software passkey is enrolled.
    if (!passkeyUsed && !triedPostSubmitPasskey && normOpts.usePasskey) {
      fields = await detectFields(page, normOpts);
      signals = await detectPageSignals(page);
      const postPk = await resolvePasskeysForPage(page, domain, normOpts);
      const hasPkChallenge = Boolean(
        (fields.passkeyButton || signals.hasPasskeyPrompt || PASSKEY_URL_RE.test(safePageUrl(page)))
        && !fields.passInput
        && !fields.totpInput,
      );
      if (hasPkChallenge && postPk.passkeys.length > 0) {
        triedPostSubmitPasskey = true;
        const pkAttempt = await attemptSoftwarePasskey({
          page,
          host: postPk.host,
          fields,
          effectiveUser: creds.effectiveUser,
          steps,
          opts: normOpts,
        });
        if (pkAttempt.used) {
          passkeyUsed = true;
          steps.push('used_passkey');
          beforeSubmitUrl = pkAttempt.beforeUrl;
          await waitForTransition(
            page,
            pkAttempt.beforeUrl,
            pkAttempt.beforeSignature,
            Math.min(4000, normOpts.timeoutMs),
            normOpts,
          );
        }
      }
    }

    const finalEval = await evaluateFinalState({
      page,
      initialUrl,
      beforeSubmitUrl,
      passkeyUsed,
      steps,
      opts: normOpts,
      secretBag: creds.secretBag,
    });
    return finish(finalEval.stage, finalEval.reason);
  } catch (err) {
    return finish('failed', err?.message || 'login_error');
  }
}
