// src/tabs.mjs — Two-tier logical tab manager (`active` + `suspended`) with LRU budget enforcement,
// dirty-page protection, non-sensitive enhanced snapshots, and atomic 0600 session persistence.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureSecureDir } from './runtime.mjs';

const EVAL_TIMEOUT_MS = 1500;
const NAV_TIMEOUT_MS = 30000;
const MAX_SESSION_STORAGE_BYTES = 256 * 1024;
const MAX_FORM_DRAFT_FIELDS = 50;
const MAX_FORM_DRAFT_BYTES = 32 * 1024;
const MAX_SCROLL_CONTAINERS = 30;

const AUTH_FLOW_URL_RE = /\/(login|signin|sign-in|oauth|challenge|2fa|mfa|checkout|payment)\b/i;
const SENSITIVE_INPUT_TYPES = new Set(['password', 'hidden', 'file']);
const SENSITIVE_AUTOCOMPLETE_EXACT = new Set([
  'one-time-code',
  'current-password',
  'new-password',
]);

function withTimeout(promise, ms, label = 'operation') {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function isSensitiveFieldMeta({ type = '', autocomplete = '' } = {}) {
  const normType = String(type || '').trim().toLowerCase();
  if (SENSITIVE_INPUT_TYPES.has(normType)) return true;
  const tokens = String(autocomplete || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return tokens.some((tok) => SENSITIVE_AUTOCOMPLETE_EXACT.has(tok) || tok.startsWith('cc-'));
}

function isProtectedUrl(url) {
  const raw = typeof url === 'string' ? url.trim() : '';
  if (!raw) return true;
  const lower = raw.toLowerCase();
  if (
    lower === 'about:blank'
    || lower.startsWith('chrome:')
    || lower.startsWith('chrome-extension:')
    || lower.startsWith('blob:')
    || lower.startsWith('javascript:')
  ) {
    return true;
  }
  return AUTH_FLOW_URL_RE.test(raw);
}

function emptySnapshot() {
  return {
    origin: null,
    scrollX: 0,
    scrollY: 0,
    scrollContainers: [],
    sessionStorage: {},
    formDrafts: [],
  };
}

function sanitizeSnapshot(raw) {
  if (!isPlainObject(raw)) return emptySnapshot();

  const rawOrigin = typeof raw.origin === 'string' ? raw.origin.trim() : '';
  const origin = rawOrigin && rawOrigin !== 'null' ? rawOrigin : null;
  const scrollX = Number.isFinite(Number(raw.scrollX)) ? Math.max(0, Math.round(Number(raw.scrollX))) : 0;
  const scrollY = Number.isFinite(Number(raw.scrollY)) ? Math.max(0, Math.round(Number(raw.scrollY))) : 0;

  const scrollContainers = [];
  if (Array.isArray(raw.scrollContainers)) {
    for (const item of raw.scrollContainers) {
      if (scrollContainers.length >= MAX_SCROLL_CONTAINERS) break;
      if (!isPlainObject(item) || typeof item.selector !== 'string' || !item.selector.trim()) continue;
      const scrollTop = Number.isFinite(Number(item.scrollTop)) ? Math.max(0, Math.round(Number(item.scrollTop))) : 0;
      const scrollLeft = Number.isFinite(Number(item.scrollLeft)) ? Math.max(0, Math.round(Number(item.scrollLeft))) : 0;
      if (scrollTop === 0 && scrollLeft === 0) continue;
      scrollContainers.push({
        selector: item.selector.slice(0, 512),
        scrollTop,
        scrollLeft,
      });
    }
  }

  const sessionStorage = {};
  if (origin && isPlainObject(raw.sessionStorage)) {
    let totalBytes = 2; // {}
    for (const [k, v] of Object.entries(raw.sessionStorage)) {
      if (typeof k !== 'string' || (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean')) {
        continue;
      }
      const key = String(k);
      const val = String(v);
      const entryBytes = Buffer.byteLength(JSON.stringify(key), 'utf8')
        + Buffer.byteLength(JSON.stringify(val), 'utf8')
        + 2;
      if (totalBytes + entryBytes > MAX_SESSION_STORAGE_BYTES) break;
      sessionStorage[key] = val;
      totalBytes += entryBytes;
    }
  }

  const formDrafts = [];
  if (Array.isArray(raw.formDrafts)) {
    let totalBytes = 2; // []
    for (const item of raw.formDrafts) {
      if (formDrafts.length >= MAX_FORM_DRAFT_FIELDS) break;
      if (!isPlainObject(item)) continue;
      if (isSensitiveFieldMeta({ type: item.type, autocomplete: item.autocomplete })) continue;

      const tag = typeof item.tag === 'string' ? item.tag.toLowerCase() : 'input';
      const type = typeof item.type === 'string' ? item.type.toLowerCase() : (tag === 'input' ? 'text' : tag);
      const draft = {
        selector: typeof item.selector === 'string' ? item.selector.slice(0, 512) : '',
        tag,
        type,
        name: typeof item.name === 'string' ? item.name.slice(0, 256) : '',
        id: typeof item.id === 'string' ? item.id.slice(0, 256) : '',
      };

      if (type === 'checkbox' || type === 'radio') {
        if (typeof item.checked !== 'boolean') continue;
        draft.checked = item.checked;
        if (typeof item.value === 'string') draft.value = item.value.slice(0, 1024);
      } else {
        if (typeof item.value !== 'string' && typeof item.value !== 'number') continue;
        draft.value = String(item.value);
      }

      const itemBytes = Buffer.byteLength(JSON.stringify(draft), 'utf8') + 1;
      if (totalBytes + itemBytes > MAX_FORM_DRAFT_BYTES) break;
      formDrafts.push(draft);
      totalBytes += itemBytes;
    }
  }

  return {
    origin,
    scrollX,
    scrollY,
    scrollContainers,
    sessionStorage,
    formDrafts,
  };
}

function isMeaningfulEntry(entry, snapshot) {
  const url = typeof entry?.url === 'string' ? entry.url.trim() : '';
  const lower = url.toLowerCase();
  if (
    url
    && lower !== 'about:blank'
    && !lower.startsWith('chrome:')
    && !lower.startsWith('javascript:')
  ) {
    return true;
  }
  if (entry?.pinned) return true;
  if (snapshot) {
    if (snapshot.scrollX > 0 || snapshot.scrollY > 0) return true;
    if (snapshot.scrollContainers?.length > 0) return true;
    if (snapshot.formDrafts?.length > 0) return true;
    if (snapshot.sessionStorage && Object.keys(snapshot.sessionStorage).length > 0) return true;
  }
  return false;
}

function resolveSessionPath(sessionPath) {
  if (typeof sessionPath !== 'string' || !sessionPath.trim()) {
    throw new Error('Invalid session path: expected a non-empty string.');
  }
  if (sessionPath.includes('\0')) {
    throw new Error('Invalid session path: NUL bytes are not allowed.');
  }
  return path.resolve(sessionPath.trim());
}

function assertNotSymlinkFile(filePath, label = 'session file') {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Unsafe ${label} "${filePath}": symlinks are forbidden.`);
  }
  if (!st.isFile()) {
    throw new Error(`Unsafe ${label} "${filePath}": expected a regular file.`);
  }
  return st;
}

function writeJsonAtomic0600(resolvedPath, data) {
  assertNotSymlinkFile(resolvedPath, 'session file');
  const dir = path.dirname(resolvedPath);
  ensureSecureDir(dir);
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(resolvedPath)}.tmp.${process.pid}.${rand}`);
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, resolvedPath);
    fs.chmodSync(resolvedPath, 0o600);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup */ }
    throw err;
  }
}

