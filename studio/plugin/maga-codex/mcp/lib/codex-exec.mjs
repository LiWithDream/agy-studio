/**
 * AGY Studio Codex Exec / Resume — Opt-In Worktree-Isolated Write Execution,
 * Pre/Post Git Delta & Scope Audit, and Per-Worktree Concurrency Mutex.
 * Pure Node built-ins and sibling modules only (I5).
 * Enforces I12 CoT privacy (never retains or returns reasoning traces).
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  auditChangedFiles, buildSnapshotMap, classifyLiveTouchedPath, fingerprintWorktreeFile, isForbiddenExecCommand,
  normRelPath, resolveGitCommonDir, snapshotWorktreeState,
  evaluateRepoAccess, evaluateWorktreeIsolation, isCodexExecEnabled, readCodexConfig,
  redactMaskedOutput, resolvePolicyPaths, validateOwnedFiles,
} from './codex-policy.mjs';
import {
  ACTIVE_JOBS, DEFAULT_MODEL, DEFAULT_REASONING_EFFORT, MAX_CONCURRENT_JOBS, PROVIDER_ID_RE, VALID_EFFORTS,
  appendTelemetryReceipt, collectGitStat, estimateCodexCostUsd, isPreSubmissionIncompatible,
  canRunCodexArchiveCli, shouldAutoArchiveCodexSession, parseAndValidateWarmText, readAndValidateOutputFile,
  probeCodexBinary, reconcileObservedCommands, runFallbackProcess, registerLiveControlJob, removeActivePid,
  resolveCodexSpawnSpec, resolveEffectiveTimeoutMs, resolveSharedCodexRuntime, runWarmCodexTurn,
  sanitizeEffortToken, shouldUseWarmAppServer, unregisterLiveControlJob, validateModelId,
} from './codex-runner.mjs';
import {
  acquireWorktreeLease, consumeCodexToolClaim, runCodexSessionCliAction, readJsonSafe,
} from './core.gen.mjs';

import {
  MAX_INLINE_REVIEW_CHARS, buildCodexExitFailure, trimFieldText, writeRedactedReport,
} from './codex-review-output.mjs';
import {
  SESSION_ID_RE, maxExecResumeRounds, recordCodexSessionBinding, touchCodexSessionBinding, verifyCodexSessionBinding,
} from './codex-sessions.mjs';

export { SESSION_ID_RE, auditChangedFiles, snapshotWorktreeState, isForbiddenExecCommand };
export { parsePorcelainZ } from './codex-policy.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_EXEC_SCHEMA_PATH = path.join(__dirname, 'exec-schema.json');
export const ACTIVE_EXEC_CWDS = new Set();
export const ACTIVE_EXEC_SESSIONS = new Set();

const EXEC_STATUSES = new Set(['DONE', 'PARTIAL', 'BLOCKED']);
const MAX_INLINE_NOTES = 3;
const PENDING_CHECK_RE = /\b(?:partial|eperm|sandbox|host|pending[ -](?:command|check|verification))\b/i;
const EXEC_ROOT_KEYS = new Set(['status', 'summary', 'files_modified', 'commands_run', 'verification', 'risks_or_notes', 'checks']);
const EXEC_STRING_LIST_KEYS = ['files_modified', 'commands_run', 'risks_or_notes'];
export const DEFAULT_EXEC_REASONING_EFFORT = 'low';

const TOOL_PARAM_KEYS = new Set(['cwd', 'prompt', 'owned_files', 'model', 'reasoning_effort', 'timeout_sec', 'allow_non_worktree', 'ephemeral', 'session_id']);

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const canonicalCwdKey = (p, platform) => (platform === 'win32' ? String(p).toLowerCase() : String(p));

/** Strict server-side JSON Schema validator matching exec-schema.json. */
export function validateExecPayload(payload) {
  const errors = [];
  if (!isPlainObject(payload)) return { valid: false, errors: ['Root payload must be a JSON object'] };
  for (const k of Object.keys(payload)) if (!EXEC_ROOT_KEYS.has(k)) errors.push(`Unexpected root property: ${k}`);
  for (const k of EXEC_ROOT_KEYS) if (!(k in payload)) errors.push(`Missing required root property: ${k}`);
  if (!EXEC_STATUSES.has(payload.status)) errors.push(`Invalid status '${String(payload.status)}'`);
  if (typeof payload.summary !== 'string' || !payload.summary.trim()) errors.push('summary must be a non-empty string');
  if (typeof payload.verification !== 'string') errors.push('verification must be a string');
  for (const listKey of EXEC_STRING_LIST_KEYS) {
    if (!Array.isArray(payload[listKey]) || payload[listKey].some((x) => typeof x !== 'string')) {
      errors.push(`${listKey} must be an array of strings`);
    }
  }
  if (!Array.isArray(payload.checks) || payload.checks.some(check =>
    !isPlainObject(check) || Object.keys(check).length !== 3 ||
    typeof check.id !== 'string' || !check.id.trim() || typeof check.evidence !== 'string' ||
    !['PASS', 'FAIL', 'UNVERIFIED'].includes(check.status))) {
    errors.push('checks must contain only { id, status: PASS|FAIL|UNVERIFIED, evidence } objects');
  }
  if (errors.length > 0) return { valid: false, errors };
  const checks = payload.checks.map(({ id, status, evidence }) => ({ id: id.trim(), status, evidence: evidence.trim() }));
  const incomplete = payload.status === 'DONE' && (!checks.length ||
    checks.some(check => check.status !== 'PASS' || !check.evidence));
  const notes = payload.risks_or_notes.map(s => s.trim()).filter(Boolean);
  if (incomplete) notes.push('Downgraded DONE to PARTIAL: incomplete or unverified checks');
  return {
    valid: true,
    value: {
      status: incomplete ? 'PARTIAL' : payload.status, checks, summary: payload.summary.trim(),
      files_modified: payload.files_modified.map((s) => s.trim()).filter(Boolean),
      commands_run: payload.commands_run.map((s) => s.trim()).filter(Boolean),
      verification: payload.verification.trim(),
      risks_or_notes: notes,
    },
  };
}

