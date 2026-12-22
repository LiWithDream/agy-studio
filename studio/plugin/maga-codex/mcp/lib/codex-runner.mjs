/**
 * AGY Studio Codex Review — Warm App-Server & Fallback Exec Runner, Schema Validation & Telemetry.
 * Pure Node built-ins + sibling ./lib modules only (I5 standalone plugin invariant).
 * Enforces I12 CoT privacy (never returns or logs internal reasoning traces).
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateRepoAccess, readCodexConfig, redactMaskedOutput, resolvePolicyPaths } from './codex-policy.mjs';
import {
  DEFAULT_ANALYSIS_SCHEMA_PATH, DEFAULT_REVIEW_MODE, DEFAULT_REVIEW_SCHEMA_PATH, VALID_REVIEW_MODES,
  buildCodexReviewPrompt, collectCompactDiff, computeVerdictWarnings, countBlockingFindings, normalizeReviewMode,
  reconcileObservedCommands, resolveReviewSchemaPath, validateAnalysisPayload, validateReviewModePayload, validateReviewPayload,
} from './codex-review-modes.mjs';
import {
  MAX_REVIEW_RESUME_ROUNDS, SESSION_ID_RE, appendReviewReceipt,
  computeReviewRepoFingerprint, recordCodexSessionBinding, recordReviewSessionUsage, verifyCodexSessionBinding,
} from './codex-sessions.mjs';
import { MAX_INLINE_FINDINGS, MAX_INLINE_REVIEW_CHARS, buildCodexExitFailure, classifyCodexExecFailure, compactReviewResult, validateFocusFiles } from './codex-review-output.mjs';
import {
  defaultIsPidAlive, killProcessTree, resolveCodexSpawnSpec, computeCodexConfigFingerprint,
  createCodexAppPool, createCodexMcpIpcClient, normalizeAppServerTokenUsage, resolveCodexMcpIpcPaths,
  consumeCodexToolClaim, runCodexSessionCliAction, computeReviewCommitSnapshot,
} from './core.gen.mjs';

export { DEFAULT_KILL_GRACE_MS, killProcessTree, resolveCodexExecutable, resolveCodexSpawnSpec } from './core.gen.mjs';
export { MAX_REVIEW_RESUME_ROUNDS, appendReviewReceipt, computeReviewRepoFingerprint, recordReviewSessionUsage };
export { MAX_INLINE_FINDINGS, MAX_INLINE_REVIEW_CHARS, classifyCodexExecFailure, compactReviewResult, validateFocusFiles };
export {
  DEFAULT_ANALYSIS_SCHEMA_PATH, DEFAULT_REVIEW_MODE, DEFAULT_REVIEW_SCHEMA_PATH, VALID_REVIEW_MODES,
  buildCodexReviewPrompt, computeVerdictWarnings, normalizeReviewMode, reconcileObservedCommands,
  resolveReviewSchemaPath, validateAnalysisPayload, validateReviewModePayload, validateReviewPayload,
};

export const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000, MIN_TIMEOUT_MS = 5_000, MAX_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_MODEL = 'gpt-6.2-sol', DEFAULT_REASONING_EFFORT = 'high', MAX_CONCURRENT_JOBS = 4, DEFAULT_WARM_IDLE_TTL_MS = 600_000;
export const MODEL_ID_RE = /^[A-Za-z0-9][\w.:-]{0,127}$/, PROVIDER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

export const defaultActiveJobs = new Map();
export const ACTIVE_JOBS = defaultActiveJobs;
export const ACTIVE_REVIEW_SESSIONS = new Set();
const LIVE_CONTROL_JOBS = new Map();
let sharedPoolState = null;
const sharedIpcClients = new Map();

const isPlainObject = (val) => Boolean(val) && typeof val === 'object' && !Array.isArray(val);
export const isValidDiffBase = base => base === undefined ||
  (typeof base === 'string' && base.length <= 128 && !base.startsWith('-') && /^[A-Za-z0-9._/@^~-]+$/.test(base));

export const sanitizeEffortToken = (val, fallback = DEFAULT_REASONING_EFFORT) => {
  const token = String(val || '').replace(/[\r\n"'`\\]/g, '').trim().toLowerCase() || fallback;
  return token === 'minimal' ? 'low' : token;
};
export const shouldUseWarmAppServer = (opts = {}) => opts.preferAppServer !== false && (!opts.spawnFn || opts.useAppServer === true);
export function shouldAutoArchiveCodexSession(opts = {}) {
  return opts.autoArchive !== false && String((opts.env ?? process.env)?.AGY_CODEX_AUTO_ARCHIVE ?? '').trim() !== '0';
}
export function canRunCodexArchiveCli(opts = {}) {
  return Boolean(typeof opts.execFileFn === 'function' || opts.autoArchive === true || (!opts.spawnFn && !opts.checkBinaryFn));
}
export const isPreSubmissionIncompatible = (err) => Boolean(err && err.preSubmission === true && err.code === 'app_server_incompatible');

export function buildJobSnapshot(job, instanceId = '') {
  const status = job.snapshotStatus || 'running', engine = job.engine || 'fallback_exec';
  const turnId = job.turnId || null, threadId = job.threadId || null, ephemeral = Boolean(job.ephemeral);
  const touchedFiles = (Array.isArray(job.touchedFiles) ? job.touchedFiles : []).map((f) => ({
    path: f.path, inScope: Boolean(f.inScope), protectedViolation: Boolean(f.protectedViolation),
  }));
  const scopeClean = job.scopeClean === false ? false : touchedFiles.every((f) => f.inScope && !f.protectedViolation);
  const canInterrupt = status === 'starting' || status === 'running';
  const canSteer = status === 'running' && engine === 'warm_app_server' && Boolean(turnId);
  const u = job.usage || {};
  return {
    instanceId: instanceId || job.instanceId || `mcp-${process.pid}`, jobId: job.jobId,
    conversationId: job.conversationId || '',
    parentConversationId: job.parentConversationId || '',
    rootConversationId: job.rootConversationId || '',
    kind: job.kind || 'review', mode: job.mode || 'code_review', status, engine, cwd: job.cwd || '',
    branch: job.branch || '', model: job.model || '', effort: job.effort || DEFAULT_REASONING_EFFORT,
    threadId, turnId, ephemeral, startedAt: job.startedAt, updatedAt: job.updatedAt || job.startedAt,
    finishedAt: job.finishedAt ?? null,
    ownedFiles: Array.isArray(job.ownedFiles) ? [...job.ownedFiles] : [], touchedFiles, scopeClean,
    liveViolationReason: job.liveViolationReason || '', lastCommand: job.lastCommand || '',
    commandsCount: job.commandsCount || 0, steerCount: job.steerCount || 0,
    lastSteerText: job.lastSteerText || '',
    usage: { input_tokens: Number(u.input_tokens) || 0, cached_input_tokens: Number(u.cached_input_tokens) || 0, output_tokens: Number(u.output_tokens) || 0, reasoning_output_tokens: Number(u.reasoning_output_tokens) || 0 },
    canSteer, canInterrupt, canOpenTui: !ephemeral && Boolean(threadId) && !canInterrupt,
  };
}

export async function dispatchControlCommandToJobs(msg, registry = LIVE_CONTROL_JOBS) {
  const jobId = typeof msg?.jobId === 'string' ? msg.jobId.trim() : '';
  const job = (jobId && registry.get(jobId)) || (jobId && LIVE_CONTROL_JOBS.get(jobId)) || null;
  if (!job) return { ok: false, code: 'job_not_found', message: 'Job is not active.' };
  if (msg.cmd === 'steer') {
    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    if (!text || text.length > 4000) return { ok: false, code: 'invalid_steer_text', message: 'Steer text must be 1..4000 chars.' };
    if (typeof job.steerFn !== 'function') return { ok: false, code: 'steer_unsupported', activeTurnId: job.turnId || null, message: 'Active job does not support live steer.' };
    return job.steerFn(text, typeof msg.expectedTurnId === 'string' ? msg.expectedTurnId.trim() : '');
  }
  if (msg.cmd === 'interrupt') {
    const reason = typeof msg.reason === 'string' && msg.reason.trim() ? msg.reason.trim().slice(0, 120) : 'user_interrupt';
    if (typeof job.interruptFn === 'function') return job.interruptFn(reason);
    job.interruptReason = job.interruptReason || reason; job.snapshotStatus = 'interrupted'; job.publishSnapshot?.();
    if (job.pid || job.child) await triggerJobKill(job);
    return { ok: true, jobId, status: 'interrupted' };
  }
  return { ok: false, code: 'unsupported_control_cmd', message: `Unsupported control cmd: ${String(msg?.cmd || '')}` };
}

export function createManagedIpcClient(opts = {}) {
  const fsUse = opts.fsImpl || opts.fsMod || fs, registry = opts.jobRegistry || LIVE_CONTROL_JOBS;
  const client = createCodexMcpIpcClient({
    instanceId: opts.instanceId, fsImpl: fsUse, netImpl: opts.netImpl, stateDir: opts.stateDir,
    homeDir: opts.homeDir,
    env: opts.env || process.env, platform: opts.platform || process.platform,
    onControlCommand: (msg) => dispatchControlCommandToJobs(msg, registry),
  });
  client.setSnapshotProvider(() => [...LIVE_CONTROL_JOBS.values()].filter((j) => j.instanceId === client.instanceId).map((j) => buildJobSnapshot(j, client.instanceId)));
  return client;
}

export function resolveSharedCodexRuntime(opts = {}) {
  const fsUse = opts.fsImpl || opts.fsMod || fs;
  const maxWorkers = Math.max(2, Number.isFinite(opts.maxConcurrentJobs) ? Math.floor(opts.maxConcurrentJobs) : MAX_CONCURRENT_JOBS);
  let appPool = opts.appPool || null;
  if (!appPool) {
    const spawnKey = opts.spawnFn || null;
    if (!sharedPoolState || sharedPoolState.spawnKey !== spawnKey) {
      if (sharedPoolState?.pool) void sharedPoolState.pool.closeAll().catch(() => {});
      sharedPoolState = {
        spawnKey,
        pool: createCodexAppPool({
          maxWorkers, idleTtlMs: opts.idleTtlMs ?? DEFAULT_WARM_IDLE_TTL_MS, codexBin: opts.codexBin || 'codex',
          codexHome: opts.codexHome, env: opts.env || process.env, platform: opts.platform || process.platform,
          spawnFn: opts.spawnFn, killFn: opts.killFn, killGraceMs: opts.killGraceMs,
          handshakeTimeoutMs: opts.handshakeTimeoutMs, interruptGraceMs: opts.interruptGraceMs, fsMod: fsUse,
        }),
      };
    }
    appPool = sharedPoolState.pool;
  }
  let ipcClient = opts.ipcClient || null;
  if (!ipcClient && opts.disableIpc !== true) {
    const resolvedPolicy = resolvePolicyPaths({ ...opts, fsMod: fsUse });
    const ipcPaths = resolveCodexMcpIpcPaths({ stateDir: opts.stateDir || resolvedPolicy.stateDir, homeDir: opts.homeDir, env: opts.env || process.env, platform: opts.platform || process.platform });
    const key = `${ipcPaths.stateDir}|${ipcPaths.sockPath}`;
    ipcClient = sharedIpcClients.get(key) || null;
    if (!ipcClient) {
      if (sharedIpcClients.size >= 4) { const k0 = sharedIpcClients.keys().next().value; sharedIpcClients.get(k0)?.close(); sharedIpcClients.delete(k0); }
      ipcClient = createManagedIpcClient({ ...opts, stateDir: ipcPaths.stateDir, fsImpl: fsUse });
      sharedIpcClients.set(key, ipcClient);
    }
  }
  return { appPool, ipcClient };
}

export async function closeSharedCodexRuntime() {
  const closing = [];
  if (sharedPoolState?.pool) { closing.push(sharedPoolState.pool.closeAll().catch(() => {})); sharedPoolState = null; }
  for (const client of sharedIpcClients.values()) { try { client.close(); } catch {} }
  sharedIpcClients.clear();
      await Promise.allSettled(closing);
}

export function registerLiveControlJob(job, ipcClient, nowFn = Date.now) {
  job.instanceId = ipcClient?.instanceId || job.instanceId || `mcp-${process.pid}`;
  job.snapshotStatus = job.snapshotStatus || 'starting';
  Object.assign(job, {
    steersApplied: job.steersApplied || [], steerCount: job.steerCount || 0,
    lastSteerText: job.lastSteerText || '',
    commandsCount: job.commandsCount || 0, lastCommand: job.lastCommand || '',
    touchedFiles: job.touchedFiles || [],
    ownedFiles: job.ownedFiles || [], liveViolationReason: job.liveViolationReason || '',
    usage: job.usage || { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
  });
  job.publishSnapshot = () => { job.updatedAt = nowFn(); try { ipcClient?.publishJobUpdate(buildJobSnapshot(job, job.instanceId)); } catch {} };
  LIVE_CONTROL_JOBS.set(job.jobId, job);
  job.publishSnapshot();
}
export const unregisterLiveControlJob = (jobId) => { LIVE_CONTROL_JOBS.delete(jobId); };

export async function runWarmCodexTurn({ job, pool, turnSpec, opts = {}, nowFn = Date.now, onProgress = null, onEventExtra = null, onCommandCompletedExtra = null }) {
  const earlyInterrupted = () => ({
    ok: false, interrupted: true, timedOut: false, archived: false, threadId: job.threadId || null, turnId: null,
    finalText: '', usage: normalizeAppServerTokenUsage(job.usage), commands_run: [], error_messages: [],
  });
  if (job.interruptReason || job.cancelReason) return earlyInterrupted();
  const configFingerprint = computeCodexConfigFingerprint({ codexBin: opts.codexBin || 'codex', codexHome: opts.codexHome || '', providerId: turnSpec.providerId || '', baseUrl: turnSpec.baseUrl || '' });
  const { worker, release } = await pool.acquire({ configFingerprint });
  let outcome;
  async function archive(threadId) {
    if (!threadId || turnSpec.ephemeral || !shouldAutoArchiveCodexSession(opts)) return false;
    try {
      if (typeof worker.archiveThread !== 'function' || !worker.isHealthy()) return false;
      const archRes = await worker.archiveThread(threadId, { timeoutMs: opts.archiveTimeoutMs ?? 3000 });
      return Boolean(archRes?.ok);
    } catch {
      return false;
    }
  }
  try {
    if (job.interruptReason || job.cancelReason) return earlyInterrupted();
    job.engine = 'warm_app_server';
    job.pid = Number.isInteger(worker?.pid) ? worker.pid : null;
    if (job.pid) recordActivePid(job.jobId, { pid: job.pid, pgid: job.pid, serverPid: opts.serverPid ?? process.pid, startedAt: job.startedAt, platform: job.platform }, opts);
    let activeHandle = null, pendingCancel = null, pendingInterrupt = null;
    const seenCmds = new Set();
    const safeProgress = (info) => { try { onProgress?.(info); } catch {} };

    job.cancelFn = async (reason) => {
      pendingCancel = reason || 'cancelled';
      if (activeHandle) { await activeHandle.interrupt(pendingCancel); return { killed: true, method: 'app_server_interrupt' }; }
      await worker.close();
      return { killed: true, method: 'app_server_close' };
    };
    job.interruptFn = async (reason) => {
      pendingInterrupt = reason || 'user_interrupt'; job.interruptReason = pendingInterrupt; job.snapshotStatus = 'interrupted'; job.publishSnapshot?.();
      await Promise.race([activeHandle ? activeHandle.interrupt(pendingInterrupt) : worker.close(), new Promise((r) => { const t = setTimeout(r, 4000); t.unref?.(); })]);
      return { ok: true, jobId: job.jobId, status: 'interrupted' };
    };
    job.steerFn = async (text, expectedTurnId) => {
      if (!activeHandle) return { ok: false, code: 'turn_not_active', activeTurnId: job.turnId || null, message: 'Turn is not active yet.' };
      const res = await activeHandle.steer(text, expectedTurnId);
      if (!res?.ok) return { ok: false, code: res?.code || 'steer_failed', activeTurnId: res?.activeTurnId ?? job.turnId ?? null, message: res?.message || 'Steer rejected.' };
      const clean = redactMaskedOutput(text).trim();
      job.steersApplied.push({ ts: nowFn(), turn_id: res.turnId || job.turnId, text: clean.slice(0, 500) });
      job.steerCount = job.steersApplied.length; job.lastSteerText = clean.slice(0, 160); job.publishSnapshot?.();
      safeProgress({ progress: job.commandsCount + job.steerCount, message: `Steer applied (${job.steerCount})` });
      return { ok: true, turnId: res.turnId || job.turnId };
    };

    job.snapshotStatus = 'starting'; job.publishSnapshot?.();
    outcome = await worker.runTurn(turnSpec, {
      onTurnActive: (handle) => {
        activeHandle = handle;
        if (handle.threadId) job.threadId = handle.threadId;
        if (handle.turnId) job.turnId = handle.turnId;
        if (pendingCancel || pendingInterrupt || job.liveViolationReason) { void handle.interrupt(pendingCancel || pendingInterrupt || job.liveViolationReason); return; }
        job.snapshotStatus = 'running'; job.publishSnapshot?.();
        safeProgress({ progress: 1, message: 'Codex warm turn active' });
      },
      onEvent: (ev) => {
        if (ev.threadId && !job.threadId) job.threadId = ev.threadId;
        if (ev.turnId && !job.turnId) job.turnId = ev.turnId;
        if (ev.usage) job.usage = { ...ev.usage };
        if (ev.command && (ev.method === 'item/started' || ev.method === 'item/completed')) {
          const cleanCmd = redactMaskedOutput(ev.command).trim();
          if (cleanCmd) {
            job.lastCommand = cleanCmd.slice(0, 500);
            if (!seenCmds.has(cleanCmd) && seenCmds.size < 128) seenCmds.add(cleanCmd);
            job.commandsCount = seenCmds.size;
            if (ev.method === 'item/started') safeProgress({ progress: job.commandsCount, message: `Running: ${cleanCmd.slice(0, 120)}` });
          }
        }
        onEventExtra?.(ev, () => activeHandle);
        job.publishSnapshot?.();
      },
      onCommandCompleted: (ev) => { onCommandCompletedExtra?.(ev, () => activeHandle); job.publishSnapshot?.(); },
    });
    const archived = await archive(outcome?.threadId || job.threadId);
    if (outcome.threadId) job.threadId = outcome.threadId;
    if (outcome.turnId) job.turnId = outcome.turnId;
    const usage = normalizeAppServerTokenUsage(outcome.usage);
    job.usage = usage;
    const observedCmds = [...new Set((outcome.commands_run || []).map((c) => redactMaskedOutput(String(c)).trim()).filter(Boolean))].slice(0, 128);
    job.commandsCount = observedCmds.length;
    if (observedCmds.length) job.lastCommand = observedCmds[observedCmds.length - 1].slice(0, 500);
    const errMsgs = (outcome.error_messages || []).map((e) => redactMaskedOutput(String(e)).trim().slice(0, 500)).filter(Boolean);
    return { ...outcome, archived, usage, commands_run: observedCmds, error_messages: errMsgs };
  } catch (error) {
    if (!outcome) await archive(job.threadId);
    throw error;
  } finally {
    job.steerFn = null; job.interruptFn = null; job.cancelFn = null;
    release();
  }
}

export function validateModelId(rawModel, fallback = DEFAULT_MODEL) {
  const candidate = rawModel !== undefined && rawModel !== null && rawModel !== '' ? rawModel : fallback;
  if (typeof candidate !== 'string' || !MODEL_ID_RE.test(candidate.trim())) return { ok: false, error: 'invalid_model', model: String(candidate) };
  return { ok: true, model: candidate.trim() };
}

export function resolveEffectiveTimeoutMs(timeoutSec, opts = {}) {
  if (Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) return Math.max(10, Math.round(opts.timeoutMs));
  const sec = Number(timeoutSec);
  return (!Number.isFinite(sec) || sec <= 0) ? DEFAULT_TIMEOUT_MS : Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(sec * 1000)));
}

export function estimateCodexCostUsd(model, usage = {}) {
  const rates = String(model || '').toLowerCase().includes('astra') ? { uncachedInput: 8.0, cachedInput: 0.8, output: 40.0 } : { uncachedInput: 2.0, cachedInput: 0.2, output: 10.0 };
  const input = Math.max(0, Number(usage.input_tokens) || 0), cached = Math.min(input, Math.max(0, Number(usage.cached_input_tokens) || 0));
  const uncached = Math.max(0, input - cached), output = Math.max(0, Number(usage.output_tokens) || 0);
  return Number(((uncached * rates.uncachedInput + cached * rates.cachedInput + output * rates.output) / 1_000_000).toFixed(6));
}

function extractUsageFromEvent(ev) {
  const raw = ev?.usage || ev?.response?.usage || ev?.token_usage || null;
  if (!raw || typeof raw !== 'object') return null;
  const input = Number(raw.input_tokens ?? raw.prompt_tokens ?? 0), cached = Number(raw.cached_input_tokens ?? raw.input_tokens_details?.cached_tokens ?? 0);
  const output = Number(raw.output_tokens ?? raw.completion_tokens ?? 0), reasoning = Number(raw.reasoning_output_tokens ?? raw.output_tokens_details?.reasoning_tokens ?? 0);
  if (![input, cached, output, reasoning].some((n) => Number.isFinite(n) && n > 0)) return null;
  const c0 = (n) => (Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0);
  return { input_tokens: c0(input), cached_input_tokens: c0(cached), output_tokens: c0(output), reasoning_output_tokens: c0(reasoning) };
}

export const createJsonlAccumulator = () => ({ thread_id: null, usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, _lastAnyUsage: null, _turnUsageCount: 0, _seenCmds: new Set(), commands_run: [], error_messages: [] });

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
      acc.usage.input_tokens += u.input_tokens; acc.usage.cached_input_tokens += u.cached_input_tokens;
      acc.usage.output_tokens += u.output_tokens; acc.usage.reasoning_output_tokens += u.reasoning_output_tokens;
    }
  }
  const item = ev.item;
  if (item && typeof item === 'object' && item.type !== 'reasoning' && item.type !== 'thinking') {
    if ((item.type === 'command_execution' || item.type === 'exec_command' || item.type === 'shell_command') && ev.type === 'item.completed') {
      const rawCmd = Array.isArray(item.command) ? item.command.join(' ') : typeof item.command === 'string' ? item.command : typeof item.cmd === 'string' ? item.cmd : '';
      const clean = redactMaskedOutput(rawCmd).trim();
      if (clean && !acc._seenCmds.has(clean) && acc.commands_run.length < 128) { acc._seenCmds.add(clean); acc.commands_run.push(clean); }
    }
  }
  if (ev.type === 'exec_command_end' && ev.command) {
    const clean = redactMaskedOutput(Array.isArray(ev.command) ? ev.command.join(' ') : String(ev.command)).trim();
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

export function parseJsonlEvents(input) {
  const acc = createJsonlAccumulator();
  for (const line of (Array.isArray(input) ? input : typeof input === 'string' ? input.split(/\r?\n/) : [])) consumeJsonlEvent(line, acc);
  return finalizeJsonlAccumulator(acc);
}

export function probeCodexBinary(opts = {}) {
  const codexBin = opts.codexBin || 'codex';
  if (typeof opts.checkBinaryFn === 'function') return opts.checkBinaryFn(codexBin, opts);
  const execFn = opts.execFileSyncFn || execFileSync;
  const spec = opts.execFileSyncFn ? { command: codexBin, args: ['--version'], spawnOptsPatch: {} } : resolveCodexSpawnSpec(codexBin, ['--version'], opts);
  try {
    const out = execFn(spec.command, spec.args, { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...spec.spawnOptsPatch });
    return { available: true, bin: spec.resolvedBin || codexBin, version: String(out || '').trim().split(/\r?\n/)[0] || 'unknown' };
  } catch (err) {
    return { available: false, bin: spec.resolvedBin || codexBin, version: null, error: String(err?.code || err?.message || 'codex_binary_missing') };
  }
}

export function collectGitStat(cwd, opts = {}) {
  const execFn = opts.execFileSyncFn || execFileSync;
  const execOpts = { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
  try { execFn('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], execOpts); } catch { return { is_git_repo: false, status_short: '', diff_stat: '' }; }
  let statusShort = '', diffStat = '';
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
    const body = `${JSON.stringify({ schema: 1, entries }, null, 2)}\n`, tmp = `${ledgerPath}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    if (typeof fsMod.renameSync === 'function') { fsMod.writeFileSync(tmp, body, 'utf8'); fsMod.renameSync(tmp, ledgerPath); }
    else fsMod.writeFileSync(ledgerPath, body, 'utf8');
  } catch {}
}
export function recordActivePid(jobId, entry, opts = {}) {
  if (jobId && Number.isInteger(entry?.pid) && entry.pid > 0) mutatePidLedger(opts, (entries) => { entries[jobId] = { jobId, ...entry }; });
}
export function removeActivePid(jobId, opts = {}) {
  if (jobId) mutatePidLedger(opts, (entries) => { delete entries[jobId]; });
}

const REAP_STALE_WINDOW_MS = MAX_TIMEOUT_MS + 5 * 60_000;
function defaultIsCodexProcess(pid, platform, execFn = execFileSync) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const execOpts = { encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    if (platform === 'win32') return /codex/i.test(String(execFn('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], execOpts) || ''));
    const comm = String(execFn('ps', ['-o', 'comm=', '-p', String(pid)], execOpts) || '').trim();
    if (/codex/i.test(comm)) return true;
    return /^node(?:\.exe)?$/i.test(path.basename(comm)) && /\bcodex\b/i.test(String(execFn('ps', ['-o', 'args=', '-p', String(pid)], execOpts) || ''));
  } catch { return false; }
}

export async function reapStaleRecordedPids(opts = {}) {
  const fsMod = opts.fsMod || fs, killFn = opts.killFn || process.kill, spawnFn = opts.spawnFn || spawn;
  const execFn = opts.execFileSyncFn || execFileSync, nowFn = opts.now || Date.now, platform = opts.platform || process.platform;
  const registry = opts.jobRegistry || defaultActiveJobs, currentServerPid = opts.serverPid ?? process.pid;
  const staleWindowMs = Number.isFinite(opts.staleWindowMs) ? Math.max(0, opts.staleWindowMs) : REAP_STALE_WINDOW_MS;
  const isAlive = opts.isPidAliveFn || ((p) => defaultIsPidAlive(p, killFn));
  const isCodexProc = opts.isCodexProcessFn || ((p, plat) => defaultIsCodexProcess(p, plat, execFn));
  const { stateDir, ledgerPath } = getPidLedgerPath(opts);
  if (!fsMod.existsSync(ledgerPath)) return { ok: true, reaped: [], removed: [], skipped: [] };
  const snapshot = readPidLedger(ledgerPath, fsMod), reaped = [], removed = [], skipped = [], now = nowFn();
  for (const [jobId, entry] of Object.entries(snapshot)) {
    if (registry.has(jobId) || (entry?.serverPid && entry.serverPid !== currentServerPid && isAlive(entry.serverPid))) continue;
    const childPid = Number(entry?.pid), entryPlat = entry?.platform || platform;
    const startedAt = Number(entry?.startedAt || 0), ageMs = startedAt > 0 ? now - startedAt : Infinity;
    if (ageMs < 0 || ageMs > staleWindowMs) { skipped.push({ jobId, pid: childPid || null, reason: 'expired_window' }); removed.push(jobId); continue; }
    if (Number.isInteger(childPid) && childPid > 0 && isAlive(childPid)) {
      if (isCodexProc(childPid, entryPlat)) {
        await killProcessTree(childPid, { platform: entryPlat, killFn, spawnFn, killGraceMs: opts.killGraceMs });
        reaped.push({ jobId, pid: childPid, serverPid: entry?.serverPid || null });
      } else skipped.push({ jobId, pid: childPid, reason: 'non_codex_pid_reused' });
    }
    removed.push(jobId);
  }
  if (removed.length > 0) mutatePidLedger(opts, (entries) => { for (const id of removed) delete entries[id]; });
  return { ok: true, reaped, removed, skipped, ledgerPath, stateDir };
}

export function listActiveJobs(registry = defaultActiveJobs, nowFn = Date.now) {
  const now = nowFn();
  return [...registry.values()].map((job) => ({ job_id: job.jobId, pid: job.pid || null, cwd: job.cwd, model: job.model, started_at: job.startedAt, elapsed_ms: Math.max(0, now - job.startedAt), status: job.status }));
}

export function triggerJobKill(job, opts = {}) {
  if (!job.killPromise) {
    job.killPromise = killProcessTree(job.pid, {
      platform: job.platform || opts.platform || process.platform,
      killFn: job.killFn || opts.killFn || process.kill,
      spawnFn: job.spawnFn || opts.spawnFn || spawn, killGraceMs: opts.killGraceMs ?? job.killGraceMs,
      child: job.child,
    }).then((res) => { if (typeof job.onAfterKill === 'function') job.onAfterKill(res); return res; });
  }
  return job.killPromise;
}

export async function cancelJob(jobId, reason = 'cancelled', opts = {}) {
  const registry = opts.jobRegistry || defaultActiveJobs, job = registry.get(jobId);
  if (!job) return { ok: false, error: 'job_not_found', job_id: jobId };
  job.cancelReason = job.cancelReason || reason; job.status = 'cancelling'; job.snapshotStatus = 'cancelled'; job.publishSnapshot?.();
  const killResult = typeof job.cancelFn === 'function' ? await job.cancelFn(job.cancelReason) : ((job.pid || job.child) ? await triggerJobKill(job, opts) : { killed: true, method: 'pre_start' });
  return { ok: true, job_id: jobId, pid: job.pid, reason: job.cancelReason, kill: killResult };
}

export async function killAllActiveJobs(reason = 'shutdown', opts = {}) {
  const registry = opts.jobRegistry || defaultActiveJobs;
  const results = await Promise.all([...registry.keys()].map((id) => cancelJob(id, reason, opts)));
  if (reason === 'shutdown' || reason === 'mcp_disconnect' || String(reason).startsWith('signal_')) await closeSharedCodexRuntime();
  return { ok: true, count: results.length, killed: results };
}

function validateOutput(raw, validate) {
  const v = validate(JSON.parse(raw));
  return v.valid ? { ok: true, value: v.value } : { ok: false, details: v.errors };
}

export function readAndValidateOutputFile(outPath, fsMod, validate) {
  if (!fsMod.existsSync(outPath)) return { ok: false, details: ['Codex exited 0 without writing -o result.json'] };
  try { return validateOutput(fsMod.readFileSync(outPath, 'utf8'), validate); }
  catch (err) { return { ok: false, details: [`Malformed JSON in result file: ${err?.message || err}`] }; }
}

export function parseAndValidateWarmText(rawText, validate) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return { ok: false, details: ['Codex warm turn completed without final JSON output'] };
  try { return validateOutput(trimmed, validate); }
  catch (err) { return { ok: false, details: [`Malformed JSON in warm turn output: ${err?.message || err}`] }; }
}

export function appendTelemetryReceipt(entry, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs, { stateDir, pathMod } = resolvePolicyPaths(opts);
  try { fsMod.mkdirSync(stateDir, { recursive: true }); fsMod.appendFileSync(pathMod.join(stateDir, 'codex-telemetry.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8'); } catch {}
}

// Reviews may release on exit. Writes retain the lease until stdio closes and the final audit runs.
export async function runFallbackProcess(job, spawnSpec, childEnv, fullPrompt, timeoutMs, opts, state, watchExit = false) {
  const { jobId, platform, startedAt, spawnFn } = job;
  let spawnError = null, timedOut = false, stderrBuf = '';
  const jsonlAcc = createJsonlAccumulator();
  let stdoutLineBuf = '';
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
      child = spawnFn(spawnSpec.command, spawnSpec.args, {
        cwd: job.cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'],
        detached: platform !== 'win32', windowsHide: true, ...spawnSpec.spawnOptsPatch,
      });
    } catch (err) { spawnError = err; return done({ code: null, signal: null }); }
    job.child = child;
    job.pid = Number.isInteger(child?.pid) ? child.pid : null;
    if (job.pid) recordActivePid(jobId, { pid: job.pid, pgid: job.pid, serverPid: opts.serverPid ?? process.pid, startedAt, platform }, opts);
    job.onAfterKill = (killRes) => {
      if (killRes?.killed === false && !state.closed) state.unresolved = true;
      if (settled || postKillTimer) return;
      postKillTimer = setTimeout(() => {
        try { child?.stdout?.destroy?.(); } catch {}
        try { child?.stderr?.destroy?.(); } catch {}
        done({ code: null, signal: 'SIGKILL' });
      }, 15);
    };
    if (child.stdin) {
      child.stdin.on?.('error', () => {});
      try { child.stdin.end?.(fullPrompt, 'utf8'); } catch {}
    }
    child.stdout?.on?.('data', (chunk) => {
      stdoutLineBuf += String(chunk);
      const parts = stdoutLineBuf.split(/\r?\n/);
      stdoutLineBuf = parts.pop() || '';
      for (const p of parts) consumeJsonlEvent(p, jsonlAcc);
      if (jsonlAcc.thread_id) job.threadId = jsonlAcc.thread_id;
      job.commandsCount = jsonlAcc.commands_run.length;
      if (jsonlAcc.commands_run.length) job.lastCommand = jsonlAcc.commands_run[jsonlAcc.commands_run.length - 1];
      job.publishSnapshot();
    });
    child.stderr?.on?.('data', (chunk) => { if (stderrBuf.length < 4096) stderrBuf += String(chunk).slice(0, 4096 - stderrBuf.length); });
    child.once?.('error', (err) => { spawnError = err; done({ code: null, signal: null }); });
    if (watchExit) child.once?.('exit', () => { state.closed = true; });
    child.once?.('close', (code, signal) => {
      state.closed = true;
      if (stdoutLineBuf) consumeJsonlEvent(stdoutLineBuf, jsonlAcc);
      done({ code, signal });
    });
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      job.cancelReason = job.cancelReason || 'timeout';
      job.status = 'timed_out';
      void triggerJobKill(job, opts);
    }, timeoutMs);
  });
  return { exitInfo, spawnError, timedOut, stderrBuf, parsedEvents: finalizeJsonlAccumulator(jsonlAcc) };
}

export async function runCodexReview(params = {}, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs, spawnFn = opts.spawnFn || spawn, killFn = opts.killFn || process.kill;
  const nowFn = opts.now || Date.now, env = opts.env || process.env, platform = opts.platform || process.platform;
  const registry = opts.jobRegistry || defaultActiveJobs, activeSessions = opts.activeSessions || ACTIVE_REVIEW_SESSIONS, codexBin = opts.codexBin || 'codex';
  const maxConcurrent = Number.isFinite(opts.maxConcurrentJobs) && opts.maxConcurrentJobs >= 1 ? Math.floor(opts.maxConcurrentJobs) : MAX_CONCURRENT_JOBS;

  if (typeof params.prompt !== 'string' || !params.prompt.trim()) return { ok: false, error: 'invalid_prompt', message: 'prompt must be a non-empty string' };
  if (!isValidDiffBase(params.diff_base)) return { ok: false, error: 'invalid_diff_base', code: 'invalid_diff_base' };
  const modeCheck = normalizeReviewMode(params.mode);
  if (!modeCheck.ok) return { ok: false, error: 'invalid_review_mode', code: 'invalid_review_mode', mode: modeCheck.mode, message: `Invalid Codex review mode '${modeCheck.mode}'. Expected 'code_review' or 'analysis'.` };
  const reviewMode = modeCheck.mode;
  const validateReview = parsed => validateReviewModePayload(reviewMode, parsed);

  let sessionId = null;
  if (params.session_id !== undefined && params.session_id !== null) {
    sessionId = typeof params.session_id === 'string' ? params.session_id.trim() : '';
    if (!SESSION_ID_RE.test(sessionId)) return { ok: false, error: 'invalid_session_id', code: 'invalid_session_id', message: `Invalid Codex session_id '${String(params.session_id || '')}'.` };
  }
  const isResume = Boolean(sessionId), isEphemeral = !isResume && (params.ephemeral !== undefined ? Boolean(params.ephemeral) : reviewMode === 'analysis');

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
  const { config } = readCodexConfig(opts), modelCheck = validateModelId(params.model, config.model || DEFAULT_MODEL);
  if (!modelCheck.ok) return { ok: false, error: 'invalid_model_id', model: modelCheck.model, message: `Invalid Codex model identifier: ${modelCheck.model}` };
  const model = modelCheck.model;

  if (isResume) {
    const enforceReviewBudget = opts.enforceReviewBudget !== undefined ? Boolean(opts.enforceReviewBudget) : true;
    const bindingCheck = verifyCodexSessionBinding({ session_id: sessionId, canonical_cwd: access.cwd, mode: reviewMode, provider_id: access.transport?.providerId || '', base_url: access.transport?.baseUrl || '' }, { ...opts, fsMod, enforceReviewBudget });
    if (!bindingCheck.ok) {
      if (bindingCheck.code === 'codex_resume_budget_exceeded') {
        return { ok: false, error: 'codex_resume_budget_exceeded', code: 'codex_resume_budget_exceeded', session_id: sessionId, resume_count: bindingCheck.resume_count ?? 0, cumulative_input_tokens: bindingCheck.cumulative_input_tokens ?? 0, escalate: bindingCheck.escalate || 'review-opus', hint: bindingCheck.hint, message: bindingCheck.message || bindingCheck.hint };
      }
      let msg = bindingCheck.message;
      const boundMode = bindingCheck.code === 'session_mode_mismatch' ? (bindingCheck.binding?.mode || '') : '';
      if (boundMode === 'analysis' || boundMode === 'code_review') msg = `${msg} Pass mode: "${boundMode}" to resume this read-only session.`;
      else if (boundMode === 'exec') msg = `${msg} Use codex_resume in the bound worktree instead.`;
      return { ok: false, error: bindingCheck.code, code: bindingCheck.code, message: msg, session_id: sessionId };
    }
    if (activeSessions.has(sessionId)) return { ok: false, error: 'session_busy', code: 'session_busy', message: `Codex session '${sessionId}' is already active.`, session_id: sessionId };
  }

  if (registry.size >= maxConcurrent) return { ok: false, error: 'codex_concurrency_limit', message: `Maximum concurrent Codex reviews reached (${registry.size}/${maxConcurrent}).`, active_jobs: registry.size, max_concurrent_jobs: maxConcurrent };
  if (!probeCodexBinary({ ...opts, codexBin }).available) return { ok: false, error: 'codex_binary_missing', message: `Codex CLI binary '${codexBin}' is not available.`, repo_access: access };

  const rawEffort = sanitizeEffortToken(params.reasoning_effort || DEFAULT_REASONING_EFFORT, DEFAULT_REASONING_EFFORT);
  const effort = VALID_EFFORTS.has(rawEffort) ? rawEffort : DEFAULT_REASONING_EFFORT;
  const timeoutMs = resolveEffectiveTimeoutMs(params.timeout_sec, opts), jobId = opts.jobId || `cdx-${crypto.randomBytes(6).toString('hex')}`;
  const startedAt = nowFn(), schemaPath = resolveReviewSchemaPath(reviewMode, opts);
  const autoDiff = reviewMode === 'code_review' && params.diff_base !== 'none' && opts.skipAutoDiff !== true;
  const preFp = autoDiff ? computeReviewRepoFingerprint(access.cwd, { ...opts, fsMod, platform }) : null;
  let preCommitSnap = null;
  if (autoDiff) {
    try {
      preCommitSnap = computeReviewCommitSnapshot(preFp?.canonical_cwd || access.cwd, {
        diffBase: params.diff_base ?? 'HEAD',
        files: filesCheck.files,
        scopeBaseDir: access.cwd,
        fsMod,
        platform,
      });
    } catch {}
  }
  const diff = autoDiff ? collectCompactDiff(access.cwd, params.diff_base ?? 'HEAD', filesCheck.files, opts) : '';
  const fullPrompt = buildCodexReviewPrompt(params.prompt, filesCheck.files, { mode: reviewMode, isResume, sessionId, diff });
  const tryWarm = shouldUseWarmAppServer(opts), { appPool, ipcClient } = resolveSharedCodexRuntime({ ...opts, fsMod, maxConcurrentJobs: maxConcurrent });

  let tmpDir = null, spawnError = null, timedOut = false;
  const processState = {};
  if (isResume) activeSessions.add(sessionId);
  const claimStateDir = opts.stateDir
    || (typeof env?.AGY_STUDIO_STATE_DIR === 'string' && env.AGY_STUDIO_STATE_DIR.trim())
    || resolvePolicyPaths(opts).stateDir;
  const claim = opts.conversationId
    ? {
      conversationId: opts.conversationId,
      parentConversationId: opts.parentConversationId || '',
      rootConversationId: opts.rootConversationId || '',
    }
    : consumeCodexToolClaim(
      { tool: 'codex_review', cwd: access.cwd, prompt: params.prompt, sessionId: sessionId || '' },
      { stateDir: claimStateDir, homeDir: opts.homeDir, env, platform, fsImpl: fsMod, now: nowFn },
    );
  const job = {
    jobId, pid: null, cwd: access.cwd, branch: '', kind: reviewMode === 'analysis' ? 'analysis' : 'review',
    conversationId: claim?.conversationId || '',
    parentConversationId: claim?.parentConversationId || '',
    rootConversationId: claim?.rootConversationId || '',
    mode: reviewMode,
    engine: tryWarm ? 'warm_app_server' : 'fallback_exec', model, effort, threadId: sessionId || null,
    turnId: null, ephemeral: isEphemeral,
    startedAt, updatedAt: startedAt, finishedAt: null, status: 'running', snapshotStatus: 'starting',
    cancelReason: null, interruptReason: null,
    killPromise: null, child: null, platform, killFn, spawnFn, killGraceMs: opts.killGraceMs, onAfterKill: null,
  };
  registry.set(jobId, job);
  registerLiveControlJob(job, ipcClient, nowFn);

  try {
    let parsedEvents = null, checked = null, exitInfo = { code: 0, signal: null }, ranWarm = false;
    let archivedViaWarm = false;
    if (tryWarm && !job.interruptReason && !job.cancelReason) {
      let outputSchema = null;
      try { outputSchema = JSON.parse(fsMod.readFileSync(schemaPath, 'utf8')); } catch {}
      try {
        const warmOut = await runWarmCodexTurn({
          job, pool: appPool, opts: { ...opts, fsMod }, nowFn, onProgress: opts.onProgress,
          turnSpec: { cwd: access.cwd, resumeThreadId: isResume ? sessionId : null, ephemeral: isEphemeral, model, effort, providerId: providerId || null, baseUrl: access.transport?.baseUrl || '', sandbox: 'read-only', prompt: fullPrompt, outputSchema, timeoutMs },
        });
        ranWarm = true;
        archivedViaWarm = warmOut.archived;
        parsedEvents = { thread_id: warmOut.threadId, usage: warmOut.usage, commands_run: warmOut.commands_run, error_messages: warmOut.error_messages };
        if (warmOut.timedOut) timedOut = true;
        else if (!warmOut.ok && !job.cancelReason && !warmOut.interrupted && !job.interruptReason) exitInfo = { code: 1, signal: null };
        else if (warmOut.ok) checked = parseAndValidateWarmText(warmOut.finalText, validateReview);
      } catch (err) {
        if (!isPreSubmissionIncompatible(err)) {
          ranWarm = true;
          parsedEvents = { thread_id: job.threadId, usage: job.usage, commands_run: [], error_messages: [redactMaskedOutput(String(err?.message || err)).slice(0, 500)] };
          exitInfo = { code: 1, signal: null };
        }
      }
    }

    if (!ranWarm && !job.interruptReason && !job.cancelReason && isResume && canRunCodexArchiveCli(opts)) {
      await runCodexSessionCliAction('unarchive', sessionId, { ...opts, codexBin, env });
    }
    if (!ranWarm && !job.interruptReason && !job.cancelReason) {
      job.engine = 'fallback_exec'; job.snapshotStatus = 'running'; job.publishSnapshot();
      tmpDir = fsMod.mkdtempSync(path.join(opts.tmpBaseDir || os.tmpdir(), `maga-codex-job-${jobId}-`));
      const outPath = path.join(tmpDir, 'result.json');
      const rawArgs = isResume ? ['exec', '-C', access.cwd, '--sandbox', 'read-only', 'resume', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"'] : ['exec', '-m', model];
      if (providerId) rawArgs.push('-c', `model_provider="${providerId}"`);
      if (isResume) rawArgs.push('-m', model, '-c', `model_reasoning_effort="${effort}"`, '--json', '--output-schema', schemaPath, '-o', outPath, sessionId, '-');
      else {
        rawArgs.push('-c', `model_reasoning_effort="${effort}"`, '-c', 'approval_policy="never"', '--sandbox', 'read-only');
        if (isEphemeral) rawArgs.push('--ephemeral');
        rawArgs.push('--output-schema', schemaPath, '--json', '-o', outPath, '-C', access.cwd, '--', '-');
      }
      const spawnSpec = !opts.spawnFn || opts.resolveSpawnSpec ? resolveCodexSpawnSpec(codexBin, rawArgs, opts) : { command: codexBin, args: rawArgs, spawnOptsPatch: {} };
      const childEnv = opts.codexHome ? { ...env, CODEX_HOME: opts.codexHome } : { ...env };
      let stderrBuf;
      ({ exitInfo, spawnError, timedOut, parsedEvents, stderrBuf } = await runFallbackProcess(
        job, spawnSpec, childEnv, fullPrompt, timeoutMs, opts, processState, true
      ));
      parsedEvents._stderr = stderrBuf;
      if (!spawnError && !timedOut && !job.cancelReason && !job.interruptReason && exitInfo.code === 0) checked = readAndValidateOutputFile(outPath, fsMod, validateReview);
    }

    if (!parsedEvents) {
      parsedEvents = { thread_id: job.threadId, usage: normalizeAppServerTokenUsage(job.usage), commands_run: [], error_messages: [] };
    }

    const { usage } = parsedEvents;
    job.usage = usage;
    const resolvedSessionId = isResume ? (parsedEvents.thread_id || sessionId) : (!isEphemeral && parsedEvents.thread_id && SESSION_ID_RE.test(parsedEvents.thread_id) ? parsedEvents.thread_id : null);
    if (resolvedSessionId) job.threadId = resolvedSessionId;
    if (!isEphemeral && resolvedSessionId && !spawnError && !archivedViaWarm
        && shouldAutoArchiveCodexSession(opts) && canRunCodexArchiveCli(opts)) {
      await runCodexSessionCliAction('archive', resolvedSessionId, { ...opts, codexBin, env });
    }

    const wallMs = Math.max(0, nowFn() - startedAt), estimatedCostUsd = estimateCodexCostUsd(model, usage);
    const gitStat = collectGitStat(access.cwd, opts), unresolvedNow = Boolean(processState.unresolved && !processState.closed), steersApplied = job.steersApplied;
    const sessionMeta = { mode: reviewMode, ...(resolvedSessionId ? { session_id: resolvedSessionId } : {}), ...(steersApplied.length ? { steers_applied: steersApplied } : {}) };
    const fail = (error, extra = {}) => ({
      ok: false, error, job_id: jobId, ...sessionMeta, commands_run: parsedEvents.commands_run,
      wall_ms: wallMs, usage, estimated_cost_usd: estimatedCostUsd, git_stat: gitStat,
      ...(unresolvedNow ? { cleanup_unresolved: true } : {}), ...extra,
    });

    let result;
    if (spawnError) result = fail(spawnError.code === 'ENOENT' ? 'codex_binary_missing' : 'codex_spawn_failed', { message: redactMaskedOutput(spawnError.message || String(spawnError)) });
    else if (timedOut) result = fail('codex_timeout', { message: `Codex review timed out after ${timeoutMs}ms and process tree was terminated.` });
    else if (job.cancelReason) result = fail(job.cancelReason === 'mcp_disconnect' ? 'codex_aborted' : 'codex_cancelled', { reason: job.cancelReason });
    else if (job.interruptReason) result = fail('codex_interrupted', { reason: job.interruptReason });
    else if (exitInfo.code !== 0 || !checked) {
      const failure = buildCodexExitFailure(parsedEvents._stderr || '', parsedEvents.error_messages, exitInfo.code !== 0 ? exitInfo : { code: 1, signal: null });
      result = fail(failure.error, failure.extra);
    } else if (!checked.ok) {
      result = fail(reviewMode === 'analysis' ? 'invalid_analysis_schema' : 'invalid_review_schema', { details: checked.details });
    } else {
      let sessionBindingWarning = null, sessionUsageWarning = null;
      if (!isResume && !isEphemeral && resolvedSessionId) {
        try {
          const bindRes = recordCodexSessionBinding({ session_id: resolvedSessionId, canonical_cwd: access.cwd, mode: reviewMode, provider_id: access.transport.providerId || '', base_url: access.transport.baseUrl || '',
            input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, estimated_cost_usd: estimatedCostUsd }, { ...opts, fsMod, now: nowFn });
          if (bindRes && bindRes.ok === false) sessionBindingWarning = `Session binding could not be persisted (${bindRes.error || 'write_failed'}); codex_review resume will fail closed for this session_id.`;
        } catch (err) { sessionBindingWarning = `Session binding could not be persisted (${err?.code || err?.message || 'write_failed'}); codex_review resume will fail closed for this session_id.`; }
      } else if (isResume) {
        try {
          const uRes = (opts.recordReviewSessionUsageFn || recordReviewSessionUsage)(sessionId, { ...opts, fsMod, now: nowFn,
            addInputTokens: usage.input_tokens, addOutputTokens: usage.output_tokens, addCostUsd: estimatedCostUsd });
          if (uRes && uRes.ok === false) sessionUsageWarning = `Session resume usage could not be persisted (${uRes.error || 'write_failed'}); resume budget accounting may be incomplete.`;
        } catch (err) { sessionUsageWarning = `Session resume usage could not be persisted (${err?.code || err?.message || 'write_failed'}); resume budget accounting may be incomplete.`; }
      }
      const verdictWarnings = computeVerdictWarnings(reviewMode, checked.value);
      const findingsCount = reviewMode === 'analysis' ? 0 : checked.value.findings.length;
      const blockingCount = reviewMode === 'analysis' ? 0 : countBlockingFindings(checked.value.findings);
      const postFp = computeReviewRepoFingerprint(access.cwd, { ...opts, fsMod, platform });
      const fpDrifted = Boolean(
        preFp?.content_fingerprint && postFp.content_fingerprint &&
        (preFp.head_sha !== postFp.head_sha || preFp.content_fingerprint !== postFp.content_fingerprint)
      );
      let postCommitSnap = null;
      if (reviewMode === 'code_review' && checked.value.verdict === 'APPROVE' && blockingCount === 0 && params.diff_base !== 'none') {
        try {
          postCommitSnap = computeReviewCommitSnapshot(postFp.canonical_cwd || access.cwd, {
            diffBase: params.diff_base ?? 'HEAD',
            files: filesCheck.files,
            scopeBaseDir: access.cwd,
            fsMod,
            platform,
          });
        } catch {}
      }
      const treeDrifted = Boolean(
        preCommitSnap?.tree_sha && postCommitSnap?.tree_sha &&
        (preCommitSnap.tree_sha !== postCommitSnap.tree_sha || preCommitSnap.reviewed_base_sha !== postCommitSnap.reviewed_base_sha)
      );
      const drifted = fpDrifted || treeDrifted;
      if (drifted) {
        verdictWarnings.push('worktree_drifted_during_review');
      } else {
        let commitSnap = null;
        if (
          postCommitSnap &&
          preCommitSnap?.tree_sha &&
          postCommitSnap.tree_sha === preCommitSnap.tree_sha &&
          postCommitSnap.reviewed_base_sha === preCommitSnap.reviewed_base_sha &&
          postCommitSnap.reviewed_patch_id
        ) {
          commitSnap = {
            reviewer: 'codex',
            ...(postCommitSnap.repo_common_dir ? { repo_common_dir: postCommitSnap.repo_common_dir } : {}),
            ...(postCommitSnap.reviewed_base_sha ? { reviewed_base_sha: postCommitSnap.reviewed_base_sha } : {}),
            ...(postCommitSnap.tree_sha ? { tree_sha: postCommitSnap.tree_sha } : {}),
            ...(postCommitSnap.reviewed_patch_id ? { reviewed_patch_id: postCommitSnap.reviewed_patch_id } : {}),
            ...(Array.isArray(postCommitSnap.scoped_files) && postCommitSnap.scoped_files.length ? { scoped_files: postCommitSnap.scoped_files } : {}),
          };
        }
        appendReviewReceipt({
          job_id: jobId, ...postFp, mode: reviewMode, verdict: checked.value.verdict,
          canonical_cwd: postFp.canonical_cwd || access.cwd, findings_count: findingsCount,
          blocking_count: blockingCount, ...(commitSnap || {}), ts: nowFn(),
        }, { ...opts, fsMod, platform });
      }
      const cmdLedger = reconcileObservedCommands(checked.value.commands_run, parsedEvents.commands_run);
      result = {
        ok: true, job_id: jobId, ...sessionMeta, model, reasoning_effort: effort, ...checked.value,
        ...(drifted ? {
          verdict: 'HOLD', receipt_credited: false,
          summary: `Repository contents changed during review. ${checked.value.summary}`,
        } : {}),
        commands_run: cmdLedger.commands_run,
        ...(sessionBindingWarning ? { session_resumable: false, session_binding_warning: sessionBindingWarning } : {}),
        ...(sessionUsageWarning ? { session_usage_warning: sessionUsageWarning } : {}),
        ...(verdictWarnings.length > 0 ? { verdict_warnings: verdictWarnings } : {}),
        ...(cmdLedger.commands_reported_unobserved.length > 0 ? { commands_reported_unobserved: cmdLedger.commands_reported_unobserved } : {}),
        ...(sessionBindingWarning && reviewMode === 'analysis' ? { open_risks: [...checked.value.open_risks, sessionBindingWarning] } : {}),
        git_stat: gitStat, usage, estimated_cost_usd: estimatedCostUsd, wall_ms: wallMs,
        transport: access.transport,
      };
    }

    job.finishedAt = nowFn();
    job.snapshotStatus = timedOut ? 'timed_out' : job.cancelReason ? 'cancelled' : job.interruptReason ? 'interrupted' : result.ok ? 'completed' : 'failed';
    job.publishSnapshot();
    appendTelemetryReceipt({
      ts: new Date(nowFn()).toISOString(), kind: reviewMode === 'analysis' ? 'analysis' : 'review',
      mode: reviewMode,
      resumed: isResume, job_id: jobId, session_id: resolvedSessionId, engine: job.engine, ok: result.ok,
      error: result.ok ? null : result.error,
      cwd: access.cwd, model, reasoning_effort: effort, provider_id: access.transport.providerId,
      is_third_party_relay: access.transport.isThirdPartyRelay,
      verdict: result.ok ? result.verdict : null, wall_ms: result.wall_ms, usage: result.usage,
      estimated_cost_usd: result.estimated_cost_usd,
      ...(reviewMode === 'analysis' ? { evidence_count: result.ok ? result.verified_evidence.length : 0 } : { findings_count: result.ok ? result.findings.length : 0 }),
      ...(steersApplied.length ? { steer_count: steersApplied.length, steers_applied: steersApplied } : {}),
    }, opts);
    if (result.ok) result = compactReviewResult(result, { ...opts, fsMod, now: nowFn });
    return result;
  } finally {
    unregisterLiveControlJob(jobId);
    if (processState.unresolved && !processState.closed && job.child) {
      job.status = 'cleanup_unresolved';
      let lateCleaned = false;
      const lateClean = () => {
        if (!lateCleaned) { lateCleaned = true; if (isResume) activeSessions.delete(sessionId); registry.delete(jobId); removeActivePid(jobId, opts); }
      };
      job.child.once?.('exit', lateClean);
      job.child.once?.('close', lateClean);
      if (processState.closed) lateClean();
    } else {
      if (isResume) activeSessions.delete(sessionId);
      registry.delete(jobId);
      removeActivePid(jobId, opts);
    }
    if (tmpDir) { try { fsMod.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
  }
}
