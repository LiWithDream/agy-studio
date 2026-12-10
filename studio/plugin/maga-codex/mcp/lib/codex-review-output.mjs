/**
 * AGY Studio Codex Review Output Helpers — Failure Classification, Redacted Sidecar Reports & Pruning.
 * Pure Node built-ins + sibling ./codex-policy.mjs only (I5 standalone plugin invariant).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalizeMaybeMissingPath, isPathWithin, redactMaskedOutput, resolvePolicyPaths } from './codex-policy.mjs';

export const MAX_INLINE_REVIEW_CHARS = 3500;
export const REVIEW_REPORTS_SUBDIR = 'review-reports';
export const REVIEW_REPORT_MAX_FILES = 64;
export const REVIEW_REPORT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const FIELD_TRUNC_LIMIT = 200;
const TRUNC_SUFFIX = '... [truncated]';
const QUOTA_EXHAUSTED_RE = /rate[_\s-]?limit|usage[_\s-]?limit|quota[_\s-]?(?:exceeded|exhausted)|too many requests|\b429\b|try again (?:at|in|after)/i;
const RETRY_HINT_RE = /(?:\b(?:try again\s+(?:at|in|after)|resets?\s+(?:at|in|after)|retry[-_\s]?after)\b[:\s]*[^\n\r;]{1,120})/i;

/**
 * Classify a non-zero Codex exit purely from redacted stderr and collected JSONL error messages.
 * Performs zero network calls.
 */
export function classifyCodexExecFailure(stderr = '', jsonlErrors = []) {
  const redactedStderr = redactMaskedOutput(String(stderr || ''));
  const errList = (Array.isArray(jsonlErrors) ? jsonlErrors : [jsonlErrors])
    .map((e) => redactMaskedOutput(String(e || '')))
    .filter(Boolean);
  const combined = [redactedStderr, ...errList].filter(Boolean).join('\n');
  if (!QUOTA_EXHAUSTED_RE.test(combined)) {
    return { error: 'codex_exec_failed' };
  }
  let retryHint = null;
  for (const chunk of [redactedStderr, ...errList]) {
    if (!chunk) continue;
    const m = RETRY_HINT_RE.exec(chunk);
    if (m?.[0]) {
      retryHint = m[0].replace(/[\s.,;]+$/, '').trim().slice(0, 160) || null;
      if (retryHint) break;
    }
  }
  return { error: 'codex_quota_exhausted', retry_hint: retryHint };
}

/** Build structured extra fields for a non-zero Codex CLI exit (redacted, zero network probes). */
export function buildCodexExitFailure(stderrBuf = '', jsonlErrors = [], exitInfo = {}) {
  const cls = classifyCodexExecFailure(stderrBuf, jsonlErrors);
  const stderrExcerpt = redactMaskedOutput(stderrBuf).slice(0, 500);
  const errExcerpt = !stderrExcerpt && Array.isArray(jsonlErrors) && jsonlErrors.length > 0
    ? jsonlErrors.join(' | ').slice(0, 500)
    : undefined;
  return {
    error: cls.error,
    extra: {
      exit_code: exitInfo.code ?? null,
      signal: exitInfo.signal ?? null,
      stderr_excerpt: stderrExcerpt,
      ...(cls.retry_hint ? { retry_hint: cls.retry_hint } : {}),
      ...(errExcerpt ? { error_excerpt: errExcerpt } : {}),
    },
  };
}

/** Check whether a focus file path (or any segment inside cwd) is a symlink. */
export function isFocusFileSymlink(rawResolved, canonicalCwd, fsMod = fs, pathMod = path, platform = process.platform) {
  if (typeof fsMod?.lstatSync !== 'function') return false;
  const lstatIsLink = (p) => {
    try {
      return Boolean(fsMod.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink());
    } catch {
      return false;
    }
  };
  if (isPathWithin(rawResolved, canonicalCwd, platform)) {
    const rel = pathMod.relative(canonicalCwd, rawResolved);
    if (rel) {
      let cur = canonicalCwd;
      for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
        cur = pathMod.join(cur, seg);
        if (lstatIsLink(cur)) return true;
      }
    }
  }
  return lstatIsLink(rawResolved);
}