function uniqueCorruptBackupPath(filePath) {
  const stamp = Date.now();
  let candidate = `${filePath}.corrupt.${stamp}.bak`;
  if (!fs.existsSync(candidate)) return candidate;
  let seq = 1;
  while (fs.existsSync(candidate)) {
    candidate = `${filePath}.corrupt.${stamp}.${process.pid}.${seq++}.bak`;
  }
  return candidate;
}

function backupCorruptSessionFile(resolvedPath) {
  const backupPath = uniqueCorruptBackupPath(resolvedPath);
  try {
    fs.renameSync(resolvedPath, backupPath);
  } catch {
    try {
      fs.copyFileSync(resolvedPath, backupPath);
    } finally {
      try { fs.rmSync(resolvedPath, { force: true }); } catch { /* ignore */ }
    }
  }
  try {
    fs.chmodSync(backupPath, 0o600);
  } catch { /* best effort on non-POSIX */ }
  return backupPath;
}

function safePageUrl(page, fallback = 'about:blank') {
  try {
    if (page && typeof page.url === 'function') {
      const u = page.url();
      if (typeof u === 'string' && u) return u;
    }
  } catch { /* ignore closed page */ }
  return fallback;
}

/**
 * Inspect whether an active tab entry is safe to auto-suspend without losing live state.
 */
export async function inspectPageSuspendability(
  entry,
  { force = false, activeTabId = null, isTakeoverActive = () => false } = {},
) {
  if (!entry || entry.state !== 'active' || !entry.page) {
    return { suspendable: false, reason: 'not-active' };
  }
  const page = entry.page;
  if (typeof page.isClosed === 'function' && page.isClosed()) {
    return { suspendable: false, reason: 'page-closed' };
  }

  if (force === true) {
    return { suspendable: true, reason: null };
  }

  if (typeof isTakeoverActive === 'function' && isTakeoverActive()) {
    return { suspendable: false, reason: 'takeover-active' };
  }
  if (entry.pinned === true) {
    return { suspendable: false, reason: 'pinned' };
  }
  if (activeTabId && entry.id === activeTabId) {
    return { suspendable: false, reason: 'active-tab' };
  }

  const currentUrl = safePageUrl(page, entry.url || '');
  if (isProtectedUrl(currentUrl)) {
    return { suspendable: false, reason: 'protected-url' };
  }

  if (typeof page.evaluate !== 'function') {
    return { suspendable: true, reason: null };
  }

  try {
    const domCheck = await withTimeout(
      page.evaluate(() => {
        const isVisible = (el) => {
          if (!el || el.hidden) return false;
          const style = typeof window.getComputedStyle === 'function'
            ? window.getComputedStyle(el)
            : null;
          if (style) {
            if (
              style.display === 'none'
              || style.visibility === 'hidden'
              || Number(style.opacity) === 0
            ) {
              return false;
            }
          }
          if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) {
            return false;
          }
          if (typeof el.getBoundingClientRect === 'function') {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) return false;
          }
          return true;
        };

        const media = document.querySelectorAll('audio, video');
        for (const m of media) {
          if (!m.paused && !m.ended) {
            return { dirty: true, reason: 'playing-media' };
          }
        }

        if (typeof window.onbeforeunload === 'function') {
          return { dirty: true, reason: 'beforeunload' };
        }

        const inputs = document.querySelectorAll('input');
        for (const input of inputs) {
          const type = (input.getAttribute('type') || input.type || 'text').toLowerCase();
          if (type === 'file' && input.files && input.files.length > 0) {
            return { dirty: true, reason: 'file-input' };
          }
          const acTokens = (input.getAttribute('autocomplete') || '')
            .trim()
            .toLowerCase()
            .split(/\s+/);
          const isOtp = acTokens.includes('one-time-code');
          if ((type === 'password' || isOtp) && isVisible(input)) {
            return { dirty: true, reason: type === 'password' ? 'visible-password' : 'visible-otp' };
          }
        }

        const editables = document.querySelectorAll('[contenteditable="true"], [contenteditable=""]');
        for (const ed of editables) {
          const text = (ed.innerText ?? ed.textContent ?? '').trim();
          if (text.length > 0) {
            return { dirty: true, reason: 'contenteditable' };
          }
        }

        return { dirty: false, reason: null };
      }),
      EVAL_TIMEOUT_MS,
      'inspectPageSuspendability',
    );

    if (domCheck && domCheck.dirty) {
      return { suspendable: false, reason: domCheck.reason || 'dirty-dom' };
    }
    return { suspendable: true, reason: null };
  } catch {
    return { suspendable: false, reason: 'inspect-failed' };
  }
}

/**
 * Capture non-sensitive scroll, sessionStorage, and form draft state from a live page.
 */
