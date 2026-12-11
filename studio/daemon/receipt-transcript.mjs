/**
 * AGY Studio v2.0 — Deterministic Transcript & Command Evidence Parser
 *
 * Pure leaf module (zero dependency on `receipt-service.mjs`):
 * - Parses full conversation transcripts strictly without reading
 *   `thinking`, `rawThinking`, or `PLANNER_RESPONSE.content` prose (Invariant I12).
 * - Analyzes shell commands for test runners, exit-code masking (`|| true`, unprotected pipes,
 *   `;` chains, `&`), workspace `Cwd` / `cd` scoping, and secret redaction.
 * - Evaluates deterministic `verificationState` (`passed | failed | unverified_after_edit | no_tests`).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ANTIGRAVITY_BRAIN_DIR, HOME } from '../../core/daemon/env.mjs';
import { isPathInsideDir } from '../../core/daemon/projects.mjs';
import { WORKTREE_CID_RE as SAFE_CID_RE, getRealPathPreserveCase } from '../../core/shared/git-paths.mjs';
import { parseTranscriptLine, transcriptPaths } from '../../core/shared/transcript.mjs';

export const MAX_RECEIPT_COMMANDS = 30;
const MAX_TRANSCRIPT_READ_BYTES = 4 * 1024 * 1024;
const MAX_FULL_TRANSCRIPT_BYTES = 6 * 1024 * 1024;
const DISK_MTIME_GRACE_MS = 1500;

const EDIT_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const TEST_RUNNER_PATTERNS = [
  /^(?:npm|pnpm|yarn|bun)\s+(?:test|t)(?:\s|$)/i,
  /^(?:npm|pnpm|yarn|bun)\s+run\s+test(?:[:._-][^\s]*)?(?:\s|$)/i,
  /^(?:npx|pnpx|bunx)\s+(?:vitest|jest|mocha|ava|tap|playwright\s+test|cypress\s+run)(?:\s|$)/i,
  /^node\s+(?:[^\n]*\s)?--test(?:\s|$)/i,
  /^(?:vitest|jest|mocha|ava|tap)(?:\s|$)/i,
  /^(?:playwright\s+test|cypress\s+run)(?:\s|$)/i,
  /^(?:pytest|py\.test|tox|nox)(?:\s|$)/i,
  /^python(?:3(?:\.\d+)?)?\s+-m\s+(?:pytest|unittest)(?:\s|$)/i,
  /^uv\s+run\s+(?:pytest|python(?:3)?\s+-m\s+(?:pytest|unittest))(?:\s|$)/i,
  /^cargo\s+(?:test|nextest(?:\s+run)?)(?:\s|$)/i,
  /^go\s+test(?:\s|$)/i,
  /^(?:ctest|rspec|phpunit)(?:\s|$)/i,
  /^make\s+(?:test|check)(?:\s|$)/i,
  /^(?:mvn|\.\/mvnw)\s+(?:[^\n]*\s)?test(?:\s|$)/i,
  /^(?:gradle|\.\/gradlew)\s+(?:[^\n]*\s)?test(?:\s|$)/i,
  /^(?:dotnet|mix|swift|flutter|deno)\s+test(?:\s|$)/i,
  /^zig\s+build\s+test(?:\s|$)/i,
];

const OBSERVATION_PROBE_PATTERNS = [
  /^(?:npm|pnpm|yarn|bun)\s+run\s+(?:probe|smoke|shadow)(?:[:._-][^\s]*)?(?:\s|$)/i,
  /^(?:npm|pnpm|yarn|bun)\s+run\s+doctor(?:[:._-][^\s]*)?(?:\s|$)/i,
  /^(?:npm|pnpm|yarn|bun)\s+doctor(?:\s|$)/i,
  /^(?:node|bun|deno\s+run|tsx|python(?:3(?:\.\d+)?)?|bash|sh)\s+(?:[^\n]*\s)?(?:[^\s]*\/)?(?:probe|smoke|shadow)[._-][^\s]+\.(?:[cm]?[jt]s|py|sh)(?:\s|$)/i,
  /^(?:\.\/)?(?:[^\s]*\/)?(?:probe|smoke|shadow)[._-][^\s]+\.(?:[cm]?[jt]s|py|sh)(?:\s|$)/i,
];

const SHELL_MUTATION_RE =
  /(?:^|[;&|]\s*)(?:git\s+(?:apply|cherry-pick|rebase|reset|checkout\s+--|restore|revert)|patch\s|sed\s+-i|perl\s+-i|rm\s|mv\s|cp\s|tee\s)/i;

const SECRET_PATTERNS = [
  /\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,})\b/g,
  /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g,
  /\b(AIza[0-9A-Za-z_-]{24,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /(\b(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|PASSWORD|PASSWD|TOKEN|SECRET)\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi,
  /(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
];

export function redactCommandText(raw, maxLen = 240) {
  let out = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  if (!out) return '';
  out = out
    .replace(SECRET_PATTERNS[0], '[REDACTED]')
    .replace(SECRET_PATTERNS[1], '[REDACTED]')
    .replace(SECRET_PATTERNS[2], '[REDACTED]')
    .replace(SECRET_PATTERNS[3], '[REDACTED]')
    .replace(SECRET_PATTERNS[4], '$1[REDACTED]')
    .replace(SECRET_PATTERNS[5], '$1[REDACTED]')
    .replace(SECRET_PATTERNS[6], '$1[REDACTED]$3');
  return out.length > maxLen ? `${out.slice(0, maxLen - 1)}…` : out;
}

export function sanitizeInline(raw, maxLen = 200) {
  return String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function escapeMdCell(raw, maxLen = 200) {
  return sanitizeInline(raw, maxLen)
    .replace(/\|/g, '\\|')
    .replace(/`/g, "'");
}

export function formatShortHomePath(absPath, homeDir = HOME) {
  const s = String(absPath || '').trim();
  if (!s) return '';
  const home = String(homeDir || os.homedir() || '').trim();
  if (!home) return s;
  const sNorm = s.replace(/\\/g, '/');
  const hNorm = home.replace(/\\/g, '/').replace(/\/+$/, '');
  const isCaseInsensitive =
    process.platform === 'win32' || process.platform === 'darwin' || /^[A-Za-z]:\//.test(sNorm) || /^[A-Za-z]:\//.test(hNorm);
  const cmpS = isCaseInsensitive ? sNorm.toLowerCase() : sNorm;
  const cmpH = isCaseInsensitive ? hNorm.toLowerCase() : hNorm;
  if (cmpS === cmpH) return '~';
  if (cmpS.startsWith(`${cmpH}/`)) return `~${sNorm.slice(hNorm.length)}`;
  return sNorm;
}

export function formatRemoteSafePath(absPath, homeDir = HOME) {
  const s = String(absPath || '').trim();
  if (!s) return '';
  const short = formatShortHomePath(s, homeDir);
  if (short === '~' || short.startsWith('~/')) return short;
  return path.basename(s.replace(/\\/g, '/')) || '';
}

export function normalizeCmpPath(rawPath, platform = process.platform) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  const isWinStyle = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(s);
  let resolved = s;
  if (platform === process.platform && path.isAbsolute(s)) {
    resolved = getRealPathPreserveCase(s);
  }
  const slash = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  if (isWinStyle || platform === 'darwin') return slash.toLowerCase();
  return slash;
}

export function isPathInsideNormalized(rootPath, candidatePath, platform = process.platform) {
  const rootNorm = normalizeCmpPath(rootPath, platform);
  const candNorm = normalizeCmpPath(candidatePath, platform);
  if (!rootNorm || !candNorm) return false;
  return candNorm === rootNorm || candNorm.startsWith(`${rootNorm}/`);
}

export function toRepoRelativePath(absOrRelPath, worktreePath, repoRoot, platform = process.platform) {
  const raw = String(absOrRelPath || '').trim();
  if (!raw) return '';
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\');
  if (!isWinAbs && !path.isAbsolute(raw)) {
    return raw.replace(/\\/g, '/').replace(/^\.\//, '');
  }
  for (const base of [worktreePath, repoRoot]) {
    if (!base) continue;
    const baseNorm = normalizeCmpPath(base, platform);
    const rawNorm = normalizeCmpPath(raw, platform);
    if (rawNorm === baseNorm) return '.';
    if (rawNorm.startsWith(`${baseNorm}/`)) {
      const origSlash = (platform === process.platform && path.isAbsolute(raw) ? getRealPathPreserveCase(raw) : raw).replace(
        /\\/g,
        '/'
      );
      const baseSlash = (platform === process.platform && path.isAbsolute(base) ? getRealPathPreserveCase(base) : base)
        .replace(/\\/g, '/')
        .replace(/\/+$/, '');
      if (origSlash.length > baseSlash.length + 1) {
        return origSlash.slice(baseSlash.length + 1);
      }
      return rawNorm.slice(baseNorm.length + 1);
    }
  }
  return path.basename(raw.replace(/\\/g, '/'));
}

function parseIsoTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  const s = String(raw || '').trim();
  if (!s) return 0;
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function splitShellTokens(cmd) {
  const segments = [];
  const src = String(cmd || '');
  let cur = '';
  let quote = '';
  let escaped = false;

  const pushSeg = (op) => {
    const trimmed = cur.trim();
    if (trimmed || op) segments.push({ text: trimmed, op });
    cur = '';
  };

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\n') {
      pushSeg(';');
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      pushSeg(two);
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '|') {
      pushSeg(ch);
      continue;
    }
    if (ch === '&') {
      const prev = i > 0 ? src[i - 1] : '';
      const next = i + 1 < src.length ? src[i + 1] : '';
      if (prev === '>' || next === '>') {
        cur += ch;
        continue;
      }
      pushSeg('&');
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) pushSeg('');
  return segments;
}

function stripLeadingEnvAndWrappers(seg) {
  let s = String(seg || '').trim();
  while (s.startsWith('(')) s = s.slice(1).trim();
  for (let guard = 0; guard < 12; guard += 1) {
    const envAssign = s.match(/^(?:env\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+(.+)$/);
    if (envAssign) {
      s = envAssign[1].trim();
      continue;
    }
    const wrapper = s.match(/^(?:command|time|env)\s+(.+)$/);
    if (wrapper) {
      s = wrapper[1].trim();
      continue;
    }
    break;
  }
  return s;
}

function extractCdTarget(seg) {
  const m = String(seg || '').trim().match(/^cd\s+(?:--\s+)?(?:"([^"]+)"|'([^']+)'|([^\s]+))/);
  if (!m) return '';
  return (m[1] || m[2] || m[3] || '').trim();
}

function expandTilde(p, homeDir = HOME) {
  if (!p) return '';
  if (p === '~') return homeDir;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homeDir, p.slice(2));
  return p;
}

function isSegmentTestRunner(seg) {
  const clean = stripLeadingEnvAndWrappers(seg);
  return Boolean(clean && TEST_RUNNER_PATTERNS.some((re) => re.test(clean)));
}

function normalizeExtraProbePatterns(extraProbePatterns) {
  if (!Array.isArray(extraProbePatterns) || extraProbePatterns.length === 0) return [];
  const out = [];
  for (const item of extraProbePatterns.slice(0, 24)) {
    if (item instanceof RegExp) {
      out.push(item);
    } else if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed && trimmed.length <= 200) {
        try {
          out.push(new RegExp(trimmed, 'i'));
        } catch {}
      }
    }
  }
  return out;
}

function isSegmentObservationProbe(seg, extraPatterns = []) {
  const clean = stripLeadingEnvAndWrappers(seg);
  if (!clean) return false;
  if (OBSERVATION_PROBE_PATTERNS.some((re) => re.test(clean))) return true;
  for (const re of extraPatterns) {
    try {
      re.lastIndex = 0;
      if (re.test(clean)) return true;
    } catch {}
  }
  return false;
}

export function analyzeShellCommand(
  rawCommand,
  { worktreePath = '', repoRoot = '', commandCwd = '', homeDir = HOME, platform = process.platform, extraProbePatterns = [] } = {}
) {
  const segments = splitShellTokens(rawCommand);
  const compiledExtraProbes = normalizeExtraProbePatterns(extraProbePatterns);
  let pipefailOn = false;
  let curCwd = String(commandCwd || '').trim();
  let isTestCommand = false;
  let isObservationCommand = false;
  let testScopedToWorktree = false;
  let obsScopedToWorktreeOrRepo = false;
  let hasUnscopedTest = false;
  let maskedExitCode = false;
  let maskedReason = '';
  let hasShellMutation = false;

  const targetRoot = worktreePath || repoRoot || '';
  const checkInScope = (dir) => {
    if (!targetRoot || !dir) return true;
    const expanded = expandTilde(dir, homeDir);
    const isAbs = path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded);
    if (!isAbs) return true;
    return isPathInsideNormalized(targetRoot, expanded, platform);
  };
  const checkObservationInScope = (dir) => {
    if (checkInScope(dir)) return true;
    if (!repoRoot || !dir) return false;
    const expanded = expandTilde(dir, homeDir);
    const isAbs = path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded);
    if (!isAbs) return true;
    return isPathInsideNormalized(repoRoot, expanded, platform);
  };

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const text = seg.text;
    if (!text) continue;

    if (/\bset\s+-[a-zA-Z]*o\s+pipefail\b|\bset\s+-o\s+pipefail\b/.test(text)) {
      pipefailOn = true;
    }
    const cdTarget = extractCdTarget(text);
    if (cdTarget) {
      const expanded = expandTilde(cdTarget, homeDir);
      if (path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded)) {
        curCwd = expanded;
      } else if (curCwd) {
        curCwd = path.resolve(curCwd, expanded);
      } else if (targetRoot) {
        curCwd = path.resolve(targetRoot, expanded);
      }
    }

    if (SHELL_MUTATION_RE.test(text) && checkInScope(curCwd)) {
      hasShellMutation = true;
    }

    const segIsTest = isSegmentTestRunner(text);
    const segIsObs = isSegmentObservationProbe(text, compiledExtraProbes);

    if (segIsTest) {
      isTestCommand = true;
      if (checkInScope(curCwd)) testScopedToWorktree = true;
      else hasUnscopedTest = true;
    }
    if (segIsObs) {
      isObservationCommand = true;
      if (checkObservationInScope(curCwd)) obsScopedToWorktreeOrRepo = true;
    }

    if (segIsTest || segIsObs) {
      if (seg.op === '||') {
        maskedExitCode = true;
        maskedReason = maskedReason || 'or_fallback';
      } else if (seg.op === '|' && !pipefailOn) {
        maskedExitCode = true;
        maskedReason = maskedReason || 'unprotected_pipe';
      } else if (seg.op === ';' && segments.slice(i + 1).some((n) => Boolean(n.text))) {
        maskedExitCode = true;
        maskedReason = maskedReason || 'semicolon_chain';
      } else if (seg.op === '&') {
        maskedExitCode = true;
        maskedReason = maskedReason || 'background_ampersand';
      }

      for (let j = i + 1; j < segments.length; j += 1) {
        const later = segments[j];
        if (later.op === '||') {
          maskedExitCode = true;
          maskedReason = maskedReason || 'or_fallback';
        } else if (later.op === ';' && segments.slice(j + 1).some((n) => Boolean(n.text))) {
          maskedExitCode = true;
          maskedReason = maskedReason || 'semicolon_chain';
        } else if (later.op === '&') {
          maskedExitCode = true;
          maskedReason = maskedReason || 'background_ampersand';
        }
      }
    }
  }

  return {
    isTestCommand,
    isObservationCommand,
    scopedToWorktree: isTestCommand
      ? testScopedToWorktree
      : isObservationCommand
        ? obsScopedToWorktreeOrRepo
        : checkInScope(curCwd),
    observationScoped: isObservationCommand ? obsScopedToWorktreeOrRepo : false,
    hasUnscopedTest,
    maskedExitCode,
    maskedReason,
    hasShellMutation,
    redactedCommand: redactCommandText(rawCommand),
  };
}

function parseGenericResultHeader(rawContent) {
  const head = typeof rawContent === 'string' ? rawContent.slice(0, 1024) : '';
  const createdMatch = head.match(/^Created At:\s*(.+)$/m);
  const completedMatch = head.match(/^Completed At:\s*(.+)$/m);
  const exitMatch =
    head.match(/^Command exited with code\s+(-?\d+)\.?$/m) ||
    head.match(/^Exit code:\s*(-?\d+)/mi);
  const isRunning = /^Command is still running\b/m.test(head);
  return {
    createdAtMs: createdMatch ? parseIsoTimestampMs(createdMatch[1]) : 0,
    completedAtMs: completedMatch ? parseIsoTimestampMs(completedMatch[1]) : 0,
    exitCode: exitMatch ? Number.parseInt(exitMatch[1], 10) : null,
    isRunning,
  };
}

function readTranscriptLinesSafe(transcriptPath) {
  let st;
  try {
    st = fs.statSync(transcriptPath);
  } catch {
    return { exists: false, sizeBytes: 0, lines: [] };
  }
  if (!st.isFile() || st.size <= 0) return { exists: true, sizeBytes: 0, lines: [] };
  try {
    const readFull = st.size <= MAX_FULL_TRANSCRIPT_BYTES;
    const readSize = readFull ? st.size : MAX_TRANSCRIPT_READ_BYTES;
    const buf = Buffer.alloc(readSize);
    const fd = fs.openSync(transcriptPath, 'r');
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, buf, 0, readSize, st.size - readSize);
    } finally {
      fs.closeSync(fd);
    }
    if (bytesRead <= 0) return { exists: true, sizeBytes: st.size, lines: [] };
    const valid = buf.subarray(0, bytesRead);
    const lastNl = valid.lastIndexOf(0x0a);
    const sliceEnd = lastNl >= 0 ? lastNl + 1 : bytesRead;
    let sliceStart = 0;
    if (!readFull) {
      const firstNl = valid.indexOf(0x0a);
      if (firstNl >= 0 && firstNl < sliceEnd) sliceStart = firstNl + 1;
    }
    const lines = valid.subarray(sliceStart, sliceEnd).toString('utf8').split(/\r?\n/).filter(Boolean);
    return { exists: true, sizeBytes: st.size, lines };
  } catch {
    return { exists: false, sizeBytes: 0, lines: [] };
  }
}

function isEditPathInScope(
  editPath,
  { worktreePath = '', repoRoot = '', brainDir = ANTIGRAVITY_BRAIN_DIR, platform = process.platform } = {}
) {
  const raw = String(editPath || '').trim();
  if (!raw) return false;
  if (brainDir && isPathInsideNormalized(brainDir, raw, platform)) return false;
  const targetRoot = worktreePath || repoRoot || '';
  if (!targetRoot) return true;
  const isAbs = path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw);
  if (!isAbs) return true;
  if (worktreePath && isPathInsideNormalized(worktreePath, raw, platform)) return true;
  if (!worktreePath && repoRoot && isPathInsideNormalized(repoRoot, raw, platform)) return true;
  return false;
}

export function parseTranscriptEvidence(
  cid,
  {
    brainDir = ANTIGRAVITY_BRAIN_DIR,
    worktreePath = '',
    repoRoot = '',
    homeDir = HOME,
    platform = process.platform,
    extraProbePatterns = [],
  } = {}
) {
  const empty = {
    exists: false,
    transcriptBytes: 0,
    checkpointCount: 0,
    executionModel: '',
    commands: [],
    edits: [],
    shellMutations: [],
    swarmReviews: [],
  };
  const cleanCid = typeof cid === 'string' ? cid.trim() : '';
  if (!cleanCid || !SAFE_CID_RE.test(cleanCid)) return empty;

  const { full: transcriptPath } = transcriptPaths(cleanCid, { brainDir });
  const { exists, sizeBytes, lines } = readTranscriptLinesSafe(transcriptPath);
  if (!exists) return empty;

  const projected = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = parseTranscriptLine(lines[i]);
    if (!raw) continue;
    const type = String(raw.type || '');
    const source = String(raw.source || '');
    const status = String(raw.status || '');
    const stepIndex = Number.isInteger(raw.step_index) ? raw.step_index : i;
    const createdAtMs = parseIsoTimestampMs(raw.created_at);

    if (type === 'CHECKPOINT') {
      projected.push({ type, source, status, stepIndex, createdAtMs });
    } else if (type === 'PLANNER_RESPONSE') {
      // Explicitly project ONLY model id & tool_calls; never inspect thinking/rawThinking/content prose (I12).
      const model = typeof raw.model === 'string' ? sanitizeInline(raw.model, 96) : '';
      const toolCalls = Array.isArray(raw.tool_calls)
        ? raw.tool_calls
            .filter((tc) => tc && typeof tc === 'object' && typeof tc.name === 'string')
            .map((tc) => ({
              id: typeof tc.id === 'string' ? tc.id : typeof tc.call_id === 'string' ? tc.call_id : '',
              name: tc.name,
              args: tc.args && typeof tc.args === 'object' ? tc.args : {},
            }))
        : [];
      projected.push({ type, source, status, stepIndex, createdAtMs, model, toolCalls });
    } else if (type === 'GENERIC' && source === 'MODEL') {
      const header = parseGenericResultHeader(raw.content);
      const callId =
        typeof raw.tool_call_id === 'string' ? raw.tool_call_id : typeof raw.call_id === 'string' ? raw.call_id : '';
      projected.push({
        type,
        source,
        status,
        stepIndex,
        createdAtMs: header.createdAtMs || createdAtMs,
        completedAtMs: header.completedAtMs || header.createdAtMs || createdAtMs,
        exitCode: header.exitCode,
        isRunning: header.isRunning || status === 'RUNNING',
        callId,
      });
    } else if (type === 'USER_INPUT' || type === 'SYSTEM_MESSAGE') {
      projected.push({ type, source, status, stepIndex, createdAtMs });
    }
  }

  let checkpointCount = 0;
  let executionModel = '';
  const commands = [];
  const edits = [];
  const shellMutations = [];
  const swarmReviews = [];

  for (let i = 0; i < projected.length; i += 1) {
    const step = projected[i];
    if (step.type === 'CHECKPOINT') {
      checkpointCount += 1;
      continue;
    }
    if (step.type === 'PLANNER_RESPONSE' && step.model) {
      executionModel = step.model;
    }
    if (step.type !== 'PLANNER_RESPONSE' || !step.toolCalls?.length) continue;

    const turnGenerics = [];
    for (let j = i + 1; j < projected.length; j += 1) {
      const next = projected[j];
      if (next.type === 'PLANNER_RESPONSE' || next.type === 'USER_INPUT') break;
      if (next.type === 'GENERIC' && next.source === 'MODEL') turnGenerics.push(next);
    }

    const byCallId = new Map();
    for (const g of turnGenerics) {
      if (g.callId) byCallId.set(g.callId, g);
    }
    const positionalExact = turnGenerics.length === step.toolCalls.length;
    const runCmdCallsInTurn = step.toolCalls.filter((tc) => tc.name === 'run_command').length;
    const exitCodeGenericsInTurn = turnGenerics.filter((g) => g.exitCode !== null || g.isRunning);

    for (let k = 0; k < step.toolCalls.length; k += 1) {
      const tc = step.toolCalls[k];
      let matched = tc.id ? byCallId.get(tc.id) || null : null;
      let pairReliable = Boolean(matched);
      if (!matched && positionalExact) {
        matched = turnGenerics[k] || null;
        pairReliable = Boolean(matched);
      }

      if (tc.name === 'swarm') {
        const action = String(tc.args?.action || '').trim().toLowerCase();
        const workerName = String(tc.args?.name || '').trim().toLowerCase();
        const model = String(tc.args?.model || '').trim();
        // Recognize active Opus review workers while keeping historical Carbon transcript parsing safe.
        if (action === 'add' && (workerName === 'review-opus' || workerName === 'review-carbon' || /opus|carbon/i.test(model))) {
          const isHistoricalCarbon = workerName === 'review-carbon' || /carbon/i.test(model);
          swarmReviews.push({
            stepIndex: step.stepIndex,
            workerName: workerName || (isHistoricalCarbon ? 'review-carbon' : 'review-opus'),
            model: model || (isHistoricalCarbon ? 'gemini-4-carbon-high' : 'claude-opus-5-5-high'),
            ts: matched?.completedAtMs || step.createdAtMs,
          });
        }
        continue;
      }

      if (EDIT_TOOL_NAMES.has(tc.name)) {
        const rawPath = String(tc.args?.Path || tc.args?.TargetFile || tc.args?.path || '').trim();
        if (!rawPath) continue;
        if (pairReliable && matched?.status === 'ERROR') continue;
        if (!isEditPathInScope(rawPath, { worktreePath, repoRoot, brainDir, platform })) continue;
        edits.push({
          stepIndex: matched?.stepIndex ?? step.stepIndex,
          turnStepIndex: step.stepIndex,
          callOrder: k,
          tool: tc.name,
          path: toRepoRelativePath(rawPath, worktreePath, repoRoot, platform),
          ts: matched?.completedAtMs || matched?.createdAtMs || step.createdAtMs,
        });
        continue;
      }

      if (tc.name === 'run_command') {
        const rawCmd = String(tc.args?.CommandLine || tc.args?.command || '').trim();
        if (!rawCmd) continue;
        const commandCwd = String(tc.args?.Cwd || tc.args?.cwd || '').trim();
        const analysis = analyzeShellCommand(rawCmd, {
          worktreePath,
          repoRoot,
          commandCwd,
          homeDir,
          platform,
          extraProbePatterns,
        });

        let exitCode = null;
        let status = 'unknown';
        let startedAt = step.createdAtMs;
        let completedAt = step.createdAtMs;
        let resultStepIndex = step.stepIndex;
        let pairingWarning = '';

        if (pairReliable && matched) {
          resultStepIndex = matched.stepIndex;
          startedAt = matched.createdAtMs || step.createdAtMs;
          completedAt = matched.completedAtMs || startedAt;
          if (matched.isRunning) {
            status = 'running';
          } else if (matched.exitCode !== null) {
            exitCode = matched.exitCode;
            if (exitCode !== 0) status = 'failed';
            else if ((analysis.isTestCommand || analysis.isObservationCommand) && analysis.maskedExitCode) status = 'unverified';
            else status = 'passed';
          } else if (matched.status === 'ERROR') {
            status = 'failed';
          }
        } else {
          pairingWarning = 'step_count_mismatch';
          if (runCmdCallsInTurn === 1 && exitCodeGenericsInTurn.length === 1) {
            const lone = exitCodeGenericsInTurn[0];
            resultStepIndex = lone.stepIndex;
            startedAt = lone.createdAtMs || step.createdAtMs;
            completedAt = lone.completedAtMs || startedAt;
            if (lone.exitCode !== null && lone.exitCode !== 0) {
              exitCode = lone.exitCode;
              status = 'failed';
            } else if (lone.isRunning) {
              status = 'running';
            } else {
              status = 'unknown';
            }
          }
        }

        const durationMs = startedAt > 0 && completedAt >= startedAt ? completedAt - startedAt : null;
        commands.push({
          stepIndex: resultStepIndex,
          turnStepIndex: step.stepIndex,
          callOrder: k,
          command: analysis.redactedCommand,
          exitCode,
          status,
          isTestCommand: analysis.isTestCommand,
          isObservationCommand: analysis.isObservationCommand,
          scopedToWorktree: analysis.scopedToWorktree,
          ...(analysis.isObservationCommand ? { observationScoped: analysis.observationScoped } : {}),
          ...(analysis.maskedExitCode ? { maskedExitCode: true, maskedReason: analysis.maskedReason } : {}),
          ...(pairingWarning ? { pairingWarning } : {}),
          startedAt,
          completedAt,
          durationMs,
        });

        if (analysis.hasShellMutation && status !== 'failed') {
          shellMutations.push({
            stepIndex: resultStepIndex,
            turnStepIndex: step.stepIndex,
            callOrder: k,
            command: analysis.redactedCommand,
            ts: completedAt || startedAt,
          });
        }
      }
    }
  }

  return { exists, transcriptBytes: sizeBytes, checkpointCount, executionModel, commands, edits, shellMutations, swarmReviews };
}

function isAfterCommand(event, cmd) {
  if (!event || !cmd) return false;
  if (event.turnStepIndex !== undefined && cmd.turnStepIndex !== undefined) {
    if (event.turnStepIndex > cmd.turnStepIndex) return true;
    if (event.turnStepIndex === cmd.turnStepIndex && event.callOrder > cmd.callOrder) return true;
    if (event.turnStepIndex < cmd.turnStepIndex) return false;
  }
  if (event.stepIndex > cmd.stepIndex) return true;
  if (event.ts > 0 && cmd.completedAt > 0 && event.ts > cmd.completedAt) return true;
  return false;
}

export function evaluateVerificationState(transcript, { worktreePath = '', dirtyFiles = [], checkDiskMtime = true } = {}) {
  const allCmds = Array.isArray(transcript?.commands) ? transcript.commands : [];
  const edits = Array.isArray(transcript?.edits) ? transcript.edits : [];
  const shellMutations = Array.isArray(transcript?.shellMutations) ? transcript.shellMutations : [];

  const inScopeTests = allCmds.filter((c) => c.isTestCommand && c.scopedToWorktree !== false);
  const inScopeProbes = allCmds.filter(
    (c) =>
      c.isObservationCommand &&
      (c.observationScoped !== undefined ? c.observationScoped !== false : c.scopedToWorktree !== false)
  );
  const passedProbes = inScopeProbes.filter((c) => c.status === 'passed');
  const lastPassedProbe = passedProbes.length > 0 ? passedProbes[passedProbes.length - 1] : null;
  const warnings = [];
  const verificationReasons = [];

  if (allCmds.some((c) => c.isTestCommand && c.scopedToWorktree === false)) {
    warnings.push('tests_in_other_worktree_ignored');
  }

  const lastEdit = edits.length > 0 ? edits[edits.length - 1] : null;
  const passedTests = inScopeTests.filter((c) => c.status === 'passed');
  const failedTests = inScopeTests.filter((c) => c.status === 'failed');
  const lastTest = inScopeTests.length > 0 ? inScopeTests[inScopeTests.length - 1] : null;
  const lastPassedTest = passedTests.length > 0 ? passedTests[passedTests.length - 1] : null;

  let verificationState = 'no_tests';
  let editedAfterLastTest = false;
  const diskMtimeWarningFiles = [];

  const decidedTests = inScopeTests.filter(
    (c) => c.status === 'passed' || c.status === 'failed' || c.status === 'unverified' || c.status === 'unknown'
  );

  if (decidedTests.length === 0) {
    verificationState = 'no_tests';
    if (inScopeTests.some((c) => c.status === 'running')) warnings.push('test_still_running');
  } else {
    const latestTurnIdx = Math.max(...decidedTests.map((c) => c.turnStepIndex));
    const latestBatch = decidedTests.filter((c) => c.turnStepIndex === latestTurnIdx);
    const batchAnchor = latestBatch[latestBatch.length - 1];
    const hasFailedInBatch = latestBatch.some((c) => c.status === 'failed');
    const hasMaskedInBatch = latestBatch.some((c) => c.status === 'unverified');
    const hasUnknownInBatch = latestBatch.some((c) => c.status === 'unknown');

    if (hasFailedInBatch) {
      verificationState = 'failed';
      verificationReasons.push('test_failed');
      editedAfterLastTest = Boolean(lastEdit && isAfterCommand(lastEdit, batchAnchor));
      if (editedAfterLastTest) verificationReasons.push('transcript_edit');
    } else if (hasMaskedInBatch || hasUnknownInBatch) {
      if (hasMaskedInBatch) warnings.push('masked_test_exit_code');
      if (hasUnknownInBatch) warnings.push('unpaired_test_step');
      if (lastPassedTest && lastEdit && isAfterCommand(lastEdit, lastPassedTest)) {
        verificationState = 'unverified_after_edit';
        editedAfterLastTest = true;
        verificationReasons.push('transcript_edit');
      } else {
        verificationState = 'no_tests';
        verificationReasons.push(hasMaskedInBatch ? 'masked_test_exit_code' : 'unpaired_test_step');
      }
    } else {
      const editedAfterBatch = edits.some((ed) => isAfterCommand(ed, batchAnchor));
      if (editedAfterBatch) {
        verificationState = 'unverified_after_edit';
        editedAfterLastTest = true;
        verificationReasons.push('transcript_edit');
      } else {
        verificationState = 'passed';
        editedAfterLastTest = false;
      }

      if (shellMutations.some((m) => isAfterCommand(m, batchAnchor))) {
        warnings.push('shell_mutation_after_test');
      }

      // Advisory-only disk mtime check (ignores mtimes inside [testStart - 500, testEnd + 1500])
      if (
        checkDiskMtime &&
        verificationState === 'passed' &&
        worktreePath &&
        batchAnchor.completedAt > 0 &&
        Array.isArray(dirtyFiles) &&
        dirtyFiles.length > 0
      ) {
        const winStart = (batchAnchor.startedAt || batchAnchor.completedAt) - 500;
        const winEnd = batchAnchor.completedAt + DISK_MTIME_GRACE_MS;
        for (const f of dirtyFiles.slice(0, 40)) {
          if (!f?.path || f.status === 'D') continue;
          const abs = path.resolve(worktreePath, f.path);
          if (!isPathInsideDir(worktreePath, abs)) continue;
          try {
            const st = fs.statSync(abs, { throwIfNoEntry: false });
            if (st && st.isFile() && st.mtimeMs > winEnd && !(st.mtimeMs >= winStart && st.mtimeMs <= winEnd)) {
              diskMtimeWarningFiles.push(f.path);
            }
          } catch {}
        }
        if (diskMtimeWarningFiles.length > 0) {
          warnings.push('disk_mtime');
          verificationReasons.push('disk_mtime');
        }
      }
    }
  }

  let cappedCommands = allCmds;
  if (allCmds.length > MAX_RECEIPT_COMMANDS) {
    const keepSet = new Set();
    for (let i = Math.max(0, allCmds.length - 15); i < allCmds.length; i += 1) keepSet.add(i);
    for (let i = allCmds.length - 1; i >= 0 && keepSet.size < MAX_RECEIPT_COMMANDS; i -= 1) {
      if (allCmds[i].isTestCommand || allCmds[i].isObservationCommand) keepSet.add(i);
    }
    cappedCommands = Array.from(keepSet)
      .sort((a, b) => a - b)
      .map((i) => allCmds[i]);
  }

  return {
    verificationState,
    editedAfterLastTest,
    verificationReasons: Array.from(new Set(verificationReasons)),
    warnings: Array.from(new Set(warnings)),
    diskMtimeWarningFiles: diskMtimeWarningFiles.slice(0, 10),
    commands: cappedCommands,
    commandStats: {
      total: allCmds.length,
      testRuns: inScopeTests.length,
      passedTests: passedTests.length,
      failedTests: failedTests.length,
      lastTestStepIndex: lastTest ? lastTest.stepIndex : null,
      lastTestAt: lastTest ? lastTest.completedAt || lastTest.startedAt || null : null,
      lastTestCommand: lastTest ? lastTest.command : '',
      lastPassedTestStepIndex: lastPassedTest ? lastPassedTest.stepIndex : null,
      lastPassedTestAt: lastPassedTest ? lastPassedTest.completedAt || lastPassedTest.startedAt || null : null,
      lastEditStepIndex: lastEdit ? lastEdit.stepIndex : null,
      lastEditAt: lastEdit ? lastEdit.ts || null : null,
      lastEditPath: lastEdit ? lastEdit.path : '',
      probeRuns: inScopeProbes.length,
      passedProbeRuns: passedProbes.length,
      lastObservationAt: lastPassedProbe ? lastPassedProbe.completedAt || lastPassedProbe.startedAt || null : null,
      lastObservationCommand: lastPassedProbe ? lastPassedProbe.command : '',
    },
  };
}
