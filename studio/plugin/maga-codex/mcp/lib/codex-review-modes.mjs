/**
 * AGY Studio Codex Review Modes — Prompt Builders, Schema Selection, Payload Validators & Observed Command Merging.
 * Pure Node built-ins + sibling ./codex-policy.mjs only (I5 standalone plugin invariant).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactMaskedOutput } from './codex-policy.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_REVIEW_MODE = 'code_review';
export const VALID_REVIEW_MODES = new Set(['code_review', 'analysis']);
export const DEFAULT_REVIEW_SCHEMA_PATH = path.join(__dirname, 'review-schema.json');
export const DEFAULT_ANALYSIS_SCHEMA_PATH = path.join(__dirname, 'analysis-schema.json');

const VALID_REVIEW_VERDICTS = new Set(['APPROVE', 'REVISE', 'HOLD']);
const VALID_SEVERITIES = new Set(['P0', 'P1', 'P2']);
const REVIEW_ROOT_KEYS = new Set(['verdict', 'summary', 'findings', 'commands_run']);
const FINDING_KEYS = new Set(['severity', 'line_range', 'title', 'failure_scenario', 'minimal_fix']);

const VALID_ANALYSIS_VERDICTS = new Set(['ALIGN', 'CHALLENGE', 'REVISE']);
const ANALYSIS_ROOT_KEYS = new Set(['verdict', 'summary', 'verified_evidence', 'recommendations', 'open_risks', 'commands_run']);
const EVIDENCE_KEYS = new Set(['claim', 'source', 'finding']);

const isPlainObject = (val) => Boolean(val) && typeof val === 'object' && !Array.isArray(val);

/** Normalize and validate `mode` (`code_review` | `analysis`, default `code_review`). */
export function normalizeReviewMode(rawMode) {
  if (rawMode === undefined || rawMode === null || rawMode === '') {
    return { ok: true, mode: DEFAULT_REVIEW_MODE };
  }
  if (typeof rawMode !== 'string') {
    return { ok: false, error: 'invalid_review_mode', mode: String(rawMode) };
  }
  const normalized = rawMode.trim().toLowerCase();
  if (!VALID_REVIEW_MODES.has(normalized)) {
    return { ok: false, error: 'invalid_review_mode', mode: rawMode };
  }
  return { ok: true, mode: normalized };
}

/** Resolve the active JSON Schema file path for the given review mode. */
export function resolveReviewSchemaPath(mode = DEFAULT_REVIEW_MODE, opts = {}) {
  if (opts.schemaPath) return opts.schemaPath;
  return mode === 'analysis' ? DEFAULT_ANALYSIS_SCHEMA_PATH : DEFAULT_REVIEW_SCHEMA_PATH;
}

/** Build the read-only prompt header for `code_review` or `analysis` (fresh or resumed). */
export function buildCodexReviewPrompt(userPrompt, files = [], { mode = DEFAULT_REVIEW_MODE, isResume = false, sessionId = null } = {}) {
  const cleanPrompt = String(userPrompt || '').trim();
  const focusFiles = Array.isArray(files) ? files.map((f) => String(f || '').trim()).filter(Boolean).slice(0, 64) : [];

  if (mode === 'analysis') {
    const header = [
      isResume
        ? `You are resuming read-only analysis session '${sessionId}' for materiality-first architecture, design, or experiment analysis.`
        : 'You are performing a materiality-first, read-only architecture, design, or experiment analysis.',
      'Constraints (MANDATORY):',
      '- Open `summary` with a 1–2 sentence plain-language bottom line answering the core question directly.',
      '- Prioritize high-leverage `verified_evidence` grounded in concrete source files, configs, logs, or read-only command outputs (`file:line` or exact command reference in `verified_evidence[].source`) over exhaustive caveats.',
      '- Cap `open_risks` to at most 3 material unknowns; distinguish directly verified evidence from genuine open risks.',
      '- Provide concise, actionable recommendations in `recommendations`; do NOT demand production-grade defensive hardening on exploratory, prototype, or one-off experiment scripts.',
      '- Never modify files or mutate repository state (`--sandbox read-only`).',
      '- When discussing live Windows desktop behavior that was not executed live, include `win32: unverified-live`.',
      '- Record every read-only verification command you ran in `commands_run` (or `[]` if none).',
    ];
    if (focusFiles.length > 0) header.push('', 'Focus Files:', ...focusFiles.map((f) => `- ${f}`));
    header.push('', 'Analysis Request:', cleanPrompt);
    return header.join('\n');
  }

  const header = [
    isResume
      ? `You are resuming read-only pragmatic backend code review session '${sessionId}'.`
      : 'You are performing a high-signal, read-only pragmatic backend code review.',
    'Constraints (MANDATORY):',
    '- Open `summary` with a 1–2 sentence plain-language bottom line explaining what actually breaks in practice and whether it warrants fixing.',
    '- Report ONLY real, reproducible bugs and concrete correctness, concurrency, or security defects with realistic trigger paths.',
    '- Cite exact `file:line` or `file:start-end` in each finding `line_range`.',
    '- Emit at most 5 findings ordered by severity (P0 > P1 > P2); never pad up to the limit — 0–2 real bugs is better than filler.',
    '- Zero speculative defensive guards, theoretical edge cases on prototype/helper scripts, or style nits.',
    '- Keep each `failure_scenario` and `minimal_fix` concise and actionable.',
    '- When discussing live Windows desktop behavior that was not executed live, include `win32: unverified-live`.',
    '- Record every read-only verification command you ran in `commands_run` (or `[]` if none).',
  ];
  if (focusFiles.length > 0) header.push('', 'Focus Files:', ...focusFiles.map((f) => `- ${f}`));
  header.push('', 'Review Request:', cleanPrompt);
  return header.join('\n');
}