function parseNulPathList(stdout) {
  return String(stdout || '').split('\0').map((s) => normRelPath(s)).filter(Boolean);
}

function diffStringMaps(preMap, postMap, changedSet) {
  if (!(preMap instanceof Map) || !(postMap instanceof Map)) return;
  for (const [k, v] of postMap.entries()) if (preMap.get(k) !== v) changedSet.add(k);
  for (const k of preMap.keys()) if (!postMap.has(k)) changedSet.add(k);
}

export function computeWorktreeDelta(preSnap, postSnap, worktreeRoot, { execFileSyncFn = execFileSync } = {}) {
  const preMap = preSnap?.byPath instanceof Map ? preSnap.byPath : buildSnapshotMap(null, preSnap?.entries || [], null);
  const postMap = postSnap?.byPath instanceof Map ? postSnap.byPath : buildSnapshotMap(null, postSnap?.entries || [], null);
  const changedSet = new Set();

  for (const [p, postInfo] of postMap.entries()) {
    const preInfo = preMap.get(p);
    if (!preInfo) { changedSet.add(p); continue; }
    if (preInfo.statuses.join('|') !== postInfo.statuses.join('|')) { changedSet.add(p); continue; }
    if (preInfo.fingerprint && postInfo.fingerprint && preInfo.fingerprint !== postInfo.fingerprint) changedSet.add(p);
  }
  for (const p of preMap.keys()) {
    if (!postMap.has(p)) changedSet.add(p);
  }
  diffStringMaps(preSnap?.indexMap, postSnap?.indexMap, changedSet);
  diffStringMaps(preSnap?.protectedFiles, postSnap?.protectedFiles, changedSet);

  let commitsAdded = 0;
  const preHead = preSnap?.head || null, postHead = postSnap?.head || null;
  const gitOpts = { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };

  if (postHead && preHead !== postHead) {
    if (preHead) {
      try {
        const cnt = Number(String(execFileSyncFn('git', ['-C', worktreeRoot, 'rev-list', '--count', `${preHead}..${postHead}`], gitOpts) || '').trim());
        commitsAdded = Number.isFinite(cnt) && cnt > 0 ? cnt : 1;
      } catch { commitsAdded = 1; }
      try {
        const diffOut = execFileSyncFn('git', ['-C', worktreeRoot, 'diff', '--no-renames', '--name-only', '-z', preHead, postHead], gitOpts);
        for (const p of parseNulPathList(diffOut)) changedSet.add(p);
      } catch {}
    } else {
      try {
        const cnt = Number(String(execFileSyncFn('git', ['-C', worktreeRoot, 'rev-list', '--count', postHead], gitOpts) || '').trim());
        commitsAdded = Number.isFinite(cnt) && cnt > 0 ? cnt : 1;
      } catch { commitsAdded = 1; }
      try {
        const treeOut = execFileSyncFn('git', ['-C', worktreeRoot, 'ls-tree', '-r', '--name-only', '-z', postHead], gitOpts);
        for (const p of parseNulPathList(treeOut)) changedSet.add(p);
      } catch {}
    }
  }

  return {
    changedFiles: [...changedSet].sort(), commitsAdded,
    gitStat: collectGitStat(worktreeRoot, { execFileSyncFn }),
  };
}

export function buildCodexExecPrompt(userPrompt, ownedFiles = [], { isResume = false, sessionId = null, scratchDir = null } = {}) {
  const cleanPrompt = String(userPrompt || '').trim();
  const scopeList = Array.isArray(ownedFiles) && ownedFiles.length > 0 ? ownedFiles.map((f) => `- ${f}`) : ['- (none specified — keep changes strictly minimal)'];
  return [
    isResume
      ? `You are resuming bounded coding session '${sessionId}' inside an isolated Git worktree.`
      : 'You are executing a bounded coding task inside an isolated Git worktree.',
    '', 'Mandatory Boundaries:', '- Edit/create ONLY files inside the Owned Files Scope below.',
    '- NEVER modify `.git/`, `.githooks/`, `.agents/`, `AGENTS.md`, or `GEMINI.md` (root or nested).',
    '- NEVER run `git push` or `git reset --hard`.',
    scratchDir
      ? `- Temporary files are allowed only in ${scratchDir} ($TMPDIR). No other writes outside the worktree.`
      : '- Never write outside the worktree.',
    '- Batch initial file reads into one shell command. Skip pre-edit test reruns when the parent already confirmed RED.',
    ...(ownedFiles?.some((file) => /^core\/shared(?:\/|$)/.test(file))
      ? ['- For core/shared/ changes, run npm run build:hooks before verification.']
      : []),
    '- After edits, run one targeted verification command once. Stop once green and return exact JSON matching the output schema.',
    '- If sandbox restrictions (e.g. loopback bind EPERM or blocked host services) prevent a required check, keep `status: "PARTIAL"`. Never report `"DONE"` for unrun required checks.',
    '- Include a checks array with one { id, status, evidence } per acceptance criterion. Use PASS, FAIL, or UNVERIFIED. Cite an observed test result or command output for PASS. DONE requires at least one check and all checks PASS with nonempty evidence.',
    '- Keep `summary` to 1-2 plain factual sentences. In `verification`, list exact commands and pass/fail counts, and map each AC to its passing test.',
    `- Limit \`risks_or_notes\` to at most ${MAX_INLINE_NOTES} concrete blockers or pending host-run commands. Label each pending check "Pending host command" and include the exact command for the parent to run.`,
    '- Omit defensive disclaimers, hedging prose and hypothetical caveats.',
    '', 'Owned Files Scope:', ...scopeList, '', 'Task Instructions:', cleanPrompt,
  ].join('\n');
}