/** Validate and normalize focus file paths strictly within `cwd` (fail-closed, symlink-aware). */
export function validateFocusFiles(files, cwd, opts = {}) {
  if (files === undefined || files === null) return { ok: true, files: [] };
  if (!Array.isArray(files)) return { ok: false, error: 'file_outside_cwd', path: String(files) };
  const fsMod = opts.fsMod || fs;
  const platform = opts.platform || process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const canonicalCwd = canonicalizeMaybeMissingPath(pathMod.resolve(cwd), fsMod, pathMod);
  if (!canonicalCwd) return { ok: false, error: 'file_outside_cwd', path: String(cwd) };
  const normalized = [];

  for (const rawEntry of files.slice(0, 64)) {
    if (typeof rawEntry !== 'string') return { ok: false, error: 'file_outside_cwd', path: String(rawEntry) };
    const trimmed = rawEntry.trim();
    if (!trimmed) continue;
    const rawResolved = pathMod.resolve(canonicalCwd, trimmed);
    const canonicalFile = canonicalizeMaybeMissingPath(rawResolved, fsMod, pathMod);
    if (!canonicalFile || !isPathWithin(canonicalFile, canonicalCwd, platform)) {
      if (isFocusFileSymlink(rawResolved, canonicalCwd, fsMod, pathMod, platform)) {
        return {
          ok: false,
          error: 'file_outside_cwd',
          path: rawEntry,
          is_symlink: true,
          hint: `Focus file '${trimmed}' is a symlink pointing outside cwd. Omit it from 'files' and retry.`,
        };
      }
      return { ok: false, error: 'file_outside_cwd', path: rawEntry };
    }
    const rel = pathMod.relative(canonicalCwd, canonicalFile);
    normalized.push(rel ? rel.split(pathMod.sep).join('/') : '.');
  }
  return { ok: true, files: normalized };
}

function removeFileQuiet(filePath, fsMod) {
  try {
    if (typeof fsMod.rmSync === 'function') fsMod.rmSync(filePath, { force: true });
    else if (typeof fsMod.unlinkSync === 'function') fsMod.unlinkSync(filePath);
  } catch {}
}

function writeReportAtomic0600(filePath, content, fsMod, pathMod, platform) {
  fsMod.mkdirSync(pathMod.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    fsMod.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (platform !== 'win32' && typeof fsMod.chmodSync === 'function') {
      try { fsMod.chmodSync(tmpPath, 0o600); } catch {}
    }
    if (typeof fsMod.renameSync === 'function') {
      fsMod.renameSync(tmpPath, filePath);
    } else {
      fsMod.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
      removeFileQuiet(tmpPath, fsMod);
    }
    return true;
  } catch {
    removeFileQuiet(tmpPath, fsMod);
    return false;
  }
}

function pruneReviewReportsDir(reportsDir, { maxFiles = REVIEW_REPORT_MAX_FILES, maxAgeMs = REVIEW_REPORT_MAX_AGE_MS, nowMs = Date.now(), keepPath = '', fsMod = fs, pathMod = path } = {}) {
  try {
    if (!reportsDir || typeof fsMod.existsSync !== 'function' || !fsMod.existsSync(reportsDir)) return;
    const rawEntries = fsMod.readdirSync(reportsDir, { withFileTypes: true });
    const alive = [];
    for (const ent of rawEntries) {
      const name = typeof ent === 'string' ? ent : ent?.name;
      if (!name || !name.endsWith('.json') || name.includes('.tmp-')) continue;
      if (typeof ent === 'object' && typeof ent.isFile === 'function' && !ent.isFile()) continue;
      const full = pathMod.join(reportsDir, name);
      try {
        const st = fsMod.statSync(full);
        const mtime = Number.isFinite(st?.mtimeMs) ? st.mtimeMs : nowMs;
        if (full !== keepPath && nowMs - mtime > maxAgeMs) {
          removeFileQuiet(full, fsMod);
        } else {
          alive.push({ full, mtimeMs: mtime });
        }
      } catch {}
    }
    if (alive.length > maxFiles) {
      alive.sort((a, b) => {
        if (a.full === keepPath && b.full !== keepPath) return 1;
        if (b.full === keepPath && a.full !== keepPath) return -1;
        return a.mtimeMs - b.mtimeMs;
      });
      for (const item of alive.slice(0, alive.length - maxFiles)) {
        if (item.full !== keepPath) removeFileQuiet(item.full, fsMod);
      }
    }
  } catch {}
}

