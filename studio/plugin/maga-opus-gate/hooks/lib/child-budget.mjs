/**
 * Stateful Per-Child Polling Budget & Context-Pressure Guard for subagent sessions.
 * Standalone hook helper (Node built-ins + `./{git-landing,quota-probe,escalation,fleet-nudges}.mjs` only).
 *
 * - Stores compact numeric/boolean state in `pluginDataDir/child-budgets/<cid>.json`
 *   (outside parent's 32-file prune pool; pruned independently at 128 files / 24h)
 * - Uses `wx` lockfile + atomic tmp-rename for serialized updates; persists ZERO transcript text
 */
import fs from 'node:fs';
import path from 'node:path';
import { readTranscriptTailUtf8 } from './escalation.mjs';
import { EDIT_TOOLS, estimateWaitCommandSeconds, getPromptContextTokens } from './fleet-nudges.mjs';
import { pruneDirFiles, readJsonSafe, sha1Short } from './git-landing.mjs';
import { writeAtomicJson } from './quota-probe.mjs';

export const CHILD_BUDGETS_SUBDIR = 'child-budgets';
export const CHILD_BUDGET_MAX_FILES = 128;
export const CHILD_BUDGET_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_CHILD_POLLS_SOFT = 10;
export const MAX_CHILD_POLLS_HARD = 15;
export const MAX_CHILD_POLL_EPISODE_MS = 25 * 60 * 1000;
export const CHILD_POLL_IDLE_GAP_MS = 10 * 60 * 1000;
export const CHILD_CTX_SOFT_TOKENS = 300_000;
export const CHILD_CTX_HARD_TOKENS = 420_000;
export const CHILD_GRACE_CALLS = 3;
export const CHILD_TURNS_SOFT_READONLY = 25;
export const CHILD_TURNS_SOFT_WRITER = 50;
export const CHILD_CTX_320K_TOKENS = 320_000;

const MAX_RECENT_DEDUP_KEYS = 24;
const LOCK_RETRY_MS = 15;
const LOCK_MAX_RETRIES = 100;
const STALE_LOCK_MS = 5000;
const NEUTRAL_CHILD_TOOLS = new Set(['update_focus', 'update_steps']);
const PARENT_MSG_SENDER_RE = /\bsender=(?!system\b)[A-Za-z0-9_-]{8,}(?=\s|$)/;
const HANDOFF_TEMPLATE =
  '- Status: HANDOFF_NEEDED\n' +
  '- Completed & Verified: <modified files + observed checks>\n' +
  '- Workspace & Remote State: <branch/worktree/running jobs>\n' +
  '- Learned Env Facts: <key constraints/flags>\n' +
  '- Next Concrete Step: <exact next action>';

const LOCK_SLEEP_BUF =
  typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSyncMs(ms) {
  if (!LOCK_SLEEP_BUF || ms <= 0) return;
  try {
    Atomics.wait(LOCK_SLEEP_BUF, 0, 0, ms);
  } catch {}
}

export function getChildBudgetPaths(pluginDataDir, cid) {
  const budgetsDir = path.join(pluginDataDir, CHILD_BUDGETS_SUBDIR);
  const safeName = path.basename(String(cid || ''));
  return {
    budgetsDir,
    stateFile: path.join(budgetsDir, `${safeName}.json`),
    lockFile: path.join(budgetsDir, `${safeName}.lock`),
  };
}