/** Keep the audit and command ledger intact even when they exceed the inline budget. */
export function compactExecResult(result, opts = {}) {
  if (result?.ok !== true) return result;
  const notes = Array.isArray(result.risks_or_notes) ? result.risks_or_notes : [];
  if (notes.length <= MAX_INLINE_NOTES && JSON.stringify(result).length <= MAX_INLINE_REVIEW_CHARS) return result;

  const reportPath = writeRedactedReport(result, opts, 'exec-');
  if (!reportPath) return result;

  const pending = [], other = [];
  for (const note of notes) {
    if (PENDING_CHECK_RE.test(note)) pending.push(redactMaskedOutput(note));
    else other.push(note);
  }
  // Group overflow checks in the last slot so no command is clipped or lost.
  if (pending.length > MAX_INLINE_NOTES) {
    const overflow = pending.splice(MAX_INLINE_NOTES - 1);
    pending.push(overflow.join('\n'));
  }
  const keptOther = other.slice(0, MAX_INLINE_NOTES - pending.length);
  return {
    ...result, summary: trimFieldText(result.summary, 500),
    verification: trimFieldText(result.verification, 900),
    risks_or_notes: [...pending, ...keptOther.map((note) => trimFieldText(note))],
    omitted_notes_count: other.length - keptOther.length, truncated: true, report_path: reportPath,
  };
}

function splitParamsAndOpts(params = {}, opts = {}) {
  const paramDeps = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (!TOOL_PARAM_KEYS.has(k) && v !== undefined) paramDeps[k] = v;
  }
  return { ...paramDeps, ...opts };
}

function quotaBelowFloor(merged, env, stateDir, fsMod, now) {
  const read = name => readJsonSafe(path.join(stateDir, name), null, fsMod);
  const envVal = env.AGY_CODEX_MIN_QUOTA_PCT !== undefined && String(env.AGY_CODEX_MIN_QUOTA_PCT).trim() !== ''
    ? env.AGY_CODEX_MIN_QUOTA_PCT
    : undefined;
  const value = merged.minQuotaPct ?? envVal ?? read('studio-prefs.json')?.codexExecMinQuotaPct;
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  const floor = Number.isFinite(number) ? Math.max(0, Math.min(80, Math.floor(number))) : 5;
  if (!floor) return null;
  const snapshot = read('quota-state.json');
  const updated = snapshot?.updatedAt;
  if (!Number.isFinite(updated) || updated <= 0 || updated > now + 60_000 || now - updated > 30 * 60_000) return null;
  for (const [window, remaining] of [['fiveHour', snapshot.codex?.fiveHourRemainingPct], ['weekly', snapshot.codex?.weeklyRemainingPct]]) {
    if (Number.isFinite(remaining) && remaining >= 0 && remaining < floor) {
      return { min_quota_pct: floor, remaining_pct: remaining, window };
    }
  }
  return null;
}