function trimFieldText(value, limit = FIELD_TRUNC_LIMIT) {
  if (typeof value !== 'string') return value;
  const clean = redactMaskedOutput(value);
  if (clean.length <= limit) return clean;
  const cut = Math.max(0, limit - TRUNC_SUFFIX.length);
  return `${clean.slice(0, cut).trimEnd()}${TRUNC_SUFFIX}`;
}

function resolveReviewReportsDir(opts = {}) {
  const policyPaths = resolvePolicyPaths(opts);
  const pathMod = policyPaths.pathMod || path;
  const platform = policyPaths.platform || opts.platform || process.platform;
  const env = opts.env || process.env;
  const pluginDataDir = opts.pluginDataDir || policyPaths.pluginDataDir || env.PLUGIN_DATA || pathMod.join(policyPaths.stateDir, 'plugins', 'maga-codex');
  return { reportsDir: pathMod.join(pluginDataDir, REVIEW_REPORTS_SUBDIR), pathMod, platform };
}

/**
 * When a successful review/analysis payload exceeds `maxInlineChars` (default 3500),
 * persist the redacted full JSON report to `<pluginDataDir>/review-reports/<jobId>.json`
 * (0o600 on POSIX, pruned to 64 files / 24h) and return a shape-preserving trimmed copy.
 */
export function compactReviewResult(result, opts = {}) {
  if (!result || typeof result !== 'object' || result.ok === false) return result;
  const maxInlineChars = Number.isFinite(opts.maxInlineChars) && opts.maxInlineChars > 0
    ? Math.floor(opts.maxInlineChars)
    : MAX_INLINE_REVIEW_CHARS;
  if (JSON.stringify(result).length <= maxInlineChars) return result;

  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const nowMs = typeof opts.now === 'function' ? Number(opts.now()) : (Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now());
  const { reportsDir, pathMod, platform } = resolveReviewReportsDir(opts);
  const rawJobId = String(result.job_id || opts.jobId || `cdx-${crypto.randomBytes(4).toString('hex')}`).trim();
  const safeJobId = rawJobId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '') || `cdx-${crypto.randomBytes(4).toString('hex')}`;
  const fullReportPath = pathMod.join(reportsDir, `${safeJobId}.json`);

  const redactedFullJson = redactMaskedOutput(JSON.stringify(result, null, 2));
  const wroteReport = writeReportAtomic0600(fullReportPath, `${redactedFullJson}\n`, fsMod, pathMod, platform);
  if (wroteReport) {
    pruneReviewReportsDir(reportsDir, {
      maxFiles: Number.isFinite(opts.maxReportFiles) ? opts.maxReportFiles : REVIEW_REPORT_MAX_FILES,
      maxAgeMs: Number.isFinite(opts.maxReportAgeMs) ? opts.maxReportAgeMs : REVIEW_REPORT_MAX_AGE_MS,
      nowMs,
      keepPath: fullReportPath,
      fsMod,
      pathMod,
    });
  }

  const trimmed = { ...result };
  if (Array.isArray(result.findings)) {
    trimmed.findings = result.findings.map((f) => (
      f && typeof f === 'object'
        ? {
            ...f,
            failure_scenario: trimFieldText(f.failure_scenario, FIELD_TRUNC_LIMIT),
            minimal_fix: trimFieldText(f.minimal_fix, FIELD_TRUNC_LIMIT),
          }
        : f
    ));
  }
  if (Array.isArray(result.verified_evidence)) {
    trimmed.verified_evidence = result.verified_evidence.map((e) => (
      e && typeof e === 'object'
        ? { ...e, finding: trimFieldText(e.finding, FIELD_TRUNC_LIMIT) }
        : e
    ));
  }
  if (Array.isArray(result.recommendations)) {
    trimmed.recommendations = result.recommendations.map((r) => trimFieldText(r, FIELD_TRUNC_LIMIT));
  }
  if (Array.isArray(result.open_risks) && JSON.stringify(trimmed).length > maxInlineChars) {
    trimmed.open_risks = result.open_risks.map((r) => trimFieldText(r, FIELD_TRUNC_LIMIT));
  }
  if (typeof trimmed.summary === 'string' && trimmed.summary.length > 1000 && JSON.stringify(trimmed).length > maxInlineChars) {
    trimmed.summary = trimFieldText(trimmed.summary, Math.max(400, maxInlineChars - 1200));
  }

  trimmed.truncated = true;
  if (wroteReport) trimmed.report_path = fullReportPath;
  return trimmed;
}