export async function captureTabSnapshot(page) {
  if (!page || (typeof page.isClosed === 'function' && page.isClosed()) || typeof page.evaluate !== 'function') {
    return emptySnapshot();
  }

  try {
    const raw = await withTimeout(
      page.evaluate(
        ({ maxSsBytes, maxFields, maxFieldBytes, maxContainers }) => {
          const escapeIdent = (val) => (
            typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
              ? CSS.escape(val)
              : String(val).replace(/([^\w-])/g, '\\$1')
          );
          const escapeAttr = (val) => String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
          const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
          const byteLen = (str) => (encoder ? encoder.encode(str).length : String(str).length * 2);

          const isUnique = (selector) => {
            try {
              return document.querySelectorAll(selector).length === 1;
            } catch {
              return false;
            }
          };

          const buildSelector = (el) => {
            if (!el || el.nodeType !== 1) return '';
            const tag = el.tagName.toLowerCase();
            if (el.id) {
              const idSel = `#${escapeIdent(el.id)}`;
              if (isUnique(idSel)) return idSel;
            }
            const name = el.getAttribute('name');
            if (name) {
              const typeAttr = tag === 'input'
                ? (el.getAttribute('type') || el.type || 'text').toLowerCase()
                : '';
              if (typeAttr === 'radio' && el.value) {
                const radioSel = `${tag}[name="${escapeAttr(name)}"][value="${escapeAttr(el.value)}"]`;
                if (isUnique(radioSel)) return radioSel;
              }
              const nameSel = `${tag}[name="${escapeAttr(name)}"]`;
              if (isUnique(nameSel)) return nameSel;
            }
            const parts = [];
            let cur = el;
            for (let depth = 0; cur && cur.nodeType === 1 && depth < 8; depth += 1) {
              if (cur.id) {
                const idSel = `#${escapeIdent(cur.id)}`;
                if (isUnique(idSel)) {
                  parts.unshift(idSel);
                  break;
                }
              }
              let seg = cur.tagName.toLowerCase();
              const parent = cur.parentElement;
              if (parent) {
                const sameTag = [];
                for (const child of parent.children) {
                  if (child.tagName === cur.tagName) sameTag.push(child);
                }
                if (sameTag.length > 1) {
                  seg += `:nth-of-type(${sameTag.indexOf(cur) + 1})`;
                }
              }
              parts.unshift(seg);
              cur = parent;
            }
            return parts.join(' > ');
          };

          const rawOrigin = window.location?.origin || '';
          const origin = rawOrigin && rawOrigin !== 'null' ? rawOrigin : null;
          const scrollX = Math.max(0, Math.round(window.scrollX || 0));
          const scrollY = Math.max(0, Math.round(window.scrollY || 0));

          const scrollContainers = [];
          const allEls = document.querySelectorAll('*');
          for (const el of allEls) {
            if (scrollContainers.length >= maxContainers) break;
            if (el === document.documentElement || el === document.body) continue;
            if ((el.scrollTop > 0 || el.scrollLeft > 0)) {
              const selector = buildSelector(el);
              if (selector) {
                scrollContainers.push({
                  selector,
                  scrollTop: Math.round(el.scrollTop || 0),
                  scrollLeft: Math.round(el.scrollLeft || 0),
                });
              }
            }
          }

          const sessionStorageData = {};
          if (origin) {
            try {
              const ss = window.sessionStorage;
              let ssBytes = 2;
              for (let i = 0; ss && i < ss.length; i += 1) {
                const key = ss.key(i);
                if (key === null) continue;
                const val = ss.getItem(key);
                if (val === null) continue;
                const entryBytes = byteLen(JSON.stringify(key)) + byteLen(JSON.stringify(val)) + 2;
                if (ssBytes + entryBytes > maxSsBytes) break;
                sessionStorageData[key] = val;
                ssBytes += entryBytes;
              }
            } catch { /* ignore opaque/restricted sessionStorage */ }
          }

          const excludedTypes = new Set([
            'password',
            'hidden',
            'file',
            'submit',
            'button',
            'reset',
            'image',
          ]);
          const excludedAcExact = new Set([
            'one-time-code',
            'current-password',
            'new-password',
          ]);
          const isSensitive = (el, type) => {
            if (excludedTypes.has(type)) return true;
            const ac = (el.getAttribute('autocomplete') || '').trim().toLowerCase().split(/\s+/);
            return ac.some((t) => excludedAcExact.has(t) || t.startsWith('cc-'));
          };

          const formDrafts = [];
          let draftBytes = 2;
          const fields = document.querySelectorAll('input, textarea, select');
          for (const el of fields) {
            if (formDrafts.length >= maxFields) break;
            if (el.disabled) continue;
            const tag = el.tagName.toLowerCase();
            const type = tag === 'input'
              ? (el.getAttribute('type') || el.type || 'text').toLowerCase()
              : tag;
            if (isSensitive(el, type)) continue;

            const selector = buildSelector(el);
            if (!selector) continue;

            let draft = null;
            if (type === 'checkbox' || type === 'radio') {
              if (!el.checked) continue;
              draft = {
                selector,
                tag,
                type,
                name: el.getAttribute('name') || '',
                id: el.id || '',
                checked: true,
                ...(type === 'radio' && el.value ? { value: String(el.value) } : {}),
              };
            } else {
              const value = typeof el.value === 'string' ? el.value : '';
              if (value.length === 0) continue;
              draft = {
                selector,
                tag,
                type,
                name: el.getAttribute('name') || '',
                id: el.id || '',
                value,
              };
            }

            const entryBytes = byteLen(JSON.stringify(draft)) + 1;
            if (draftBytes + entryBytes > maxFieldBytes) break;
            formDrafts.push(draft);
            draftBytes += entryBytes;
          }

          return {
            origin,
            scrollX,
            scrollY,
            scrollContainers,
            sessionStorage: sessionStorageData,
            formDrafts,
          };
        },
        {
          maxSsBytes: MAX_SESSION_STORAGE_BYTES,
          maxFields: MAX_FORM_DRAFT_FIELDS,
          maxFieldBytes: MAX_FORM_DRAFT_BYTES,
          maxContainers: MAX_SCROLL_CONTAINERS,
        },
      ),
      EVAL_TIMEOUT_MS,
      'captureTabSnapshot',
    );
    return sanitizeSnapshot(raw);
  } catch {
    return emptySnapshot();
  }
}

