// src/caller.mjs — Lightweight, fail-safe caller attribution for stealth-browser CLI invocations.
// Inspects explicit env overrides, agent runtime env markers, and bounded process ancestry
// so the menu bar / floating monitor can show which Agent CLI & workspace is driving a profile.

import { execFileSync } from 'node:child_process';
import path from 'node:path';

let cachedCallerMeta = null;

const KNOWN_CALLERS = [
  { id: 'claude', label: 'Claude Code', kind: 'agent', re: /(?:^|\/)claude(?:-code)?(?:\b|$)/i },
  { id: 'codex', label: 'Codex CLI', kind: 'agent', re: /(?:^|\/)codex(?:-cli)?(?:\b|$)/i },
  { id: 'antigravity', label: 'Antigravity', kind: 'agent', re: /(?:^|\/)(?:antigravity|agy)(?:\b|$)/i },
  { id: 'cursor', label: 'Cursor Agent', kind: 'agent', re: /(?:^|\/)cursor-agent(?:\b|$)/i },
  { id: 'opencode', label: 'OpenCode', kind: 'agent', re: /(?:^|\/)opencode(?:\b|$)/i },
  { id: 'gemini', label: 'Gemini CLI', kind: 'agent', re: /(?:^|\/)gemini(?:-cli)?(?:\b|$)/i },
  { id: 'aider', label: 'Aider', kind: 'agent', re: /(?:^|\/)aider(?:\b|$)/i },
];

const ENV_CALLER_HINTS = [
  { vars: ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'], id: 'claude', label: 'Claude Code', kind: 'agent' },
  { vars: ['CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_CI', 'CODEX_HOME'], id: 'codex', label: 'Codex CLI', kind: 'agent' },
  { vars: ['ANTIGRAVITY_AGENT', 'AGY_SESSION_ID', 'ANTIGRAVITY_CLI'], id: 'antigravity', label: 'Antigravity', kind: 'agent' },
  { vars: ['CURSOR_AGENT', 'CURSOR_TRACE_ID'], id: 'cursor', label: 'Cursor Agent', kind: 'agent' },
  { vars: ['OPENCODE', 'OPENCODE_PID'], id: 'opencode', label: 'OpenCode', kind: 'agent' },
  { vars: ['GEMINI_CLI'], id: 'gemini', label: 'Gemini CLI', kind: 'agent' },
  { vars: ['AIDER_MODEL'], id: 'aider', label: 'Aider', kind: 'agent' },
];

function safeCwd() {
  try {
    return process.cwd();
  } catch {
    return '/';
  }
}

function normalizeCallerId(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '-');
  return s.slice(0, 32) || 'unknown';
}

function labelForCallerId(id) {
  const found = KNOWN_CALLERS.find((k) => k.id === id);
  if (found) return found.label;
  if (id === 'shell') return 'Interactive Shell';
  if (id === 'script') return 'Script';
  if (id === 'app') return 'StealthBrowser App';
  return id === 'unknown' ? 'Unknown' : id;
}

function buildResult(caller, label, kind, confidence, cwd) {
  return {
    caller,
    label,
    kind,
    pid: process.pid,
    ppid: process.ppid,
    cwd,
    workspace: path.basename(cwd) || cwd,
    confidence,
  };
}

function inspectProcessAncestry() {
  const out = execFileSync('ps', ['-e', '-o', 'pid=,ppid=,comm=,args='], {
    encoding: 'utf8',
    timeout: 1000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

  const table = new Map();
  for (const line of out.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/);
    if (!m) continue;
    const pid = Number.parseInt(m[1], 10);
    const ppid = Number.parseInt(m[2], 10);
    table.set(pid, { ppid, comm: m[3], args: m[4] || '' });
  }

  let cur = process.ppid;
  const visited = new Set([process.pid]);
  let fallbackShell = null;
  let fallbackScript = null;

  for (let hop = 0; hop < 12 && cur > 1 && !visited.has(cur); hop++) {
    visited.add(cur);
    const entry = table.get(cur);
    if (!entry) break;

    const haystack = `${entry.comm} ${entry.args}`;
    for (const k of KNOWN_CALLERS) {
      if (k.re.test(haystack)) {
        return { caller: k.id, label: k.label, kind: k.kind, confidence: 'observed' };
      }
    }

    const base = path.basename(entry.comm).toLowerCase();
    if (!fallbackScript && /^(python\d*|node|bun|deno|ruby|perl)$/.test(base)) {
      fallbackScript = { caller: 'script', label: `${base} script`, kind: 'script', confidence: 'observed' };
    } else if (!fallbackShell && /^-?(zsh|bash|fish|sh|nu)$/.test(base)) {
      const term = process.env.TERM_PROGRAM?.trim();
      fallbackShell = {
        caller: 'shell',
        label: term ? `Shell (${term})` : `Shell (${base.replace(/^-/, '')})`,
        kind: 'shell',
        confidence: 'observed',
      };
    }

    cur = entry.ppid;
  }

  return fallbackScript || fallbackShell || null;
}

/**
 * Resolve caller metadata once per CLI invocation. Never throws.
 */
export function resolveCallerMeta() {
  if (cachedCallerMeta) return { ...cachedCallerMeta };

  const cwd = safeCwd();

  try {
    const explicit = process.env.SB_CALLER?.trim() || process.env.SB_AGENT?.trim();
    if (explicit) {
      const id = normalizeCallerId(explicit);
      cachedCallerMeta = buildResult(id, labelForCallerId(id), id === 'app' ? 'app' : 'agent', 'explicit', cwd);
      return { ...cachedCallerMeta };
    }

    for (const hint of ENV_CALLER_HINTS) {
      if (hint.vars.some((v) => Boolean(process.env[v]))) {
        cachedCallerMeta = buildResult(hint.id, hint.label, hint.kind, 'env', cwd);
        return { ...cachedCallerMeta };
      }
    }

    const observed = inspectProcessAncestry();
    if (observed) {
      cachedCallerMeta = buildResult(observed.caller, observed.label, observed.kind, observed.confidence, cwd);
      return { ...cachedCallerMeta };
    }
  } catch {
    // Fail-safe fallback below.
  }

  const term = process.env.TERM_PROGRAM?.trim();
  if (process.stdin.isTTY || term) {
    cachedCallerMeta = buildResult(
      'shell',
      term ? `Shell (${term})` : 'Interactive Shell',
      'shell',
      'tty',
      cwd,
    );
  } else {
    cachedCallerMeta = buildResult('unknown', 'Unknown', 'unknown', 'none', cwd);
  }
  return { ...cachedCallerMeta };
}
