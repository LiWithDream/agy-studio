import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CASE_INSENSITIVE_FS, findFastUpwardLocks, computeCanonicalRepoIdentity,
  getSafeCid, hasValidLockedFileConsent, isConversationMemoryEnabled, isDeterministicLocksEnabled,
  MEMORY_REJECT_FUSE_LIMIT, appendAnchorDecision, saveProjectMemory, undecidedRepoAnchors, withMemoryLock,
  isInsideDirPath, isSafeBoundedRegex, loadConvAnchorState,
  matchesShellScope, normalizeLocksSchema, normalizeRelCompare, resolveAnchorPaths,
  resolveProjectShellLocksMode, touchPluginPulse, writeAtomicJson,
} from './lib/anchor-paths.mjs';
import {
  appendSessionAnchor, evaluatePostCompactionReanchor, postCompactionBrief, seedInheritedAnchorsIfNeeded, messageStep, transcriptStats,
} from './lib/reanchor.mjs';
import { editTarget, evaluateRuleWhyPinGuard } from './lib/rule-guard.mjs';
import { isDirectEntryExecution, validateCall } from './../mcp/anchors-mcp-server.mjs';

export { evaluatePostCompactionReanchor, evaluateRuleWhyPinGuard, resolveAnchorPaths };
export {
  redactSensitiveText, renameWithWinRetry, sha1Short,
} from './lib/anchor-paths.mjs';

const allow = { decision: 'allow' };
const HOOKS_JSON_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks.json');
const cwdOf = (payload, args) => args.Cwd || args.cwd || payload.cwd || process.cwd();
const pathsFor = opts => resolveAnchorPaths({ ...opts, studioPrefsFile: opts.studioPrefsFile || opts.prefsFile });

function ask(entry, detail, fallback, label = 'Lock') {
  const source = entry.source ? ` (${String(entry.source).slice(0, 40)})` : '';
  const quote = String(entry.quote || fallback).slice(0, 220);
  const reopen = entry.reopenIf ? ` [reopen-if: ${String(entry.reopenIf).slice(0, 100)}]` : '';
  return { decision: 'force_ask', reason: `[AGY Studio ${label} Guard] ${detail}${source}: "${quote}"${reopen}` };
}

function* matchingFileLocks(target) {
  const loaded = findFastUpwardLocks(path.dirname(target));
  if (!loaded) return;
  const relatives = [loaded.topLevel, loaded.mainRoot, loaded.locksRoot]
    .filter(root => root && isInsideDirPath(target, root)).map(root => normalizeRelCompare(target, root));
  for (const entry of normalizeLocksSchema(loaded.locks).lockedFiles) {
    if (typeof entry?.path !== 'string') continue;
    const raw = entry.path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const key = CASE_INSENSITIVE_FS ? raw.toLowerCase() : raw;
    if (!key || !relatives.some(rel => rel === key || rel.startsWith(key + '/'))) continue;
    yield { entry, raw, key };
  }
}

function fileLocks(target, state, now) {
  for (const { entry, raw, key } of matchingFileLocks(target)) {
    if (hasValidLockedFileConsent(state, 'lockedFile:' + key, now)) continue;
    return ask(entry, `File '${raw}' is locked`, 'Locked by repository .agents/locks.json');
  }
  return allow;
}

function recordLockedFileConsent(target, state, paths, now) {
  if (!isDeterministicLocksEnabled(paths.prefsFile)) return false;
  let recorded = false;
  for (const { key } of matchingFileLocks(target)) {
    (state.approvedLocks ??= {})['lockedFile:' + key] = now;
    recorded = true;
  }
  return recorded;
}

