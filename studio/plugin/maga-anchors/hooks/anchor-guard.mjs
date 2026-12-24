import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CASE_INSENSITIVE_FS, findFastUpwardLocks,
  getSafeCid, hasValidLockedFileConsent, isDeterministicLocksEnabled,
  isInsideDirPath, isSafeBoundedRegex, loadConvAnchorState,
  matchesShellScope, normalizeLocksSchema, normalizeRelCompare, resolveAnchorPaths,
  resolveProjectShellLocksMode, touchPluginPulse, writeAtomicJson,
} from './lib/anchor-paths.mjs';
import {
  appendSessionAnchor, evaluatePostCompactionReanchor, postCompactionBrief,
  revokeSessionAnchor, seedInheritedAnchorsIfNeeded, messageStep, transcriptStats,
} from './lib/reanchor.mjs';
import { CANONICAL_FILE_EDIT_TOOLS, editTarget, evaluateRuleWhyPinGuard } from './lib/rule-guard.mjs';
import { isDirectEntryExecution, validateCall } from './../mcp/anchors-mcp-server.mjs';
import { maybeSpawnHookDaemon, serveHookDaemon } from './lib/core.gen.mjs';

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

function fileLocks(target, paths, cid, now) {
  let state = null;
  for (const { entry, raw, key } of matchingFileLocks(target)) {
    if (!state) state = loadConvAnchorState(paths.pluginDataDir, cid).state;
    if (hasValidLockedFileConsent(state, 'lockedFile:' + key, now)) continue;
    return ask(entry, `File '${raw}' is locked`, 'Locked by repository .agents/locks.json');
  }
  return allow;
}

function recordLockedFileConsent(target, paths, cid, now) {
  if (!isDeterministicLocksEnabled(paths.prefsFile)) return;
  let loaded = null;
  for (const { key } of matchingFileLocks(target)) {
    if (!loaded) loaded = loadConvAnchorState(paths.pluginDataDir, cid);
    (loaded.state.approvedLocks ??= {})['lockedFile:' + key] = now;
  }
  if (loaded) writeAtomicJson(loaded.stateFile, loaded.state);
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
  return fileLocks(target, paths, cid, opts.now ?? Date.now());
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
  const match = /^(?:default_api:)?(?:mcp_maga-anchors_(?:maga-anchors_)?)?(anchor)$/.exec(raw);
  if (!match) return null;
  return { name: match[1], args: wrapped ? parsed(args.Arguments ?? args.ToolArguments ?? args.ToolArgs ?? args.args) : args };
}

function postTool(payload, paths, cid, now) {
  const result = payload.toolResult, output = parsed(result?.output ?? result);
  if (result?.isError || result?.error || result?.success === false || output?.isError || output?.ok === false) return;
  const target = editTarget(payload);
  if (target) {
    recordLockedFileConsent(target, paths, cid, now);
    return;
  }
  const tool = toolIdentity(payload);
  if (!tool) return;
  const returned = parsed(output?.content?.[0]?.text ?? output);
  if (returned?.ok === false) return;
  let record;
  try { record = validateCall(tool.name, tool.args && Object.keys(tool.args).length ? tool.args : returned); }
  catch { return; }
  if (record.action === 'revoke') {
    revokeSessionAnchor(paths, cid, record);
    return;
  }
  const cwd = cwdOf(payload, payload.toolCall.args || {});
  const isSubagent = payload.isSubagent === true || [payload.parentConversationId, payload.parent_conversation_id]
    .some(parent => typeof parent === 'string' && parent.trim() && parent.trim() !== cid);
  appendSessionAnchor(paths, cid, cwd, { ...record, isSubagent, now });
}

export function evaluateHookEvent(payload, opts = {}) {
  const event = payload?.hookEventName;
  if (event === 'PreToolUse' || (!event && payload?.toolCall)) {
    const toolName = payload?.toolCall?.name;
    if (toolName !== 'run_command' && !CANONICAL_FILE_EDIT_TOOLS.has(toolName)) return allow;
    const paths = pathsFor(opts), cid = getSafeCid(payload?.conversationId);
    touchPluginPulse(paths.pluginDataDir, HOOKS_JSON_PATH);
    const rule = evaluateRuleWhyPinGuard(payload, paths, opts);
    if (rule.decision !== 'allow') return rule;
    const locks = evaluateDeterministicLocks(payload, paths, cid, opts);
    if (locks.decision !== 'allow') return locks;
    return allow;
  }
  if (event !== 'PostToolUse' && event !== 'PreInvocation' && event !== 'Stop') return {};
  const cid = getSafeCid(payload?.conversationId);
  if (!cid) return {};
  const paths = pathsFor(opts), now = opts.now ?? Date.now();
  if (event === 'PostToolUse') {
    postTool(payload, paths, cid, now);
    return {};
  }
  const { stateFile, state } = loadConvAnchorState(paths.pluginDataDir, cid);
  if (event === 'PreInvocation') {
    touchPluginPulse(paths.pluginDataDir, HOOKS_JSON_PATH);
    const inherited = seedInheritedAnchorsIfNeeded(cid, payload, paths, state, now);
    const { step, dirty, checkpointAdvanced } = evaluatePostCompactionReanchor(cid, payload, paths, state, now);
    const injectSteps = step ? [step] : [];
    if (inherited || dirty) writeAtomicJson(stateFile, state);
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

async function evaluateAnchorRaw(raw, opts = {}) {
  let result;
  try {
    result = await evaluateHookEvent(JSON.parse(raw), opts);
  } catch {
    result = raw.includes('PreToolUse') || raw.includes('"toolCall"') ? allow : {};
  }
  return JSON.stringify(result) + '\n';
}

export async function runAnchorGuardCli(opts = {}) {
  const entryScript = fileURLToPath(import.meta.url);
  if (process.argv.includes('--daemon')) {
    serveHookDaemon({
      hookId: 'anchor-guard',
      entryScript,
      fingerprintFiles: [path.resolve(path.dirname(entryScript), 'lib', 'core.gen.mjs')],
      evaluateRaw: (raw) => evaluateAnchorRaw(raw, opts),
    });
    return;
  }
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch {}
  process.stdout.write(await evaluateAnchorRaw(raw, opts));
  maybeSpawnHookDaemon({ hookId: 'anchor-guard', entryScript });
}

if (isDirectEntryExecution(import.meta.url)) runAnchorGuardCli();