export function normalizeChildBudgetState(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawPoll = Number(src.pollCount);
  const rawStart = Number(src.episodeStartAt);
  const rawLastPoll = Number(src.lastPollAt);
  const rawActiveMs = Number(src.activePollMs);
  const rawToolCalls = Number(src.toolCallCount);
  const rawMaxCtx = Number(src.maxCtxTokens);
  const hasGraceNum =
    src.handoffGraceRemaining !== undefined &&
    src.handoffGraceRemaining !== null &&
    Number.isFinite(Number(src.handoffGraceRemaining));
  const graceVal = hasGraceNum ? Math.floor(Number(src.handoffGraceRemaining)) : -1;
  const handoffGraceRemaining = graceVal >= 0 ? Math.min(CHILD_GRACE_CALLS, graceVal) : -1;
  const hasWakeupNum =
    src.lastWakeupStepIdx !== undefined &&
    src.lastWakeupStepIdx !== null &&
    Number.isFinite(Number(src.lastWakeupStepIdx)) &&
    Number(src.lastWakeupStepIdx) >= 0;
  const hasPollStepNum =
    src.lastPollStepIdx !== undefined &&
    src.lastPollStepIdx !== null &&
    Number.isFinite(Number(src.lastPollStepIdx)) &&
    Number(src.lastPollStepIdx) >= 0;
  const ctx300kSent = Boolean(src.ctx300kSent || src.ctx320kSent);
  const recentKeys = Array.isArray(src.recentKeys)
    ? src.recentKeys.filter((k) => typeof k === 'string' && k.length > 0 && k.length <= 96).slice(-MAX_RECENT_DEDUP_KEYS)
    : [];
  return {
    pollCount: Number.isFinite(rawPoll) && rawPoll >= 0 ? Math.floor(rawPoll) : 0,
    episodeStartAt: Number.isFinite(rawStart) && rawStart > 0 ? Math.floor(rawStart) : 0,
    lastPollAt: Number.isFinite(rawLastPoll) && rawLastPoll > 0 ? Math.floor(rawLastPoll) : 0,
    activePollMs: Number.isFinite(rawActiveMs) && rawActiveMs >= 0 ? Math.floor(rawActiveMs) : 0,
    softPollNudgeSent: Boolean(src.softPollNudgeSent),
    lastToolWasPoll: Boolean(src.lastToolWasPoll),
    hasEdited: Boolean(src.hasEdited),
    toolCallCount: Number.isFinite(rawToolCalls) && rawToolCalls >= 0 ? Math.floor(rawToolCalls) : 0,
    maxCtxTokens: Number.isFinite(rawMaxCtx) && rawMaxCtx >= 0 ? Math.floor(rawMaxCtx) : 0,
    ctx300kSent,
    ctx320kSent: ctx300kSent,
    turnWarnSent: Boolean(src.turnWarnSent),
    handoffWarnSent: Boolean(src.handoffWarnSent),
    handoffGraceRemaining,
    handoffForced: Boolean(src.handoffForced || handoffGraceRemaining === 0),
    lastWakeupStepIdx: hasWakeupNum ? Math.floor(Number(src.lastWakeupStepIdx)) : -1,
    lastPollStepIdx: hasPollStepNum ? Math.floor(Number(src.lastPollStepIdx)) : -1,
    recentKeys,
  };
}

export function isChildPollToolCall(toolName, args) {
  const name = String(toolName || '').trim().toLowerCase();
  if (name === 'manage_task') {
    const action = String(args?.Action ?? args?.action ?? '').trim().toLowerCase();
    return action === 'status';
  }
  if (name === 'run_command') {
    if (
      args?.IsDaemon === true ||
      args?.isDaemon === true ||
      String(args?.IsDaemon ?? args?.isDaemon ?? '').toLowerCase() === 'true'
    ) {
      return false;
    }
    const cmdLine = String(args?.CommandLine ?? args?.command ?? '').trim();
    if (!cmdLine) return false;
    return estimateWaitCommandSeconds(cmdLine) >= 30;
  }
  return false;
}

function buildDedupKey(event, toolName, args, payload) {
  const stepIdx = payload?.stepIdx;
  if (!Number.isInteger(stepIdx)) return '';
  let argsJson = '{}';
  try {
    argsJson = JSON.stringify(args && typeof args === 'object' ? args : {});
  } catch {}
  const argsHash = event === 'PreToolUse' ? sha1Short(argsJson).slice(0, 8) : '';
  return `${stepIdx}:${event}:${String(toolName || '').trim()}:${argsHash}`;
}

function recordDedupKey(state, key) {
  if (!key) return;
  if (!state.recentKeys.includes(key)) {
    state.recentKeys = state.recentKeys.concat(key).slice(-MAX_RECENT_DEDUP_KEYS);
  }
}

