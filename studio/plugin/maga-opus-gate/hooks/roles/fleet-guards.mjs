/**
 * Parent-side Fleet Guards for `maga-opus-gate`:
 * 1) `CreateConversation` Guard (`PreToolUse(run_command)`): blocks Opus / bare `"pro"` alias in HTTP CreateConversation calls.
 * 2) Opus Parent `invoke_subagent` Guard: asks confirmation before delegating `model: inherit` subagents from Opus.
 * 3) Parent `send_message` Reuse Cap: caps waking exhausted (>=220k / handoff) children and nudges at >=3 wakeups.
 * 4) Parent Anti-Polling Soft Nudge: queues passive-wakeup advisory on repeated `manage_subagents(list)` / short `schedule`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CHILD_BUDGETS_SUBDIR } from '../lib/child-budget.mjs';
import { getSafeCid } from '../lib/conversation-state.mjs';
import { readTranscriptTailUtf8 } from '../lib/escalation.mjs';
import { EDIT_TOOLS, ensureFleetNudgeState, setChildWakeupEntry } from '../lib/fleet-nudges.mjs';
import { readJsonSafe } from '../lib/git-landing.mjs';

export const MODEL_GUARD_CONFIG = Object.freeze({
  DEFAULT_MAIN_SESSION_MODEL: 'gemini-4-neon-xhigh',
  DISALLOWED_CREATE_CONV_ALIASES: new Set(['pro']),
  OPUS_MODEL_RE: /claude[-_\s]?opus|\bopus\b/i,
  INHERITING_SUBAGENT_TYPES: new Set(['worker', 'runner', 'verifier']),
});

const HTTP_INVOKE_RE = /\b(?:curl|fetch|wget|axios|urllib|requests|httpx|Invoke-RestMethod|Invoke-WebRequest)\b|\bhttps?\.request\b/i;
const CREATE_CONV_ENDPOINT_RE = /ConversationService\/CreateConversation\b/;
const UNESCAPED_MODEL_RE = /(?:["']model["']|\bmodel)\s*:\s*(["'])([^"'\r\n\\{},]+)\1/gi;
const ESCAPED_MODEL_RE = /\\"model\\"\s*:\s*\\"([^"\\\r\n{},]+)\\"/gi;

const CHILD_REUSE_CTX_LIMIT = 220_000;
const SHORT_SCHEDULE_MAX_SEC = 300;
const PASSIVE_WAKEUP_NUDGE =
  '[MAGA Fleet · Passive Wakeup] Detected repeated subagent status polling / short timer re-arms. ' +
  'End your turn without polling; subagents wake the parent automatically when done.';

function extractCreateConvModels(cmdLine) {
  const models = [];
  for (const m of cmdLine.matchAll(UNESCAPED_MODEL_RE)) {
    const val = String(m[2] || '').trim();
    if (val) models.push(val);
  }
  for (const m of cmdLine.matchAll(ESCAPED_MODEL_RE)) {
    const val = String(m[1] || '').trim();
    if (val) models.push(val);
  }
  return models;
}

export function checkCreateConversationGuard(cmdLine) {
  if (!cmdLine || !HTTP_INVOKE_RE.test(cmdLine) || !CREATE_CONV_ENDPOINT_RE.test(cmdLine)) {
    return null;
  }
  const models = extractCreateConvModels(cmdLine);
  if (!models.length) return null;

  const { DEFAULT_MAIN_SESSION_MODEL, DISALLOWED_CREATE_CONV_ALIASES, OPUS_MODEL_RE } = MODEL_GUARD_CONFIG;
  if (models.some((m) => OPUS_MODEL_RE.test(m))) {
    return {
      decision: 'deny',
      reason:
        '[MAGA Fleet · CreateConversation Guard] Creating a top-level Opus conversation is disallowed to protect Opus quota. ' +
        `Pass \`"model": "${DEFAULT_MAIN_SESSION_MODEL}"\` and summon \`review-opus\` via \`swarm\` (\`opus-gate\`) inside the session instead.`,
    };
  }
  if (models.some((m) => DISALLOWED_CREATE_CONV_ALIASES.has(m.toLowerCase()))) {
    return {
      decision: 'deny',
      reason:
        '[MAGA Fleet · CreateConversation Guard] `"model": "pro"` silently routes to Hydrogen. ' +
        `Pass explicit \`"model": "${DEFAULT_MAIN_SESSION_MODEL}"\` (or \`"flash"\` for lightweight automation).`,
    };
  }
  return null;
}

function readLatestPlannerModel(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string' || !fs.existsSync(transcriptPath)) {
    return '';
  }
  let text = '';
  try {
    text = readTranscriptTailUtf8(transcriptPath);
  } catch {
    return '';
  }
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const t = lines[i].trim();
    if (!t) continue;
    try {
      const row = JSON.parse(t);
      if (row?.type === 'PLANNER_RESPONSE') {
        const model = String(row.model || row.modelName || row.model_name || '').trim();
        if (model) return model;
      }
    } catch {}
  }
  return '';
}

function resetParentPollStreak(st, ctx) {
  if (st.parentPollStreak > 0 || st.parentPollNudgeSent) {
    st.parentPollStreak = 0;
    st.parentPollNudgeSent = false;
    ctx.persistAfterInvocation = true;
  }
}

function recordParentPollTick(st, ctx) {
  st.parentPollStreak += 1;
  if (st.parentPollStreak >= 3 && !st.parentPollNudgeSent) {
    st.parentPollNudgeSent = true;
    st.pendingNudge = PASSIVE_WAKEUP_NUDGE;
  }
  ctx.persistAfterInvocation = true;
}

function isChildExhaustedForReuse(childState) {
  if (!childState || typeof childState !== 'object') return false;
  if (Number(childState.maxCtxTokens) >= CHILD_REUSE_CTX_LIMIT) return true;
  if (childState.handoffForced === true) return true;
  const grace = childState.handoffGraceRemaining;
  return grace !== undefined && grace !== null && Number.isFinite(Number(grace)) && Number(grace) >= 0;
}

export function evaluate(event, ctx) {
  if (event !== 'PreToolUse') return null;
  const { toolName, args, payload } = ctx;
  const lowerTool = String(toolName || '').trim().toLowerCase();

  if (lowerTool === 'run_command') {
    const cmdLine = String(args?.CommandLine || args?.command || '').trim();
    return checkCreateConversationGuard(cmdLine);
  }

  if (!ctx.fleetActive) return null;

  const st = ctx.conv ? ensureFleetNudgeState(ctx.conv) : null;

  if (lowerTool === 'invoke_subagent') {
    if (st) resetParentPollStreak(st, ctx);
    const typeName = String(args?.TypeName ?? args?.typeName ?? '').trim();
    if (MODEL_GUARD_CONFIG.INHERITING_SUBAGENT_TYPES.has(typeName.toLowerCase())) {
      const parentModel =
        String(payload?.modelName || '').trim() || readLatestPlannerModel(payload?.transcriptPath);
      if (MODEL_GUARD_CONFIG.OPUS_MODEL_RE.test(parentModel)) {
        return {
          decision: 'ask',
          reason:
            `[MAGA Fleet · Opus Subagent Guard] Active parent runs on Claude Opus and \`${typeName}\` uses \`model: inherit\`, which will burn Opus quota. ` +
            'Confirm only if intentional, or switch parent to Gemini Neon before delegating.',
        };
      }
    }
    if (st && (st.exploreIgnoredCount > 0 || st.exploreMuted)) {
      st.exploreIgnoredCount = 0;
      st.exploreMuted = false;
      ctx.persistAfterInvocation = true;
    }
    return null;
  }

  if (!st) return null;

  if (lowerTool === 'send_message') {
    resetParentPollStreak(st, ctx);
    const targetCid = getSafeCid(args?.Recipient ?? args?.recipient ?? '');
    if (!targetCid) return null;

    const existing = st.childWakeups[targetCid] || { count: 0, lastStepIdx: -1, nudged: false, updatedAt: 0 };
    const entry = { ...existing };
    const stepIdx = payload?.stepIdx;
    const stepDedup = Number.isInteger(stepIdx) && entry.lastStepIdx === stepIdx;
    if (!stepDedup) {
      entry.count += 1;
      if (Number.isInteger(stepIdx)) entry.lastStepIdx = stepIdx;
      entry.updatedAt = ctx.now || Date.now();
      setChildWakeupEntry(st, targetCid, entry);
      ctx.persistAfterInvocation = true;
    }

    const childBudgetPath = ctx.pluginDataDir
      ? path.join(ctx.pluginDataDir, CHILD_BUDGETS_SUBDIR, `${targetCid}.json`)
      : '';
    const childState = childBudgetPath ? readJsonSafe(childBudgetPath, null) : null;
    if (childState?.handoffForced === true) {
      return {
        decision: 'deny',
        reason:
          '[MAGA Fleet · Relay Handoff] Target subagent already reached its 420k handoff gate (`HANDOFF_NEEDED`). ' +
          'Do not wake the exhausted child again; spawn a fresh 0k-context Relay subagent with the 5-field HANDOFF_NEEDED brief (or take over >5m waits with `schedule`).',
      };
    }
    if (entry.count >= 2 && isChildExhaustedForReuse(childState)) {
      return {
        decision: 'deny',
        reason:
          '[MAGA Fleet · Relay Handoff] Target subagent already reached >=2 wakeups with high context/handoff state. ' +
          'Do not wake the exhausted child again; spawn a fresh 0k-context Relay subagent with the 5-field HANDOFF_NEEDED brief (or take over >5m waits with `schedule`).',
      };
    }

    if (entry.count >= 3 && !entry.nudged) {
      entry.nudged = true;
      setChildWakeupEntry(st, targetCid, entry);
      st.pendingNudge =
        `[MAGA Fleet · Relay Handoff] Subagent \`${targetCid}\` has been woken ${entry.count} times. ` +
        'For the next phase, spawn a fresh 0k-context Relay subagent with the 5-field HANDOFF_NEEDED brief instead of continuing to reuse an aging child.';
      ctx.persistAfterInvocation = true;
    }
    return null;
  }

  if (lowerTool === 'manage_subagents') {
    const action = String(args?.Action ?? args?.action ?? '').trim().toLowerCase();
    if (action === 'list') {
      recordParentPollTick(st, ctx);
    } else if (action === 'kill' || action === 'kill_all' || action === 'killall') {
      resetParentPollStreak(st, ctx);
    }
    return null;
  }

  if (lowerTool === 'schedule') {
    const cron = String(args?.CronExpression ?? args?.cronExpression ?? '').trim();
    const dur = Number(args?.DurationSeconds ?? args?.durationSeconds ?? 0);
    if (!cron && Number.isFinite(dur) && dur > 0 && dur <= SHORT_SCHEDULE_MAX_SEC) {
      recordParentPollTick(st, ctx);
    }
    return null;
  }

  if (EDIT_TOOLS.has(lowerTool)) {
    resetParentPollStreak(st, ctx);
  }
  return null;
}