function shellLocks(cwd, cmd, paths) {
  const loaded = findFastUpwardLocks(cwd);
  if (!loaded || !cmd || resolveProjectShellLocksMode(cwd, paths.stateDir) === 'launcher') return allow;
  const locks = normalizeLocksSchema(loaded.locks);
  for (const entry of locks.paramLocks) {
    if (!entry || !matchesShellScope(entry.scope, cmd)) continue;
    const key = String(entry.key ?? '').trim(), expected = String(entry.expected ?? '').trim();
    if (!expected || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key)) continue;
    const flag = key.toLowerCase().replace(/_/g, '-');
    const assignments = [
      new RegExp(`(?:^|[\\s;"'&|])${key}=["']?([^\\s;"'&|]+)`, 'g'),
      new RegExp(`(?:^|[\\s;"'&|])--${flag}(?:=|\\s+)["']?([^\\s;"'&|]+)`, 'gi'),
    ];
    for (const assignment of assignments) {
      for (const [, actual] of cmd.matchAll(assignment)) {
        if (actual !== expected) return ask(entry, `'${key}=${actual}' overrides locked value '${expected}'`, `${key} is locked to ${expected}`);
      }
    }
  }
  for (const entry of locks.bannedPatterns) {
    if (!entry.appliesTo.includes('shell') || !matchesShellScope(entry.scope, cmd) || !isSafeBoundedRegex(entry.pattern)) continue;
    try {
      const flags = /^[im]{0,2}$/.test(entry.flags) ? entry.flags : '';
      if (new RegExp(entry.pattern, flags).test(cmd)) {
        return ask(entry, `Command hits locked dead-end '${entry.id || entry.pattern}'`, 'Matches falsified tombstone pattern', 'Tombstone');
      }
    } catch { /* Ignore malformed repository patterns. */ }
  }
  return allow;
}

function evaluateDeterministicLocks(payload, paths, cid, opts) {
  if (!isDeterministicLocksEnabled(paths.prefsFile)) return allow;
  const { name, args = {} } = payload?.toolCall || {};
  if (name === 'run_command') return shellLocks(cwdOf(payload, args), String(args.CommandLine || args.command || ''), paths);
  const target = editTarget(payload);
  if (!target || isInsideDirPath(target, payload?.artifactDirectoryPath)) return allow;
  const { state } = loadConvAnchorState(paths.pluginDataDir, cid);
  return fileLocks(target, state, opts.now ?? Date.now());
}

export function evaluateLocksPreToolUse(payload, opts = {}) {
  const paths = pathsFor(opts), cid = getSafeCid(payload?.conversationId);
  return evaluateDeterministicLocks(payload, paths, cid, opts);
}

