/**
 * AGY Studio — Generic Repository Acceptance Config Loader (L1 Shared Leaf)
 *
 * Reads optional repo-local `.agents/acceptance.json` fail-softly so core
 * verification & receipt services stay 100% domain-neutral while allowing any
 * repository to declare its own live probes, command patterns, and observation
 * artifact freshness policies.
 */
import fs from 'node:fs';
import path from 'node:path';

export const ACCEPTANCE_CONFIG_REL_PATH = '.agents/acceptance.json';

const MAX_PROBES = 16;
const MAX_PROBE_PATTERNS = 24;
const MAX_ARTIFACT_PATTERNS = 16;
const MAX_REGEX_PATTERN_LEN = 200;

// Reject classic catastrophic-backtracking nested quantifiers like `(a+)+` or `(a*)*`.
const NESTED_QUANTIFIER_RE = /\([^()]*[+*][^()]*\)(?:[+*]|\{\d+,\d*\})/;

function createEmptyAcceptanceConfig(error = null) {
  return {
    present: false,
    path: '',
    schema: 1,
    probes: [],
    probeCommandPatterns: [],
    observationArtifacts: {
      requireFreshSinceDeploy: false,
      patterns: [],
    },
    error,
  };
}

function sanitizeInlineString(raw, maxLen = 200) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function isSafeRegexString(pattern) {
  if (typeof pattern !== 'string') return false;
  if (!pattern || pattern.length > MAX_REGEX_PATTERN_LEN) return false;
  if (NESTED_QUANTIFIER_RE.test(pattern)) return false;
  try {
    // Validate compilation once under case-insensitive flag.
    // eslint-disable-next-line no-new
    new RegExp(pattern, 'i');
    return true;
  } catch {
    return false;
  }
}

function sanitizeProbes(rawProbes) {
  if (!Array.isArray(rawProbes)) return [];
  const out = [];
  for (const item of rawProbes) {
    if (out.length >= MAX_PROBES) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = sanitizeInlineString(item.id, 64);
    const kind = sanitizeInlineString(item.kind, 48);
    const command = sanitizeInlineString(item.command, 240);
    const when = sanitizeInlineString(item.when, 160);
    if (!id && !command) continue;
    out.push({ id, kind, command, when });
  }
  return out;
}

function sanitizeProbeCommandPatterns(rawPatterns) {
  if (!Array.isArray(rawPatterns)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawPatterns) {
    if (out.length >= MAX_PROBE_PATTERNS) break;
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!isSafeRegexString(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sanitizeObservationArtifacts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { requireFreshSinceDeploy: false, patterns: [] };
  }
  const patterns = [];
  const seen = new Set();
  if (Array.isArray(raw.patterns)) {
    for (const item of raw.patterns) {
      if (patterns.length >= MAX_ARTIFACT_PATTERNS) break;
      const cleaned = sanitizeInlineString(item, 160);
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      patterns.push(cleaned);
    }
  }
  return {
    requireFreshSinceDeploy: Boolean(raw.requireFreshSinceDeploy),
    patterns,
  };
}

/**
 * Fail-softly loads and validates `<repoRoot>/.agents/acceptance.json`.
 */
export function loadAcceptanceConfig(repoRoot, opts = {}) {
  const root = typeof repoRoot === 'string' ? repoRoot.trim() : '';
  if (!root) return createEmptyAcceptanceConfig(null);

  const fsMod = opts.fsModule || fs;
  const absPath = path.join(root, '.agents', 'acceptance.json');

  let rawText = '';
  try {
    if (typeof fsMod.existsSync === 'function' && !fsMod.existsSync(absPath)) {
      return createEmptyAcceptanceConfig(null);
    }
    rawText = fsMod.readFileSync(absPath, 'utf8');
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return createEmptyAcceptanceConfig(null);
    }
    return createEmptyAcceptanceConfig('read_failed');
  }

  let parsed;
  try {
    parsed = JSON.parse(String(rawText || ''));
  } catch {
    return createEmptyAcceptanceConfig('invalid_json');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return createEmptyAcceptanceConfig('invalid_schema');
  }

  const schemaNum = Number(parsed.schema);
  const schema = Number.isFinite(schemaNum) && schemaNum > 0 ? Math.floor(schemaNum) : 1;

  return {
    present: true,
    path: absPath,
    schema,
    probes: sanitizeProbes(parsed.probes),
    probeCommandPatterns: sanitizeProbeCommandPatterns(parsed.probeCommandPatterns),
    observationArtifacts: sanitizeObservationArtifacts(parsed.observationArtifacts),
    error: null,
  };
}

/**
 * Compiles validated `config.probeCommandPatterns` into safe case-insensitive RegExp instances.
 */
export function compileAcceptanceProbePatterns(config) {
  const rawList = Array.isArray(config?.probeCommandPatterns) ? config.probeCommandPatterns : [];
  const compiled = [];
  for (const item of rawList.slice(0, MAX_PROBE_PATTERNS)) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!isSafeRegexString(trimmed)) continue;
    try {
      compiled.push(new RegExp(trimmed, 'i'));
    } catch {}
  }
  return compiled;
}
