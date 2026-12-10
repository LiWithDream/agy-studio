/**
 * AGY Studio Codex Review — Orphan-Proof Execution, Schema Validation & Telemetry.
 * Pure Node built-ins + sibling ./codex-policy.mjs only (I5 standalone plugin invariant).
 * Enforces I12 CoT privacy (never returns or logs internal reasoning traces).
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  evaluateRepoAccess,
  readCodexConfig,
  redactMaskedOutput,
  resolvePolicyPaths,
} from './codex-policy.mjs';
import {
  DEFAULT_ANALYSIS_SCHEMA_PATH,
  DEFAULT_REVIEW_MODE,
  DEFAULT_REVIEW_SCHEMA_PATH,
  VALID_REVIEW_MODES,
  buildCodexReviewPrompt,
  normalizeReviewMode,
  reconcileObservedCommands,
  resolveReviewSchemaPath,
  validateAnalysisPayload,
  validateReviewModePayload,
  validateReviewPayload,
} from './codex-review-modes.mjs';
import {
  MAX_REVIEW_RESUME_INPUT_TOKENS,
  MAX_REVIEW_RESUME_ROUNDS,
  SESSION_ID_RE,
  recordCodexSessionBinding,
  touchCodexSessionBinding,
  verifyCodexSessionBinding,
} from './codex-sessions.mjs';
import {
  MAX_INLINE_REVIEW_CHARS,
  buildCodexExitFailure,
  classifyCodexExecFailure,
  compactReviewResult,
  validateFocusFiles,
} from './codex-review-output.mjs';
import { defaultIsPidAlive, killProcessTree, resolveCodexSpawnSpec } from './core.gen.mjs';

export { DEFAULT_KILL_GRACE_MS, killProcessTree, resolveCodexExecutable, resolveCodexSpawnSpec } from './core.gen.mjs';
export { MAX_REVIEW_RESUME_INPUT_TOKENS, MAX_REVIEW_RESUME_ROUNDS };
export { MAX_INLINE_REVIEW_CHARS, classifyCodexExecFailure, compactReviewResult, validateFocusFiles };
export {
  DEFAULT_ANALYSIS_SCHEMA_PATH,
  DEFAULT_REVIEW_MODE,
  DEFAULT_REVIEW_SCHEMA_PATH,
  VALID_REVIEW_MODES,
  buildCodexReviewPrompt,
  normalizeReviewMode,
  reconcileObservedCommands,
  resolveReviewSchemaPath,
  validateAnalysisPayload,
  validateReviewModePayload,
  validateReviewPayload,
};

export const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
export const MIN_TIMEOUT_MS = 5_000;
export const MAX_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_MODEL = 'gpt-6.2-sol';
export const DEFAULT_REASONING_EFFORT = 'high';
export const MAX_CONCURRENT_JOBS = 2;

export const MODEL_ID_RE = /^[A-Za-z0-9][\w.:-]{0,127}$/;
export const PROVIDER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const VALID_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);

export const defaultActiveJobs = new Map();
export const ACTIVE_JOBS = defaultActiveJobs;
export const ACTIVE_REVIEW_SESSIONS = new Set();

const isPlainObject = (val) => Boolean(val) && typeof val === 'object' && !Array.isArray(val);
export const sanitizeEffortToken = (val, fallback = DEFAULT_REASONING_EFFORT) =>
  String(val || '').replace(/[\r\n"'`\\]/g, '').trim().toLowerCase() || fallback;

export function validateModelId(rawModel, fallback = DEFAULT_MODEL) {
  const candidate = rawModel !== undefined && rawModel !== null && rawModel !== '' ? rawModel : fallback;
  if (typeof candidate !== 'string' || !MODEL_ID_RE.test(candidate.trim())) {
    return { ok: false, error: 'invalid_model', model: String(candidate) };
  }
  return { ok: true, model: candidate.trim() };
}

export function resolveEffectiveTimeoutMs(timeoutSec, opts = {}) {
  if (Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) return Math.max(10, Math.round(opts.timeoutMs));
  const sec = Number(timeoutSec);
  if (!Number.isFinite(sec) || sec <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(sec * 1000)));
}

export function estimateCodexCostUsd(model, usage = {}) {
  const rates = String(model || '').toLowerCase().includes('astra')
    ? { uncachedInput: 8.0, cachedInput: 0.8, output: 40.0 }
    : { uncachedInput: 2.0, cachedInput: 0.2, output: 10.0 };
  const input = Math.max(0, Number(usage.input_tokens) || 0);
  const cached = Math.min(input, Math.max(0, Number(usage.cached_input_tokens) || 0));
  const uncached = Math.max(0, input - cached);
  const output = Math.max(0, Number(usage.output_tokens) || 0);
  return Number(((uncached * rates.uncachedInput + cached * rates.cachedInput + output * rates.output) / 1_000_000).toFixed(6));
}

function extractUsageFromEvent(ev) {
  const raw = ev?.usage || ev?.response?.usage || ev?.token_usage || null;
  if (!raw || typeof raw !== 'object') return null;
  const input = Number(raw.input_tokens ?? raw.prompt_tokens ?? 0);
  const cached = Number(raw.cached_input_tokens ?? raw.input_tokens_details?.cached_tokens ?? 0);
  const output = Number(raw.output_tokens ?? raw.completion_tokens ?? 0);
  const reasoning = Number(raw.reasoning_output_tokens ?? raw.output_tokens_details?.reasoning_tokens ?? 0);
  if (![input, cached, output, reasoning].some((n) => Number.isFinite(n) && n > 0)) return null;
  const clamp0 = (n) => (Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0);
  return { input_tokens: clamp0(input), cached_input_tokens: clamp0(cached), output_tokens: clamp0(output), reasoning_output_tokens: clamp0(reasoning) };
}

export function createJsonlAccumulator() {
  return { thread_id: null, usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, _lastAnyUsage: null, _turnUsageCount: 0, _seenCmds: new Set(), commands_run: [], error_messages: [] };
}

export function consumeJsonlEvent(rawLineOrObj, acc) {
  let ev = rawLineOrObj;
  if (typeof rawLineOrObj === 'string') {
    const trimmed = rawLineOrObj.trim();
    if (!trimmed) return;
    try { ev = JSON.parse(trimmed); } catch { return; }
  }
  if (!ev || typeof ev !== 'object') return;
  if (!acc.thread_id && typeof ev.thread_id === 'string' && ev.thread_id.trim()) acc.thread_id = ev.thread_id.trim();
  if (!acc.thread_id && typeof ev.thread?.id === 'string' && ev.thread.id.trim()) acc.thread_id = ev.thread.id.trim();
  const u = extractUsageFromEvent(ev);
  if (u) {
    acc._lastAnyUsage = u;
    if (ev.type === 'turn.completed') {
      acc._turnUsageCount += 1;
      acc.usage.input_tokens += u.input_tokens;
      acc.usage.cached_input_tokens += u.cached_input_tokens;
      acc.usage.output_tokens += u.output_tokens;
      acc.usage.reasoning_output_tokens += u.reasoning_output_tokens;
    }
  }
  const item = ev.item;
  if (item && typeof item === 'object' && item.type !== 'reasoning' && item.type !== 'thinking') {
    const isCmdItem = item.type === 'command_execution' || item.type === 'exec_command' || item.type === 'shell_command';
    if (isCmdItem && ev.type === 'item.completed') {
      const rawCmd = Array.isArray(item.command) ? item.command.join(' ') : typeof item.command === 'string' ? item.command : typeof item.cmd === 'string' ? item.cmd : '';
      const clean = redactMaskedOutput(rawCmd).trim();
      if (clean && !acc._seenCmds.has(clean) && acc.commands_run.length < 128) { acc._seenCmds.add(clean); acc.commands_run.push(clean); }
    }
  }
  if (ev.type === 'exec_command_end' && ev.command) {
    const rawCmd = Array.isArray(ev.command) ? ev.command.join(' ') : String(ev.command);
    const clean = redactMaskedOutput(rawCmd).trim();
    if (clean && !acc._seenCmds.has(clean) && acc.commands_run.length < 128) { acc._seenCmds.add(clean); acc.commands_run.push(clean); }
  }
  const rawErr = ev.type === 'error' || ev.type === 'turn.failed' || ev.type === 'response.failed'
    ? (typeof ev.message === 'string' ? ev.message : typeof ev.error === 'string' ? ev.error : typeof ev.error?.message === 'string' ? ev.error.message : '')
    : (typeof ev.error === 'string' ? ev.error : typeof ev.error?.message === 'string' ? ev.error.message : '');
  if (rawErr && acc.error_messages.length < 32) {
    const cleanErr = redactMaskedOutput(rawErr).trim().slice(0, 500);
    if (cleanErr && !acc.error_messages.includes(cleanErr)) acc.error_messages.push(cleanErr);
  }
}

export function finalizeJsonlAccumulator(acc) {
  const usage = { ...acc.usage };
  if (acc._turnUsageCount === 0 && acc._lastAnyUsage) Object.assign(usage, acc._lastAnyUsage);
  return { thread_id: acc.thread_id, usage, commands_run: [...acc.commands_run], error_messages: [...(acc.error_messages || [])] };
}

/** Parse Codex `--json` JSONL events without ever retaining CoT/reasoning traces. */
export function parseJsonlEvents(input) {
  const acc = createJsonlAccumulator();
  const lines = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/\r?\n/) : [];
  for (const line of lines) consumeJsonlEvent(line, acc);
  return finalizeJsonlAccumulator(acc);
}