function parsed(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function toolIdentity(payload) {
  const { name, args = {} } = payload.toolCall || {};
  const wrapped = name === 'call_mcp_tool', raw = wrapped ? args.ToolName : name;
  const match = /^(?:default_api:)?(?:mcp_maga-anchors_(?:maga-anchors_)?)?(anchor|memory_note|anchor_dismiss)$/.exec(raw);
  if (!match) return null;
  return { name: match[1], args: wrapped ? parsed(args.Arguments ?? args.ToolArguments ?? args.ToolArgs ?? args.args) : args };
}

function rejectMemory(state, error, message = '') {
  const queue = state.pendingMemoryFeedback || [];
  queue.push({ code: error, message: [error, message].filter(Boolean).join(' — ') });
  state.pendingMemoryFeedback = queue.slice(-4);
  state.memoryRejectCount = Number(state.memoryRejectCount || 0) + 1;
  return true;
}

function applyMemoryCall(paths, state, name, record, cwd, cid, now) {
  if (state.memoryRejectCount >= MEMORY_REJECT_FUSE_LIMIT) return rejectMemory(state, 'reject_fuse_tripped', 'Stop retrying this session.');
  if (!isConversationMemoryEnabled(paths.prefsFile)) return rejectMemory(state, 'disabled');
  const dismiss = name === 'anchor_dismiss';
  if (!dismiss && state.memoryNoteCount >= 3) return rejectMemory(state, 'session_cap');
  const { mainRoot, repoHash } = computeCanonicalRepoIdentity(cwd);
  const result = withMemoryLock(paths, () => {
    const anchorId = dismiss ? record.anchorId : record.source;
    if (anchorId) {
      let found = false;
      for (const anchor of undecidedRepoAnchors(paths, repoHash)) {
        if (anchor.anchorId === anchorId && (dismiss || ['dead_end', 'veto'].includes(anchor.kind))) {
          found = true;
          break;
        }
      }
      if (!found) return { ok: false, error: 'source_anchor_invalid' };
    }
    if (dismiss) return appendAnchorDecision(paths, { anchorId, repoHash, mainRoot, decision: 'discarded',
      reason: record.reason || '', cid, ts: now });
    return saveProjectMemory(paths, { ...record, cid, createdAt: now, repoRoot: mainRoot || cwd, repoHash });
  });
  if (!result.ok) return rejectMemory(state, result.error, result.message);
  if (!dismiss) state.memoryNoteCount = Number(state.memoryNoteCount || 0) + 1;
  state.memoryRejectCount = 0;
  return true;
}

function postTool(payload, paths, cid, state, now) {
  const result = payload.toolResult, output = parsed(result?.output ?? result);
  if (result?.isError || result?.error || result?.success === false || output?.isError || output?.ok === false) return;
  const target = editTarget(payload);
  if (target) return recordLockedFileConsent(target, state, paths, now);
  const tool = toolIdentity(payload);
  if (!tool) return;
  const returned = parsed(output?.content?.[0]?.text ?? output);
  if (returned?.ok === false) return;
  let record;
  try { record = validateCall(tool.name, tool.args && Object.keys(tool.args).length ? tool.args : returned); }
  catch {
    if (tool.name === 'memory_note' || tool.name === 'anchor_dismiss') return rejectMemory(state, 'invalid_arguments');
    return;
  }
  const cwd = cwdOf(payload, payload.toolCall.args || {});
  if (tool.name === 'anchor') {
    const isSubagent = payload.isSubagent === true || [payload.parentConversationId, payload.parent_conversation_id]
      .some(parent => typeof parent === 'string' && parent.trim() && parent.trim() !== cid);
    appendSessionAnchor(paths, cid, cwd, { ...record, isSubagent, now });
    return;
  }
  return applyMemoryCall(paths, state, tool.name, record, cwd, cid, now);
}

export function evaluateHookEvent(payload, opts = {}) {
  const event = payload?.hookEventName, paths = pathsFor(opts);
  const cid = getSafeCid(payload?.conversationId), now = opts.now ?? Date.now();
  const { stateFile, state } = loadConvAnchorState(paths.pluginDataDir, cid);
  if (event === 'PreToolUse' || (!event && payload?.toolCall)) {
    touchPluginPulse(paths.pluginDataDir, HOOKS_JSON_PATH);
    const rule = evaluateRuleWhyPinGuard(payload, paths, opts);
    if (rule.decision !== 'allow') return rule;
    const locks = evaluateDeterministicLocks(payload, paths, cid, opts);
    if (locks.decision !== 'allow') return locks;
    return allow;
  }
  if (!cid) return {};
  if (event === 'PostToolUse') {
    if (postTool(payload, paths, cid, state, now)) writeAtomicJson(stateFile, state);
  } else if (event === 'PreInvocation') {
    touchPluginPulse(paths.pluginDataDir, HOOKS_JSON_PATH);
    const inherited = seedInheritedAnchorsIfNeeded(cid, payload, paths, state, now);
    const { step, dirty, checkpointAdvanced } = evaluatePostCompactionReanchor(cid, payload, paths, state);
    const injectSteps = step ? [step] : [];
    const notices = state.pendingMemoryFeedback;
    if (notices?.length) {
      injectSteps.push(messageStep('[AGY Studio · Memory Notice]\n' + notices.map(item => '- ' + item.message).join('\n')));
      state.pendingMemoryFeedback = [];
    }
    if (inherited || dirty || notices?.length) writeAtomicJson(stateFile, state);
    if (checkpointAdvanced) {
      // Preserve explicit anchors at the front with their own 2,200-character budget.
      const stateDir = opts.stateDir || (opts.antigravityDir ? paths.stateDir : process.env.AGY_STUDIO_STATE_DIR) || paths.stateDir;
      return postCompactionBrief(cid, payload, { ...paths, stateDir }).then(brief => {
        if (brief && step) step.systemMessage.systemMessage += '\n\n' + brief;
        else if (brief) injectSteps.unshift(messageStep(brief));
        return injectSteps.length ? { injectSteps } : {};
      });
    }
    if (injectSteps.length) return { injectSteps };
  } else if (event === 'Stop') {
    const inherited = seedInheritedAnchorsIfNeeded(cid, payload, paths, state, now);
    const { checkpoints } = transcriptStats(cid, payload, paths);
    const advanced = checkpoints > (state.transcriptCheckpoints ?? 0);
    if (advanced) state.transcriptCheckpoints = checkpoints;
    if (inherited || advanced) writeAtomicJson(stateFile, state);
  }
  return {};
}

export async function runAnchorGuardCli(opts = {}) {
  let raw = '', result;
  try {
    raw = fs.readFileSync(0, 'utf8');
    result = await evaluateHookEvent(JSON.parse(raw), opts);
  } catch {
    result = raw.includes('PreToolUse') || raw.includes('"toolCall"') ? allow : {};
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (isDirectEntryExecution(import.meta.url)) runAnchorGuardCli();