/** Strict server-side JSON Schema validator matching review-schema.json. */
export function validateReviewPayload(obj) {
  const errors = [];
  if (!isPlainObject(obj)) return { valid: false, errors: ['Root payload must be a JSON object'] };
  for (const key of Object.keys(obj)) if (!REVIEW_ROOT_KEYS.has(key)) errors.push(`Unexpected root property: ${key}`);
  for (const reqKey of REVIEW_ROOT_KEYS) if (!(reqKey in obj)) errors.push(`Missing required root property: ${reqKey}`);
  if (!VALID_REVIEW_VERDICTS.has(obj.verdict)) errors.push(`Invalid verdict '${String(obj.verdict)}'`);
  if (typeof obj.summary !== 'string' || !obj.summary.trim()) errors.push('summary must be a non-empty string');

  if (!Array.isArray(obj.findings)) {
    errors.push('findings must be an array');
  } else {
    obj.findings.forEach((item, idx) => {
      if (!isPlainObject(item)) return errors.push(`findings[${idx}] must be an object`);
      for (const key of Object.keys(item)) if (!FINDING_KEYS.has(key)) errors.push(`findings[${idx}] has unexpected property: ${key}`);
      for (const reqKey of FINDING_KEYS) if (!(reqKey in item)) errors.push(`findings[${idx}] missing required property: ${reqKey}`);
      if (!VALID_SEVERITIES.has(item.severity)) errors.push(`findings[${idx}].severity must be P0 | P1 | P2`);
      for (const strKey of ['line_range', 'title', 'failure_scenario', 'minimal_fix']) {
        if (typeof item[strKey] !== 'string' || !item[strKey].trim()) errors.push(`findings[${idx}].${strKey} must be a non-empty string`);
      }
    });
  }
  if (!Array.isArray(obj.commands_run) || obj.commands_run.some((c) => typeof c !== 'string')) errors.push('commands_run must be an array of strings');
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    value: {
      verdict: obj.verdict,
      summary: obj.summary.trim(),
      findings: obj.findings.map((f) => ({
        severity: f.severity,
        line_range: f.line_range.trim(),
        title: f.title.trim(),
        failure_scenario: f.failure_scenario.trim(),
        minimal_fix: f.minimal_fix.trim(),
      })),
      commands_run: obj.commands_run.map((c) => c.trim()).filter(Boolean),
    },
  };
}