function withChildBudgetLock(lockFile, fn, fsModule = fs) {
  fsModule.mkdirSync(path.dirname(lockFile), { recursive: true });
  let acquired = false;
  for (let attempt = 0; attempt < LOCK_MAX_RETRIES; attempt += 1) {
    try {
      const fd = fsModule.openSync(lockFile, 'wx');
      acquired = true;
      try {
        fsModule.writeSync(fd, `${process.pid}\n`);
      } finally {
        fsModule.closeSync(fd);
      }
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fsModule.statSync(lockFile);
        if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          fsModule.rmSync(lockFile, { force: true });
          continue;
        }
      } catch {}
      sleepSyncMs(LOCK_RETRY_MS);
    }
  }
  if (!acquired) return null;
  try {
    return fn();
  } finally {
    try {
      fsModule.rmSync(lockFile, { force: true });
    } catch {}
  }
}

function readChildTranscriptTelemetry(transcriptPath, fsModule = fs) {
  const out = { latestTokens: 0, plannerTurns: 0, latestWakeupStepIdx: -1, latestNonPollStepIdx: -1 };
  if (!transcriptPath || typeof transcriptPath !== 'string' || !fsModule.existsSync(transcriptPath)) {
    return out;
  }
  let text = '';
  try {
    text = readTranscriptTailUtf8(transcriptPath, fsModule);
  } catch {
    return out;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed);
      if (!row || typeof row !== 'object') continue;
      if (row.type === 'PLANNER_RESPONSE') {
        out.plannerTurns += 1;
        const tok = getPromptContextTokens(row);
        if (tok > 0) out.latestTokens = tok;
        const tcs = Array.isArray(row.tool_calls) ? row.tool_calls : Array.isArray(row.toolCalls) ? row.toolCalls : [];
        if (Number.isInteger(row.step_index) && tcs.length > 0) {
          const hasNonPoll = tcs.some((tc) => {
            const n = String(tc?.name || '').trim().toLowerCase();
            return n && !NEUTRAL_CHILD_TOOLS.has(n) && !isChildPollToolCall(n, tc?.args);
          });
          if (hasNonPoll) out.latestNonPollStepIdx = Math.max(out.latestNonPollStepIdx, row.step_index);
        }
      } else if (Number.isInteger(row.step_index) && row.step_index > 0) {
        const content = typeof row.content === 'string' ? row.content : '';
        const isParentMsg = /\[Message\]/.test(content) && PARENT_MSG_SENDER_RE.test(content);
        if (
          (row.type === 'USER_INPUT' && (!/^The following is a <SYSTEM_MESSAGE>/i.test(content.trim()) || isParentMsg)) ||
          (row.type === 'SYSTEM_MESSAGE' && isParentMsg)
        ) {
          out.latestWakeupStepIdx = Math.max(out.latestWakeupStepIdx, row.step_index);
        }
      }
    } catch {}
  }
  return out;
}

function resetPollEpisode(state) {
  state.pollCount = 0;
  state.episodeStartAt = 0;
  state.lastPollAt = 0;
  state.activePollMs = 0;
  state.softPollNudgeSent = false;
  state.lastToolWasPoll = false;
  state.lastPollStepIdx = -1;
}

function injectSystemMsg(msg) {
  return {
    injectSteps: [{ systemMessage: { systemMessage: msg } }],
  };
}

function buildHandoffDeny() {
  return {
    decision: 'deny',
    reason:
      '[MAGA Fleet · Handoff Required] Context >=420k grace window exhausted. Mutating tools are blocked; ' +
      'reads and `send_message` remain open. Return the 5-field HANDOFF_NEEDED receipt to the parent now:\n' +
      HANDOFF_TEMPLATE,
  };
}

function buildHandoffGateWarning(tokens, remaining = CHILD_GRACE_CALLS) {
  const k = Math.round(tokens / 1000);
  const left = Math.max(0, Number.isFinite(Number(remaining)) ? Math.floor(Number(remaining)) : CHILD_GRACE_CALLS);
  return (
    `[MAGA Fleet · Context ${k}k Handoff Gate] Subagent context reached ${k}k (>=420k). ` +
    `You have ${left} grace tool calls left to leave files clean/compilable, then mutating tools will be blocked ` +
    'while reads and `send_message` remain open. Send the 5-field HANDOFF_NEEDED receipt:\n' +
    HANDOFF_TEMPLATE
  );
}