async function restorePageWithSnapshot(page, url, snapshot) {
  const safeSnapshot = sanitizeSnapshot(snapshot);
  const ssEntries = Object.entries(safeSnapshot.sessionStorage || {});

  if (ssEntries.length > 0 && safeSnapshot.origin && typeof page.addInitScript === 'function') {
    await page.addInitScript(
      ({ expectedOrigin, entries }) => {
        try {
          if (window.__sbSessionRestored) return;
          if (window.location.origin !== expectedOrigin) return;
          window.__sbSessionRestored = true;
          for (const [k, v] of entries) {
            try {
              window.sessionStorage.setItem(String(k), String(v));
            } catch { /* ignore quota/storage restrictions */ }
          }
        } catch { /* ignore */ }
      },
      { expectedOrigin: safeSnapshot.origin, entries: ssEntries },
    );
  }

  let navigated = false;
  if (url && url !== 'about:blank') {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
      navigated = true;
    } catch {
      if (typeof page.isClosed === 'function' && page.isClosed()) {
        throw new Error('Restored tab closed during navigation.');
      }
    }
  }

  const hasDomState = safeSnapshot.scrollX !== 0
    || safeSnapshot.scrollY !== 0
    || safeSnapshot.scrollContainers.length > 0
    || safeSnapshot.formDrafts.length > 0;

  if ((navigated || !url || url === 'about:blank') && hasDomState && typeof page.evaluate === 'function') {
    await withTimeout(
      page.evaluate((snap) => {
        const sensitiveAc = new Set(['one-time-code', 'current-password', 'new-password']);
        const isSensitiveDomEl = (el) => {
          const tag = (el.tagName || '').toLowerCase();
          if (tag === 'input') {
            const type = (el.getAttribute('type') || el.type || 'text').toLowerCase();
            if (type === 'password' || type === 'hidden' || type === 'file') return true;
          }
          const tokens = (el.getAttribute('autocomplete') || '').trim().toLowerCase().split(/\s+/);
          return tokens.some((t) => sensitiveAc.has(t) || t.startsWith('cc-'));
        };

        const escapeIdent = (val) => (
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(val)
            : String(val).replace(/([^\w-])/g, '\\$1')
        );
        const escapeAttr = (val) => String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

        const findField = (draft) => {
          if (draft.selector) {
            try {
              const found = document.querySelector(draft.selector);
              if (found) return found;
            } catch { /* ignore invalid selector */ }
          }
          if (draft.id) {
            try {
              const found = document.querySelector(`#${escapeIdent(draft.id)}`);
              if (found) return found;
            } catch { /* ignore */ }
          }
          if (draft.name) {
            const tag = draft.tag || 'input';
            try {
              if (draft.type === 'radio' && typeof draft.value === 'string') {
                const foundRadio = document.querySelector(
                  `${tag}[name="${escapeAttr(draft.name)}"][value="${escapeAttr(draft.value)}"]`,
                );
                if (foundRadio) return foundRadio;
              } else if (draft.type !== 'radio') {
                const foundByName = document.querySelector(`${tag}[name="${escapeAttr(draft.name)}"]`);
                if (foundByName) return foundByName;
              }
            } catch { /* ignore */ }
          }
          return null;
        };

        const setDescriptorProp = (proto, el, prop, val) => {
          const desc = proto ? Object.getOwnPropertyDescriptor(proto, prop) : null;
          if (desc?.set) {
            desc.set.call(el, val);
          } else {
            el[prop] = val;
          }
        };

        for (const draft of snap.formDrafts || []) {
          if (!draft || typeof draft !== 'object') continue;
          const draftType = String(draft.type || '').toLowerCase();
          if (draftType === 'password' || draftType === 'hidden' || draftType === 'file') continue;
          const el = findField(draft);
          if (!el || isSensitiveDomEl(el)) continue;
          const tag = (el.tagName || '').toLowerCase();

          if (tag === 'input') {
            const type = (el.getAttribute('type') || el.type || 'text').toLowerCase();
            if (type === 'checkbox' || type === 'radio') {
              const proto = typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null;
              setDescriptorProp(proto, el, 'checked', Boolean(draft.checked));
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            } else {
              const proto = typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null;
              setDescriptorProp(proto, el, 'value', String(draft.value ?? ''));
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }
          } else if (tag === 'textarea') {
            const proto = typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null;
            setDescriptorProp(proto, el, 'value', String(draft.value ?? ''));
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          } else if (tag === 'select') {
            const proto = typeof HTMLSelectElement !== 'undefined' ? HTMLSelectElement.prototype : null;
            setDescriptorProp(proto, el, 'value', String(draft.value ?? ''));
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }

        for (const container of snap.scrollContainers || []) {
          if (!container?.selector) continue;
          try {
            const el = document.querySelector(container.selector);
            if (!el) continue;
            if (Number.isFinite(container.scrollLeft)) el.scrollLeft = container.scrollLeft;
            if (Number.isFinite(container.scrollTop)) el.scrollTop = container.scrollTop;
          } catch { /* ignore */ }
        }

        if (typeof window.scrollTo === 'function') {
          window.scrollTo(Number(snap.scrollX) || 0, Number(snap.scrollY) || 0);
        }
      }, safeSnapshot),
      EVAL_TIMEOUT_MS,
      'restorePageWithSnapshot',
    ).catch(() => {});
  }
}

function validateMaxActiveTabs(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new RangeError(`maxActiveTabs must be an integer >= 1 (got ${value}).`);
  }
  return parsed;
}

/**
 * Create a 2-tier (`active` + `suspended`) tab manager with LRU eviction, dirty protection,
 * snapshot restore, and atomic 0600 session persistence.
 */