export function probeCodexBinary(opts = {}) {
  const codexBin = opts.codexBin || 'codex';
  if (typeof opts.checkBinaryFn === 'function') return opts.checkBinaryFn(codexBin, opts);
  const execFn = opts.execFileSyncFn || execFileSync;
  const spec = opts.execFileSyncFn ? { command: codexBin, args: ['--version'], spawnOptsPatch: {} } : resolveCodexSpawnSpec(codexBin, ['--version'], opts);
  try {
    const out = execFn(spec.command, spec.args, {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...spec.spawnOptsPatch,
    });
    return { available: true, bin: spec.resolvedBin || codexBin, version: String(out || '').trim().split(/\r?\n/)[0] || 'unknown' };
  } catch (err) {
    return { available: false, bin: spec.resolvedBin || codexBin, version: null, error: String(err?.code || err?.message || 'codex_binary_missing') };
  }
}

export function collectGitStat(cwd, opts = {}) {
  const execFn = opts.execFileSyncFn || execFileSync;
  const execOpts = { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
  try { execFn('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], execOpts); } catch {
    return { is_git_repo: false, status_short: '', diff_stat: '' };
  }
  let statusShort = '';
  let diffStat = '';
  try { statusShort = String(execFn('git', ['-C', cwd, 'status', '--short'], execOpts) || '').trim().slice(0, 4000); } catch {}
  try { diffStat = String(execFn('git', ['-C', cwd, 'diff', '--stat'], execOpts) || '').trim().slice(0, 4000); } catch {}
  return { is_git_repo: true, status_short: statusShort, diff_stat: diffStat };
}


function getPidLedgerPath(opts = {}) {
  const { stateDir, pathMod } = resolvePolicyPaths(opts);
  return { stateDir, ledgerPath: pathMod.join(stateDir, 'codex-active-pids.json') };
}

function readPidLedger(ledgerPath, fsMod) {
  try {
    if (!fsMod.existsSync(ledgerPath)) return {};
    const parsed = JSON.parse(fsMod.readFileSync(ledgerPath, 'utf8'));
    return isPlainObject(parsed?.entries) ? parsed.entries : {};
  } catch { return {}; }
}

function mutatePidLedger(opts, mutator) {
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const { stateDir, ledgerPath } = getPidLedgerPath(opts);
  const entries = readPidLedger(ledgerPath, fsMod);
  mutator(entries);
  try {
    fsMod.mkdirSync(stateDir, { recursive: true });
    const body = `${JSON.stringify({ schema: 1, entries }, null, 2)}\n`;
    const tmp = `${ledgerPath}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    if (typeof fsMod.renameSync === 'function') {
      fsMod.writeFileSync(tmp, body, 'utf8');
      fsMod.renameSync(tmp, ledgerPath);
    } else {
      fsMod.writeFileSync(ledgerPath, body, 'utf8');
    }
  } catch {}
}

export function recordActivePid(jobId, entry, opts = {}) {
  if (!jobId || !Number.isInteger(entry?.pid) || entry.pid <= 0) return;
  mutatePidLedger(opts, (entries) => { entries[jobId] = { jobId, ...entry }; });
}

export function removeActivePid(jobId, opts = {}) {
  if (!jobId) return;
  mutatePidLedger(opts, (entries) => { delete entries[jobId]; });
}

const REAP_STALE_WINDOW_MS = MAX_TIMEOUT_MS + 5 * 60_000;



function defaultIsCodexProcess(pid, platform, execFn = execFileSync) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const execOpts = { encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    if (platform === 'win32') {
      const out = String(execFn('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], execOpts) || '');
      return /codex/i.test(out);
    }
    const comm = String(execFn('ps', ['-o', 'comm=', '-p', String(pid)], execOpts) || '').trim();
    if (/codex/i.test(comm)) return true;
    if (/^node(?:\.exe)?$/i.test(path.basename(comm))) {
      const args = String(execFn('ps', ['-o', 'args=', '-p', String(pid)], execOpts) || '');
      return /\bcodex\b/i.test(args);
    }
    return false;
  } catch {
    return false;
  }
}

export async function reapStaleRecordedPids(opts = {}) {
  const fsMod = opts.fsMod || fs;
  const killFn = opts.killFn || process.kill;
  const spawnFn = opts.spawnFn || spawn;
  const execFn = opts.execFileSyncFn || execFileSync;
  const nowFn = opts.now || Date.now;
  const platform = opts.platform || process.platform;
  const registry = opts.jobRegistry || defaultActiveJobs;
  const currentServerPid = opts.serverPid ?? process.pid;
  const staleWindowMs = Number.isFinite(opts.staleWindowMs) ? Math.max(0, opts.staleWindowMs) : REAP_STALE_WINDOW_MS;
  const isAlive = opts.isPidAliveFn || ((p) => defaultIsPidAlive(p, killFn));
  const isCodexProc = opts.isCodexProcessFn || ((p, plat) => defaultIsCodexProcess(p, plat, execFn));
  const { stateDir, ledgerPath } = getPidLedgerPath(opts);

  if (!fsMod.existsSync(ledgerPath)) return { ok: true, reaped: [], removed: [], skipped: [] };
  const snapshot = readPidLedger(ledgerPath, fsMod);
  const reaped = [];
  const removed = [];
  const skipped = [];
  const now = nowFn();

  for (const [jobId, entry] of Object.entries(snapshot)) {
    if (registry.has(jobId)) continue;
    const ownerAlive = entry?.serverPid && entry.serverPid !== currentServerPid ? isAlive(entry.serverPid) : false;
    if (ownerAlive) continue;
    const childPid = Number(entry?.pid);
    const entryPlat = entry?.platform || platform;
    const startedAt = Number(entry?.startedAt || 0);
    const ageMs = startedAt > 0 ? now - startedAt : Infinity;
    if (ageMs < 0 || ageMs > staleWindowMs) {
      skipped.push({ jobId, pid: childPid || null, reason: 'expired_window' });
      removed.push(jobId);
      continue;
    }
    if (Number.isInteger(childPid) && childPid > 0 && isAlive(childPid)) {
      if (isCodexProc(childPid, entryPlat)) {
        await killProcessTree(childPid, { platform: entryPlat, killFn, spawnFn, killGraceMs: opts.killGraceMs });
        reaped.push({ jobId, pid: childPid, serverPid: entry?.serverPid || null });
      } else {
        skipped.push({ jobId, pid: childPid, reason: 'non_codex_pid_reused' });
      }
    }
    removed.push(jobId);
  }
  if (removed.length > 0) mutatePidLedger(opts, (entries) => { for (const id of removed) delete entries[id]; });
  return { ok: true, reaped, removed, skipped, ledgerPath, stateDir };
}

export function listActiveJobs(registry = defaultActiveJobs, nowFn = Date.now) {
  const now = nowFn();
  return [...registry.values()].map((job) => ({
    job_id: job.jobId,
    pid: job.pid || null,
    cwd: job.cwd,
    model: job.model,
    started_at: job.startedAt,
    elapsed_ms: Math.max(0, now - job.startedAt),
    status: job.status,
  }));
}

export function triggerJobKill(job, opts = {}) {
  if (!job.killPromise) {
    job.killPromise = killProcessTree(job.pid, {
      platform: job.platform || opts.platform || process.platform,
      killFn: job.killFn || opts.killFn || process.kill,
      spawnFn: job.spawnFn || opts.spawnFn || spawn,
      killGraceMs: opts.killGraceMs ?? job.killGraceMs,
      child: job.child,
    }).then((res) => { if (typeof job.onAfterKill === 'function') job.onAfterKill(res); return res; });
  }
  return job.killPromise;
}

export async function cancelJob(jobId, reason = 'cancelled', opts = {}) {
  const registry = opts.jobRegistry || defaultActiveJobs;
  const job = registry.get(jobId);
  if (!job) return { ok: false, error: 'job_not_found', job_id: jobId };
  job.cancelReason = job.cancelReason || reason;
  job.status = 'cancelling';
  const killResult = await triggerJobKill(job, opts);
  return { ok: true, job_id: jobId, pid: job.pid, reason: job.cancelReason, kill: killResult };
}

export async function killAllActiveJobs(reason = 'shutdown', opts = {}) {
  const registry = opts.jobRegistry || defaultActiveJobs;
  const results = await Promise.all([...registry.keys()].map((id) => cancelJob(id, reason, opts)));
  return { ok: true, count: results.length, killed: results };
}

function readAndValidateOutputFile(outPath, fsMod, mode = DEFAULT_REVIEW_MODE) {
  if (!fsMod.existsSync(outPath)) return { ok: false, details: ['Codex exited 0 without writing -o result.json'] };
  try {
    const parsed = JSON.parse(fsMod.readFileSync(outPath, 'utf8'));
    const v = validateReviewModePayload(mode, parsed);
    return v.valid ? { ok: true, value: v.value } : { ok: false, details: v.errors };
  } catch (err) {
    return { ok: false, details: [`Malformed JSON in result file: ${err?.message || err}`] };
  }
}

export function appendTelemetryReceipt(entry, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const { stateDir, pathMod } = resolvePolicyPaths(opts);
  try {
    fsMod.mkdirSync(stateDir, { recursive: true });
    fsMod.appendFileSync(pathMod.join(stateDir, 'codex-telemetry.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {}
}

export async function runCodexReview(params = {}, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const spawnFn = opts.spawnFn || spawn;
  const killFn = opts.killFn || process.kill;
  const nowFn = opts.now || Date.now;
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const registry = opts.jobRegistry || defaultActiveJobs;
  const activeSessions = opts.activeSessions || ACTIVE_REVIEW_SESSIONS;
  const codexBin = opts.codexBin || 'codex';
  const maxConcurrent = Number.isFinite(opts.maxConcurrentJobs) && opts.maxConcurrentJobs >= 1 ? Math.floor(opts.maxConcurrentJobs) : MAX_CONCURRENT_JOBS;

  if (typeof params.prompt !== 'string' || !params.prompt.trim()) return { ok: false, error: 'invalid_prompt', message: 'prompt must be a non-empty string' };
  const modeCheck = normalizeReviewMode(params.mode);
  if (!modeCheck.ok) {
    return { ok: false, error: 'invalid_review_mode', code: 'invalid_review_mode', mode: modeCheck.mode, message: `Invalid Codex review mode '${modeCheck.mode}'. Expected 'code_review' or 'analysis'.` };
  }
  const reviewMode = modeCheck.mode;

  const hasSessionId = params.session_id !== undefined && params.session_id !== null;
  let sessionId = null;
  if (hasSessionId) {
    sessionId = typeof params.session_id === 'string' ? params.session_id.trim() : '';
    if (!SESSION_ID_RE.test(sessionId)) {
      return { ok: false, error: 'invalid_session_id', code: 'invalid_session_id', message: `Invalid Codex session_id '${String(params.session_id || '')}'.` };
    }
  }
  const isResume = Boolean(sessionId);
  const isEphemeral = !isResume && params.ephemeral !== false;

  const access = evaluateRepoAccess(params.cwd, opts);
  if (!access.allowed) return { ok: false, error: access.code, message: access.reason, repo_access: access };

  const providerId = String(access.transport?.providerId || '').trim();
  if (providerId && !PROVIDER_ID_RE.test(providerId)) return { ok: false, error: 'invalid_provider_id', message: `Invalid model_provider '${providerId}'.`, repo_access: access };

  const filesCheck = validateFocusFiles(params.files, access.cwd, opts);
  if (!filesCheck.ok) {
    return {
      ok: false, error: filesCheck.error, path: filesCheck.path,
      ...(filesCheck.is_symlink ? { is_symlink: true } : {}),
      ...(filesCheck.hint ? { hint: filesCheck.hint } : {}),
      message: filesCheck.hint ? `Focus file resolves outside cwd: ${filesCheck.path}. ${filesCheck.hint}` : `Focus file resolves outside cwd: ${filesCheck.path}`,
    };
  }

  const { config } = readCodexConfig(opts);
  const modelCheck = validateModelId(params.model, config.model || DEFAULT_MODEL);
  if (!modelCheck.ok) {
    return { ok: false, error: 'invalid_model_id', model: modelCheck.model, message: `Invalid Codex model identifier: ${modelCheck.model}` };
  }
  const model = modelCheck.model;

  if (isResume) {
    const enforceReviewBudget = opts.enforceReviewBudget !== undefined ? Boolean(opts.enforceReviewBudget) : true;
    const bindingCheck = verifyCodexSessionBinding({
      session_id: sessionId, canonical_cwd: access.cwd, mode: reviewMode,
      provider_id: access.transport?.providerId || '', base_url: access.transport?.baseUrl || '',
    }, { ...opts, fsMod, enforceReviewBudget });
    if (!bindingCheck.ok) {
      if (bindingCheck.code === 'codex_resume_budget_exceeded') {
        return {
          ok: false, error: 'codex_resume_budget_exceeded', code: 'codex_resume_budget_exceeded', session_id: sessionId,
          resume_count: bindingCheck.resume_count ?? 0, cumulative_input_tokens: bindingCheck.cumulative_input_tokens ?? 0,
          hint: bindingCheck.hint, message: bindingCheck.message || bindingCheck.hint,
        };
      }
      let msg = bindingCheck.message;
      if (bindingCheck.code === 'session_mode_mismatch') {
        const boundMode = bindingCheck.binding?.mode || '';
        if (boundMode === 'analysis' || boundMode === 'code_review') {
          msg = `${msg} Pass mode: "${boundMode}" to resume this read-only session.`;
        } else if (boundMode === 'exec') {
          msg = `${msg} Use codex_resume in the bound worktree instead.`;
        }
      }
      return { ok: false, error: bindingCheck.code, code: bindingCheck.code, message: msg, session_id: sessionId };
    }
    if (activeSessions.has(sessionId)) {
      return { ok: false, error: 'session_busy', code: 'session_busy', message: `Codex session '${sessionId}' is already active.`, session_id: sessionId };
    }
  }

  if (registry.size >= maxConcurrent) {
    return { ok: false, error: 'codex_concurrency_limit', message: `Maximum concurrent Codex reviews reached (${registry.size}/${maxConcurrent}).`, active_jobs: registry.size, max_concurrent_jobs: maxConcurrent };
  }
  if (!probeCodexBinary({ ...opts, codexBin }).available) {
    return { ok: false, error: 'codex_binary_missing', message: `Codex CLI binary '${codexBin}' is not available.`, repo_access: access };
  }

  const rawEffort = sanitizeEffortToken(params.reasoning_effort || config.model_reasoning_effort || DEFAULT_REASONING_EFFORT, DEFAULT_REASONING_EFFORT);
  const effort = VALID_EFFORTS.has(rawEffort) ? rawEffort : DEFAULT_REASONING_EFFORT;
  const timeoutMs = resolveEffectiveTimeoutMs(params.timeout_sec, opts);
  const jobId = opts.jobId || `cdx-${crypto.randomBytes(6).toString('hex')}`;
  const startedAt = nowFn();
  const tmpDir = fsMod.mkdtempSync(path.join(opts.tmpBaseDir || os.tmpdir(), `maga-codex-job-${jobId}-`));
  const outPath = path.join(tmpDir, 'result.json');
  const schemaPath = resolveReviewSchemaPath(reviewMode, opts);
  const fullPrompt = buildCodexReviewPrompt(params.prompt, filesCheck.files, { mode: reviewMode, isResume, sessionId });

  const rawArgs = isResume
    ? ['exec', '-C', access.cwd, '--sandbox', 'read-only', 'resume', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"']
    : ['exec', '-m', model];
  if (providerId) rawArgs.push('-c', `model_provider="${providerId}"`);
  if (isResume) {
    rawArgs.push('-m', model, '-c', `model_reasoning_effort="${effort}"`, '--json', '--output-schema', schemaPath, '-o', outPath, sessionId, '-');
  } else {
    rawArgs.push('-c', `model_reasoning_effort="${effort}"`, '-c', 'approval_policy="never"', '--sandbox', 'read-only');
    if (isEphemeral) rawArgs.push('--ephemeral');
    rawArgs.push('--output-schema', schemaPath, '--json', '-o', outPath, '-C', access.cwd, '--', '-');
  }
  const spawnSpec = !opts.spawnFn || opts.resolveSpawnSpec ? resolveCodexSpawnSpec(codexBin, rawArgs, opts) : { command: codexBin, args: rawArgs, spawnOptsPatch: {} };
  const childEnv = opts.codexHome ? { ...env, CODEX_HOME: opts.codexHome } : { ...env };

  const jsonlAcc = createJsonlAccumulator();
  let stdoutLineBuf = '', stderrBuf = '', spawnError = null, timedOut = false, childExited = false, cleanupUnresolved = false, activeChild = null;
  if (isResume) activeSessions.add(sessionId);
  const job = { jobId, pid: null, cwd: access.cwd, model, startedAt, status: 'running', cancelReason: null, killPromise: null, child: null, platform, killFn, spawnFn, killGraceMs: opts.killGraceMs, onAfterKill: null };
  registry.set(jobId, job);

  try {
    const exitInfo = await new Promise((resolve) => {
      let settled = false, timeoutHandle = null, postKillTimer = null;
      const done = (info) => {
        if (settled) return;
        settled = true;
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (postKillTimer) clearTimeout(postKillTimer);
        resolve(info);
      };
      let child;
      try {
        child = spawnFn(spawnSpec.command, spawnSpec.args, { cwd: access.cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], detached: platform !== 'win32', windowsHide: true, ...spawnSpec.spawnOptsPatch });
      } catch (err) { spawnError = err; return done({ code: null, signal: null }); }
      activeChild = child;
      job.child = child;
      job.pid = Number.isInteger(child?.pid) ? child.pid : null;
      if (job.pid) recordActivePid(jobId, { pid: job.pid, pgid: job.pid, serverPid: opts.serverPid ?? process.pid, startedAt, platform }, opts);
      job.onAfterKill = (killRes) => {
        if (killRes?.killed === false && !childExited) cleanupUnresolved = true;
        if (settled || postKillTimer) return;
        postKillTimer = setTimeout(() => { try { child?.stdout?.destroy?.(); } catch {} try { child?.stderr?.destroy?.(); } catch {} done({ code: null, signal: 'SIGKILL' }); }, 15);
      };
      if (child.stdin) { child.stdin.on?.('error', () => {}); try { child.stdin.end?.(fullPrompt, 'utf8'); } catch {} }
      child.stdout?.on?.('data', (chunk) => {
        stdoutLineBuf += String(chunk);
        const parts = stdoutLineBuf.split(/\r?\n/);
        stdoutLineBuf = parts.pop() || '';
        for (const p of parts) consumeJsonlEvent(p, jsonlAcc);
      });
      child.stderr?.on?.('data', (chunk) => { if (stderrBuf.length < 4096) stderrBuf += String(chunk).slice(0, 4096 - stderrBuf.length); });
      child.once?.('error', (err) => { spawnError = err; done({ code: null, signal: null }); });
      child.once?.('exit', () => { childExited = true; });
      child.once?.('close', (code, signal) => { childExited = true; if (stdoutLineBuf) { consumeJsonlEvent(stdoutLineBuf, jsonlAcc); stdoutLineBuf = ''; } done({ code, signal }); });
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        job.cancelReason = job.cancelReason || 'timeout';
        job.status = 'timed_out';
        void triggerJobKill(job, opts);
      }, timeoutMs);
    });

    const parsedEvents = finalizeJsonlAccumulator(jsonlAcc);
    const { usage } = parsedEvents;
    const resolvedSessionId = isResume
      ? (parsedEvents.thread_id || sessionId)
      : (!isEphemeral && parsedEvents.thread_id && SESSION_ID_RE.test(parsedEvents.thread_id) ? parsedEvents.thread_id : null);

    const wallMs = Math.max(0, nowFn() - startedAt);
    const estimatedCostUsd = estimateCodexCostUsd(model, usage);
    const gitStat = collectGitStat(access.cwd, opts);
    const unresolvedNow = Boolean(cleanupUnresolved && !childExited);
    const sessionMeta = {
      mode: reviewMode,
      ...(resolvedSessionId ? { session_id: resolvedSessionId } : {}),
    };
    const fail = (error, extra = {}) => ({
      ok: false, error, job_id: jobId, ...sessionMeta, commands_run: parsedEvents.commands_run,
      wall_ms: wallMs, usage, estimated_cost_usd: estimatedCostUsd, git_stat: gitStat,
      ...(unresolvedNow ? { cleanup_unresolved: true } : {}), ...extra,
    });

    let result;
    if (spawnError) result = fail(spawnError.code === 'ENOENT' ? 'codex_binary_missing' : 'codex_spawn_failed', { message: redactMaskedOutput(spawnError.message || String(spawnError)) });
    else if (timedOut) result = fail('codex_timeout', { message: `Codex review timed out after ${timeoutMs}ms and process tree was terminated.` });
    else if (job.cancelReason) result = fail(job.cancelReason === 'mcp_disconnect' ? 'codex_aborted' : 'codex_cancelled', { reason: job.cancelReason });
    else if (exitInfo.code !== 0) {
      const failure = buildCodexExitFailure(stderrBuf, parsedEvents.error_messages, exitInfo);
      result = fail(failure.error, failure.extra);
    } else {
      const checked = readAndValidateOutputFile(outPath, fsMod, reviewMode);
      if (!checked.ok) {
        result = fail(reviewMode === 'analysis' ? 'invalid_analysis_schema' : 'invalid_review_schema', { details: checked.details });
      } else {
        let sessionBindingWarning = null;
        if (!isResume && !isEphemeral && resolvedSessionId) {
          try {
            const bindRes = recordCodexSessionBinding({
              session_id: resolvedSessionId, canonical_cwd: access.cwd, mode: reviewMode,
              provider_id: access.transport.providerId || '', base_url: access.transport.baseUrl || '',
              input_tokens: usage.input_tokens,
            }, { ...opts, fsMod, now: nowFn });
            if (bindRes && bindRes.ok === false) {
              sessionBindingWarning = `Session binding could not be persisted (${bindRes.error || 'write_failed'}); codex_review resume will fail closed for this session_id.`;
            }
          } catch (err) {
            sessionBindingWarning = `Session binding could not be persisted (${err?.code || err?.message || 'write_failed'}); codex_review resume will fail closed for this session_id.`;
          }
        } else if (isResume) {
          try {
            touchCodexSessionBinding(sessionId, { ...opts, fsMod, now: nowFn, incrementResume: true, addInputTokens: usage.input_tokens });
          } catch {}
        }
        const cmdLedger = reconcileObservedCommands(checked.value.commands_run, parsedEvents.commands_run);
        result = {
          ok: true,
          job_id: jobId,
          ...sessionMeta,
          ...(sessionBindingWarning ? { session_resumable: false, session_binding_warning: sessionBindingWarning } : {}),
          model,
          reasoning_effort: effort,
          ...checked.value,
          commands_run: cmdLedger.commands_run,
          ...(cmdLedger.commands_reported_unobserved.length > 0
            ? { commands_reported_unobserved: cmdLedger.commands_reported_unobserved }
            : {}),
          ...(sessionBindingWarning && reviewMode === 'analysis' ? { open_risks: [...checked.value.open_risks, sessionBindingWarning] } : {}),
          git_stat: gitStat,
          usage,
          estimated_cost_usd: estimatedCostUsd,
          wall_ms: wallMs,
          transport: access.transport,
        };
      }
    }

    appendTelemetryReceipt({
      ts: new Date(nowFn()).toISOString(),
      kind: reviewMode === 'analysis' ? 'analysis' : 'review',
      mode: reviewMode,
      resumed: isResume,
      job_id: jobId,
      session_id: resolvedSessionId,
      ok: result.ok,
      error: result.ok ? null : result.error,
      cwd: access.cwd,
      model,
      reasoning_effort: effort,
      provider_id: access.transport.providerId,
      is_third_party_relay: access.transport.isThirdPartyRelay,
      verdict: result.ok ? result.verdict : null,
      ...(reviewMode === 'analysis'
        ? { evidence_count: result.ok ? result.verified_evidence.length : 0 }
        : { findings_count: result.ok ? result.findings.length : 0 }),
      wall_ms: result.wall_ms,
      usage: result.usage,
      estimated_cost_usd: result.estimated_cost_usd,
    }, opts);
    if (result.ok) result = compactReviewResult(result, { ...opts, fsMod, now: nowFn });
    return result;
  } finally {
    if (cleanupUnresolved && !childExited && activeChild) {
      job.status = 'cleanup_unresolved';
      let lateCleaned = false;
      const lateClean = () => {
        if (lateCleaned) return;
        lateCleaned = true;
        if (isResume) activeSessions.delete(sessionId);
        registry.delete(jobId);
        removeActivePid(jobId, opts);
      };
      activeChild.once?.('exit', lateClean);
      activeChild.once?.('close', lateClean);
      if (childExited) lateClean();
    } else {
      if (isResume) activeSessions.delete(sessionId);
      registry.delete(jobId);
      removeActivePid(jobId, opts);
    }
    try { fsMod.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}
