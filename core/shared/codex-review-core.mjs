/**
 * AGY Studio — Shared Read-Only Codex Review Core (L1: node:* + core/shared/* only).
 * Provides strict output schema, secret-redacted compact git diff collection,
 * prompt building, schema-validated result parsing, and LRU atomic persistence.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactMaskedOutput } from './codex-core.mjs';
import { readJsonSafe, writeAtomicUtf8 } from './fs-atomic.mjs';
import { sanitizeInline } from './sanitize.mjs';

export const MAX_REVIEW_DIFF_BYTES = 25 * 1024;
export const DAEMON_REVIEW_RESULTS_FILE = 'daemon-review-results.json';
export const MAX_DAEMON_REVIEW_ENTRIES = 64;

const SAFE_BASE_REF_RE = /^[A-Za-z0-9._/^~:-]{1,128}$/;
const VALID_VERDICTS = new Set(['APPROVE', 'REVISE', 'HOLD']);
const VALID_SEVERITIES = new Set(['P0', 'P1', 'P2']);
const SEVERITY_ORDER = { P0: 0, P1: 1, P2: 2 };

const EXTRA_SECRET_PATTERNS = [
  [/\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[REDACTED]'],
  [/\b(AIza[0-9A-Za-z_-]{24,})\b/g, '[REDACTED]'],
  [/\b(AKIA[0-9A-Z]{16})\b/g, '[REDACTED]'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]'],
  [/(\b(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|PASSWORD|PASSWD|TOKEN|SECRET)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s;&|,]+)/gi, '$1[REDACTED]'],
  [/(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, '$1[REDACTED]$3'],
];

export const REVIEW_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'findings', 'commands_run'],
  properties: {
    verdict: { type: 'string', enum: ['APPROVE', 'REVISE', 'HOLD'] },
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'line_range', 'title', 'failure_scenario', 'minimal_fix'],
        properties: {
          severity: { type: 'string', enum: ['P0', 'P1', 'P2'] },
          line_range: { type: 'string' },
          title: { type: 'string' },
          failure_scenario: { type: 'string' },
          minimal_fix: { type: 'string' },
        },
      },
    },
    commands_run: {
      type: 'array',
      items: { type: 'string' },
    },
  },
});

export function redactReviewText(raw) {
  let out = redactMaskedOutput(String(raw || ''));
  for (const [re, rep] of EXTRA_SECRET_PATTERNS) {
    out = out.replace(re, rep);
  }
  return out;
}

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false, bytes: buf.length };
  const suffix = '\n... [diff truncated to 25KB]';
  const keep = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  const sliced = buf.subarray(0, keep).toString('utf8').replace(/\uFFFD$/, '');
  const finalText = sliced + suffix;
  return { text: finalText, truncated: true, bytes: Buffer.byteLength(finalText, 'utf8') };
}

export function resolveReviewBaseRef(cwd, requestedBaseRef = '', opts = {}) {
  const dir = typeof cwd === 'string' ? cwd.trim() : '';
  const rawBase = typeof requestedBaseRef === 'string' ? requestedBaseRef.trim() : '';
  if (rawBase && rawBase !== 'HEAD' && !rawBase.startsWith('-') && SAFE_BASE_REF_RE.test(rawBase)) {
    return rawBase;
  }
  const runSync = opts.execFileSyncFn || execFileSync;
  const runGit = (args) => {
    try {
      return String(
        runSync('git', args, {
          cwd: dir, encoding: 'utf8', timeout: 3000, maxBuffer: 64 * 1024, windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }) || ''
      ).trim();
    } catch { return ''; }
  };
  const branch = typeof opts.branch === 'string' && opts.branch.trim()
    ? opts.branch.trim()
    : runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const candidates = [];
  if (typeof opts.baseBranch === 'string' && opts.baseBranch.trim() && SAFE_BASE_REF_RE.test(opts.baseBranch.trim())) {
    candidates.push(opts.baseBranch.trim());
  }
  for (const ref of ['origin/dev', 'dev', 'origin/main', 'main', 'origin/master', 'master']) {
    if (!candidates.includes(ref)) candidates.push(ref);
  }
  for (const cand of candidates) {
    if (branch && (cand === branch || cand === `origin/${branch}`)) continue;
    const mb = runGit(['merge-base', 'HEAD', cand]);
    if (mb && /^[0-9a-f]{7,40}$/i.test(mb)) return mb;
  }
  return 'HEAD';
}

export function collectCompactDiff(cwd, baseRef = 'HEAD', opts = {}) {
  const dir = typeof cwd === 'string' ? cwd.trim() : '';
  if (!dir) return { ok: false, error: 'invalid_cwd', diffText: '', diffHash: '', truncated: false, bytes: 0, baseRef: 'HEAD' };
  const rawBase = typeof baseRef === 'string' ? baseRef.trim() : '';
  const safeBase = rawBase && !rawBase.startsWith('-') && SAFE_BASE_REF_RE.test(rawBase) ? rawBase : 'HEAD';
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 256 ? Math.floor(opts.maxBytes) : MAX_REVIEW_DIFF_BYTES;
  const runSync = opts.execFileSyncFn || execFileSync;

  try {
    let rawDiff = String(
      runSync('git', ['-c', 'core.quotePath=false', 'diff', '--no-color', '--unified=2', safeBase], {
        cwd: dir, encoding: 'utf8', timeout: 8000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }) || ''
    );
    let statusRaw = '';
    let untrackedIncomplete = false;
    const untracked = [];
    try {
      statusRaw = String(
        runSync('git', ['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
          cwd: dir, encoding: 'utf8', timeout: 4000, maxBuffer: 512 * 1024, windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }) || ''
      );
      const tokens = statusRaw.split('\0').filter(Boolean);
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (tok.startsWith('?? ')) {
          const rel = tok.slice(3).trim();
          if (rel) untracked.push(rel);
        } else if (/^[RC]/.test(tok) && i + 1 < tokens.length) {
          i += 1;
        }
      }
    } catch {
      untrackedIncomplete = true;
    }
    const statusText = statusRaw.replace(/\0/g, '\n').trim();
    if (!rawDiff.trim() && statusText) {
      rawDiff = `# git status --porcelain\n${statusText}\n`;
    }
    const hash = crypto.createHash('sha1').update(rawDiff).update('\0').update(statusRaw);
    if (untracked.length > 0) {
      const fsImpl = opts.fsImpl || fs;
      if (untracked.length > 64) untrackedIncomplete = true;
      for (const rel of untracked.slice(0, 64)) {
        const fullPath = path.join(dir, rel);
        try {
          const st = fsImpl.statSync(fullPath);
          if (!st.isFile()) { untrackedIncomplete = true; continue; }
          if (st.size > 256 * 1024) { untrackedIncomplete = true; hash.update(`\0${rel}:${st.size}:${st.mtimeMs}`); continue; }
          hash.update(`\0${rel}\0`).update(fsImpl.readFileSync(fullPath));
        } catch {
          untrackedIncomplete = true;
        }
      }
    }
    const diffHash = hash.digest('hex').slice(0, 16);
    const redacted = redactReviewText(rawDiff);
    const { text, truncated, bytes } = truncateUtf8(redacted, maxBytes);
    return { ok: true, diffText: text, diffHash, untrackedIncomplete, truncated, bytes, baseRef: safeBase };
  } catch (err) {
    return {
      ok: false,
      error: redactReviewText(String(err?.message || 'git_diff_failed')).slice(0, 200),
      diffText: '',
      diffHash: '',
      truncated: false,
      bytes: 0,
      baseRef: safeBase,
    };
  }
}

export function buildQuickReviewPrompt({ cwd = '', diffText = '', baseRef = 'HEAD', branch = '' } = {}) {
  const cleanDiff = String(diffText || '').trim() || '(no uncommitted diff against baseRef)';
  const header = [
    'Perform a strict, read-only adversarial code review on the workspace changes below.',
    'Do NOT edit files or run destructive commands. Focus on real bugs, regressions, security/privacy leaks, race conditions, and contract breaks.',
    'Return ONLY a JSON object matching the required schema: { verdict: "APPROVE"|"REVISE"|"HOLD", summary, findings: [{ severity: "P0"|"P1"|"P2", line_range, title, failure_scenario, minimal_fix }], commands_run }.',
    'Use APPROVE if no P0/P1 issues exist; REVISE if P0/P1 fixes are needed; HOLD if blocked by fundamental design/safety defects.',
    `Workspace: ${sanitizeInline(cwd, 300)} | Base: ${sanitizeInline(baseRef, 80)}${branch ? ` | Branch: ${sanitizeInline(branch, 80)}` : ''}`,
    '<diff>',
    cleanDiff,
    '</diff>',
  ];
  return header.join('\n');
}

function extractJsonCandidate(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch {}
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) {
    try { return JSON.parse(fence[1].trim()); } catch {}
  }
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(s.slice(first, last + 1)); } catch {}
  }
  return null;
}

export function parseReviewResult(rawText) {
  const obj = typeof rawText === 'object' && rawText !== null && !Array.isArray(rawText)
    ? rawText
    : extractJsonCandidate(rawText);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'invalid_review_json' };
  }
  const verdict = String(obj.verdict || '').trim().toUpperCase();
  if (!VALID_VERDICTS.has(verdict)) {
    return { ok: false, error: 'invalid_verdict' };
  }
  const summary = sanitizeInline(obj.summary || '', 600);
  const rawFindings = Array.isArray(obj.findings) ? obj.findings : [];
  const findings = [];
  for (const item of rawFindings.slice(0, 24)) {
    if (!item || typeof item !== 'object') continue;
    const rawSev = String(item.severity || 'P2').trim().toUpperCase();
    const severity = VALID_SEVERITIES.has(rawSev) ? rawSev : 'P2';
    const title = sanitizeInline(item.title || '', 180);
    if (!title) continue;
    findings.push({
      severity,
      line_range: sanitizeInline(item.line_range || '', 120),
      title,
      failure_scenario: sanitizeInline(item.failure_scenario || '', 320),
      minimal_fix: sanitizeInline(item.minimal_fix || '', 320),
    });
  }
  findings.sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9));
  const commands_run = Array.isArray(obj.commands_run)
    ? obj.commands_run
        .filter((c) => typeof c === 'string' && c.trim())
        .map((c) => sanitizeInline(redactReviewText(c), 200))
        .slice(0, 20)
    : [];

  return {
    ok: true,
    result: { verdict, summary, findings: findings.slice(0, 20), commands_run },
  };
}

export function verdictToReviewStatus(verdict) {
  const v = String(verdict || '').trim().toUpperCase();
  if (v === 'APPROVE') return 'approved';
  if (v === 'REVISE') return 'revised';
  if (v === 'HOLD') return 'hold';
  return 'none';
}

export function readDaemonReviewResults(stateDir, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  if (!stateDir) return { entries: {} };
  const filePath = path.join(stateDir, DAEMON_REVIEW_RESULTS_FILE);
  const data = readJsonSafe(filePath, null, fsImpl);
  if (!data || typeof data !== 'object' || Array.isArray(data) || !data.entries || typeof data.entries !== 'object') {
    return { entries: {} };
  }
  return { entries: data.entries };
}

export function saveDaemonReviewResult(stateDir, entry, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const cid = typeof entry?.cid === 'string' ? entry.cid.trim() : '';
  if (!stateDir || !cid) return { ok: false, error: 'invalid_entry' };
  const store = readDaemonReviewResults(stateDir, { fsImpl });
  const nowMs = Number.isFinite(entry.updatedAt) && entry.updatedAt > 0 ? Math.floor(entry.updatedAt) : Date.now();
  const verdict = VALID_VERDICTS.has(String(entry.verdict || '').toUpperCase())
    ? String(entry.verdict).toUpperCase()
    : '';
  const record = {
    cid,
    jobId: sanitizeInline(entry.jobId || '', 128),
    cwd: sanitizeInline(entry.cwd || '', 1024),
    baseRef: sanitizeInline(entry.baseRef || 'HEAD', 128),
    headSha: sanitizeInline(entry.headSha || '', 64),
    diffHash: sanitizeInline(entry.diffHash || '', 32),
    branch: sanitizeInline(entry.branch || '', 128),
    staleAfterEdit: Boolean(entry.staleAfterEdit),
    reviewer: sanitizeInline(entry.reviewer || 'codex', 128),
    verdict,
    status: entry.status || verdictToReviewStatus(verdict),
    summary: sanitizeInline(entry.summary || '', 600),
    findings: Array.isArray(entry.findings) ? entry.findings.slice(0, 20) : [],
    commands_run: Array.isArray(entry.commands_run) ? entry.commands_run.slice(0, 20) : [],
    reviewedAt: Number.isFinite(entry.reviewedAt) && entry.reviewedAt > 0 ? Math.floor(entry.reviewedAt) : nowMs,
    updatedAt: nowMs,
    running: Boolean(entry.running),
  };

  const entries = { ...store.entries, [cid]: record };
  const keys = Object.keys(entries);
  if (keys.length > MAX_DAEMON_REVIEW_ENTRIES) {
    keys.sort((a, b) => Number(entries[b]?.updatedAt || 0) - Number(entries[a]?.updatedAt || 0));
    const pruned = {};
    for (const k of keys.slice(0, MAX_DAEMON_REVIEW_ENTRIES)) pruned[k] = entries[k];
    store.entries = pruned;
  } else {
    store.entries = entries;
  }

  const filePath = path.join(stateDir, DAEMON_REVIEW_RESULTS_FILE);
  writeAtomicUtf8(filePath, `${JSON.stringify({ schema: 1, entries: store.entries }, null, 2)}\n`, {
    fsImpl, platform, mode: 0o600, dirMode: 0o700,
  });
  return { ok: true, entry: record };
}