export function createTabManager({
  maxActiveTabs = 2,
  isTakeoverActive = () => false,
  onActivePageChanged = () => {},
} = {}) {
  let activeCap = validateMaxActiveTabs(maxActiveTabs);
  const entries = [];
  let activeTabId = null;
  let ctx = null;
  let createBackgroundTabFn = null;
  let shuttingDownSession = false;
  let restoringCount = 0;
  let seqCounter = 0;
  let budgetQueue = Promise.resolve();

  const pageToEntryId = new WeakMap();
  const suspendingPages = new WeakSet();
  const closingPages = new WeakSet();
  const boundPages = new WeakSet();
  const pageListenerCleanups = new WeakMap();
  let contextCleanup = null;

  function nextSeq() {
    seqCounter += 1;
    return seqCounter;
  }

  function getEntryById(id) {
    if (!id) return null;
    return entries.find((e) => e.id === id) || null;
  }

  function getEntryByPage(page) {
    if (!page) return null;
    const id = pageToEntryId.get(page);
    if (id) {
      const entry = getEntryById(id);
      if (entry) return entry;
    }
    return entries.find((e) => e.page === page) || null;
  }

  function isLiveActiveEntry(entry) {
    return Boolean(
      entry
      && entry.state === 'active'
      && entry.page
      && !(typeof entry.page.isClosed === 'function' && entry.page.isClosed()),
    );
  }

  function notifyActiveChange(page) {
    try {
      onActivePageChanged(page || null);
    } catch { /* isolate callback failure */ }
  }

  function setActiveEntry(entry) {
    if (!isLiveActiveEntry(entry)) {
      const hadActive = activeTabId !== null;
      activeTabId = null;
      if (hadActive) notifyActiveChange(null);
      return null;
    }
    const prevEntry = getEntryById(activeTabId);
    const prevPage = prevEntry?.page || null;
    entry.lastActiveAt = Date.now();
    entry._activeSeq = nextSeq();
    entry.url = safePageUrl(entry.page, entry.url || 'about:blank');
    const changed = activeTabId !== entry.id || prevPage !== entry.page;
    activeTabId = entry.id;
    if (changed) {
      notifyActiveChange(entry.page);
    }
    return entry.page;
  }

  async function refreshEntryMetadata(page) {
    const entry = getEntryByPage(page);
    if (!entry || entry.state !== 'active' || entry.page !== page) return;
    if (typeof page.isClosed === 'function' && page.isClosed()) return;
    entry.url = safePageUrl(page, entry.url || 'about:blank');
    if (typeof page.title === 'function') {
      try {
        const title = await page.title();
        if (entry.state === 'active' && entry.page === page && typeof title === 'string') {
          entry.title = title;
        }
      } catch { /* ignore navigation race */ }
    }
  }

  function pickReplacementActiveEntry(nearIndex = 0) {
    if (entries.length === 0) return null;
    const clamped = Math.max(0, Math.min(nearIndex, entries.length - 1));
    for (let i = clamped; i < entries.length; i += 1) {
      if (isLiveActiveEntry(entries[i])) return entries[i];
    }
    for (let i = clamped - 1; i >= 0; i -= 1) {
      if (isLiveActiveEntry(entries[i])) return entries[i];
    }
    return null;
  }

  function bindPageEvents(page) {
    if (!page || boundPages.has(page)) return;
    boundPages.add(page);

    const onFrameNavigated = (frame) => {
      if (typeof page.mainFrame === 'function') {
        try {
          if (frame && frame !== page.mainFrame()) return;
        } catch { /* ignore */ }
      }
      refreshEntryMetadata(page);
    };
    const onDomContentLoaded = () => {
      refreshEntryMetadata(page);
    };
    const onNavigated = () => {
      refreshEntryMetadata(page);
    };
    const onClose = () => {
      if (suspendingPages.has(page) || closingPages.has(page) || shuttingDownSession) {
        return;
      }
      const entry = getEntryByPage(page);
      pageToEntryId.delete(page);
      if (!entry || entry.page !== page) return;

      const idx = entries.indexOf(entry);
      if (idx >= 0) entries.splice(idx, 1);

      if (activeTabId === entry.id) {
        const replacement = pickReplacementActiveEntry(idx);
        if (replacement) {
          setActiveEntry(replacement);
        } else {
          activeTabId = null;
          notifyActiveChange(null);
        }
      }
    };

    if (typeof page.on === 'function') {
      page.on('framenavigated', onFrameNavigated);
      page.on('domcontentloaded', onDomContentLoaded);
      page.on('navigated', onNavigated);
    }
    if (typeof page.once === 'function') {
      page.once('close', onClose);
    } else if (typeof page.on === 'function') {
      page.on('close', onClose);
    }

    pageListenerCleanups.set(page, () => {
      if (typeof page.off === 'function') {
        page.off('framenavigated', onFrameNavigated);
        page.off('domcontentloaded', onDomContentLoaded);
        page.off('navigated', onNavigated);
        page.off('close', onClose);
      } else if (typeof page.removeListener === 'function') {
        page.removeListener('framenavigated', onFrameNavigated);
        page.removeListener('domcontentloaded', onDomContentLoaded);
        page.removeListener('navigated', onNavigated);
        page.removeListener('close', onClose);
      }
    });
  }

  function registerLivePage(page, { activateIfUnset = true } = {}) {
    if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return null;
    const existing = getEntryByPage(page);
    if (existing) {
      bindPageEvents(page);
      return existing;
    }
    const now = Date.now();
    const seq = nextSeq();
    const entry = {
      id: crypto.randomUUID(),
      state: 'active',
      page,
      url: safePageUrl(page, 'about:blank'),
      title: '',
      pinned: false,
      createdAt: now,
      lastActiveAt: now,
      _createdSeq: seq,
      _activeSeq: seq,
      suspendedAt: null,
      snapshot: null,
    };
    entries.push(entry);
    pageToEntryId.set(page, entry.id);
    bindPageEvents(page);
    refreshEntryMetadata(page);

    if (activateIfUnset) {
      const curActive = getEntryById(activeTabId);
      if (!isLiveActiveEntry(curActive)) {
        setActiveEntry(entry);
      }
    }
    return entry;
  }

  async function spawnBlankOrUrlPage(url = 'about:blank', { background = true, waitUntil = 'domcontentloaded' } = {}) {
    if (!ctx) throw new Error('No browser context attached');
    if (background) {
      if (createBackgroundTabFn) {
        return createBackgroundTabFn(url);
      }
      if (ctx.__stealth?.createBackgroundTab) {
        return ctx.__stealth.createBackgroundTab(url);
      }
    }
    const page = await ctx.newPage();
    if (url && url !== 'about:blank') {
      await page.goto(url, { waitUntil });
    }
    return page;
  }

  function resolveTabIndex(indexArg) {
    if (indexArg === undefined || indexArg === null) {
      if (entries.length === 0) {
        throw new Error('No open tabs');
      }
      const activeIdx = entries.findIndex((e) => e.id === activeTabId);
      return activeIdx >= 0 ? activeIdx : 0;
    }
    if (typeof indexArg === 'boolean' || (typeof indexArg === 'string' && indexArg.trim() === '')) {
      throw new RangeError(`Tab index ${indexArg} out of range (0..${Math.max(0, entries.length - 1)})`);
    }
    const idx = Number(indexArg);
    if (!Number.isInteger(idx) || idx < 0 || idx >= entries.length) {
      throw new RangeError(`Tab index ${indexArg} out of range (0..${Math.max(0, entries.length - 1)})`);
    }
    return idx;
  }

  function countTabs() {
    let active = 0;
    let suspended = 0;
    for (const entry of entries) {
      if (entry.state === 'suspended') {
        suspended += 1;
      } else if (isLiveActiveEntry(entry)) {
        active += 1;
      }
    }
    return {
      total: entries.length,
      active,
      suspended,
      maxActiveTabs: activeCap,
    };
  }

  function detachContext() {
    shuttingDownSession = true;
    try {
      if (contextCleanup) {
        try { contextCleanup(); } catch { /* ignore */ }
        contextCleanup = null;
      }
      for (const entry of entries) {
        if (entry.page) {
          const cleanup = pageListenerCleanups.get(entry.page);
          if (cleanup) {
            try { cleanup(); } catch { /* ignore */ }
          }
          pageToEntryId.delete(entry.page);
          entry.page = null;
        }
      }
      const hadActive = activeTabId !== null;
      entries.length = 0;
      activeTabId = null;
      ctx = null;
      createBackgroundTabFn = null;
      restoringCount = 0;
      if (hadActive) notifyActiveChange(null);
    } finally {
      shuttingDownSession = false;
    }
  }

  function attachContext(nextCtx, { createBackgroundTab } = {}) {
    if (ctx) detachContext();
    if (!nextCtx) return;

    ctx = nextCtx;
    shuttingDownSession = false;
    createBackgroundTabFn = typeof createBackgroundTab === 'function'
      ? createBackgroundTab
      : null;

    const existingPages = typeof ctx.pages === 'function'
      ? ctx.pages().filter((p) => p && !(typeof p.isClosed === 'function' && p.isClosed()))
      : [];
    for (const page of existingPages) {
      registerLivePage(page, { activateIfUnset: true });
    }

    const onContextPage = (page) => {
      if (restoringCount > 0 || !page || pageToEntryId.has(page)) return;
      if (typeof page.isClosed === 'function' && page.isClosed()) return;
      registerLivePage(page, { activateIfUnset: true });
    };

    const onContextClose = () => {
      detachContext();
    };

    if (typeof ctx.on === 'function') {
      ctx.on('page', onContextPage);
    }
    if (typeof ctx.once === 'function') {
      ctx.once('close', onContextClose);
    } else if (typeof ctx.on === 'function') {
      ctx.on('close', onContextClose);
    }

    contextCleanup = () => {
      if (typeof nextCtx.off === 'function') {
        nextCtx.off('page', onContextPage);
        nextCtx.off('close', onContextClose);
      } else if (typeof nextCtx.removeListener === 'function') {
        nextCtx.removeListener('page', onContextPage);
        nextCtx.removeListener('close', onContextClose);
      }
    };
  }

  async function runEnforceBudget({
    keepCount = activeCap,
    force = false,
    protectEntryIds = [],
  } = {}) {
    const targetKeep = Math.max(1, Number.isInteger(Number(keepCount)) ? Number(keepCount) : activeCap);
    if (!force && isTakeoverActive()) {
      const counts = countTabs();
      return {
        suspendedCount: 0,
        skippedDirtyCount: 0,
        activeCount: counts.active,
        suspendedCountTotal: counts.suspended,
        activeTabs: counts.active,
        suspendedTabs: counts.suspended,
      };
    }

    const protectedSet = new Set(protectEntryIds);
    const activeEntries = entries.filter((e) => isLiveActiveEntry(e));
    if (activeEntries.length <= targetKeep || activeEntries.length <= 1) {
      const counts = countTabs();
      return {
        suspendedCount: 0,
        skippedDirtyCount: 0,
        activeCount: counts.active,
        suspendedCountTotal: counts.suspended,
        activeTabs: counts.active,
        suspendedTabs: counts.suspended,
      };
    }

    const candidates = activeEntries
      .filter((e) => e.id !== activeTabId && !e.pinned && !protectedSet.has(e.id))
      .sort((a, b) => (
        (a.lastActiveAt - b.lastActiveAt)
        || ((a._activeSeq ?? 0) - (b._activeSeq ?? 0))
        || (a.createdAt - b.createdAt)
        || ((a._createdSeq ?? 0) - (b._createdSeq ?? 0))
      ));

    let suspendedCount = 0;
    let skippedDirtyCount = 0;

    for (const entry of candidates) {
      const liveNow = entries.filter((e) => isLiveActiveEntry(e)).length;
      if (liveNow <= targetKeep || liveNow <= 1) break;
      if (!force && isTakeoverActive()) break;
      if (!isLiveActiveEntry(entry) || entry.id === activeTabId || entry.pinned) continue;

      const inspection = await inspectPageSuspendability(entry, {
        force,
        activeTabId,
        isTakeoverActive,
      });
      if (!inspection.suspendable) {
        skippedDirtyCount += 1;
        continue;
      }

      if (!force && isTakeoverActive()) break;
      if (!isLiveActiveEntry(entry) || entry.id === activeTabId || entry.pinned) continue;
      if (entries.filter((e) => isLiveActiveEntry(e)).length <= 1) break;

      const page = entry.page;
      entry.url = safePageUrl(page, entry.url || 'about:blank');
      if (typeof page.title === 'function') {
        try {
          const title = await page.title();
          if (typeof title === 'string') entry.title = title;
        } catch { /* ignore */ }
      }
      const snapshot = await captureTabSnapshot(page);

      if (!force && isTakeoverActive()) break;
      if (!isLiveActiveEntry(entry) || entry.id === activeTabId || entry.pinned) continue;
      if (entries.filter((e) => isLiveActiveEntry(e)).length <= 1) break;

      suspendingPages.add(page);
      pageToEntryId.delete(page);
      const cleanup = pageListenerCleanups.get(page);
      if (cleanup) {
        try { cleanup(); } catch { /* ignore */ }
      }
      entry.state = 'suspended';
      entry.snapshot = snapshot;
      entry.suspendedAt = Date.now();
      entry.page = null;

      await page.close().catch(() => {});
      suspendedCount += 1;
    }

    const counts = countTabs();
    return {
      suspendedCount,
      skippedDirtyCount,
      activeCount: counts.active,
      suspendedCountTotal: counts.suspended,
      activeTabs: counts.active,
      suspendedTabs: counts.suspended,
    };
  }

  function enforceBudget(opts = {}) {
    const task = budgetQueue.then(() => runEnforceBudget(opts));
    budgetQueue = task.catch(() => {});
    return task;
  }

  async function restoreSuspendedEntry(entry, { bringToFront = false, enforce = true } = {}) {
    if (!ctx) throw new Error('No browser context attached');
    restoringCount += 1;
    let page = null;
    try {
      page = await spawnBlankOrUrlPage('about:blank', { background: true });
      entry.page = page;
      pageToEntryId.set(page, entry.id);
      bindPageEvents(page);
    } catch (err) {
      entry.page = null;
      throw err;
    } finally {
      restoringCount = Math.max(0, restoringCount - 1);
    }

    const targetUrl = entry.url || 'about:blank';
    const snapshot = entry.snapshot;
    await restorePageWithSnapshot(page, targetUrl, snapshot);

    entry.state = 'active';
    entry.suspendedAt = null;
    entry.snapshot = null;
    entry.url = safePageUrl(page, targetUrl);
    if (typeof page.title === 'function') {
      try {
        const title = await page.title();
        if (typeof title === 'string') entry.title = title;
      } catch { /* ignore */ }
    }
    setActiveEntry(entry);

    if (bringToFront && typeof page.bringToFront === 'function') {
      await page.bringToFront().catch(() => {});
    }

    let autoSuspended = null;
    if (enforce && !isTakeoverActive()) {
      const budgetRes = await enforceBudget({ protectEntryIds: [entry.id] });
      autoSuspended = budgetRes.suspendedCount > 0 ? budgetRes : null;
    }

    return {
      index: entries.indexOf(entry),
      id: entry.id,
      url: entry.url,
      title: entry.title || '',
      restored: true,
      autoSuspended,
    };
  }

  async function ensureActivePage() {
    const activeEntry = getEntryById(activeTabId);
    if (isLiveActiveEntry(activeEntry)) {
      activeEntry.lastActiveAt = Date.now();
      activeEntry._activeSeq = nextSeq();
      return activeEntry.page;
    }
    if (activeEntry && activeEntry.state === 'suspended') {
      await restoreSuspendedEntry(activeEntry, { bringToFront: false, enforce: true });
      return activeEntry.page;
    }

    const firstLive = entries.find((e) => isLiveActiveEntry(e));
    if (firstLive) {
      return setActiveEntry(firstLive);
    }

    const firstSuspended = entries.find((e) => e.state === 'suspended');
    if (firstSuspended) {
      await restoreSuspendedEntry(firstSuspended, { bringToFront: false, enforce: true });
      return firstSuspended.page;
    }

    const page = await spawnBlankOrUrlPage('about:blank', { background: true });
    const entry = registerLivePage(page, { activateIfUnset: true });
    return setActiveEntry(entry);
  }

  async function listTabs() {
    const snapshotEntries = [...entries];
    await Promise.all(
      snapshotEntries.map(async (entry) => {
        if (isLiveActiveEntry(entry)) {
          await refreshEntryMetadata(entry.page);
        }
      }),
    );

    return entries.map((entry, index) => ({
      index,
      id: entry.id,
      state: entry.state,
      active: entry.id === activeTabId,
      pinned: Boolean(entry.pinned),
      url: entry.url || 'about:blank',
      title: entry.title || '',
      suspendedAt: entry.suspendedAt ?? null,
      lastActiveAt: entry.lastActiveAt,
    }));
  }

  async function openNewTab({
    url = 'about:blank',
    background = true,
    activate = true,
    waitUntil = 'domcontentloaded',
  } = {}) {
    if (!ctx) throw new Error('No browser context attached');
    const targetUrl = typeof url === 'string' && url.trim() ? url.trim() : 'about:blank';
    const isBg = background !== false;
    const shouldActivate = activate !== false;

    const page = await spawnBlankOrUrlPage(targetUrl, { background: isBg, waitUntil });
    const entry = registerLivePage(page, { activateIfUnset: shouldActivate });
    if (!entry) {
      throw new Error('New tab closed immediately after creation.');
    }

    entry.url = safePageUrl(page, targetUrl);
    await refreshEntryMetadata(page);
    entry.lastActiveAt = Date.now();
    entry._activeSeq = nextSeq();

    if (shouldActivate) {
      setActiveEntry(entry);
    }

    let autoSuspended = null;
    if (!isTakeoverActive()) {
      const budgetRes = await enforceBudget({ protectEntryIds: [entry.id] });
      autoSuspended = budgetRes.suspendedCount > 0 ? budgetRes : null;
    }

    return {
      index: entries.indexOf(entry),
      id: entry.id,
      state: entry.state,
      url: entry.url || 'about:blank',
      title: entry.title || '',
      background: isBg,
      autoSuspended,
    };
  }

  async function switchTab(indexArg, { bringToFront = false } = {}) {
    const idx = resolveTabIndex(indexArg);
    const entry = entries[idx];

    if (entry.state === 'suspended') {
      return restoreSuspendedEntry(entry, { bringToFront, enforce: true });
    }

    if (!isLiveActiveEntry(entry)) {
      if (entry.snapshot) {
        return restoreSuspendedEntry(entry, { bringToFront, enforce: true });
      }
      throw new Error(`Tab ${idx} is not live`);
    }

    setActiveEntry(entry);
    await refreshEntryMetadata(entry.page);
    if (bringToFront && typeof entry.page.bringToFront === 'function') {
      await entry.page.bringToFront().catch(() => {});
    }

    return {
      index: entries.indexOf(entry),
      id: entry.id,
      url: entry.url || 'about:blank',
      title: entry.title || '',
      restored: false,
      autoSuspended: null,
    };
  }

  async function closeTab(indexArg) {
    if (entries.length === 0) {
      return { closed: false, remaining: 0, activeTabs: 0, suspendedTabs: 0 };
    }
    const idx = resolveTabIndex(indexArg);
    const target = entries[idx];
    const wasActive = target.id === activeTabId;

    if (target.state === 'suspended') {
      entries.splice(idx, 1);
    } else {
      const page = target.page;
      if (page) {
        closingPages.add(page);
        try {
          await page.close().catch(() => {});
        } finally {
          closingPages.delete(page);
        }
        pageToEntryId.delete(page);
      }
      const stillIdx = entries.indexOf(target);
      if (stillIdx >= 0) {
        entries.splice(stillIdx, 1);
      }
    }

    if (wasActive || !getEntryById(activeTabId)) {
      const replacement = pickReplacementActiveEntry(idx);
      if (replacement) {
        setActiveEntry(replacement);
      } else if (entries.length > 0) {
        const nextEntry = entries[Math.min(idx, entries.length - 1)];
        await restoreSuspendedEntry(nextEntry, { bringToFront: false, enforce: false });
      } else {
        activeTabId = null;
        notifyActiveChange(null);
      }
    }

    const counts = countTabs();
    return {
      closed: true,
      remaining: counts.total,
      activeTabs: counts.active,
      suspendedTabs: counts.suspended,
    };
  }

  function pinTab(indexArg, pinned = true) {
    const idx = resolveTabIndex(indexArg);
    const entry = entries[idx];
    entry.pinned = Boolean(pinned);
    entry.lastActiveAt = Date.now();
    entry._activeSeq = nextSeq();
    return {
      index: idx,
      id: entry.id,
      pinned: entry.pinned,
      state: entry.state,
      url: entry.url || 'about:blank',
      title: entry.title || '',
    };
  }

  function trim({ keep = 1, force = false } = {}) {
    const parsedKeep = Number(keep);
    const keepCount = Number.isFinite(parsedKeep) ? Math.max(1, Math.floor(parsedKeep)) : 1;
    return enforceBudget({ keepCount, force });
  }

  /**
   * List live tabs whose state cannot be checkpointed (playing media, unsaved input, pending
   * uploads, ...). Unlike per-tab suspension this also covers the active and pinned tabs, because
   * hibernating a profile closes every tab. An empty list means the profile is safe to hibernate.
   */
  async function inspectHibernation() {
    const blockers = [];
    for (const [index, entry] of entries.entries()) {
      if (!isLiveActiveEntry(entry)) continue;
      const res = await inspectPageSuspendability({ ...entry, pinned: false }, {
        activeTabId: null,
        isTakeoverActive,
      });
      if (res.suspendable) continue;
      if (res.reason === 'protected-url') {
        // Blank / internal pages hold no state; an in-progress sign-in flow must not be interrupted.
        if (AUTH_FLOW_URL_RE.test(safePageUrl(entry.page, entry.url || ''))) blockers.push({ index, reason: 'auth-flow' });
        continue;
      }
      blockers.push({ index, reason: res.reason });
    }
    return blockers;
  }

  async function saveSession(sessionPath) {
    const resolvedPath = resolveSessionPath(sessionPath);
    assertNotSymlinkFile(resolvedPath, 'session file');

    if (entries.length === 0) {
      try { fs.rmSync(resolvedPath, { force: true }); } catch { /* ignore */ }
      return { saved: false, count: 0 };
    }

    const rawActiveIdx = entries.findIndex((e) => e.id === activeTabId);
    const savedTabs = [];
    let hasMeaningful = false;

    for (const entry of entries) {
      let snapshot;
      if (isLiveActiveEntry(entry)) {
        await refreshEntryMetadata(entry.page);
        snapshot = await captureTabSnapshot(entry.page);
      } else {
        snapshot = sanitizeSnapshot(entry.snapshot);
      }

      if (isMeaningfulEntry(entry, snapshot)) {
        hasMeaningful = true;
      }

      savedTabs.push({
        id: entry.id,
        url: entry.url || 'about:blank',
        title: entry.title || '',
        pinned: Boolean(entry.pinned),
        createdAt: entry.createdAt,
        lastActiveAt: entry.lastActiveAt,
        suspendedAt: entry.suspendedAt ?? Date.now(),
        snapshot,
      });
    }

    if (!hasMeaningful || savedTabs.length === 0) {
      try { fs.rmSync(resolvedPath, { force: true }); } catch { /* ignore */ }
      return { saved: false, count: 0 };
    }

    const activeIndex = rawActiveIdx >= 0
      ? Math.max(0, Math.min(rawActiveIdx, savedTabs.length - 1))
      : 0;

    writeJsonAtomic0600(resolvedPath, {
      version: 1,
      savedAt: Date.now(),
      activeIndex,
      tabs: savedTabs,
    });

    return {
      saved: true,
      count: savedTabs.length,
      activeIndex,
      path: resolvedPath,
    };
  }

  async function restoreSession(sessionPath) {
    const resolvedPath = resolveSessionPath(sessionPath);
    const stat = assertNotSymlinkFile(resolvedPath, 'session file');
    if (!stat) {
      return { restored: false, count: 0 };
    }

    let rawText;
    try {
      rawText = fs.readFileSync(resolvedPath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return { restored: false, count: 0 };
      throw err;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
      if (!isPlainObject(parsed) || !Array.isArray(parsed.tabs)) {
        throw new Error('Invalid session schema');
      }
    } catch {
      backupCorruptSessionFile(resolvedPath);
      return { restored: false, count: 0 };
    }

    const validTabs = parsed.tabs.filter((t) => isPlainObject(t));
    if (validTabs.length === 0) {
      assertNotSymlinkFile(resolvedPath, 'session file');
      try { fs.rmSync(resolvedPath, { force: true }); } catch { /* ignore */ }
      return { restored: false, count: 0 };
    }

    if (!ctx) {
      throw new Error('No browser context attached');
    }

    const rawActiveIdx = Number.isInteger(parsed.activeIndex) ? parsed.activeIndex : 0;
    const activeIndex = Math.max(0, Math.min(rawActiveIdx, validTabs.length - 1));

    const livePages = typeof ctx.pages === 'function'
      ? ctx.pages().filter((p) => p && !(typeof p.isClosed === 'function' && p.isClosed()))
      : [];

    let targetPage = livePages[0] || null;
    if (!targetPage) {
      restoringCount += 1;
      try {
        targetPage = await spawnBlankOrUrlPage('about:blank', { background: true });
      } finally {
        restoringCount = Math.max(0, restoringCount - 1);
      }
    }

    const now = Date.now();
    const restoredEntries = validTabs.map((item, index) => {
      const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : crypto.randomUUID();
      const seq = nextSeq();
      const url = typeof item.url === 'string' && item.url.trim() ? item.url.trim() : 'about:blank';
      const title = typeof item.title === 'string' ? item.title : '';
      const createdAt = Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : now;
      const lastActiveAt = Number.isFinite(Number(item.lastActiveAt)) ? Number(item.lastActiveAt) : now;
      const snapshot = sanitizeSnapshot(item.snapshot);

      if (index === activeIndex) {
        return {
          id,
          state: 'active',
          page: targetPage,
          url,
          title,
          pinned: Boolean(item.pinned),
          createdAt,
          lastActiveAt: now,
          _createdSeq: seq,
          _activeSeq: seq,
          suspendedAt: null,
          snapshot: null,
          _pendingRestoreSnapshot: snapshot,
        };
      }

      return {
        id,
        state: 'suspended',
        page: null,
        url,
        title,
        pinned: Boolean(item.pinned),
        createdAt,
        lastActiveAt,
        _createdSeq: seq,
        _activeSeq: seq,
        suspendedAt: Number.isFinite(Number(item.suspendedAt)) ? Number(item.suspendedAt) : now,
        snapshot,
      };
    });

    for (const prev of entries) {
      if (prev.page && prev.page !== targetPage) {
        pageToEntryId.delete(prev.page);
      }
    }
    entries.splice(0, entries.length, ...restoredEntries);

    const activeEntry = restoredEntries[activeIndex];
    const activeSnapshot = activeEntry._pendingRestoreSnapshot;
    delete activeEntry._pendingRestoreSnapshot;

    pageToEntryId.set(targetPage, activeEntry.id);
    bindPageEvents(targetPage);

    await restorePageWithSnapshot(targetPage, activeEntry.url, activeSnapshot);
    activeEntry.url = safePageUrl(targetPage, activeEntry.url);
    await refreshEntryMetadata(targetPage);
    setActiveEntry(activeEntry);

    assertNotSymlinkFile(resolvedPath, 'session file');
    try { fs.rmSync(resolvedPath, { force: true }); } catch { /* ignore */ }

    const counts = countTabs();
    return {
      restored: true,
      total: counts.total,
      activeTabs: counts.active,
      suspendedTabs: counts.suspended,
      activeIndex,
    };
  }

  return {
    attachContext,
    detachContext,
    setShuttingDown(value) {
      shuttingDownSession = Boolean(value);
    },
    isShuttingDown() {
      return shuttingDownSession;
    },
    getMaxActiveTabs() {
      return activeCap;
    },
    setMaxActiveTabs(n) {
      activeCap = validateMaxActiveTabs(n);
      return activeCap;
    },
    getActiveTabId() {
      return activeTabId;
    },
    getActivePage() {
      const entry = getEntryById(activeTabId);
      return isLiveActiveEntry(entry) ? entry.page : null;
    },
    setActivePage(page) {
      if (!page || (typeof page.isClosed === 'function' && page.isClosed())) {
        const hadActive = activeTabId !== null;
        activeTabId = null;
        if (hadActive) notifyActiveChange(null);
        return null;
      }
      let entry = getEntryByPage(page);
      if (!entry) {
        entry = registerLivePage(page, { activateIfUnset: false });
      }
      return setActiveEntry(entry);
    },
    ensureActivePage,
    listTabs,
    getCounts: countTabs,
    openNewTab,
    switchTab,
    closeTab,
    pinTab,
    trim,
    enforceBudget,
    inspectPageSuspendability(entry, opts = {}) {
      return inspectPageSuspendability(entry, {
        activeTabId,
        isTakeoverActive,
        ...opts,
      });
    },
    captureTabSnapshot,
    inspectHibernation,
    saveSession,
    restoreSession,
  };
}