async function executeCodexWriteJob(mode, params = {}, opts = {}) {
  const isResume = mode === 'resume', merged = splitParamsAndOpts(params, opts);
  const fsMod = merged.fsImpl || merged.fsMod || fs, spawnFn = merged.spawnFn || spawn;
  const killFn = merged.killFn || process.kill, execFn = merged.execFileSyncFn || execFileSync;
  const nowFn = merged.now || Date.now, env = merged.env || process.env;
  const platform = merged.platform || process.platform;
  // An injected Windows child can run against a POSIX host filesystem.
  // Keep policy, prefs and PID paths native to that filesystem.
  if (platform === 'win32' && process.platform !== 'win32' && /^\/(?!\/)/.test(params.cwd)) {
    merged.platform = process.platform;
  }
  const registry = merged.jobRegistry || ACTIVE_JOBS;
  const execCwds = merged.activeExecCwds || ACTIVE_EXEC_CWDS;
  const activeSessions = merged.activeSessions || ACTIVE_EXEC_SESSIONS;
  const codexBin = merged.codexBin || 'codex';
  const maxConcurrent = Number.isFinite(merged.maxConcurrentJobs) && merged.maxConcurrentJobs >= 1 ? Math.floor(merged.maxConcurrentJobs) : MAX_CONCURRENT_JOBS;

  const failGate = (code, message, extra = {}) => ({ ok: false, error: code, code, message, ...extra });

  let sessionId = null;
  if (isResume) {
    sessionId = typeof params.session_id === 'string' ? params.session_id.trim() : '';
    if (!SESSION_ID_RE.test(sessionId)) {
      return failGate('invalid_session_id', `Invalid Codex session_id '${String(params.session_id || '')}'.`);
    }
  }
  if (typeof params.prompt !== 'string' || !params.prompt.trim()) {
    return failGate('invalid_prompt', 'prompt must be a non-empty string');
  }

  // Gate 1: Explicit opt-in
  const execGate = isCodexExecEnabled({ ...merged, fsImpl: fsMod });
  if (!execGate.enabled) {
    return failGate('exec_disabled', 'Codex write execution is disabled by default. Enable codexExecEnabled in AGY Studio Settings or set AGY_CODEX_EXEC_ENABLED=1.', { exec_gate: execGate });
  }

  // Gate 2: Linked-worktree & branch isolation
  const wt = evaluateWorktreeIsolation({ ...merged, cwd: params.cwd, allowNonWorktree: params.allow_non_worktree === true, execFileSyncFn: execFn, fsImpl: fsMod });
  if (!wt.allowed) return failGate(wt.code, wt.reason, { worktree_isolation: wt });

  // Gate 3: Relay repository allowlist on worktreeRoot AND cwd if distinct
  const accessRoot = evaluateRepoAccess(wt.worktreeRoot, { ...merged, fsMod, execFileSyncFn: execFn });
  if (!accessRoot.allowed) return failGate(accessRoot.code, accessRoot.reason, { repo_access: accessRoot, worktree_isolation: wt });
  const accessCwd = evaluateRepoAccess(params.cwd, { ...merged, fsMod, execFileSyncFn: execFn });
  if (!accessCwd.allowed) return failGate(accessCwd.code, accessCwd.reason, { repo_access: accessCwd, worktree_isolation: wt });

  const providerId = String(accessRoot.transport?.providerId || '').trim();
  if (providerId && !PROVIDER_ID_RE.test(providerId)) {
    return failGate('invalid_provider_id', `Invalid model_provider '${providerId}'.`, { repo_access: accessRoot });
  }

  // Gate 4: Model ID + owned_files containment
  const { config } = readCodexConfig({ ...merged, fsMod });
  const modelCheck = validateModelId(params.model, config.model || DEFAULT_MODEL);
  if (!modelCheck.ok) {
    return failGate('invalid_model', `Invalid Codex model identifier: ${modelCheck.model}`, { model: modelCheck.model });
  }
  const model = modelCheck.model;

  const ownedCheck = validateOwnedFiles(wt.worktreeRoot, params.owned_files, { fsImpl: fsMod, platform: merged.platform });
  if (!ownedCheck.ok) {
    return failGate('file_outside_cwd', `Owned file(s) invalid or outside worktree: ${ownedCheck.rejected.map((r) => r.path).join(', ')}`, { rejected: ownedCheck.rejected });
  }

  // Gate 4.5: Fail-closed server-owned session binding check + same-session serialization
  if (isResume) {
    const bindingCheck = verifyCodexSessionBinding({
      session_id: sessionId, canonical_cwd: wt.worktreeRoot, mode: 'exec',
      provider_id: accessRoot.transport?.providerId || '', base_url: accessRoot.transport?.baseUrl || '',
    }, { ...merged, fsMod, candidateOwnedFiles: ownedCheck.normalized, enforceExecBudget: true });
    if (!bindingCheck.ok) return failGate(bindingCheck.code, bindingCheck.message, { session_id: sessionId });
    if (activeSessions.has(sessionId)) {
      return failGate('session_busy', `Codex session '${sessionId}' is already active.`, { session_id: sessionId });
    }
  }
  if (ownedCheck.normalized.length === 0) {
    return failGate(
      'codex_owned_files_required',
      `codex_${mode} requires a non-empty owned_files list of worktree-relative paths or directory prefixes.`,
      isResume ? { session_id: sessionId } : {},
    );
  }

  // Gate 5: Global concurrency cap + per-worktree mutex (atomic sync check+add before any await)
  if (registry.size >= maxConcurrent) {
    return failGate('too_many_concurrent_jobs', `Maximum concurrent Codex jobs reached (${registry.size}/${maxConcurrent}).`, { active_jobs: registry.size, max_concurrent_jobs: maxConcurrent });
  }
  const cwdKey = canonicalCwdKey(wt.worktreeRoot, platform);
  if (execCwds.has(cwdKey)) {
    return failGate('worktree_busy', `Another Codex write job is already active in worktree: ${wt.worktreeRoot}`, { worktree_root: wt.worktreeRoot });
  }
  const resolvedStateDir = merged.stateDir || resolvePolicyPaths({ ...merged, fsMod }).stateDir;
  if (!accessRoot.transport.isThirdPartyRelay) {
    const low = quotaBelowFloor(merged, env, resolvedStateDir, fsMod, nowFn());
    if (low) return failGate('codex_quota_below_floor', 'Remaining Codex quota is below the write threshold.', low);
  }
  if (!probeCodexBinary({ ...merged, fsMod, codexBin }).available) {
    return failGate('codex_binary_missing', `Codex CLI binary '${codexBin}' is not available.`, { repo_access: accessRoot });
  }

  const rawEffort = sanitizeEffortToken(params.reasoning_effort || DEFAULT_EXEC_REASONING_EFFORT, DEFAULT_EXEC_REASONING_EFFORT);
  const effort = VALID_EFFORTS.has(rawEffort) ? rawEffort : DEFAULT_EXEC_REASONING_EFFORT;
  const timeoutMs = resolveEffectiveTimeoutMs(params.timeout_sec, merged);
  const jobId = merged.jobId || `cdx-${isResume ? 'res' : 'exec'}-${crypto.randomBytes(5).toString('hex')}`;
  const startedAt = nowFn(), isEphemeral = !isResume && params.ephemeral === true;
  const tryWarm = shouldUseWarmAppServer(merged);
  const { appPool, ipcClient } = resolveSharedCodexRuntime({ ...merged, stateDir: resolvedStateDir, fsMod, maxConcurrentJobs: maxConcurrent });

  const lease = acquireWorktreeLease(
    wt.worktreeRoot,
    {
      jobId, instanceId: ipcClient?.instanceId || null, pid: merged.serverPid ?? process.pid,
      mode: isResume ? 'resume' : 'exec',
    },
    {
      stateDir: resolvedStateDir, homeDir: merged.homeDir, locksDir: merged.locksDir, env,
      platform: merged.platform, fsImpl: fsMod,
      ...(merged.isPidAliveFn ? { isPidAlive: merged.isPidAliveFn } : {}),
    },
  );
  if (!lease.ok) {
    return failGate('worktree_busy', `Another Codex write job is already active in worktree: ${wt.worktreeRoot}`, {
      worktree_root: wt.worktreeRoot, ...(lease.holder ? { lease_holder: lease.holder } : {}),
    });
  }
  let leaseReleased = false;
  const releaseLeaseOnce = () => {
    if (leaseReleased) return;
    leaseReleased = true;
    try { lease.release(); } catch {}
  };

  let tmpDir;
  if (isResume) activeSessions.add(sessionId);
  execCwds.add(cwdKey);
  const claimStateDir = merged.stateDir
    || (typeof env?.AGY_STUDIO_STATE_DIR === 'string' && env.AGY_STUDIO_STATE_DIR.trim())
    || resolvedStateDir;
  const claim = merged.conversationId
    ? {
      conversationId: merged.conversationId,
      parentConversationId: merged.parentConversationId || '',
      rootConversationId: merged.rootConversationId || '',
    }
    : consumeCodexToolClaim(
      { tool: isResume ? 'codex_resume' : 'codex_exec', cwd: params.cwd || wt.worktreeRoot, prompt: params.prompt, sessionId: sessionId || '' },
      { stateDir: claimStateDir, homeDir: merged.homeDir, env, platform: merged.platform, fsImpl: fsMod, now: nowFn },
    );
  const job = {
    jobId, pid: null, cwd: wt.worktreeRoot, branch: wt.branch || '', kind: isResume ? 'resume' : 'exec',
    conversationId: claim?.conversationId || '',
    parentConversationId: claim?.parentConversationId || '',
    rootConversationId: claim?.rootConversationId || '',
    mode: 'exec', engine: tryWarm ? 'warm_app_server' : 'fallback_exec', model, effort,
    threadId: sessionId || null, turnId: null, ephemeral: isEphemeral,
    ownedFiles: [...ownedCheck.normalized], touchedFiles: [], scopeClean: true, liveViolationReason: '',
    startedAt, updatedAt: startedAt, finishedAt: null, status: 'running', snapshotStatus: 'starting',
    cancelReason: null, interruptReason: null,
    killPromise: null, child: null, platform, killFn, spawnFn, killGraceMs: merged.killGraceMs,
    onAfterKill: null,
  };
  registry.set(jobId, job);
  registerLiveControlJob(job, ipcClient, nowFn);

  const processState = {}, touchedMap = new Map();
  let spawnError = null, timedOut = false, warmInterrupted = false;

  const recordLiveTouchedPaths = (rawPaths, getHandle = null) => {
    let changed = false;
    for (const rawP of rawPaths || []) {
      const classified = classifyLiveTouchedPath(rawP, wt.worktreeRoot, ownedCheck.normalized, merged.platform);
      if (!classified) continue;
      const prev = touchedMap.get(classified.path);
      if (!prev || prev.inScope !== classified.inScope || prev.protectedViolation !== classified.protectedViolation) {
        touchedMap.set(classified.path, classified);
        changed = true;
      }
    }
    if (!changed && job.touchedFiles.length === touchedMap.size) return;
    job.touchedFiles = [...touchedMap.values()];
    job.scopeClean = job.touchedFiles.every((f) => f.inScope && !f.protectedViolation);
    if (!job.scopeClean && !job.liveViolationReason) {
      job.liveViolationReason = 'live_scope_violation';
      job.snapshotStatus = 'interrupted';
      const handle = typeof getHandle === 'function' ? getHandle() : null;
      if (handle) void handle.interrupt('live_scope_violation');
    }
  };

  try {
    tmpDir = fsMod.mkdtempSync(path.join(merged.tmpBaseDir || os.tmpdir(), `maga-codex-${jobId}-`));
    const rawScratch = path.join(tmpDir, 'scratch');
    fsMod.mkdirSync(rawScratch);
    const scratchDir = fsMod.realpathSync.native ? fsMod.realpathSync.native(rawScratch) : fsMod.realpathSync(rawScratch);
    const paths = merged.platform === 'win32' ? path.win32 : path;
    const rel = paths.relative(wt.worktreeRoot, scratchDir);
    if (!paths.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${paths.sep}`)) {
      return failGate('invalid_scratch_dir', 'Scratch directory must be outside the worktree.');
    }
    const outPath = path.join(tmpDir, 'result.json');
    const schemaPath = merged.schemaPath || DEFAULT_EXEC_SCHEMA_PATH;
    const fullPrompt = buildCodexExecPrompt(params.prompt, ownedCheck.normalized, { isResume, sessionId, scratchDir });
    const preSnap = snapshotWorktreeState(wt.worktreeRoot, { execFileSyncFn: execFn, fsImpl: fsMod });

    let parsedEvents = null, checked = null, exitInfo = { code: 0, signal: null }, stderrBuf = '', ranWarm = false;
    let archivedViaWarm = false;

    if (tryWarm && !job.interruptReason && !job.cancelReason) {
      let outputSchema = null;
      try { outputSchema = JSON.parse(fsMod.readFileSync(schemaPath, 'utf8')); } catch {}
      try {
        const warmOut = await runWarmCodexTurn({
          job, pool: appPool, opts: { ...merged, stateDir: resolvedStateDir, fsMod }, nowFn,
          onProgress: merged.onProgress,
          turnSpec: {
            cwd: wt.worktreeRoot, resumeThreadId: isResume ? sessionId : null, ephemeral: isEphemeral,
            model, effort, providerId: providerId || null, baseUrl: accessRoot.transport?.baseUrl || '',
            sandbox: 'workspace-write', writableRoots: [wt.worktreeRoot, scratchDir], prompt: fullPrompt,
            outputSchema, timeoutMs,
          },
          onEventExtra: (ev, getHandle) => {
            if (ev.method === 'item/started' && ev.itemType === 'commandExecution' && ev.command) {
              if (!job.liveViolationReason && isForbiddenExecCommand(ev.command, {
                worktreeRoot: wt.worktreeRoot, scratchDir, ownedNormalized: ownedCheck.normalized,
                platform: merged.platform,
              })) {
                job.liveViolationReason = 'forbidden_git_or_rm_command';
                job.snapshotStatus = 'interrupted';
                const handle = getHandle?.();
                if (handle) void handle.interrupt('forbidden_git_or_rm_command');
              }
            }
            const evPaths = [...(ev.diffPaths || []), ...(ev.filePaths || [])];
            if (evPaths.length > 0) recordLiveTouchedPaths(evPaths, getHandle);
          },
          onCommandCompletedExtra: (_ev, getHandle) => {
            if (job.liveViolationReason) return;
            const midSnap = snapshotWorktreeState(wt.worktreeRoot, { execFileSyncFn: execFn, fsImpl: fsMod });
            const midDelta = computeWorktreeDelta(preSnap, midSnap, wt.worktreeRoot, { execFileSyncFn: execFn });
            if (midDelta.changedFiles.length > 0) recordLiveTouchedPaths(midDelta.changedFiles, getHandle);
          },
        });
        ranWarm = true;
        archivedViaWarm = warmOut.archived;
        warmInterrupted = Boolean(warmOut.interrupted);
        if (warmOut.diffPaths?.length) recordLiveTouchedPaths(warmOut.diffPaths, null);
        parsedEvents = {
          thread_id: warmOut.threadId, usage: warmOut.usage, commands_run: warmOut.commands_run,
          error_messages: warmOut.error_messages,
        };
        if (warmOut.timedOut) timedOut = true;
        else if (!warmOut.ok && !job.cancelReason && !job.liveViolationReason && !warmOut.interrupted && !job.interruptReason) {
          exitInfo = { code: 1, signal: null };
        } else if (warmOut.ok) checked = parseAndValidateWarmText(warmOut.finalText, validateExecPayload);
      } catch (err) {
        if (!isPreSubmissionIncompatible(err)) {
          ranWarm = true;
          parsedEvents = {
            thread_id: job.threadId, usage: job.usage, commands_run: [],
            error_messages: [redactMaskedOutput(String(err?.message || err)).slice(0, 500)],
          };
          exitInfo = { code: 1, signal: null };
        }
      }
    }

    if (!ranWarm && !job.interruptReason && !job.cancelReason && isResume && canRunCodexArchiveCli(merged)) {
      await runCodexSessionCliAction('unarchive', sessionId, { ...merged, codexBin, env });
    }
    if (!ranWarm && !job.interruptReason && !job.cancelReason) {
      job.engine = 'fallback_exec';
      job.snapshotStatus = 'running';
      job.publishSnapshot();

      const rawArgs = isResume
        ? ['exec', '-C', wt.worktreeRoot, '--add-dir', scratchDir, 'resume', '-c',
           'sandbox_mode="workspace-write"', '-c',
           `sandbox_workspace_write.writable_roots=[${JSON.stringify(scratchDir)}]`,
           '-c', 'approval_policy="never"']
        : ['exec', '--sandbox', 'workspace-write', '--add-dir', scratchDir, '-c', 'approval_policy="never"'];
      if (providerId) rawArgs.push('-c', `model_provider="${providerId}"`);
      if (isResume) {
        rawArgs.push('-m', model, '-c', `model_reasoning_effort="${effort}"`, '--json', '--output-schema', schemaPath, '-o', outPath, sessionId, '-');
      } else {
        rawArgs.push('-m', model, '-c', `model_reasoning_effort="${effort}"`, '-C', wt.worktreeRoot, '--json', '--output-schema', schemaPath, '-o', outPath);
        if (params.ephemeral === true) rawArgs.push('--ephemeral');
        rawArgs.push('--', '-');
      }

      const spawnSpec = !merged.spawnFn || merged.resolveSpawnSpec ? resolveCodexSpawnSpec(codexBin, rawArgs, { ...merged, fsMod }) : { command: codexBin, args: rawArgs, spawnOptsPatch: {} };
      const childEnv = merged.codexHome ? { ...env, CODEX_HOME: merged.codexHome } : { ...env };
      childEnv.TMPDIR = scratchDir;
      childEnv.NODE_DISABLE_COMPILE_CACHE = '1';
      if (platform === 'win32') childEnv.TEMP = childEnv.TMP = scratchDir;
      const cltBin = '/Library/Developer/CommandLineTools/usr/bin';
      if (platform === 'darwin' && fsMod.existsSync(`${cltBin}/git`) && childEnv.PATH?.split(':')[0] !== cltBin) {
        childEnv.PATH = childEnv.PATH ? `${cltBin}:${childEnv.PATH}` : cltBin;
      }

      ({ exitInfo, spawnError, timedOut, parsedEvents, stderrBuf } = await runFallbackProcess(
        job, spawnSpec, childEnv, fullPrompt, timeoutMs, { ...merged, fsMod }, processState
      ));
      if (!spawnError && !timedOut && !job.cancelReason && !job.interruptReason && exitInfo.code === 0) {
        checked = readAndValidateOutputFile(outPath, fsMod, validateExecPayload);
      }
    }

    if (!parsedEvents) {
      parsedEvents = { thread_id: job.threadId, usage: job.usage, commands_run: [], error_messages: [] };
      if (job.interruptReason) warmInterrupted = true;
    }

    const postSnap = snapshotWorktreeState(wt.worktreeRoot, { execFileSyncFn: execFn, fsImpl: fsMod });
    const delta = computeWorktreeDelta(preSnap, postSnap, wt.worktreeRoot, { execFileSyncFn: execFn });
    const audit = auditChangedFiles(delta.changedFiles, ownedCheck.normalized, { platform });
    if (delta.changedFiles.length > 0) {
      for (const relP of delta.changedFiles) {
        const classified = classifyLiveTouchedPath(relP, wt.worktreeRoot, ownedCheck.normalized, merged.platform);
        if (classified) touchedMap.set(classified.path, classified);
      }
      job.touchedFiles = [...touchedMap.values()];
    }
    job.scopeClean = !job.liveViolationReason && audit.scopeClean && job.touchedFiles.every((f) => f.inScope && !f.protectedViolation);
    job.usage = parsedEvents.usage;
    const estimatedCostUsd = estimateCodexCostUsd(model, parsedEvents.usage);
    const resolvedSessionId = parsedEvents.thread_id || sessionId || null;
    if (resolvedSessionId) job.threadId = resolvedSessionId;
    let sessionBindingWarning = null, persistedCount = 0;
    if (!isEphemeral && resolvedSessionId && !spawnError) {
      if (!archivedViaWarm && shouldAutoArchiveCodexSession(merged) && canRunCodexArchiveCli(merged)) {
        await runCodexSessionCliAction('archive', resolvedSessionId, { ...merged, codexBin, env });
      }
      try {
        const usage = parsedEvents.usage || {};
        const persisted = isResume
          ? touchCodexSessionBinding(sessionId, {
            ...merged, fsMod, now: nowFn, incrementResume: true,
            addInputTokens: usage.input_tokens, addOutputTokens: usage.output_tokens, addCostUsd: estimatedCostUsd,
          })
          : recordCodexSessionBinding({
            session_id: resolvedSessionId, canonical_cwd: wt.worktreeRoot, mode: 'exec',
            provider_id: accessRoot.transport.providerId || '', base_url: accessRoot.transport.baseUrl || '',
            owned_files: ownedCheck.normalized, cumulative_input_tokens: usage.input_tokens || 0,
            cumulative_output_tokens: usage.output_tokens || 0, cumulative_cost_usd: estimatedCostUsd,
          }, { ...merged, fsMod, now: nowFn });
        if (!persisted.ok) throw new Error(persisted.error || 'write_failed');
        persistedCount = persisted.binding.resume_count;
      } catch (err) {
        sessionBindingWarning = `Session binding could not be persisted (${err?.code || err?.message || 'write_failed'}).`;
      }
    }
    const wallMs = Math.max(0, nowFn() - startedAt);
    const hasLiveViolation = Boolean(job.liveViolationReason);
    const needsAudit = hasLiveViolation || audit.protectedPathViolations.length > 0 || audit.outOfScopeFiles.length > 0;
    const scopeClean = !hasLiveViolation && audit.scopeClean;
    const unresolvedNow = Boolean(processState.unresolved && !processState.closed);
    const steersApplied = job.steersApplied;

    const basePost = {
      kind: isResume ? 'resume' : 'exec', job_id: jobId, session_id: resolvedSessionId,
      ...(sessionBindingWarning ? { session_resumable: false, session_binding_warning: sessionBindingWarning } : {}),
      ...(steersApplied.length ? { steers_applied: steersApplied } : {}), worktree_root: wt.worktreeRoot,
      branch: wt.branch, isolation_mode: wt.mode, owned_files: ownedCheck.normalized,
      changed_files: delta.changedFiles, commits_added: delta.commitsAdded,
      out_of_scope_files: audit.outOfScopeFiles, protected_path_violations: audit.protectedPathViolations,
      scope_clean: scopeClean, needs_audit: needsAudit, git_stat: delta.gitStat, usage: parsedEvents.usage,
      estimated_cost_usd: estimatedCostUsd, wall_ms: wallMs,
    };

    const failRun = (error, extra = {}) => ({
      ok: false, error, code: error, ...basePost, commands_run: parsedEvents.commands_run,
      ...(unresolvedNow ? { cleanup_unresolved: true } : {}), ...extra,
    });

    let result;
    if (spawnError) result = failRun(spawnError.code === 'ENOENT' ? 'codex_binary_missing' : 'codex_spawn_failed', { message: redactMaskedOutput(spawnError.message || String(spawnError)) });
    else if (timedOut) {
      const remainingRounds = maxExecResumeRounds(merged) - persistedCount;
      let reason = null;
      if (isEphemeral) reason = 'ephemeral_session';
      else if (!resolvedSessionId || sessionBindingWarning) reason = 'binding_not_persisted';
      else if (unresolvedNow) reason = 'cleanup_unresolved';
      else if (!scopeClean || needsAudit) reason = 'scope_violation';
      else if (remainingRounds <= 0) reason = 'resume_rounds_exhausted';
      result = failRun('codex_timeout', {
        message: `Codex ${mode} timed out after ${timeoutMs}ms.`,
        resumable: reason === null, resume_block_reason: reason,
      });
    }
    else if (job.cancelReason) result = failRun(job.cancelReason === 'mcp_disconnect' ? 'codex_aborted' : 'codex_cancelled', { reason: job.cancelReason });
    else if (hasLiveViolation) {
      result = failRun(job.liveViolationReason, {
        live_violation_reason: job.liveViolationReason, scope_clean: false, needs_audit: true,
        message: `Codex ${mode} interrupted by live guard (${job.liveViolationReason}).`,
      });
    } else if (job.interruptReason || warmInterrupted) {
      result = failRun('codex_interrupted', { reason: job.interruptReason || 'interrupted' });
    } else if (exitInfo.code !== 0 || !checked) {
      const failure = buildCodexExitFailure(stderrBuf, parsedEvents.error_messages, exitInfo.code !== 0 ? exitInfo : { code: 1, signal: null });
      result = failRun(failure.error, failure.extra);
    } else if (!checked.ok) {
      result = failRun('invalid_exec_schema', { details: checked.details });
    } else {
      const cmdLedger = reconcileObservedCommands(checked.value.commands_run, parsedEvents.commands_run);
      result = {
        ok: true, ...basePost, model, reasoning_effort: effort, status: checked.value.status,
        summary: checked.value.summary, files_modified: checked.value.files_modified,
        commands_run: cmdLedger.commands_run,
        ...(cmdLedger.commands_reported_unobserved.length > 0
          ? { commands_reported_unobserved: cmdLedger.commands_reported_unobserved }
          : {}),
        verification: checked.value.verification, checks: checked.value.checks,
        risks_or_notes: sessionBindingWarning
          ? [...checked.value.risks_or_notes, sessionBindingWarning]
          : checked.value.risks_or_notes,
        transport: accessRoot.transport,
      };
    }

    if (!unresolvedNow) releaseLeaseOnce();
    job.finishedAt = nowFn();
    job.snapshotStatus = timedOut
      ? 'timed_out'
      : job.cancelReason
        ? 'cancelled'
        : hasLiveViolation || job.interruptReason || warmInterrupted
          ? 'interrupted'
          : result.ok ? 'completed' : 'failed';
    job.publishSnapshot();

    const gitCommonDir = resolveGitCommonDir(wt.worktreeRoot, execFn, fsMod);
    const changedFiles = delta.changedFiles.slice(0, 64), changedFileHashes = Object.create(null);
    for (const relPath of changedFiles) {
      // Committed files may already be clean and absent from the porcelain snapshot.
      let fp = postSnap.byPath.get(relPath)?.fingerprint;
      if (!fp?.startsWith('SHA:')) fp = fingerprintWorktreeFile(wt.worktreeRoot, relPath, fsMod);
      if (fp?.startsWith('SHA:')) changedFileHashes[relPath] = fp.slice(4);
    }
    appendTelemetryReceipt({
      ts: new Date(nowFn()).toISOString(), kind: isResume ? 'resume' : 'exec', job_id: jobId,
      session_id: resolvedSessionId, engine: job.engine, ok: result.ok,
      error: result.ok ? null : result.error, status: result.ok ? result.status : null,
      cwd: wt.worktreeRoot, branch: wt.branch, model, reasoning_effort: effort,
      provider_id: accessRoot.transport.providerId,
      is_third_party_relay: accessRoot.transport.isThirdPartyRelay,
      changed_files_count: delta.changedFiles.length, owned_files: ownedCheck.normalized.slice(0, 64),
      changed_files: changedFiles, ...(gitCommonDir ? { git_common_dir: gitCommonDir } : {}),
      ...(Object.keys(changedFileHashes).length ? { changed_file_hashes: changedFileHashes } : {}),
      ...(steersApplied.length ? { steer_count: steersApplied.length, steers_applied: steersApplied } : {}),
      ...(hasLiveViolation ? { live_violation_reason: job.liveViolationReason } : {}),
      out_of_scope_count: audit.outOfScopeFiles.length,
      protected_path_violations_count: audit.protectedPathViolations.length,
      needs_audit: needsAudit, wall_ms: wallMs, usage: parsedEvents.usage,
      estimated_cost_usd: estimatedCostUsd,
    }, { ...merged, fsMod });

    return compactExecResult(result, { ...merged, fsMod });
  } finally {
    unregisterLiveControlJob(jobId);
    const lateClean = () => {
      releaseLeaseOnce();
      if (isResume) activeSessions.delete(sessionId);
      execCwds.delete(cwdKey);
      registry.delete(jobId);
      removeActivePid(jobId, { ...merged, fsMod });
      if (tmpDir) {
        try { fsMod.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      }
    };
    if (processState.unresolved && !processState.closed && job.child) {
      job.status = 'cleanup_unresolved';
      job.child.once('close', lateClean);
    } else {
      lateClean();
    }
  }
}

export function runCodexExec(params = {}, opts = {}) { return executeCodexWriteJob('exec', params, opts); }

export function runCodexResume(params = {}, opts = {}) { return executeCodexWriteJob('resume', params, opts); }