function persistChildState(budgetsDir, stateFile, state, now) {
  writeAtomicJson(stateFile, state);
  pruneDirFiles(budgetsDir, {
    maxFiles: CHILD_BUDGET_MAX_FILES,
    maxAgeMs: CHILD_BUDGET_MAX_AGE_MS,
    pruneNow: now,
  });
}

function buildPollBudgetDeny() {
  return {
    decision: 'deny',
    reason:
      '[MAGA Fleet · Subagent Poll Budget] Exceeded active polling budget in this episode (15 polls or 25m). ' +
      'End this turn and wait for background notification, or return the log path and check command to the parent session.',
  };
}

/**
 * Evaluate and persist per-child polling episode budget, two-stage context/turn limits, and 420k handoff gate.
 * Never denies `send_message`, `read_file`, `update_focus`, or `update_steps`.
 */
export function evaluateChildBudget(event, ctx, { fsModule = fs } = {}) {
  const { cid, pluginDataDir, toolName, args, payload } = ctx || {};
  if (!cid || !pluginDataDir) return null;
  const now = Number(ctx.now) > 0 ? Number(ctx.now) : Date.now();
  const lowerTool = String(toolName || '').trim().toLowerCase();

  if (event === 'PreToolUse' && NEUTRAL_CHILD_TOOLS.has(lowerTool)) {
    return null;
  }

  const { budgetsDir, stateFile, lockFile } = getChildBudgetPaths(pluginDataDir, cid);
  const dedupKey = buildDedupKey(event, toolName, args, payload);

  return withChildBudgetLock(
    lockFile,
    () => {
      const fileExists = fsModule.existsSync(stateFile);
      const rawState = fileExists ? readJsonSafe(stateFile, null, fsModule) : null;
      const state = normalizeChildBudgetState(rawState);
      const dedupHit = Boolean(dedupKey && state.recentKeys.includes(dedupKey));
      let stateDirty = fileExists && rawState === null;

      const telemetry = readChildTranscriptTelemetry(payload?.transcriptPath, fsModule);
      if (telemetry.latestWakeupStepIdx > state.lastWakeupStepIdx) {
        state.lastWakeupStepIdx = telemetry.latestWakeupStepIdx;
        resetPollEpisode(state);
        stateDirty = true;
      }
      if (telemetry.latestTokens > state.maxCtxTokens) {
        state.maxCtxTokens = telemetry.latestTokens;
        stateDirty = true;
      }
      if (state.lastToolWasPoll && state.lastPollStepIdx >= 0 && telemetry.latestNonPollStepIdx > state.lastPollStepIdx) {
        state.lastToolWasPoll = false;
        stateDirty = true;
      }

      if (event === 'PreToolUse') {
        const isMutating = EDIT_TOOLS.has(lowerTool) || lowerTool === 'run_command';
        if (
          isMutating &&
          telemetry.latestTokens >= CHILD_CTX_HARD_TOKENS &&
          state.handoffGraceRemaining < 0 &&
          !state.handoffForced
        ) {
          state.handoffGraceRemaining = CHILD_GRACE_CALLS;
          state.ctx300kSent = true;
          state.ctx320kSent = true;
          stateDirty = true;
        }

        if (isMutating && state.handoffForced === true) {
          if (stateDirty) persistChildState(budgetsDir, stateFile, state, now);
          return buildHandoffDeny();
        }

        if (isMutating && state.handoffGraceRemaining > 0 && !dedupHit) {
          state.handoffGraceRemaining -= 1;
          if (state.handoffGraceRemaining === 0) state.handoffForced = true;
          stateDirty = true;
        }

        if (isChildPollToolCall(toolName, args)) {
          if (!dedupHit) {
            if (state.lastPollAt > 0 && now - state.lastPollAt > CHILD_POLL_IDLE_GAP_MS) {
              resetPollEpisode(state);
            }
            if (state.pollCount === 0 || state.episodeStartAt <= 0) {
              state.episodeStartAt = now;
              state.activePollMs = 0;
            } else if (state.lastToolWasPoll && state.lastPollAt > 0) {
              const gap = Math.max(0, now - state.lastPollAt);
              state.activePollMs += Math.min(CHILD_POLL_IDLE_GAP_MS, gap);
            }
            state.lastToolWasPoll = true;
            state.lastPollAt = now;
            if (Number.isInteger(payload?.stepIdx)) state.lastPollStepIdx = payload.stepIdx;
            state.pollCount += 1;
            recordDedupKey(state, dedupKey);
            stateDirty = true;
          }
          if (stateDirty) persistChildState(budgetsDir, stateFile, state, now);
          if (
            state.pollCount >= MAX_CHILD_POLLS_HARD ||
            state.activePollMs >= MAX_CHILD_POLL_EPISODE_MS
          ) {
            return buildPollBudgetDeny();
          }
          return null;
        }

        if (lowerTool !== 'send_message' && !dedupHit) {
          state.lastToolWasPoll = false;
          if (EDIT_TOOLS.has(lowerTool)) state.hasEdited = true;
          state.toolCallCount += 1;
          recordDedupKey(state, dedupKey);
          stateDirty = true;
        }
        if (stateDirty) persistChildState(budgetsDir, stateFile, state, now);
        return null;
      }

      if (event === 'PreInvocation') {
        if (dedupHit) {
          if (stateDirty) persistChildState(budgetsDir, stateFile, state, now);
          return null;
        }

        if (
          !state.handoffWarnSent &&
          (telemetry.latestTokens >= CHILD_CTX_HARD_TOKENS ||
            state.handoffGraceRemaining >= 0 ||
            state.handoffForced)
        ) {
          if (state.handoffGraceRemaining < 0 && !state.handoffForced) {
            state.handoffGraceRemaining = CHILD_GRACE_CALLS;
          }
          state.handoffWarnSent = true;
          state.ctx300kSent = true;
          state.ctx320kSent = true;
          recordDedupKey(state, dedupKey);
          persistChildState(budgetsDir, stateFile, state, now);
          const warnTokens = Math.max(telemetry.latestTokens, state.maxCtxTokens, CHILD_CTX_HARD_TOKENS);
          const rem = state.handoffForced ? 0 : Math.max(0, state.handoffGraceRemaining);
          return injectSystemMsg(buildHandoffGateWarning(warnTokens, rem));
        }

        const episodeActive = !(state.lastPollAt > 0 && now - state.lastPollAt > CHILD_POLL_IDLE_GAP_MS);
        if (episodeActive && state.pollCount >= MAX_CHILD_POLLS_SOFT && !state.softPollNudgeSent) {
          state.softPollNudgeSent = true;
          recordDedupKey(state, dedupKey);
          persistChildState(budgetsDir, stateFile, state, now);
          return injectSystemMsg(
            `[MAGA Fleet · Subagent Poll Budget] This subagent has polled ${state.pollCount} times in the current episode (limit: 15 polls or 25m). ` +
              'Stop polling; end this turn to wait for background completion or return the log path and check command to the parent session.'
          );
        }

        if (telemetry.latestTokens >= CHILD_CTX_SOFT_TOKENS && !state.ctx300kSent) {
          state.ctx300kSent = true;
          state.ctx320kSent = true;
          recordDedupKey(state, dedupKey);
          persistChildState(budgetsDir, stateFile, state, now);
          const k = Math.round(telemetry.latestTokens / 1000);
          return injectSystemMsg(
            `[MAGA Fleet · Subagent Context ${k}k] Subagent context reached ${k}k (>=300k). ` +
              'Finish only the current atomic step and prepare a concise 5-field HANDOFF_NEEDED receipt with modified files, observed results, and remaining steps for the parent session.'
          );
        }

        const turnLimit = state.hasEdited ? CHILD_TURNS_SOFT_WRITER : CHILD_TURNS_SOFT_READONLY;
        const turns = telemetry.plannerTurns > 0 ? telemetry.plannerTurns : state.toolCallCount;
        if (!state.turnWarnSent && turns >= turnLimit) {
          state.turnWarnSent = true;
          recordDedupKey(state, dedupKey);
          persistChildState(budgetsDir, stateFile, state, now);
          return injectSystemMsg(
            `[MAGA Fleet · Subagent Turn Budget] Subagent reached ${turns} turns (soft limit: ${turnLimit}). ` +
              'Finish only the current atomic step, leave files clean/compilable, and prepare a concise HANDOFF_NEEDED receipt (advisory only).'
          );
        }

        if (stateDirty) persistChildState(budgetsDir, stateFile, state, now);
      }

      return null;
    },
    fsModule
  );
}