/** Strict server-side JSON Schema validator matching analysis-schema.json. */
export function validateAnalysisPayload(obj) {
  const errors = [];
  if (!isPlainObject(obj)) return { valid: false, errors: ['Root payload must be a JSON object'] };
  for (const key of Object.keys(obj)) if (!ANALYSIS_ROOT_KEYS.has(key)) errors.push(`Unexpected root property: ${key}`);
  for (const reqKey of ANALYSIS_ROOT_KEYS) if (!(reqKey in obj)) errors.push(`Missing required root property: ${reqKey}`);
  if (!VALID_ANALYSIS_VERDICTS.has(obj.verdict)) errors.push(`Invalid analysis verdict '${String(obj.verdict)}'`);
  if (typeof obj.summary !== 'string' || !obj.summary.trim()) errors.push('summary must be a non-empty string');

  if (!Array.isArray(obj.verified_evidence)) {
    errors.push('verified_evidence must be an array');
  } else {
    obj.verified_evidence.forEach((item, idx) => {
      if (!isPlainObject(item)) return errors.push(`verified_evidence[${idx}] must be an object`);
      for (const key of Object.keys(item)) if (!EVIDENCE_KEYS.has(key)) errors.push(`verified_evidence[${idx}] has unexpected property: ${key}`);
      for (const reqKey of EVIDENCE_KEYS) if (!(reqKey in item)) errors.push(`verified_evidence[${idx}] missing required property: ${reqKey}`);
      for (const strKey of ['claim', 'source', 'finding']) {
        if (typeof item[strKey] !== 'string' || !item[strKey].trim()) {
          errors.push(`verified_evidence[${idx}].${strKey} must be a non-empty string`);
        }
      }
    });
  }

  for (const listKey of ['recommendations', 'open_risks', 'commands_run']) {
    if (!Array.isArray(obj[listKey]) || obj[listKey].some((s) => typeof s !== 'string')) {
      errors.push(`${listKey} must be an array of strings`);
    }
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    value: {
      verdict: obj.verdict,
      summary: obj.summary.trim(),
      verified_evidence: obj.verified_evidence.map((e) => ({
        claim: e.claim.trim(),
        source: e.source.trim(),
        finding: e.finding.trim(),
      })),
      recommendations: obj.recommendations.map((s) => s.trim()).filter(Boolean),
      open_risks: obj.open_risks.map((s) => s.trim()).filter(Boolean),
      commands_run: obj.commands_run.map((s) => s.trim()).filter(Boolean),
    },
  };
}

/** Dispatch server-side schema validation by review mode. */
export function validateReviewModePayload(mode, obj) {
  return mode === 'analysis' ? validateAnalysisPayload(obj) : validateReviewPayload(obj);
}

function normalizeCommandList(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (typeof raw !== 'string') continue;
    const clean = redactMaskedOutput(raw).trim();
    if (!clean || seen.has(clean) || out.length >= 128) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

const POSIX_SHELL_WRAPPER_RE = /^(?:\/(?:usr\/)?bin\/(?:ba|z|da|k|a)?sh|(?:ba|z)?sh)\s+-[A-Za-z]*c\s+([\s\S]+)$/;
const WIN_CMD_WRAPPER_RE = /^(?:cmd(?:\.exe)?)\s+(?:\/[A-Za-z]\s+)*\/c\s+([\s\S]+)$/i;

function unwrapShellCommand(cmd) {
  const s = String(cmd || '').trim();
  const m = POSIX_SHELL_WRAPPER_RE.exec(s) || WIN_CMD_WRAPPER_RE.exec(s);
  if (!m) return null;
  let inner = m[1].trim();
  if ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))) {
    inner = inner.slice(1, -1).trim();
  }
  return inner || null;
}

/**
 * Reconcile authoritative CLI-observed commands against model self-reports with secret redaction.
 * When CLI observations exist, `commands_run` contains ONLY observed commands and any extra
 * model-reported entries are separated into `commands_reported_unobserved`. When no CLI
 * command events were observed, `commands_run` falls back to redacted model self-reports.
 */
export function reconcileObservedCommands(reportedCommands = [], observedCommands = []) {
  const observed = normalizeCommandList(observedCommands);
  const reported = normalizeCommandList(reportedCommands);
  if (observed.length === 0) {
    return { commands_run: reported, commands_reported_unobserved: [] };
  }
  const observedSet = new Set(observed);
  for (const cmd of observed) {
    const inner = unwrapShellCommand(cmd);
    if (inner) observedSet.add(inner);
  }
  const unobserved = reported.filter((cmd) => {
    if (observedSet.has(cmd)) return false;
    const inner = unwrapShellCommand(cmd);
    return !inner || !observedSet.has(inner);
  });
  return { commands_run: observed, commands_reported_unobserved: unobserved };
}
