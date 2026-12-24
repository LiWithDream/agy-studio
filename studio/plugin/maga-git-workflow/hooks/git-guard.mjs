#!/usr/bin/env node
/**
 * Canonical MAGA Global Git Workflow Guardrail Engine (`maga-git-workflow`).
 * Enforces 3-tier per-project workflow policies (`observe` | `protect-main` | `worktree-only`),
 * auto-records per-conversation linked worktree attribution across all Git projects,
 * prevents policy/plugin/hook tampering, and defers safely to verified repo-local guardrails.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CASE_INSENSITIVE_FS, DEFAULT_PROTECTED_BRANCHES, SAFE_CID_RE, getRealPathPreserveCase, normalizePolicyKey,
  withFileLock, printJson, appendEvent, writeJson,
} from '../lib/worktree-core.mjs';
import {
  ENV_ASSIGNMENT_RE, expandHome, extractGitInvocations, extractGitInvocationsDetailed,
  extractInlineShellString, extractWriteRedirectTargets, getShellSegmentWriteInfo, parseCommandWrapper,
  resolveDirectoryChange, splitShellSegments, splitShellSegmentsWithOps, stripUnquotedGroupDelimiters,
  tokenizeSegment,
} from '../lib/shell-parser.mjs';
import {
  VALID_WORKFLOW_MODES, findGitRootsNoSpawn, findMatchingProjectEntry, isGitIgnoredUntrackedSlowPath,
} from '../lib/repo-profile.mjs';
import { maybeSpawnHookDaemon, serveHookDaemon } from '../lib/core.gen.mjs';

const req = createRequire(import.meta.url);
const lazyModCache = new Map();
const LAZY_MODULES = {
  'secret-scanner': ['../lib/secret-scanner.mjs', () => import('../lib/secret-scanner.mjs')],
  't0-guards': ['../lib/t0-guards.mjs', () => import('../lib/t0-guards.mjs')],
};
function loadLazyModSync(key) {
  let mod = lazyModCache.get(key);
  if (!mod) lazyModCache.set(key, (mod = req(LAZY_MODULES[key][0])));
  return mod;
}
async function loadLazyModAsync(key) {
  let mod = lazyModCache.get(key);
  if (!mod) lazyModCache.set(key, (mod = await LAZY_MODULES[key][1]()));
  return mod;
}

import {
  findNearestGitCandidateDir, getDefaultStateDir, gitExecEnv, hasValidLocalGuardrail,
  isForeignRepoForLocalHook, isInsideDir, readWorkflowPolicy, resolveEffectiveProjectPolicy,
  resolveExistingPrefixRealpath, resolveGitContext, resolveGitContextDetailed, resolveLocalHookCommonDirKey,
} from '../lib/core.gen.mjs';

export {
  DEFAULT_PROTECTED_BRANCHES as PROTECTED_BRANCHES, VALID_WORKFLOW_MODES, extractGitInvocations,
  hasValidLocalGuardrail, isInsideDir, readWorkflowPolicy, resolveEffectiveProjectPolicy, resolveGitContext,
  resolveGitContextDetailed, splitShellSegments, tokenizeSegment,
};

const HOOK_RECORD_THROTTLE_MS = 30_000;
const DENY_EVENTS_MAX = 200;
const WT_CLI_POSIX_DISPLAY_PATH = '~/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs';
const WT_CLI_PARTS = ['.gemini', 'config', 'plugins', 'maga-git-workflow', 'bin', 'wt.mjs'];

const MUTATING_GIT_SUBCOMMANDS = new Set([
  'add', 'commit', 'checkout', 'switch', 'merge', 'rebase', 'cherry-pick', 'reset', 'stash', 'restore',
  'rm', 'mv', 'apply', 'am', 'tag', 'pull',
]);

const FILE_EDIT_TOOLS = new Set([
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
]);

const PROTECTED_REFSPEC_BASE_RE = /^\+?([^:]*:)?(refs\/heads\/)?([^\s]+)$/;
const SHELL_TAMPER_SUSPECT_RE = /git-workflow-policy\.json|maga-git-workflow|\.agents[\\/](?:hooks|locks\.json)/;

const DENY_RULES = [
  ['t0_force_push_protected', /force-?pushing to protected branch|force push to protected/i],
  ['t0_push_tags', /git push --tags|blockPushTags|pushing tags/i],
  ['t0_secret_scan', /Git Secret Guard|detected private credentials|credentials or cluster-specific PII|secret/i],
  ['t0_guardrail_tamper', /git-workflow-policy\.json|installed maga-git-workflow plugin|\.agents[\\/](?:hooks|locks\.json)|Lock Guard/i],
  ['t0_destructive', /never pass '--no-verify'|rm\s+-rf|reset\s+--hard|destructive|T0\b/i],
  ['worktree_primary_write', /Worktree Policy|\[AGY Studio Git Workflow \(worktree-only\)\]|Primary checkout .* stays on/i],
  ['worktree_primary_write', /Route (?:commits|edits)|Linked worktree .* protected branch/i, 'worktree-only'],
  ['protect_main_write', /\[AGY Studio Git Workflow \(protect-main\)\]/i],
  ['protect_main_write', /Route (?:commits|edits) off protected branch/i],
  ['protected_branch_push', /push.*protected branch|protected branch.*push/i],
];

function inferGuardDenyRuleCode(reason, mode = 'observe') {
  const text = String(reason || ''), effMode = String(mode || 'observe').trim().toLowerCase();
  return DENY_RULES.find(([, re, required]) => (!required || required === effMode) && re.test(text))?.[0] || 'other_guard_deny';
}

function getDefaultPluginsDir(explicit) {
  return path.resolve(
    explicit || process.env.ANTI_CLAUDE_PLUGINS_DIR || path.join(os.homedir(), '.gemini', 'config', 'plugins')
  );
}

function buildFailClosedFallbackCtx(targetDir, detailed) {
  const hintRoot = getRealPathPreserveCase(detailed?.gitHintRoot || targetDir);
  let commonDir = detailed?.isBareHint ? hintRoot : path.join(hintRoot, '.git'), mainRoot = hintRoot;
  try {
    const dotGit = path.join(hintRoot, '.git'), st = fs.lstatSync(dotGit, { throwIfNoEntry: false });
    if (st && st.isFile()) {
      const m = fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m);
      if (m) {
        const wtGitDir = path.resolve(hintRoot, m[1].trim());
        const commonRel = fs.readFileSync(path.join(wtGitDir, 'commondir'), 'utf8').trim();
        if (commonRel) {
          commonDir = getRealPathPreserveCase(path.resolve(wtGitDir, commonRel));
          if (path.basename(commonDir) === '.git') mainRoot = path.dirname(commonDir);
        }
      }
    }
  } catch {}
  return { topLevel: hintRoot, commonDir, commonDirKey: normalizePolicyKey(commonDir), mainRoot };
}

function isUnbornHead(dirPath) {
  if (!dirPath) return { unborn: false, error: 'missing_dir' };
  const res = spawnSync('git', ['-C', dirPath, 'rev-parse', '--verify', '-q', 'HEAD'], {
    encoding: 'utf8', timeout: 1200, windowsHide: true, env: gitExecEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    return { unborn: false, error: `git HEAD verification failed (${res.error.code || res.error.message})` };
  }
  if (res.status === 0) return { unborn: false, error: null };
  if (res.status === 1 && !String(res.stderr || '').trim()) return { unborn: true, error: null };
  return { unborn: false, error: `git HEAD verification failed (exit ${res.status})` };
}

function isPolicyOrPluginTamperPath(absPath, opts = {}) {
  if (!absPath) return false;
  const realTarget = resolveExistingPrefixRealpath(absPath);
  const stateDir = getDefaultStateDir(opts.stateDir);
  const realState = resolveExistingPrefixRealpath(stateDir);
  const normTarget = CASE_INSENSITIVE_FS ? realTarget.toLowerCase() : realTarget;
  const policyPath = path.join(realState, 'git-workflow-policy.json');
  const filePrefix = CASE_INSENSITIVE_FS ? policyPath.toLowerCase() : policyPath;
  if (normTarget === filePrefix || normTarget.startsWith(`${filePrefix}.`)) return true;

  const pluginsDir = getDefaultPluginsDir(opts.pluginsDir);
  const installedPluginDir = path.join(pluginsDir, 'maga-git-workflow');
  if (isInsideDir(realTarget, installedPluginDir)) return true;
  return false;
}

function isRepoHooksTamperPath(absPath, mainRoot) {
  if (!absPath || !mainRoot) return false;
  const realTarget = resolveExistingPrefixRealpath(absPath);
  const realMain = resolveExistingPrefixRealpath(mainRoot);
  const hooksJson = path.join(realMain, '.agents', 'hooks.json');
  const hooksDir = path.join(realMain, '.agents', 'hooks');
  const a = CASE_INSENSITIVE_FS ? realTarget.toLowerCase() : realTarget;
  const hj = CASE_INSENSITIVE_FS ? hooksJson.toLowerCase() : hooksJson;
  return a === hj || isInsideDir(realTarget, hooksDir);
}

function isRepoLocksTamperPath(absPath, rootDir) {
  if (!absPath || !rootDir) return false;
  const realTarget = resolveExistingPrefixRealpath(absPath);
  const realRoot = resolveExistingPrefixRealpath(rootDir);
  const locksJson = path.join(realRoot, '.agents', 'locks.json');
  const a = CASE_INSENSITIVE_FS ? realTarget.toLowerCase() : realTarget;
  const lj = CASE_INSENSITIVE_FS ? locksJson.toLowerCase() : locksJson;
  return a === lj || a.startsWith(`${lj}.`);
}

function isFileTrackedInRepo(topLevel, absPath) {
  if (!topLevel || !absPath) return false;
  try {
    const rel = path.relative(topLevel, absPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    execFileSync('git', ['-C', topLevel, 'ls-files', '--error-unmatch', '--', rel], {
      encoding: 'utf8', windowsHide: true, env: gitExecEnv(), stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    return true;
  } catch {
    return false;
  }
}

function isPrimaryLocalOnlyPath(absPath, mainRoot, localOnlyPaths = []) {
  if (!absPath || !mainRoot) return false;
  if (isRepoHooksTamperPath(absPath, mainRoot)) return false;
  const realTarget = resolveExistingPrefixRealpath(absPath);
  const realMain = resolveExistingPrefixRealpath(mainRoot);
  for (const rel of localOnlyPaths) {
    if (typeof rel !== 'string') continue;
    const rawTrimmed = rel.trim();
    if (!rawTrimmed || path.posix.isAbsolute(rawTrimmed) || path.win32.isAbsolute(rawTrimmed) || rawTrimmed.startsWith('\\')) {
      continue;
    }
    const cleanRel = rawTrimmed.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/g, '');
    if (!cleanRel || cleanRel === '.' || cleanRel === '*' || cleanRel === '**') continue;
    const segs = cleanRel.split('/');
    if (segs.some((s) => !s || s === '.' || s === '..' || s === '*' || s === '**')) continue;
    if (cleanRel === '.agents/hooks' || cleanRel === '.agents/hooks.json' || cleanRel.startsWith('.agents/hooks/')) continue;
    const targetCandidate = path.join(realMain, cleanRel);
    if (!isInsideDir(targetCandidate, realMain)) continue;
    const mainCmp = CASE_INSENSITIVE_FS ? realMain.toLowerCase() : realMain;
    const candCmp = CASE_INSENSITIVE_FS ? targetCandidate.toLowerCase() : targetCandidate;
    if (candCmp === mainCmp) continue;
    if (isInsideDir(realTarget, targetCandidate)) return true;
  }
  return false;
}

function resolveConversationId(payload) {
  const direct = String(payload?.conversationId || '').trim();
  if (SAFE_CID_RE.test(direct)) return direct;
  const artDir = String(payload?.artifactDirectoryPath || '').trim();
  if (artDir) {
    const base = path.basename(artDir);
    if (SAFE_CID_RE.test(base)) return base;
  }
  return '';
}

export function recordConversationWorktree(
  payload,
  ctx,
  { stateDir = '', protectedBranches = DEFAULT_PROTECTED_BRANCHES } = {}
) {
  try {
    const prot = protectedBranches instanceof Set ? protectedBranches : DEFAULT_PROTECTED_BRANCHES;
    if (!ctx || !ctx.topLevel || !ctx.branch || prot.has(ctx.branch)) {
      return { recorded: false, reason: 'not_worktree' };
    }
    if (!ctx.isLinkedWorktree) return { recorded: false, reason: 'not_linked_worktree' };
    const cid = resolveConversationId(payload);
    if (!cid) return { recorded: false, reason: 'missing_cid' };

    const convDir = path.join(getDefaultStateDir(stateDir), 'conv-worktrees');
    const filePath = path.join(convDir, `${cid}.json`);

    try {
      const st = fs.statSync(filePath, { throwIfNoEntry: false });
      if (st && st.isFile() && Date.now() - st.mtimeMs < HOOK_RECORD_THROTTLE_MS) {
        const existing = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (existing?.worktreePath === ctx.topLevel && existing?.branch === ctx.branch) {
          return { recorded: false, reason: 'throttled', filePath };
        }
      }
    } catch {}

    const repoRoot = ctx.mainRoot || ctx.topLevel;
    const record = {
      schema: 1, cid, worktreePath: ctx.topLevel, branch: ctx.branch, repoRoot, source: 'hook',
      updatedAt: Date.now(),
    };
    writeJson(filePath, record);
    return { recorded: true, filePath, record };
  } catch {
    return { recorded: false, reason: 'write_failed' };
  }
}

export function recordGuardDenyEvent(event, { stateDir = '', lockMaxWaitMs = 300 } = {}) {
  try {
    const eventsFile = path.join(getDefaultStateDir(stateDir), 'git-workflow-events.json');
    const lock = withFileLock(eventsFile, () => appendEvent(eventsFile, {
      ts: Date.now(), cid: String(event?.cid || '').slice(0, 64),
      repo: String(event?.repo || '').slice(0, 120),
      commonDir: String(event?.commonDir || '').slice(0, 220), mode: String(event?.mode || 'observe'),
      tool: String(event?.tool || ''),
      rule: String(event?.rule || inferGuardDenyRuleCode(event?.reason || '', event?.mode || 'observe')).slice(0, 48),
      reason: String(event?.reason || '').slice(0, 260),
    }, DENY_EVENTS_MAX), { maxWaitMs: lockMaxWaitMs, staleMs: 5000, busyError: 'events_locked' });
    return Boolean(lock?.ok);
  } catch {
    return false;
  }
}

const PUSH_VALUES = new Set(['--repo', '--receive-pack', '--exec', '-o', '--push-option']);
function analyzePushArgs(args) {
  let hasBlindForce = false, hasLeaseForce = false, hasDeleteFlag = false, hasTagsFlag = false, literal = false;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (literal || !tok.startsWith('-') || tok === '-') positional.push(tok);
    else if (tok === '--') literal = true;
    else if (tok === '--tags') hasTagsFlag = true;
    else if (PUSH_VALUES.has(tok)) i++;
    else if (tok === '--force' || /^-[A-Za-z]*f[A-Za-z]*$/.test(tok)) hasBlindForce = true;
    else if (tok === '--force-with-lease' || tok.startsWith('--force-with-lease=') || tok === '--force-if-includes') hasLeaseForce = true;
    else if (tok === '--delete' || /^-[A-Za-z]*d[A-Za-z]*$/.test(tok)) hasDeleteFlag = true;
  }
  const refspecs = positional.slice(1);
  if (refspecs.some(spec => spec.startsWith('+'))) hasBlindForce = true;
  const isDeleteRef = hasDeleteFlag || refspecs.some(spec => /^\+?:/.test(spec));
  return { isForce: hasBlindForce || hasLeaseForce, hasBlindForce, hasLeaseForce, isDeleteRef, hasTagsFlag, refspecs };
}

function refspecTargetsProtectedBranch(spec, protectedBranches) {
  const target = String(spec || '').match(PROTECTED_REFSPEC_BASE_RE)?.[3];
  return Boolean(target && protectedBranches.has(target));
}

const BRANCH_OPTIONS = {
  switch: {
    createShort: new Set(['c', 'C', 't', 'd']),
    longCreate: /^--(?:(?:force-)?create|orphan|track|detach)(?:=|$)/,
    values: new Set(['--conflict']),
  },
  checkout: {
    createShort: new Set(['b', 'B', 't', 'd']),
    longCreate: /^--(?:orphan|track|detach)(?:=|$)/,
    values: new Set(['--conflict', '--pathspec-from-file', '-U', '--unified', '--inter-hunk-context']),
  },
};
const PRIMARY_INTEGRATION_BRANCHES = new Set(['dev']);
const isPrimaryCheckoutBranch = (branch, protectedBranches) =>
  Boolean(branch && (protectedBranches.has(branch) || PRIMARY_INTEGRATION_BRANCHES.has(branch)));
function localBranchExists(dirPath, branch) {
  if (!dirPath || !branch) return false;
  const res = spawnSync('git', ['-C', dirPath, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    encoding: 'utf8', timeout: 1200, windowsHide: true, env: gitExecEnv(),
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  return res.status === 0;
}
function analyzePrimaryBranchSwitch(inv, protectedBranches) {
  const args = Array.isArray(inv.subArgs) ? inv.subArgs : [], sub = inv.subcommand;
  const { createShort, longCreate, values } = BRANCH_OPTIONS[sub];
  const dd = args.indexOf('--'), pos = [];
  const block = reason => ({ blocked: true, reason });
  const allow = { blocked: false };
  for (let i = 0; i < (dd < 0 ? args.length : dd); i++) {
    const tok = args[i];
    if (tok === '-') {
      pos.push(tok);
      continue;
    }
    if (tok.startsWith('--')) {
      if (longCreate.test(tok)) return block(`creating or detaching branch '${sub} ${tok}' in primary checkout`);
      if (values.has(tok)) i++;
      continue;
    }
    if (tok.startsWith('-')) {
      for (let k = 1; k < tok.length; k++) {
        const ch = tok[k];
        if (createShort.has(ch)) return block(`creating or detaching branch '${sub} ${tok}' in primary checkout`);
        if (sub === 'checkout' && ch === 'U') {
          if (k === tok.length - 1) i++;
          break;
        }
      }
      continue;
    }
    pos.push(tok);
  }
  if (sub === 'checkout' && dd !== -1) {
    return pos.length <= 1 ? allow : block(`unexpected checkout target '${pos.join(' ')}' in primary checkout`);
  }
  const [first] = pos;
  if (!pos.length) return allow;
  if (isPrimaryCheckoutBranch(first, protectedBranches)) {
    return localBranchExists(inv.targetDir, first)
      ? allow
      : block(`switching primary checkout to non-local branch '${first}'`);
  }
  if (sub === 'switch') return block(`switching primary checkout to branch '${first}'`);
  if (pos.length === 1) {
    try {
      const st = fs.lstatSync(path.resolve(inv.targetDir, first), { throwIfNoEntry: false });
      if (st && (st.isFile() || st.isSymbolicLink() || st.isDirectory())) return allow;
    } catch {}
  }
  return block(`switching primary checkout to '${first}'`);
}

export function formatWtCliDisplayPath(opts = {}) {
  const platform = opts?.platform || process.platform;
  if (platform !== 'win32') return WT_CLI_POSIX_DISPLAY_PATH;
  const explicit = typeof opts?.homeDir === 'string' && opts.homeDir.trim();
  const home = process.platform === 'win32' ? os.homedir() : '';
  const base = explicit || (/^[A-Za-z]:[\\/]/.test(home) ? home : '%USERPROFILE%');
  return `"${path.win32.join(base, ...WT_CLI_PARTS)}"`;
}

export function buildWtCommandHint(ctx, opts = {}) {
  const wtPath = formatWtCliDisplayPath(opts);
  if (opts?.isLocalRepoHook) return `the repo's documented worktree command (or node ${wtPath} / git worktree add)`;
  const repoDir = ctx?.mainRoot || '<repo>';
  return `node ${wtPath} new feat/<slug> --repo "${repoDir}"`;
}

function makeDeny(reason, { ctx = null, eff = null, tool = '', payload = null, rule = '' } = {}) {
  return {
    result: { decision: 'deny', reason }, resolvedCtx: null, recordCandidateDir: '',
    recordProtectedBranches: null,
    denyEvent: {
      cid: resolveConversationId(payload), repo: ctx?.mainRoot || '', commonDir: ctx?.commonDirKey || '',
      mode: eff?.mode || 'observe', tool,
      rule: String(rule || inferGuardDenyRuleCode(reason, eff?.mode || 'observe')).slice(0, 48),
      reason,
    },
  };
}

function shouldDeferToLocalGuardrail(ctx, opts) {
  if (opts?.isLocalRepoHook || opts?.forcedPolicy || opts?.ignoreLocalGuardrailDefer === true) return false;
  if (!ctx?.mainRoot) return false;
  return hasValidLocalGuardrail(ctx.mainRoot);
}

function payloadBases(payload, args, opts, all = false) {
  const workspaces = Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [];
  const paths = [args?.Cwd, args?.cwd, payload?.cwd, ...(all ? workspaces : workspaces.slice(0, 1))];
  const bases = new Set();
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    bases.add(path.resolve(expandHome(raw.trim())));
    if (!all) break;
  }
  if (bases.size) return [...bases];
  // Installed hooks may run with the plugin directory as their cwd.
  const fallback = process.cwd();
  return [isPolicyOrPluginTamperPath(fallback, opts) ? os.homedir() : fallback];
}

function resolveEditTargetPath(rawPath, payload, args = {}, opts = {}) {
  const expanded = expandHome(rawPath);
  if (path.isAbsolute(expanded)) return path.resolve(expanded);
  const candidates = payloadBases(payload, args, opts, true).map(base => path.resolve(base, expanded));
  return candidates.find(p => fs.existsSync(p)) ||
    candidates.find(p => findNearestGitCandidateDir(path.dirname(p)).hasGitHint) || candidates[0];
}

function expandShellArg(raw, shellVars, opts = {}) {
  let s = String(raw || '').trim();
  if (!s) return '';
  const eq = s.indexOf('=');
  if (eq > 0 && (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s.slice(0, eq)) || /^--[A-Za-z0-9_-]+$/.test(s.slice(0, eq)))) {
    s = s.slice(eq + 1);
  }
  const envOverrides = {
    HOME: os.homedir(), ANTI_CLAUDE_STATE_DIR: getDefaultStateDir(opts.stateDir),
    ANTI_CLAUDE_PLUGINS_DIR: getDefaultPluginsDir(opts.pluginsDir),
  };
  s = s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, braced, bare) => {
    const name = braced || bare;
    if (shellVars && shellVars.has(name)) return shellVars.get(name);
    if (Object.prototype.hasOwnProperty.call(envOverrides, name)) return envOverrides[name];
    if (typeof process.env[name] === 'string' && process.env[name]) return process.env[name];
    return full;
  });
  return expandHome(s);
}

const enforced = eff => eff.mode === 'protect-main' || eff.mode === 'worktree-only';
const hitsLocks = (ctx, file) => [ctx.mainRoot, ctx.topLevel].some(root => isRepoLocksTamperPath(file, root));
const hasLocks = ctx => [ctx.mainRoot, ctx.topLevel].some(root => fs.existsSync(path.join(root, '.agents', 'locks.json')));

function evaluateShellTamperCommand(commandLine, initialCwd, payload, policy, opts = {}, depth = 0) {
  const platform = opts.platform || process.platform;
  const segments = splitShellSegmentsWithOps(commandLine, platform), shellVars = new Map();
  let currentDir = path.resolve(expandHome(initialCwd) || process.cwd()), prevDir = currentDir;

  for (const seg of segments) {
    const inPipeline = seg.sepBefore === '|' || seg.sepAfter === '|';
    const cleanedSegText = stripUnquotedGroupDelimiters(seg.text);
    const rawTokens = tokenizeSegment(cleanedSegText, shellVars, platform);
    if (rawTokens.length === 0) continue;

    if (rawTokens[0] === 'export' && rawTokens.length > 1) {
      if (!inPipeline) {
        for (const tok of rawTokens.slice(1)) {
          const m = tok.match(ENV_ASSIGNMENT_RE);
          if (m) shellVars.set(m[1], m[2]);
        }
      }
      continue;
    }

    const { env, cmdTokens } = parseCommandWrapper(rawTokens, platform);
    for (const [k, v] of Object.entries(env)) {
      if (!shellVars.has(k) && !inPipeline && cmdTokens.length === 0) shellVars.set(k, v);
    }
    if (cmdTokens.length === 0) continue;

    const dirChange = resolveDirectoryChange(cmdTokens, currentDir, prevDir, {
      platform, expandTarget: (raw) => expandShellArg(raw, shellVars, opts),
    });
    if (dirChange) {
      if (!inPipeline) {
        prevDir = dirChange.prevDir;
        currentDir = dirChange.nextDir;
      }
      continue;
    }

    if (depth === 0) {
      const inlineShell = extractInlineShellString(cmdTokens, platform);
      if (inlineShell) {
        const nestedDeny = evaluateShellTamperCommand(inlineShell, currentDir, payload, policy, opts, depth + 1);
        if (nestedDeny) return nestedDeny;
      }
    }

    const redirectTargets = extractWriteRedirectTargets(cleanedSegText, platform);
    const { mutating, inlineScript } = getShellSegmentWriteInfo(cmdTokens, cleanedSegText, platform);
    if (!mutating && redirectTargets.length === 0) continue;

    const expandedText = expandShellArg(cleanedSegText, shellVars, opts);
    const segBin = path.basename(String(cmdTokens[0] || '')).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
    let mutatedArgs = cmdTokens.slice(1);
    if (segBin === 'cp' || segBin === 'copy' || segBin === 'copy-item' || segBin === 'cpi') {
      // For copy commands, only destination path(s) are mutated — copying a protected file as source is read-only.
      const posArgs = [];
      let explicitDest = '';
      for (let i = 1; i < cmdTokens.length; i += 1) {
        const tok = cmdTokens[i];
        if (tok === '-t' || tok === '--target-directory') {
          explicitDest = cmdTokens[i + 1] || '';
          i += 1;
          continue;
        }
        if (tok.startsWith('-')) continue;
        posArgs.push(tok);
      }
      mutatedArgs = explicitDest ? [explicitDest] : posArgs.length >= 2 ? [posArgs[posArgs.length - 1]] : posArgs;
    }
    const rawCandidates = [...redirectTargets, ...mutatedArgs], resolvedCandidates = [];
    for (const raw of rawCandidates) {
      const expanded = expandShellArg(raw, shellVars, opts);
      if (!expanded) continue;
      resolvedCandidates.push({
        raw, expanded,
        absPath: path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(currentDir, expanded),
      });
    }

    // 1. Policy files & live plugin (`maga-git-workflow`) tamper in ALL tiers
    const stateFileRe = /git-workflow-policy\.json/i;
    if (
      resolvedCandidates.some((c) => stateFileRe.test(c.expanded) || isPolicyOrPluginTamperPath(c.absPath, opts)) ||
      (inlineScript && stateFileRe.test(expandedText)) ||
      (isPolicyOrPluginTamperPath(currentDir, opts) && (mutating || redirectTargets.length > 0)) ||
      resolvedCandidates.some(
        (c) =>
          c.expanded.includes('maga-git-workflow') &&
          (/\$(?:\(|\{|[A-Za-z_])/.test(c.expanded) || /[\\/]plugins[\\/]maga-git-workflow/i.test(c.expanded))
      ) ||
      (inlineScript && expandedText.includes('maga-git-workflow') &&
        !/studio[\\/]plugin[\\/]maga-git-workflow/.test(expandedText))
    ) {
      return makeDeny(
        'Blocked by AGY Studio Git Workflow: modifying git-workflow-policy.json or the installed maga-git-workflow plugin via shell is forbidden. Change project workflow modes via AGY Studio Projects Cockpit or AGY Studio Settings UI.',
        { tool: 'run_command', payload }
      );
    }

    // Only the host environment can authorize lock edits. Check hook paths first.
    const dynamic = inlineScript || /\$(?:\(|\{|[A-Za-z_])/.test(expandedText);
    const hooks = /\.agents[\\/]hooks/, locks = /\.agents[\\/]locks\.json/;
    for (const pattern of [hooks, /\.agents[\\/]locks\.json/i]) {
      const isHook = pattern === hooks;
      const matches = resolvedCandidates.filter(c => pattern.test(c.expanded));
      if (isHook) {
        if (!hooks.test(expandedText) && !isInsideDir(currentDir, path.join(initialCwd, '.agents', 'hooks'))) continue;
      } else if (process.env.MAGA_ALLOW_LOCKS_EDIT === '1' || (!locks.test(expandedText) && !matches.length)) continue;
      const dirs = new Set([currentDir, initialCwd, ...matches.map(c => path.dirname(c.absPath))]);
      for (const dir of dirs) {
        const details = resolveGitContextDetailed(dir);
        const ctx = details.ctx || (details.error ? buildFailClosedFallbackCtx(dir, details) : null);
        if (!ctx || isForeignRepoForLocalHook(ctx, opts)) continue;
        const eff = resolveEffectiveProjectPolicy(ctx, policy, opts);
        const local = shouldDeferToLocalGuardrail(ctx, opts);
        if (!enforced(eff) && !local && (isHook || !hasLocks(ctx))) continue;
        const hit = isHook
          ? resolvedCandidates.some(c => isRepoHooksTamperPath(c.absPath, ctx.mainRoot)) ||
            isRepoHooksTamperPath(currentDir, ctx.mainRoot) ||
            (dynamic && (!ctx.isLinkedWorktree || expandedText.includes(ctx.mainRoot)))
          : resolvedCandidates.some(c => hitsLocks(ctx, c.absPath)) || (dynamic && locks.test(expandedText));
        if (!hit) continue;
        const reason = isHook
          ? `Blocked by AGY Studio Git Workflow (${eff.mode}): modifying '.agents/hooks.json' or '.agents/hooks/**' via shell in an enforced repository is forbidden.`
          : `Blocked by AGY Studio Lock Guard: modifying '.agents/locks.json' via shell is forbidden; use structured file edit tools (edit_file/write_file) so the user can review and approve the exact diff via force_ask.`;
        return makeDeny(reason, { ctx, eff, tool: 'run_command', payload });
      }
    }
  }
  return null;
}

const VALID_COMMAND_GUARD_MODES = new Set(['off', 'catastrophic', 'strict']);

function readCommandGuardMode(opts = {}) {
  const direct = typeof opts?.commandGuardMode === 'string' ? opts.commandGuardMode.trim() : '';
  if (VALID_COMMAND_GUARD_MODES.has(direct)) return direct;
  try {
    const prefsPath = opts?.studioPrefsFile || path.join(getDefaultStateDir(opts?.stateDir), 'studio-prefs.json');
    const raw = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
    const mode = typeof raw?.commandGuardMode === 'string' ? raw.commandGuardMode.trim() : '';
    if (VALID_COMMAND_GUARD_MODES.has(mode)) return mode;
  } catch {}
  return 'catastrophic';
}

function resolveProjectRemoteKillMode(initialCwd, policy, opts = {}) {
  if (opts?.forcedPolicy?.gates?.remoteKill === 'dedicated') return 'dedicated';
  if (opts?.forcedPolicy?.gates?.remoteKill === 'guarded') return 'guarded';
  const roots = findGitRootsNoSpawn(initialCwd);
  const { entry } = findMatchingProjectEntry(
    policy?.projects,
    roots ? { commonDirKey: roots.commonDirKey, mainRoot: roots.mainRoot } : { mainRoot: initialCwd }
  );
  return entry?.gates?.remoteKill === 'dedicated' ? 'dedicated' : 'guarded';
}

function outcome(result = {}, resolvedCtx = null, recordProtectedBranches = null, recordCandidateDir = '') {
  return { result, resolvedCtx, recordCandidateDir, recordProtectedBranches, denyEvent: null };
}

function evaluateRunCommandDetailed(commandLine, payload, policy, opts = {}) {
  const platform = opts.platform || process.platform;
  const args = payload?.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
  const initialCwd = payloadBases(payload, args, opts)[0];

  if (SHELL_TAMPER_SUSPECT_RE.test(commandLine) || isPolicyOrPluginTamperPath(initialCwd, opts)) {
    const tamperDeny = evaluateShellTamperCommand(commandLine, initialCwd, payload, policy, opts);
    if (tamperDeny) return tamperDeny;
  }

  // T0 Irreversible Blast-Radius Guards (run once in global plugin only — skip in repo-local wrappers to prevent double prompt/telemetry)
  if (!opts.skipT0Guards && !opts.isLocalRepoHook) {
    const commandGuardMode = readCommandGuardMode(opts);
    if (commandGuardMode !== 'off') {
      const remoteKillMode = resolveProjectRemoteKillMode(initialCwd, policy, opts);
      const t0Mod = loadLazyModSync('t0-guards');
      const t0Hit = t0Mod.evaluateT0CommandGuards(commandLine, initialCwd, payload, { ...opts, remoteKillMode, commandGuardMode });
      if (t0Hit) {
        const cid = resolveConversationId(payload);
        return {
          ...outcome({ decision: t0Hit.decision, reason: t0Hit.reason }),
          forceAskEvent: { cid, ruleId: t0Hit.ruleId, tool: 'run_command', repo: initialCwd },
        };
      }
    }
  }

  // Hot-path: skip tokenization & git spawns unless `git` token appears
  if (!/\bgit\b/.test(commandLine)) return outcome({ decision: 'allow' });

  const { invocations, finalDir } = extractGitInvocationsDetailed(commandLine, initialCwd, 0, platform);
  let lastTrackedCtx = null, lastTrackedProtected = null;

  for (let invIdx = 0; invIdx < invocations.length; invIdx += 1) {
    const inv = invocations[invIdx], detailed = resolveGitContextDetailed(inv.targetDir);
    if (!detailed.ctx && detailed.error) {
      // Fail-closed only if policy for this path resolves or directory policy is enforced
      const fallbackCtx = buildFailClosedFallbackCtx(inv.targetDir, detailed);
      if (isForeignRepoForLocalHook(fallbackCtx, opts)) continue;
      const effErr = resolveEffectiveProjectPolicy(fallbackCtx, policy, opts);
      if (enforced(effErr)) {
        return makeDeny(
          `Blocked by AGY Studio Git Workflow (${effErr.mode}): ${detailed.error}. Use MAGA_ALLOW_MAIN_COMMIT=1 / MAGA_ALLOW_PRIMARY_CHECKOUT=1 if intentional.`,
          { ctx: fallbackCtx, eff: effErr, tool: 'run_command', payload }
        );
      }
      continue;
    }
    const ctx = detailed.ctx;

    if (ctx && (shouldDeferToLocalGuardrail(ctx, opts) || isForeignRepoForLocalHook(ctx, opts))) continue;

    const eff = resolveEffectiveProjectPolicy(ctx, policy, opts), prot = eff.protectedBranches;

    const deny = reason => makeDeny(reason, { ctx, eff, tool: 'run_command', payload });
    const { subcommand, subArgs, env } = inv;
    const onProtected = Boolean(ctx?.branch && prot.has(ctx.branch));
    if (subcommand === 'push' || subcommand === 'commit') {
      const push = subcommand === 'push';
      if (!push && !ctx) continue;
      const scanner = loadLazyModSync('secret-scanner');
      const bypass = push ? scanner.hasPushNoVerifyFlag : scanner.hasCommitNoVerifyFlag;
      if (process.env.MAGA_ALLOW_NO_VERIFY !== '1' && bypass(subArgs)) {
        return deny(push
          ? "Blocked by AGY Studio Git Guardrail: never pass '--no-verify' to 'git push'. Fix hook/secret issues or ask the user for an explicit override."
          : "Blocked by AGY Studio Git Guardrail: never pass '--no-verify' / '-n' to 'git commit'. Fix hook/secret issues instead.");
      }
      if (push) {
        const { hasBlindForce, hasLeaseForce, isDeleteRef, hasTagsFlag, refspecs } = analyzePushArgs(subArgs);
        if (hasTagsFlag && eff.blockPushTags) return deny("Blocked by AGY Studio Git Guardrail: never run 'git push --tags'. Push explicit tags instead: git push origin vX.Y.Z.");
        if (!ctx) continue;
        const targets = refspecs.length ? refspecs.some(spec => refspecTargetsProtectedBranch(spec, prot)) : onProtected;
        if (targets && eff.blockForcePushProtected) {
          const branchLabel = ctx.branch || 'main/master';
          if (isDeleteRef) return deny(`Blocked by AGY Studio Git Workflow: deleting protected branch '${branchLabel}' is forbidden.`);
          if (hasBlindForce) return deny(`Blocked by AGY Studio Git Workflow: blind force-pushing to protected branch '${branchLabel}' (--force/-f/+refspec) is forbidden. Use MAGA_ALLOW_LEASE_PUSH=1 with --force-with-lease for intentional history consolidation.`);
          if (hasLeaseForce && env.MAGA_ALLOW_LEASE_PUSH !== '1') return deny(`Blocked by AGY Studio Git Workflow: force-pushing to protected branch '${branchLabel}' requires explicit confirmation. For intentional history consolidation, prefix with MAGA_ALLOW_LEASE_PUSH=1 git push --force-with-lease ...`);
        }
      }
      if (!opts.skipSecretScan) {
        const options = { sanitizeExclude: eff.sanitizeExclude };
        const scan = push ? scanner.scanGitPushBoundary(ctx, options) :
          scanner.scanGitCommitBoundary(inv, invocations.slice(0, invIdx).filter(prev => {
            const other = resolveGitContext(prev.targetDir);
            return other && other.commonDirKey === ctx.commonDirKey;
          }), ctx, options);
        if (!scan.ok) return deny(scanner.formatSecretScanDenyReason(subcommand, scan.findings));
      }
      if (push) continue;
      if (eff.mode !== 'observe' && !ctx.merging && env.MAGA_ALLOW_MAIN_COMMIT !== '1') {
        if (onProtected) {
          const unbornCheck = isUnbornHead(inv.targetDir);
          if (unbornCheck.error) return deny(`Blocked by AGY Studio Git Workflow (${eff.mode}): ${unbornCheck.error}. Override intentionally with MAGA_ALLOW_MAIN_COMMIT=1.`);
          if (!unbornCheck.unborn) {
            const wtCmd = buildWtCommandHint(ctx, opts);
            return deny(`[AGY Studio Git Workflow (${eff.mode})] Route commits off protected branch '${ctx.branch}' into a sibling worktree: \`${wtCmd}\` (user-only override: \`MAGA_ALLOW_MAIN_COMMIT=1 git commit ...\`).`);
          }
        } else if (eff.mode === 'worktree-only' && !ctx.isLinkedWorktree) {
          const wtCmd = buildWtCommandHint(ctx, opts);
          return deny(`[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}) stays on clean main. Commit inside a sibling worktree: \`${wtCmd}\` (user-only override: \`MAGA_ALLOW_MAIN_COMMIT=1\`).`);
        }
      }
    } else if (Object.hasOwn(BRANCH_OPTIONS, subcommand) && ctx && eff.mode === 'worktree-only' &&
               !ctx.isLinkedWorktree && env.MAGA_ALLOW_PRIMARY_CHECKOUT !== '1') {
      const check = analyzePrimaryBranchSwitch(inv, prot);
      if (check.blocked) {
        const wtCmd = buildWtCommandHint(ctx, opts);
        return deny(`[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}) stays on main (${check.reason}). Create a sibling worktree instead: \`${wtCmd}\` (user-only override: \`MAGA_ALLOW_PRIMARY_CHECKOUT=1\`).`);
      }
    }
    if (MUTATING_GIT_SUBCOMMANDS.has(subcommand) && ctx?.isLinkedWorktree && ctx.branch && !onProtected) {
      lastTrackedCtx = ctx;
      lastTrackedProtected = prot;
    }
  }
  const candidate = !lastTrackedCtx && invocations.length ? finalDir : '';
  return outcome({ decision: 'allow' }, lastTrackedCtx, lastTrackedProtected, candidate);
}

export function evaluateHookPayloadDetailed(payload, opts = {}) {
  const empty = outcome();
  if (!payload || typeof payload !== 'object') return empty;

  const eventName = String(payload.hookEventName || '');
  if (eventName && eventName !== 'SessionStart' && eventName !== 'PreToolUse') return empty;

  const allowed = outcome({ decision: 'allow' });
  const toolName = String(payload.toolCall?.name || '').toLowerCase();
  if (eventName !== 'SessionStart') {
    const isPreToolUse = eventName === 'PreToolUse' || Boolean(payload.toolCall);
    if (!isPreToolUse) return empty;
    if (!FILE_EDIT_TOOLS.has(toolName) && toolName !== 'run_command') return allowed;
  }

  const evalOpts = opts?.isLocalRepoHook
    ? { ...opts, _resolvedLocalHookCommonDirKey: resolveLocalHookCommonDirKey(opts) }
    : opts;
  const policy = evalOpts.forcedPolicy
    ? null
    : evalOpts.policyOverride || readWorkflowPolicy({ stateDir: evalOpts.stateDir });
  const args = payload.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
  const baseCwd = payloadBases(payload, args, evalOpts)[0];

  if (eventName === 'SessionStart') {
    const detailed = resolveGitContextDetailed(baseCwd), ctx = detailed.ctx;
    if (!ctx) return empty;
    if (shouldDeferToLocalGuardrail(ctx, evalOpts) || isForeignRepoForLocalHook(ctx, evalOpts)) return empty;
    const eff = resolveEffectiveProjectPolicy(ctx, policy, evalOpts);
    if (eff.mode === 'observe') return empty;

    const prot = eff.protectedBranches, wtCmd = buildWtCommandHint(ctx, evalOpts);
    let msg = '';

    if (eff.mode === 'worktree-only') {
      if (!ctx.isLinkedWorktree) {
        msg =
          ctx.branch && prot.has(ctx.branch)
            ? `[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}) stays on protected branch '${ctx.branch}'. Read-only research runs here; for code edits, create a sibling worktree first: \`${wtCmd}\`.`
            : ctx.branch && PRIMARY_INTEGRATION_BRANCHES.has(ctx.branch)
              ? `[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}) stays on integration branch '${ctx.branch}'. Read-only research runs here; for code edits, create a sibling worktree first: \`${wtCmd}\`.`
              : `[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}) is on '${ctx.branch || 'HEAD'}' instead of clean main. Create a sibling worktree for edits: \`${wtCmd}\`.`;
      } else if (ctx.branch && prot.has(ctx.branch)) {
        msg = `[AGY Studio Git Workflow] Linked worktree (${ctx.topLevel}) is on protected branch '${ctx.branch}'. Switch to a feature/fix branch inside this worktree before editing.`;
      }
    } else if (eff.mode === 'protect-main') {
      if (ctx.branch && prot.has(ctx.branch)) {
        msg = `[AGY Studio Git Workflow] '${path.basename(ctx.mainRoot || ctx.topLevel)}' uses protect-main on '${ctx.branch}'. Switch branches or create a sibling worktree before editing: \`${wtCmd}\`.`;
      }
    }

    return msg ? outcome({ injectSteps: [{ systemMessage: { systemMessage: msg } }] }) : empty;
  }

  if (FILE_EDIT_TOOLS.has(toolName)) {
    const rawPath = args.Path || args.TargetFile || args.path || args.file_path || '';
    if (!rawPath || typeof rawPath !== 'string') return allowed;

    const absPath = resolveEditTargetPath(rawPath, payload, args, opts);

    // Self-tamper protection in ALL tiers (policy file & live installed plugin dir)
    if (isPolicyOrPluginTamperPath(absPath, opts)) {
      return makeDeny(
        'Blocked by AGY Studio Git Workflow: editing git-workflow-policy.json or the installed maga-git-workflow plugin directly is forbidden. Change project workflow modes via AGY Studio Projects Cockpit or AGY Studio Settings UI.',
        { tool: toolName, payload }
      );
    }

    if (payload.artifactDirectoryPath && isInsideDir(absPath, payload.artifactDirectoryPath)) return allowed;

    const targetDir = path.dirname(absPath), detailed = resolveGitContextDetailed(targetDir);
    if (!detailed.ctx) {
      if (detailed.error) {
        const probeCtx = buildFailClosedFallbackCtx(targetDir, detailed);
        if (isForeignRepoForLocalHook(probeCtx, evalOpts)) return allowed;
        const effErr = resolveEffectiveProjectPolicy(probeCtx, policy, evalOpts);
        if (enforced(effErr)) {
          return makeDeny(
            `Blocked by AGY Studio Git Workflow (${effErr.mode}): ${detailed.error}.`,
            { ctx: probeCtx, eff: effErr, tool: toolName, payload }
          );
        }
      }
      return allowed;
    }

    const ctx = detailed.ctx;
    if (isForeignRepoForLocalHook(ctx, evalOpts)) return allowed;
    const eff = resolveEffectiveProjectPolicy(ctx, policy, evalOpts);
    const hasLocal = shouldDeferToLocalGuardrail(ctx, evalOpts);

    if ((enforced(eff) || hasLocal) && isRepoHooksTamperPath(absPath, ctx.mainRoot)) {
      return makeDeny(
        `Blocked by AGY Studio Git Workflow (${eff.mode}): editing '.agents/hooks.json' or '.agents/hooks/**' in an enforced repository is forbidden.`,
        { ctx, eff, tool: toolName, payload }
      );
    }

    const needsApproval = process.env.MAGA_ALLOW_LOCKS_EDIT !== '1' && hitsLocks(ctx, absPath) &&
      (enforced(eff) || hasLocal || hasLocks(ctx));
    const ask = () => outcome({ decision: 'force_ask', reason: `[AGY Studio Lock Guard] '.agents/locks.json' is user-managed. Review the exact diff and approve to apply this lock change.` });
    // Tracked locks must pass branch routing before the user is prompted.
    if (needsApproval && !isFileTrackedInRepo(ctx.topLevel, absPath)) return ask();
    if (hasLocal) return allowed;

    const prot = eff.protectedBranches;
    const allow = (track = false) => needsApproval ? ask() :
      track ? outcome(allowed.result, ctx.isLinkedWorktree ? ctx : null, prot) : allowed;
    if (ctx.merging) return allow();
    if (eff.mode === 'observe') return allow(true);

    const onProtected = Boolean(ctx.branch && prot.has(ctx.branch));
    const worktreeOnly = eff.mode === 'worktree-only';
    const primary = worktreeOnly && !ctx.isLinkedWorktree;
    if (!primary && !onProtected) return allow(true);
    const deny = reason => makeDeny(reason, { ctx, eff, tool: toolName, payload });
    if (primary || !worktreeOnly) {
      if (isPrimaryLocalOnlyPath(absPath, ctx.mainRoot, eff.localOnlyPaths) ||
          isGitIgnoredUntrackedSlowPath(absPath, ctx.topLevel, ctx.commonDir, isFileTrackedInRepo)) return allow();
    }
    const unbornCheck = isUnbornHead(ctx.topLevel);
    if (unbornCheck.error) {
      if (primary) return deny(`Blocked by AGY Studio Worktree Policy: ${unbornCheck.error}.`);
      if (!worktreeOnly) return deny(`[AGY Studio Git Workflow (protect-main)] ${unbornCheck.error}.`);
    } else if (unbornCheck.unborn) return allow(!worktreeOnly);
    const wtCmd = buildWtCommandHint(ctx, evalOpts);
    if (primary) return deny(onProtected
      ? `[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}) stays on protected branch '${ctx.branch}'. Create a sibling worktree and apply edits there: \`${wtCmd}\` (user-only override: \`MAGA_ALLOW_PRIMARY_CHECKOUT=1\`).`
      : PRIMARY_INTEGRATION_BRANCHES.has(ctx.branch)
        ? `[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}) stays on integration branch '${ctx.branch}'. Create a sibling worktree and apply edits there: \`${wtCmd}\` (user-only override: \`MAGA_ALLOW_PRIMARY_CHECKOUT=1\`).`
        : `[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}, on '${ctx.branch || 'HEAD'}') is reserved for clean main. Create a sibling worktree and apply edits there: \`${wtCmd}\` (user-only override: \`MAGA_ALLOW_PRIMARY_CHECKOUT=1\`).`);
    if (worktreeOnly) return deny(`[AGY Studio Git Workflow] Linked worktree (${ctx.topLevel}) is on protected branch '${ctx.branch}'. Switch branches or create a worktree first: \`${wtCmd}\`.`);
    return deny(`[AGY Studio Git Workflow (protect-main)] Route edits off protected branch '${ctx.branch}' (${ctx.topLevel}) by switching branches or creating a worktree: \`${wtCmd}\`.`);
  }

  if (toolName === 'run_command') {
    const commandLine = String(args.CommandLine || args.command || '');
    return evaluateRunCommandDetailed(commandLine, payload, policy, evalOpts);
  }

  return allowed;
}

export function evaluateHookPayloadWithOptions(payload, opts = {}) {
  return evaluateHookPayloadDetailed(payload, opts).result;
}

export function evaluateHookPayload(payload, opts = {}) {
  return evaluateHookPayloadDetailed(payload, opts).result;
}

function emitGuardCliResult(payload, evalOut, opts, writeOut = printJson) {
  const { result, resolvedCtx, recordCandidateDir, recordProtectedBranches, denyEvent, forceAskEvent } = evalOut;
  if (result?.decision === 'deny' && denyEvent) {
    recordGuardDenyEvent(denyEvent, { stateDir: opts.stateDir });
  } else if (result?.decision === 'force_ask') {
    loadLazyModSync('t0-guards').recordForceAskTelemetry(
      forceAskEvent || { cid: resolveConversationId(payload), ruleId: 'locks_or_guard', tool: String(payload?.toolCall?.name || '') },
      { stateDir: opts.stateDir }
    );
  }
  writeOut(result || {});
  if (result?.decision === 'allow') {
    const ctxToRecord = resolvedCtx || (recordCandidateDir ? resolveGitContext(recordCandidateDir) : null);
    if (ctxToRecord) {
      recordConversationWorktree(payload, ctxToRecord, {
        stateDir: opts.stateDir,
        protectedBranches: recordProtectedBranches || DEFAULT_PROTECTED_BRANCHES,
      });
    }
  }
}

function writeGuardCliErrorFallback(raw, err, opts, resolvedMode, writeOut = printJson) {
  const isPre = !raw.includes('PostToolUse') && (raw.includes('PreToolUse') || raw.includes('"toolCall"'));
  if (opts?.forcedPolicy?.mode === 'worktree-only' || resolvedMode === 'protect-main' || resolvedMode === 'worktree-only') {
    const failOut = isPre
      ? { decision: 'deny', reason: `Blocked by AGY Studio Git Workflow: guardrail evaluation failed (${String(err?.message || 'error')}). Escape hatch: MAGA_ALLOW_MAIN_COMMIT=1.` }
      : {};
    writeOut(failOut);
  } else {
    writeOut(isPre ? { decision: 'allow' } : {});
  }
}

async function evaluateGuardPayloadAsync(payload, cliOpts) {
  const eventName = String(payload?.hookEventName || '');
  const toolName = String(payload?.toolCall?.name || '').toLowerCase();
  if ((eventName === 'PreToolUse' || (!eventName && payload?.toolCall)) && toolName === 'run_command') {
    const cmd = String(payload?.toolCall?.args?.CommandLine || payload?.toolCall?.args?.command || '');
    const loads = [];
    if (!cliOpts.skipT0Guards && !cliOpts.isLocalRepoHook && readCommandGuardMode(cliOpts) !== 'off') {
      loads.push(loadLazyModAsync('t0-guards'));
    }
    if (/\bgit\b/.test(cmd) && /\b(?:commit|push)\b/.test(cmd)) loads.push(loadLazyModAsync('secret-scanner'));
    if (loads.length > 0) await Promise.all(loads);
  }
  const evalOut = evaluateHookPayloadDetailed(payload, cliOpts);
  if (evalOut.result?.decision === 'force_ask') await loadLazyModAsync('t0-guards');
  return evalOut;
}

async function evaluateGuardCliRaw(rawInput, opts = {}) {
  const raw = String(rawInput || '').trim();
  let resolvedMode = 'observe', captured = '';
  const capture = (obj) => { captured = `${JSON.stringify(obj)}\n`; };
  try {
    const payload = raw ? JSON.parse(raw) : {};
    const cliOpts = opts?.isLocalRepoHook && !opts.hookScriptPath && process.argv[1]
      ? { ...opts, hookScriptPath: process.argv[1] } : opts;
    const out = await evaluateGuardPayloadAsync(payload, cliOpts);
    if (out.result?.decision === 'deny') resolvedMode = out.denyEvent?.mode || 'observe';
    emitGuardCliResult(payload, out, opts, capture);
  } catch (err) {
    writeGuardCliErrorFallback(raw, err, opts, resolvedMode, capture);
  }
  return captured;
}

function runGuard(opts, evaluate) {
  let raw = '', resolvedMode = 'observe';
  const fallback = err => writeGuardCliErrorFallback(raw, err, opts, resolvedMode);
  try {
    raw = fs.readFileSync(0, 'utf8').trim();
    const payload = raw ? JSON.parse(raw) : {};
    const cliOpts = opts?.isLocalRepoHook && !opts.hookScriptPath && process.argv[1]
      ? { ...opts, hookScriptPath: process.argv[1] } : opts;
    const emit = out => {
      if (out.result?.decision === 'deny') resolvedMode = out.denyEvent?.mode || 'observe';
      emitGuardCliResult(payload, out, opts);
    };
    const result = evaluate(payload, cliOpts);
    if (result instanceof Promise) return result.then(emit).catch(fallback);
    emit(result);
  } catch (err) {
    fallback(err);
  }
}

export function runGuardCli(opts = {}) { return runGuard(opts, evaluateHookPayloadDetailed); }

export async function runGuardCliAsync(opts = {}) {
  const entryScript = fileURLToPath(import.meta.url);
  if (process.argv.includes('--daemon')) {
    await serveHookDaemon({
      hookId: 'git-guard',
      entryScript,
      evaluateRaw: (raw) => evaluateGuardCliRaw(raw, opts),
    });
    return;
  }
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch {}
  process.stdout.write(await evaluateGuardCliRaw(raw, opts));
  maybeSpawnHookDaemon({ hookId: 'git-guard', entryScript });
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  const realpathNative = fs.realpathSync.native || fs.realpathSync;
  const norm = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
  const canon = (p) => {
    try { return norm(realpathNative(p)); } catch { return norm(path.resolve(p)); }
  };
  try {
    return canon(fileURLToPath(import.meta.url)) === canon(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isDirectExecution()) void runGuardCliAsync({});
