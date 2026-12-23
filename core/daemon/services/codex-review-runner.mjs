/**
 * AGY Studio Daemon — Background Read-Only Codex Review Runner (L2 Daemon Service).
 * Zero cross-service imports (collaborates with `codex-mcp-jobs.mjs` via injected `codexJobs` callbacks).
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { computeCodexConfigFingerprint, createCodexAppPool } from '../../shared/codex-app-client.mjs';
import { readCodexConfig } from '../../shared/codex-core.mjs';
import { SAFE_CODEX_CID_RE } from '../../shared/codex-ipc.mjs';
import { killProcessTree, resolveCodexSpawnSpec } from '../../shared/codex-process.mjs';
import {
  REVIEW_OUTPUT_SCHEMA, buildQuickReviewPrompt, collectCompactDiff, parseReviewResult,
  readDaemonReviewResults, resolveReviewBaseRef, saveDaemonReviewResult, verdictToReviewStatus,
} from '../../shared/codex-review-core.mjs';
import {
  findGitRootsNoSpawn, getRealPathPreserveCase, normalizeRealPath, resolveCommonGitDir,
} from '../../shared/git-paths.mjs';
import { STATE_DIR } from '../../shared/state-paths.mjs';
import { collectAuthorizedWorktreeRootsAsync, isAuthorizedProjectDir } from '../worktrees.mjs';

const INSTANCE_ID = 'daemon-review';
const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const DEFAULT_TIMEOUT_MS = 300_000;

let defaultRunner = null;

function readGitMeta(cwd, execSyncFn) {
  const run = (args) => {
    try {
      return String(
        execSyncFn('git', args, {
          cwd, encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        }) || ''
      ).trim();
    } catch { return ''; }
  };
  return {
    headSha: run(['rev-parse', 'HEAD']),
    branch: run(['rev-parse', '--abbrev-ref', 'HEAD']),
  };
}

export function createCodexReviewRunner({
  stateDir = STATE_DIR,
  codexJobs = null,
  appPoolFactory = createCodexAppPool,
  spawnFn = spawn,
  execFileSyncFn = execFileSync,
  readCodexConfigFn = readCodexConfig,
  nowFn = Date.now,
  fsImpl = fs,
  platform = process.platform,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  codexBin = 'codex',
  allowUnregistered = false,
  authorizedDirs = undefined,
  authorizedWorktreeRoots = undefined,
} = {}) {
  const activeByCid = new Map();
  let appPool = null;
  let disposed = false;

  function ensurePool() {
    if (!appPool) appPool = appPoolFactory({ codexBin, platform, env, spawnFn, maxWorkers: 2 });
    return appPool;
  }

  function runFallbackCli({ cwd, prompt, model, effort, onChild }) {
    return new Promise((resolve) => {
      const args = ['exec', '--sandbox', 'read-only', '--ephemeral'];
      if (model) args.push('--model', model);
      if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
      args.push('-');
      const spec = resolveCodexSpawnSpec(codexBin, args, { platform, env, fsMod: fsImpl });
      let child;
      try {
        child = spawnFn(spec.command, spec.args, {
          cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
          detached: platform !== 'win32', windowsHide: true, ...spec.spawnOptsPatch,
        });
      } catch (err) {
        resolve({ ok: false, error: err?.code === 'ENOENT' ? 'binary_missing' : 'spawn_failed', finalText: '' });
        return;
      }
      onChild?.(child);
      let stdout = '';
      let stderr = '';
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => {
        if (Number.isInteger(child?.pid) && child.pid > 0) {
          void killProcessTree(child.pid, { platform, spawnFn, child });
        }
        done({ ok: false, timedOut: true, error: 'timeout', finalText: stdout });
      }, timeoutMs);
      timer.unref?.();

      child.stdout?.on?.('data', (chunk) => {
        if (stdout.length < 512 * 1024) stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      });
      child.stderr?.on?.('data', (chunk) => {
        if (stderr.length < 64 * 1024) stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      });
      child.once?.('error', (err) => {
        done({ ok: false, error: String(err?.message || 'cli_error'), finalText: stdout });
      });
      child.once?.('close', (code) => {
        done({ ok: code === 0, exitCode: code, finalText: stdout, stderr });
      });
      try {
        child.stdin?.end?.(prompt);
      } catch {}
    });
  }

  async function startReview({ cid = '', cwd = '', baseRef = '', baseBranch = '', reasoningEffort = 'high', model = '' } = {}) {
    if (disposed) return { ok: false, error: 'runner_disposed' };
    const cleanCid = typeof cid === 'string' ? cid.trim() : '';
    if (!cleanCid || !SAFE_CODEX_CID_RE.test(cleanCid)) {
      return { ok: false, error: 'invalid_cid' };
    }
    const rawCwd = typeof cwd === 'string' ? cwd.trim() : '';
    if (!rawCwd || rawCwd.length > 1024 || rawCwd.includes('\0')) {
      return { ok: false, error: 'invalid_cwd' };
    }
    let resolvedCwd = rawCwd;
    try {
      const st = fsImpl.statSync(rawCwd);
      if (!st.isDirectory()) return { ok: false, error: 'invalid_cwd' };
      resolvedCwd = fsImpl.realpathSync ? fsImpl.realpathSync(rawCwd) : rawCwd;
    } catch {
      return { ok: false, error: 'invalid_cwd' };
    }
    const gitRoots = findGitRootsNoSpawn(resolvedCwd, { fsImpl, platform });
    if (!gitRoots?.topLevel) {
      return { ok: false, error: 'not_git_repo' };
    }
    if (!allowUnregistered) {
      const gitCtx = resolveCommonGitDir(resolvedCwd, { fsImpl, platform }) || gitRoots;
      const mainRootReal = getRealPathPreserveCase(gitCtx.mainRoot || gitCtx.topLevel || resolvedCwd);
      const topLevelReal = getRealPathPreserveCase(gitCtx.topLevel || resolvedCwd);
      const authOpts = { authorizedDirs };
      let authorized = isAuthorizedProjectDir(mainRootReal, authOpts) || isAuthorizedProjectDir(topLevelReal, authOpts);
      if (!authorized) {
        const wtRoots = Array.isArray(authorizedWorktreeRoots)
          ? authorizedWorktreeRoots
          : await collectAuthorizedWorktreeRootsAsync('', authOpts);
        const normTop = normalizeRealPath(topLevelReal);
        authorized = wtRoots.some((r) => normalizeRealPath(r) === normTop);
      }
      if (!authorized) return { ok: false, error: 'unregistered_project_dir' };
    }

    const existing = activeByCid.get(cleanCid);
    if (existing) {
      return { ok: true, alreadyRunning: true, jobId: existing.jobId };
    }

    const effort = VALID_EFFORTS.has(String(reasoningEffort || '').toLowerCase())
      ? String(reasoningEffort).toLowerCase()
      : 'high';
    const startedAt = nowFn();
    const { headSha: startHeadSha, branch } = readGitMeta(resolvedCwd, execFileSyncFn);
    const effectiveBaseRef = resolveReviewBaseRef(resolvedCwd, baseRef, { execFileSyncFn, branch, baseBranch });
    const startDiff = collectCompactDiff(resolvedCwd, effectiveBaseRef, { execFileSyncFn });
    if (!startDiff.ok) {
      return { ok: false, error: startDiff.error || 'git_diff_failed' };
    }
    const jobId = `drev-${startedAt.toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    let cfg = {};
    try { cfg = readCodexConfigFn({ fsMod: fsImpl, env })?.config || {}; } catch {}
    const effectiveModel = (typeof model === 'string' && model.trim()) || cfg.model || '';
    const configFingerprint = computeCodexConfigFingerprint(cfg);

    let interrupted = false;
    let activeInterrupt = null;
    let activeChild = null;

    const triggerInterrupt = async (reason = 'user_interrupt') => {
      interrupted = true;
      if (typeof activeInterrupt === 'function') {
        try { await activeInterrupt(reason); } catch {}
      } else if (activeChild && Number.isInteger(activeChild.pid) && activeChild.pid > 0) {
        try { await killProcessTree(activeChild.pid, { platform, spawnFn, child: activeChild }); } catch {}
      }
    };

    codexJobs?.registerLocalJob?.(
      {
        instanceId: INSTANCE_ID, jobId, conversationId: cleanCid, kind: 'review', mode: 'code_review',
        status: 'running', engine: 'warm_app_server', cwd: resolvedCwd, branch,
        model: effectiveModel || 'codex', effort, ephemeral: true, startedAt,
      },
      triggerInterrupt
    );

    const runPromise = (async () => {
      let finalStatus = 'failed';
      try {
        if (interrupted) { finalStatus = 'interrupted'; return; }
        const prompt = buildQuickReviewPrompt({
          cwd: resolvedCwd, diffText: startDiff.diffText, baseRef: startDiff.baseRef, branch,
        });

        let turnResult = null;
        let needFallback = false;
        let leased = null;
        try {
          leased = await ensurePool().acquire({ configFingerprint });
          if (interrupted) { finalStatus = 'interrupted'; return; }
          turnResult = await leased.worker.runTurn(
            {
              cwd: resolvedCwd, prompt, sandbox: 'read-only', effort, model: effectiveModel || null,
              ephemeral: true, outputSchema: REVIEW_OUTPUT_SCHEMA, timeoutMs,
            },
            {
              onTurnActive: ({ threadId, turnId, interrupt }) => {
                activeInterrupt = interrupt;
                codexJobs?.updateLocalJob?.(jobId, { threadId, turnId, status: 'running' }, INSTANCE_ID);
                if (interrupted) void interrupt('user_interrupt');
              },
              onEvent: (ev) => {
                if (ev?.command) codexJobs?.updateLocalJob?.(jobId, { lastCommand: ev.command }, INSTANCE_ID);
                if (ev?.usage) codexJobs?.updateLocalJob?.(jobId, { usage: ev.usage }, INSTANCE_ID);
              },
            }
          );
        } catch (err) {
          if (err?.preSubmission || err?.code === 'app_server_incompatible' || err?.code === 'pool_exhausted') {
            needFallback = true;
          } else {
            throw err;
          }
        } finally {
          try { leased?.release?.(); } catch {}
          activeInterrupt = null;
        }

        if (interrupted) { finalStatus = 'interrupted'; return; }

        if (needFallback) {
          codexJobs?.updateLocalJob?.(jobId, { engine: 'fallback_exec' }, INSTANCE_ID);
          turnResult = await runFallbackCli({
            cwd: resolvedCwd, prompt, model: effectiveModel, effort,
            onChild: (ch) => { activeChild = ch; },
          });
          activeChild = null;
        }

        if (interrupted || turnResult?.interrupted) {
          finalStatus = 'interrupted';
          return;
        }
        if (turnResult?.timedOut) {
          finalStatus = 'timed_out';
          return;
        }

        const parsed = parseReviewResult(turnResult?.finalText || '');
        if (!parsed.ok) {
          finalStatus = 'failed';
          return;
        }
        const finishedAt = nowFn();
        const endMeta = readGitMeta(resolvedCwd, execFileSyncFn);
        const endDiff = collectCompactDiff(resolvedCwd, startDiff.baseRef, { execFileSyncFn, fsImpl });
        const driftedDuringReview = Boolean(
          startDiff.untrackedIncomplete ||
          !endDiff.ok ||
          endDiff.untrackedIncomplete ||
          (startHeadSha && endMeta.headSha && endMeta.headSha !== startHeadSha) ||
          (startDiff.diffHash && endDiff.diffHash !== startDiff.diffHash)
        );
        saveDaemonReviewResult(
          stateDir,
          {
            cid: cleanCid, jobId, cwd: resolvedCwd, baseRef: startDiff.baseRef, headSha: startHeadSha,
            diffHash: startDiff.diffHash, branch, staleAfterEdit: driftedDuringReview,
            reviewer: effectiveModel || 'codex', verdict: parsed.result.verdict,
            status: verdictToReviewStatus(parsed.result.verdict),
            summary: parsed.result.summary, findings: parsed.result.findings,
            commands_run: parsed.result.commands_run.length > 0
              ? parsed.result.commands_run
              : (Array.isArray(turnResult?.commands_run) ? turnResult.commands_run : []),
            reviewedAt: startedAt, updatedAt: finishedAt, running: false,
          },
          { fsImpl, platform }
        );
        finalStatus = 'completed';
      } catch {
        finalStatus = interrupted ? 'interrupted' : 'failed';
      } finally {
        if (activeByCid.get(cleanCid)?.jobId === jobId) activeByCid.delete(cleanCid);
        codexJobs?.finishLocalJob?.(jobId, { status: finalStatus, finishedAt: nowFn() }, INSTANCE_ID);
      }
    })();

    activeByCid.set(cleanCid, { jobId, cid: cleanCid, cwd: resolvedCwd, baseRef: effectiveBaseRef, startedAt, interrupt: triggerInterrupt, promise: runPromise });
    return { ok: true, started: true, jobId };
  }

  function getLatestReview({ cid = '' } = {}) {
    const cleanCid = typeof cid === 'string' ? cid.trim() : '';
    if (!cleanCid || !SAFE_CODEX_CID_RE.test(cleanCid)) {
      return { ok: false, error: 'invalid_cid' };
    }
    const active = activeByCid.get(cleanCid) || null;
    const saved = readDaemonReviewResults(stateDir, { fsImpl }).entries?.[cleanCid] || null;
    return {
      ok: true,
      cid: cleanCid,
      running: Boolean(active),
      activeJobId: active?.jobId || null,
      review: saved,
    };
  }

  async function dispose() {
    disposed = true;
    const jobs = Array.from(activeByCid.values());
    activeByCid.clear();
    await Promise.allSettled(jobs.map((j) => j.interrupt?.('runner_disposed')));
    if (appPool) {
      const p = appPool;
      appPool = null;
      try { await p.closeAll(); } catch {}
    }
  }

  return { startReview, getLatestReview, dispose, _activePromise: (cid) => activeByCid.get(cid)?.promise || null };
}

export function initDefaultCodexReviewRunner(opts = {}) {
  if (defaultRunner) return defaultRunner;
  defaultRunner = createCodexReviewRunner(opts);
  return defaultRunner;
}

export function getDefaultCodexReviewRunner() {
  return defaultRunner;
}

export function shutdownDefaultCodexReviewRunner() {
  const cur = defaultRunner;
  defaultRunner = null;
  void cur?.dispose?.();
}

export async function handleCodexReviewRpc(action, payload = {}, opts = {}) {
  const runner = opts.runner || defaultRunner || initDefaultCodexReviewRunner({ stateDir: opts.stateDir || STATE_DIR });
  if (action === 'codex.review.start') return runner.startReview(payload);
  if (action === 'codex.review.latest') return runner.getLatestReview(payload);
  return { ok: false, error: `unsupported_codex_review_action:${action}` };
}
