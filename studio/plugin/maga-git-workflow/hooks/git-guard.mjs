#!/usr/bin/env node
/**
 * Canonical MAGA Global Git Workflow Guardrail Engine (`maga-git-workflow`).
 * Enforces 3-tier per-project workflow policies (`observe` | `protect-main` | `worktree-only`),
 * auto-records per-conversation linked worktree attribution across all Git projects,
 * prevents policy/plugin/hook tampering, and defers safely to verified repo-local guardrails.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CASE_INSENSITIVE_FS,
  DEFAULT_PROTECTED_BRANCHES,
  SAFE_CID_RE,
  getRealPathPreserveCase,
  normalizePolicyKey,
  withFileLock,
  writeAtomicUtf8,
} from '../lib/worktree-core.mjs';
import {
  ENV_ASSIGNMENT_RE,
  expandHome,
  extractGitInvocations,
  extractGitInvocationsDetailed,
  extractInlineShellString,
  extractWriteRedirectTargets,
  getShellSegmentWriteInfo,
  isGitBinary,
  parseCommandWrapper,
  resolveDirectoryChange,
  splitShellSegments,
  splitShellSegmentsWithOps,
  stripUnquotedGroupDelimiters,
  tokenizeSegment,
} from '../lib/shell-parser.mjs';
import {
  VALID_WORKFLOW_MODES,
  findGitRootsNoSpawn,
  findMatchingProjectEntry,
  isGitIgnoredUntrackedSlowPath,
  resolveProjectMode,
} from '../lib/repo-profile.mjs';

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
  findNearestGitCandidateDir,
  getDefaultStateDir,
  gitExecEnv,
  hasValidLocalGuardrail,
  isForeignRepoForLocalHook,
  isInsideDir,
  readWorkflowPolicy,
  resolveEffectiveProjectPolicy,
  resolveExistingPrefixRealpath,
  resolveGitContext,
  resolveGitContextDetailed,
  resolveLocalHookCommonDirKey,
} from './lib/core.gen.mjs';

export {
  DEFAULT_PROTECTED_BRANCHES as PROTECTED_BRANCHES,
  VALID_WORKFLOW_MODES,
  extractGitInvocations,
  hasValidLocalGuardrail,
  isInsideDir,
  readWorkflowPolicy,
  resolveEffectiveProjectPolicy,
  resolveGitContext,
  resolveGitContextDetailed,
  splitShellSegments,
  tokenizeSegment,
};

const HOOK_RECORD_THROTTLE_MS = 30_000;
const DENY_EVENTS_MAX = 200;
const WT_CLI_POSIX_DISPLAY_PATH = '~/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs';
const WT_CLI_WIN32_DISPLAY_PATH = path.win32.join(
  '%USERPROFILE%',
  '.gemini',
  'config',
  'plugins',
  'maga-git-workflow',
  'bin',
  'wt.mjs'
);

const MUTATING_GIT_SUBCOMMANDS = new Set([
  'add',
  'commit',
  'checkout',
  'switch',
  'merge',
  'rebase',
  'cherry-pick',
  'reset',
  'stash',
  'restore',
  'rm',
  'mv',
  'apply',
  'am',
  'tag',
  'pull',
]);

const FILE_EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const PROTECTED_REFSPEC_BASE_RE = /^\+?([^:]*:)?(refs\/heads\/)?([^\s]+)$/;
const SHELL_TAMPER_SUSPECT_RE =
  /git-workflow-policy\.json|maga-git-workflow|\.agents[\\/](?:hooks|locks\.json)/;

function inferGuardDenyRuleCode(reason, mode = 'observe') {
  const text = String(reason || '');
  const effMode = String(mode || 'observe').trim().toLowerCase();

  if (/force-?pushing to protected branch|force push to protected/i.test(text)) {
    return 't0_force_push_protected';
  }
  if (/git push --tags|blockPushTags|pushing tags/i.test(text)) {
    return 't0_push_tags';
  }
  if (/Git Secret Guard|detected private credentials|credentials or cluster-specific PII|secret/i.test(text)) {
    return 't0_secret_scan';
  }
  if (
    /git-workflow-policy\.json|installed maga-git-workflow plugin|\.agents[\\/](?:hooks|locks\.json)|Lock Guard/i.test(
      text
    )
  ) {
    return 't0_guardrail_tamper';
  }
  if (/never pass '--no-verify'|rm\s+-rf|reset\s+--hard|destructive|T0\b/i.test(text)) {
    return 't0_destructive';
  }

  if (
    /Worktree Policy|\[AGY Studio Git Workflow \(worktree-only\)\]|Primary checkout .* stays on/i.test(text) ||
    (effMode === 'worktree-only' && /Route (?:commits|edits)|Linked worktree .* protected branch/i.test(text))
  ) {
    return 'worktree_primary_write';
  }
  if (
    /\[AGY Studio Git Workflow \(protect-main\)\]/i.test(text) ||
    /Route (?:commits|edits) off protected branch/i.test(text)
  ) {
    return 'protect_main_write';
  }
  if (/push.*protected branch|protected branch.*push/i.test(text)) {
    return 'protected_branch_push';
  }
  return 'other_guard_deny';
}

function getDefaultPluginsDir(explicit) {
  return path.resolve(
    explicit || process.env.ANTI_CLAUDE_PLUGINS_DIR || path.join(os.homedir(), '.gemini', 'config', 'plugins')
  );
}

function buildFailClosedFallbackCtx(targetDir, detailed) {
  const hintRoot = getRealPathPreserveCase(detailed?.gitHintRoot || targetDir);
  let commonDir = detailed?.isBareHint ? hintRoot : path.join(hintRoot, '.git');
  let mainRoot = hintRoot;
  try {
    const dotGit = path.join(hintRoot, '.git');
    const st = fs.lstatSync(dotGit, { throwIfNoEntry: false });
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
  return {
    topLevel: hintRoot,
    commonDir,
    commonDirKey: normalizePolicyKey(commonDir),
    mainRoot,
  };
}

function isUnbornHead(dirPath) {
  if (!dirPath) return { unborn: false, error: 'missing_dir' };
  const res = spawnSync('git', ['-C', dirPath, 'rev-parse', '--verify', '-q', 'HEAD'], {
    encoding: 'utf8',
    timeout: 1200,
    windowsHide: true,
    env: gitExecEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    return { unborn: false, error: `git HEAD verification failed (${res.error.code || res.error.message})` };
  }
  if (res.status === 0) return { unborn: false, error: null };
  if (res.status === 1 && !String(res.stderr || '').trim()) {
    return { unborn: true, error: null };
  }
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
  if (isInsideDir(realTarget, installedPluginDir)) {
    return true;
  }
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
      encoding: 'utf8',
      windowsHide: true,
      env: gitExecEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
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
    if (!ctx.isLinkedWorktree) {
      return { recorded: false, reason: 'not_linked_worktree' };
    }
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
      schema: 1,
      cid,
      worktreePath: ctx.topLevel,
      branch: ctx.branch,
      repoRoot,
      source: 'hook',
      updatedAt: Date.now(),
    };
    writeAtomicUtf8(filePath, `${JSON.stringify(record, null, 2)}\n`);
    return { recorded: true, filePath, record };
  } catch {
    return { recorded: false, reason: 'write_failed' };
  }
}

export function recordGuardDenyEvent(event, { stateDir = '', lockMaxWaitMs = 300 } = {}) {
  try {
    const eventsFile = path.join(getDefaultStateDir(stateDir), 'git-workflow-events.json');
    const lockRes = withFileLock(
      eventsFile,
      () => {
        let existing = [];
        try {
          const raw = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
          if (Array.isArray(raw?.events)) existing = raw.events;
        } catch {}
        const next = [
          ...existing,
          {
            ts: Date.now(),
            cid: String(event?.cid || '').slice(0, 64),
            repo: String(event?.repo || '').slice(0, 120),
            commonDir: String(event?.commonDir || '').slice(0, 220),
            mode: String(event?.mode || 'observe'),
            tool: String(event?.tool || ''),
            rule: String(event?.rule || inferGuardDenyRuleCode(event?.reason || '', event?.mode || 'observe')).slice(0, 48),
            reason: String(event?.reason || '').slice(0, 260),
          },
        ].slice(-DENY_EVENTS_MAX);
        writeAtomicUtf8(eventsFile, `${JSON.stringify({ schema: 1, events: next }, null, 2)}\n`);
        return true;
      },
      { maxWaitMs: lockMaxWaitMs, staleMs: 5000, busyError: 'events_locked' }
    );
    return Boolean(lockRes?.ok);
  } catch {
    return false;
  }
}

function analyzePushArgs(subArgs) {
  const PUSH_VALUE_FLAGS = new Set([
    '--repo',
    '--receive-pack',
    '--exec',
    '-o',
    '--push-option',
  ]);

  let isForce = false;
  let hasTagsFlag = false;
  const positional = [];
  let afterDoubleDash = false;

  for (let i = 0; i < subArgs.length; i += 1) {
    const tok = subArgs[i];
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-') && tok !== '-') {
      if (tok === '--tags') {
        hasTagsFlag = true;
      } else if (
        tok === '-f' ||
        tok === '--force' ||
        tok === '--force-with-lease' ||
        tok.startsWith('--force-with-lease=') ||
        tok === '--force-if-includes' ||
        /^-[A-Za-z]*f[A-Za-z]*$/.test(tok)
      ) {
        isForce = true;
      } else if (PUSH_VALUE_FLAGS.has(tok) && i + 1 < subArgs.length) {
        i += 1;
      }
      continue;
    }
    positional.push(tok);
  }

  const refspecs = positional.slice(1);
  for (const refspec of refspecs) {
    if (refspec.startsWith('+')) isForce = true;
  }

  return { isForce, hasTagsFlag, refspecs };
}

function refspecTargetsProtectedBranch(spec, protectedBranches) {
  const m = String(spec || '').match(PROTECTED_REFSPEC_BASE_RE);
  if (!m) return false;
  const target = m[3];
  return Boolean(target && protectedBranches.has(target));
}

function analyzePrimaryBranchSwitch(inv, protectedBranches) {
  const args = Array.isArray(inv.subArgs) ? inv.subArgs : [];
  const sub = inv.subcommand;
  const ddIdx = args.indexOf('--');
  const preDd = ddIdx === -1 ? args : args.slice(0, ddIdx);

  if (sub === 'switch') {
    const pos = [];
    for (let i = 0; i < preDd.length; i += 1) {
      const tok = preDd[i];
      if (
        tok === '-c' ||
        tok === '-C' ||
        tok === '--create' ||
        tok === '--force-create' ||
        tok === '-t' ||
        tok === '--track' ||
        tok.startsWith('--track=') ||
        tok === '--orphan' ||
        tok === '--detach' ||
        tok === '-d' ||
        tok.startsWith('-c') ||
        tok.startsWith('-C')
      ) {
        return { blocked: true, reason: `creating or detaching branch '${sub} ${tok}' in primary checkout` };
      }
      if (tok === '--conflict') {
        i += 1;
        continue;
      }
      if (tok.startsWith('-') && tok !== '-') continue;
      pos.push(tok);
    }
    if (pos.length > 0 && !protectedBranches.has(pos[0])) {
      return { blocked: true, reason: `switching primary checkout to branch '${pos[0]}'` };
    }
    return { blocked: false };
  }

  const posBeforeDd = [];
  for (let i = 0; i < preDd.length; i += 1) {
    const tok = preDd[i];
    if (
      tok === '-b' ||
      tok === '-B' ||
      tok === '-t' ||
      tok === '--track' ||
      tok.startsWith('--track=') ||
      tok === '--orphan' ||
      tok === '--detach' ||
      tok === '-d' ||
      tok.startsWith('-b') ||
      tok.startsWith('-B') ||
      tok.startsWith('--orphan=')
    ) {
      return { blocked: true, reason: `creating or detaching branch 'checkout ${tok}' in primary checkout` };
    }
    if (tok === '--conflict' || tok === '--pathspec-from-file' || tok === '-U' || tok === '--unified') {
      i += 1;
      continue;
    }
    if (tok.startsWith('-') && tok !== '-') continue;
    posBeforeDd.push(tok);
  }

  if (ddIdx !== -1) {
    if (posBeforeDd.length <= 1) return { blocked: false };
    return { blocked: true, reason: `unexpected checkout target '${posBeforeDd.join(' ')}' in primary checkout` };
  }

  if (posBeforeDd.length === 0) return { blocked: false };
  const first = posBeforeDd[0];
  if (protectedBranches.has(first)) return { blocked: false };

  if (posBeforeDd.length === 1) {
    try {
      const st = fs.lstatSync(path.resolve(inv.targetDir, first), { throwIfNoEntry: false });
      if (st && (st.isFile() || st.isSymbolicLink() || st.isDirectory())) return { blocked: false };
    } catch {}
  }

  return { blocked: true, reason: `switching primary checkout to '${first}'` };
}

export function formatWtCliDisplayPath(opts = {}) {
  const platform = opts?.platform || process.platform;
  if (platform === 'win32') {
    if (typeof opts?.homeDir === 'string' && opts.homeDir.trim()) {
      return `"${path.win32.join(opts.homeDir.trim(), '.gemini', 'config', 'plugins', 'maga-git-workflow', 'bin', 'wt.mjs')}"`;
    }
    if (process.platform === 'win32') {
      const home = os.homedir();
      if (home && /^[A-Za-z]:[\\/]/.test(home)) {
        return `"${path.win32.join(home, '.gemini', 'config', 'plugins', 'maga-git-workflow', 'bin', 'wt.mjs')}"`;
      }
    }
    return `"${WT_CLI_WIN32_DISPLAY_PATH}"`;
  }
  return WT_CLI_POSIX_DISPLAY_PATH;
}

export function buildWtCommandHint(ctx, opts = {}) {
  const wtPath = formatWtCliDisplayPath(opts);
  if (opts?.isLocalRepoHook) {
    return `the repo's documented worktree command (or node ${wtPath} / git worktree add)`;
  }
  const repoDir = ctx?.mainRoot || '<repo>';
  return `node ${wtPath} new feat/<slug> --repo "${repoDir}"`;
}

function makeDeny(reason, { ctx = null, eff = null, tool = '', payload = null, rule = '' } = {}) {
  return {
    result: { decision: 'deny', reason },
    resolvedCtx: null,
    recordCandidateDir: '',
    recordProtectedBranches: null,
    denyEvent: {
      cid: resolveConversationId(payload),
      repo: ctx?.mainRoot || '',
      commonDir: ctx?.commonDirKey || '',
      mode: eff?.mode || 'observe',
      tool,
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

function resolvePayloadCwd(payload, args = {}, opts = {}) {
  const candidates = [
    args?.Cwd,
    args?.cwd,
    payload?.cwd,
    Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : '',
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) {
      return path.resolve(expandHome(c.trim()));
    }
  }
  const fallback = process.cwd();
  // Installed plugin hooks run with cwd = pluginsDir/maga-git-workflow; never treat that as agent cwd in no-workspace chats.
  return isPolicyOrPluginTamperPath(fallback, opts) ? os.homedir() : fallback;
}

function resolveEditTargetPath(rawPath, payload, args = {}, opts = {}) {
  const expanded = expandHome(rawPath);
  if (path.isAbsolute(expanded)) return path.resolve(expanded);

  const bases = [];
  for (const cand of [
    args?.Cwd,
    args?.cwd,
    payload?.cwd,
    ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
  ]) {
    if (typeof cand === 'string' && cand.trim()) {
      const absBase = path.resolve(expandHome(cand.trim()));
      if (!bases.includes(absBase)) bases.push(absBase);
    }
  }
  if (bases.length === 0) {
    const fallback = process.cwd();
    bases.push(isPolicyOrPluginTamperPath(fallback, opts) ? os.homedir() : fallback);
  }

  for (const b of bases) {
    const candidate = path.resolve(b, expanded);
    if (fs.existsSync(candidate)) return candidate;
  }
  for (const b of bases) {
    const candidate = path.resolve(b, expanded);
    if (findNearestGitCandidateDir(path.dirname(candidate)).hasGitHint) return candidate;
  }
  return path.resolve(bases[0], expanded);
}

function expandShellArg(raw, shellVars, opts = {}) {
  let s = String(raw || '').trim();
  if (!s) return '';
  const eq = s.indexOf('=');
  if (eq > 0 && (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s.slice(0, eq)) || /^--[A-Za-z0-9_-]+$/.test(s.slice(0, eq)))) {
    s = s.slice(eq + 1);
  }
  const envOverrides = {
    HOME: os.homedir(),
    ANTI_CLAUDE_STATE_DIR: getDefaultStateDir(opts.stateDir),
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

function evaluateShellTamperCommand(commandLine, initialCwd, payload, policy, opts = {}, depth = 0) {
  const platform = opts.platform || process.platform;
  const segments = splitShellSegmentsWithOps(commandLine, platform);
  const shellVars = new Map();
  let currentDir = path.resolve(expandHome(initialCwd) || process.cwd());
  let prevDir = currentDir;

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
      platform,
      expandTarget: (raw) => expandShellArg(raw, shellVars, opts),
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
    const rawCandidates = [...redirectTargets, ...mutatedArgs];
    const resolvedCandidates = [];
    for (const raw of rawCandidates) {
      const expanded = expandShellArg(raw, shellVars, opts);
      if (!expanded) continue;
      resolvedCandidates.push({
        raw,
        expanded,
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
      (inlineScript &&
        expandedText.includes('maga-git-workflow') &&
        !/studio[\\/]plugin[\\/]maga-git-workflow/.test(expandedText))
    ) {
      return makeDeny(
        'Blocked by AGY Studio Git Workflow: modifying git-workflow-policy.json or the installed maga-git-workflow plugin via shell is forbidden. Change project workflow modes via AGY Studio Projects Cockpit or AGY Studio Settings UI.',
        { tool: 'run_command', payload }
      );
    }

    // 2. Repository `.agents/hooks.json` / `.agents/hooks/**` tamper in enforced or locally-guarded repos
    if (/\.agents[\\/]hooks/.test(expandedText) || isInsideDir(currentDir, path.join(initialCwd, '.agents', 'hooks'))) {
      const probeDirs = new Set([currentDir, initialCwd]);
      for (const c of resolvedCandidates) {
        if (/\.agents[\\/]hooks/.test(c.expanded)) {
          probeDirs.add(path.dirname(c.absPath));
        }
      }
      for (const probeDir of probeDirs) {
        const detailed = resolveGitContextDetailed(probeDir);
        const ctx = detailed.ctx || (detailed.error ? buildFailClosedFallbackCtx(probeDir, detailed) : null);
        if (!ctx || isForeignRepoForLocalHook(ctx, opts)) continue;
        const eff = resolveEffectiveProjectPolicy(ctx, policy, opts);
        const hasLocal = shouldDeferToLocalGuardrail(ctx, opts);
        if (eff.mode !== 'protect-main' && eff.mode !== 'worktree-only' && !hasLocal) continue;

        const hitsRepoHooks =
          resolvedCandidates.some((c) => isRepoHooksTamperPath(c.absPath, ctx.mainRoot)) ||
          isRepoHooksTamperPath(currentDir, ctx.mainRoot) ||
          ((inlineScript || /\$(?:\(|\{|[A-Za-z_])/.test(expandedText)) &&
            (!ctx.isLinkedWorktree || expandedText.includes(ctx.mainRoot)));
        if (hitsRepoHooks) {
          return makeDeny(
            `Blocked by AGY Studio Git Workflow (${eff.mode}): modifying '.agents/hooks.json' or '.agents/hooks/**' via shell in an enforced repository is forbidden.`,
            { ctx, eff, tool: 'run_command', payload }
          );
        }
      }
    }

    // 3. Repository `.agents/locks.json` tamper via shell (only host process.env override honored, never inline agent env)
    if (
      process.env.MAGA_ALLOW_LOCKS_EDIT !== '1' &&
      (/\.agents[\\/]locks\.json/.test(expandedText) ||
        resolvedCandidates.some((c) => /\.agents[\\/]locks\.json/i.test(c.expanded)))
    ) {
      const probeDirs = new Set([currentDir, initialCwd]);
      for (const c of resolvedCandidates) {
        if (/\.agents[\\/]locks\.json/i.test(c.expanded)) {
          probeDirs.add(path.dirname(c.absPath));
        }
      }
      for (const probeDir of probeDirs) {
        const detailed = resolveGitContextDetailed(probeDir);
        const ctx = detailed.ctx || (detailed.error ? buildFailClosedFallbackCtx(probeDir, detailed) : null);
        if (!ctx || isForeignRepoForLocalHook(ctx, opts)) continue;
        const eff = resolveEffectiveProjectPolicy(ctx, policy, opts);
        const hasLocal = shouldDeferToLocalGuardrail(ctx, opts);
        const locksExists =
          fs.existsSync(path.join(ctx.mainRoot, '.agents', 'locks.json')) ||
          fs.existsSync(path.join(ctx.topLevel, '.agents', 'locks.json'));
        if (eff.mode !== 'protect-main' && eff.mode !== 'worktree-only' && !hasLocal && !locksExists) continue;
        const hitsRepoLocks =
          resolvedCandidates.some(
            (c) => isRepoLocksTamperPath(c.absPath, ctx.mainRoot) || isRepoLocksTamperPath(c.absPath, ctx.topLevel)
          ) ||
          ((inlineScript || /\$(?:\(|\{|[A-Za-z_])/.test(expandedText)) &&
            /\.agents[\\/]locks\.json/.test(expandedText));
        if (hitsRepoLocks) {
          return makeDeny(
            `Blocked by AGY Studio Lock Guard: modifying '.agents/locks.json' via shell is forbidden; use structured file edit tools (edit_file/write_file) so the user can review and approve the exact diff via force_ask.`,
            { ctx, eff, tool: 'run_command', payload }
          );
        }
      }
    }
  }
  return null;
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

function evaluateRunCommandDetailed(commandLine, payload, policy, opts = {}) {
  const platform = opts.platform || process.platform;
  const args = payload?.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
  const initialCwd = resolvePayloadCwd(payload, args, opts);

  if (SHELL_TAMPER_SUSPECT_RE.test(commandLine) || isPolicyOrPluginTamperPath(initialCwd, opts)) {
    const tamperDeny = evaluateShellTamperCommand(commandLine, initialCwd, payload, policy, opts);
    if (tamperDeny) return tamperDeny;
  }

  // T0 Irreversible Blast-Radius Guards (run once in global plugin only — skip in repo-local wrappers to prevent double prompt/telemetry)
  if (!opts.skipT0Guards && !opts.isLocalRepoHook) {
    const remoteKillMode = resolveProjectRemoteKillMode(initialCwd, policy, opts);
    const t0Hit = loadLazyModSync('t0-guards').evaluateT0CommandGuards(commandLine, initialCwd, payload, { ...opts, remoteKillMode });
    if (t0Hit) {
      return {
        result: { decision: t0Hit.decision, reason: t0Hit.reason },
        resolvedCtx: null,
        recordCandidateDir: '',
        recordProtectedBranches: null,
        denyEvent: null,
        forceAskEvent: {
          cid: resolveConversationId(payload),
          ruleId: t0Hit.ruleId,
          tool: 'run_command',
          repo: initialCwd,
        },
      };
    }
  }

  // Hot-path: skip tokenization & git spawns unless `git` token appears
  if (!/\bgit\b/.test(commandLine)) {
    return {
      result: { decision: 'allow' },
      resolvedCtx: null,
      recordCandidateDir: '',
      recordProtectedBranches: null,
      denyEvent: null,
    };
  }

  const { invocations, finalDir } = extractGitInvocationsDetailed(commandLine, initialCwd, 0, platform);
  let lastTrackedCtx = null;
  let lastTrackedProtected = null;

  for (let invIdx = 0; invIdx < invocations.length; invIdx += 1) {
    const inv = invocations[invIdx];
    const detailed = resolveGitContextDetailed(inv.targetDir);
    if (!detailed.ctx && detailed.error) {
      // Fail-closed only if policy for this path resolves or directory policy is enforced
      const fallbackCtx = buildFailClosedFallbackCtx(inv.targetDir, detailed);
      if (isForeignRepoForLocalHook(fallbackCtx, opts)) {
        continue;
      }
      const effErr = resolveEffectiveProjectPolicy(fallbackCtx, policy, opts);
      if (effErr.mode === 'protect-main' || effErr.mode === 'worktree-only') {
        return makeDeny(
          `Blocked by AGY Studio Git Workflow (${effErr.mode}): ${detailed.error}. Use MAGA_ALLOW_MAIN_COMMIT=1 / MAGA_ALLOW_PRIMARY_CHECKOUT=1 if intentional.`,
          { ctx: fallbackCtx, eff: effErr, tool: 'run_command', payload }
        );
      }
      continue;
    }
    const ctx = detailed.ctx;

    if (ctx && (shouldDeferToLocalGuardrail(ctx, opts) || isForeignRepoForLocalHook(ctx, opts))) {
      continue;
    }

    const eff = resolveEffectiveProjectPolicy(ctx, policy, opts);
    const prot = eff.protectedBranches;

    if (inv.subcommand === 'push') {
      const { isForce, hasTagsFlag, refspecs } = analyzePushArgs(inv.subArgs);
      const scanner = loadLazyModSync('secret-scanner');
      if (process.env.MAGA_ALLOW_NO_VERIFY !== '1' && scanner.hasPushNoVerifyFlag(inv.subArgs)) {
        return makeDeny(
          "Blocked by AGY Studio Git Guardrail: never pass '--no-verify' to 'git push'. Fix hook/secret issues or ask the user for an explicit override.",
          { ctx, eff, tool: 'run_command', payload }
        );
      }
      if (hasTagsFlag && eff.blockPushTags) {
        return makeDeny(
          "Blocked by AGY Studio Git Guardrail: never run 'git push --tags'. Push explicit tags instead: git push origin vX.Y.Z.",
          { ctx, eff, tool: 'run_command', payload }
        );
      }
      if (!ctx) continue;

      const targetsProtected =
        refspecs.some((spec) => refspecTargetsProtectedBranch(spec, prot)) ||
        (refspecs.length === 0 && Boolean(ctx.branch && prot.has(ctx.branch)));

      if (isForce && targetsProtected && eff.blockForcePushProtected) {
        return makeDeny(
          `Blocked by AGY Studio Git Workflow: force-pushing to protected branch '${ctx.branch || 'main/master'}' is forbidden.`,
          { ctx, eff, tool: 'run_command', payload }
        );
      }

      if (!opts.skipSecretScan) {
        const pushScan = scanner.scanGitPushBoundary(ctx, { sanitizeExclude: eff.sanitizeExclude });
        if (!pushScan.ok) {
          return makeDeny(scanner.formatSecretScanDenyReason('push', pushScan.findings), {
            ctx,
            eff,
            tool: 'run_command',
            payload,
          });
        }
      }
      continue;
    }

    if (inv.subcommand === 'commit') {
      if (!ctx) continue;
      const scanner = loadLazyModSync('secret-scanner');

      if (process.env.MAGA_ALLOW_NO_VERIFY !== '1' && scanner.hasCommitNoVerifyFlag(inv.subArgs)) {
        return makeDeny(
          "Blocked by AGY Studio Git Guardrail: never pass '--no-verify' / '-n' to 'git commit'. Fix hook/secret issues instead.",
          { ctx, eff, tool: 'run_command', payload }
        );
      }

      if (!opts.skipSecretScan) {
        const prevSameRepo = invocations.slice(0, invIdx).filter((p) => {
          const pCtx = resolveGitContext(p.targetDir);
          return pCtx && pCtx.commonDirKey === ctx.commonDirKey;
        });
        const commitScan = scanner.scanGitCommitBoundary(inv, prevSameRepo, ctx, { sanitizeExclude: eff.sanitizeExclude });
        if (!commitScan.ok) {
          return makeDeny(scanner.formatSecretScanDenyReason('commit', commitScan.findings), {
            ctx,
            eff,
            tool: 'run_command',
            payload,
          });
        }
      }

      if (eff.mode === 'observe') {
        if (ctx.isLinkedWorktree && ctx.branch && !prot.has(ctx.branch)) {
          lastTrackedCtx = ctx;
          lastTrackedProtected = prot;
        }
        continue;
      }

      const onProtected = Boolean(ctx.branch && prot.has(ctx.branch));
      if (onProtected) {
        if (!ctx.merging && inv.env.MAGA_ALLOW_MAIN_COMMIT !== '1') {
          const unbornCheck = isUnbornHead(inv.targetDir);
          if (unbornCheck.error) {
            return makeDeny(
              `Blocked by AGY Studio Git Workflow (${eff.mode}): ${unbornCheck.error}. Override intentionally with MAGA_ALLOW_MAIN_COMMIT=1.`,
              { ctx, eff, tool: 'run_command', payload }
            );
          }
          if (!unbornCheck.unborn) {
            const wtCmd = buildWtCommandHint(ctx, opts);
            return makeDeny(
              `[AGY Studio Git Workflow (${eff.mode})] Route commits off protected branch '${ctx.branch}' into a sibling worktree: \`${wtCmd}\` (user-only override: \`MAGA_ALLOW_MAIN_COMMIT=1 git commit ...\`).`,
              { ctx, eff, tool: 'run_command', payload }
            );
          }
        }
      } else if (eff.mode === 'worktree-only' && !ctx.isLinkedWorktree && !ctx.merging && inv.env.MAGA_ALLOW_MAIN_COMMIT !== '1') {
        const wtCmd = buildWtCommandHint(ctx, opts);
        return makeDeny(
          `[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}) stays on clean main. Commit inside a sibling worktree: \`${wtCmd}\` (user-only override: \`MAGA_ALLOW_MAIN_COMMIT=1\`).`,
          { ctx, eff, tool: 'run_command', payload }
        );
      }

      if (ctx.isLinkedWorktree && ctx.branch && !prot.has(ctx.branch)) {
        lastTrackedCtx = ctx;
        lastTrackedProtected = prot;
      }
      continue;
    }

    if (inv.subcommand === 'checkout' || inv.subcommand === 'switch') {
      if (ctx && eff.mode === 'worktree-only' && !ctx.isLinkedWorktree && inv.env.MAGA_ALLOW_PRIMARY_CHECKOUT !== '1') {
        const check = analyzePrimaryBranchSwitch(inv, prot);
        if (check.blocked) {
          const wtCmd = buildWtCommandHint(ctx, opts);
          return makeDeny(
            `[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}) stays on main (${check.reason}). Create a sibling worktree instead: \`${wtCmd}\` (user-only override: \`MAGA_ALLOW_PRIMARY_CHECKOUT=1\`).`,
            { ctx, eff, tool: 'run_command', payload }
          );
        }
      }
      if (ctx && ctx.isLinkedWorktree && ctx.branch && !prot.has(ctx.branch)) {
        lastTrackedCtx = ctx;
        lastTrackedProtected = prot;
      }
      continue;
    }

    if (MUTATING_GIT_SUBCOMMANDS.has(inv.subcommand)) {
      if (ctx && ctx.isLinkedWorktree && ctx.branch && !prot.has(ctx.branch)) {
        lastTrackedCtx = ctx;
        lastTrackedProtected = prot;
      }
    }
  }

  return {
    result: { decision: 'allow' },
    resolvedCtx: lastTrackedCtx,
    recordCandidateDir: !lastTrackedCtx && invocations.length > 0 ? finalDir : '',
    recordProtectedBranches: lastTrackedProtected,
    denyEvent: null,
  };
}

export function evaluateHookPayloadDetailed(payload, opts = {}) {
  const empty = { result: {}, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null };
  if (!payload || typeof payload !== 'object') return empty;

  const eventName = String(payload.hookEventName || '');
  if (eventName && eventName !== 'SessionStart' && eventName !== 'PreToolUse') return empty;

  const allowResult = { decision: 'allow' };
  const toolName = String(payload.toolCall?.name || '').toLowerCase();
  if (eventName !== 'SessionStart') {
    const isPreToolUse = eventName === 'PreToolUse' || Boolean(payload.toolCall);
    if (!isPreToolUse) return empty;
    if (!FILE_EDIT_TOOLS.has(toolName) && toolName !== 'run_command') {
      return { result: allowResult, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null };
    }
  }

  const evalOpts = opts?.isLocalRepoHook
    ? { ...opts, _resolvedLocalHookCommonDirKey: resolveLocalHookCommonDirKey(opts) }
    : opts;
  const policy = evalOpts.forcedPolicy
    ? null
    : evalOpts.policyOverride || readWorkflowPolicy({ stateDir: evalOpts.stateDir });
  const args = payload.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
  const baseCwd = resolvePayloadCwd(payload, args, evalOpts);

  if (eventName === 'SessionStart') {
    const detailed = resolveGitContextDetailed(baseCwd);
    const ctx = detailed.ctx;
    if (!ctx) {
      return { result: {}, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null };
    }
    if (shouldDeferToLocalGuardrail(ctx, evalOpts) || isForeignRepoForLocalHook(ctx, evalOpts)) {
      return { result: {}, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null };
    }
    const eff = resolveEffectiveProjectPolicy(ctx, policy, evalOpts);
    if (eff.mode === 'observe') {
      return { result: {}, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null };
    }

    const prot = eff.protectedBranches;
    const wtCmd = buildWtCommandHint(ctx, evalOpts);
    let msg = '';

    if (eff.mode === 'worktree-only') {
      if (!ctx.isLinkedWorktree) {
        msg =
          ctx.branch && prot.has(ctx.branch)
            ? `[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}) stays on protected branch '${ctx.branch}'. Read-only research runs here; for code edits, create a sibling worktree first: \`${wtCmd}\`.`
            : `[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}) is on '${ctx.branch || 'HEAD'}' instead of clean main. Create a sibling worktree for edits: \`${wtCmd}\`.`;
      } else if (ctx.branch && prot.has(ctx.branch)) {
        msg = `[AGY Studio Git Workflow] Linked worktree (${ctx.topLevel}) is on protected branch '${ctx.branch}'. Switch to a feature/fix branch inside this worktree before editing.`;
      }
    } else if (eff.mode === 'protect-main') {
      if (ctx.branch && prot.has(ctx.branch)) {
        msg = `[AGY Studio Git Workflow] '${path.basename(ctx.mainRoot || ctx.topLevel)}' uses protect-main on '${ctx.branch}'. Switch branches or create a sibling worktree before editing: \`${wtCmd}\`.`;
      }
    }

    if (!msg) {
      return { result: {}, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null };
    }
    return {
      result: { injectSteps: [{ systemMessage: { systemMessage: msg } }] },
      resolvedCtx: null,
      recordCandidateDir: '',
      recordProtectedBranches: null,
      denyEvent: null,
    };
  }

  if (FILE_EDIT_TOOLS.has(toolName)) {
    const rawPath = args.Path || args.TargetFile || args.path || args.file_path || '';
    if (!rawPath || typeof rawPath !== 'string') {
      return { result: allowResult, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null };
    }

    const absPath = resolveEditTargetPath(rawPath, payload, args, opts);

    // Self-tamper protection in ALL tiers (policy file & live installed plugin dir)
    if (isPolicyOrPluginTamperPath(absPath, opts)) {
      return makeDeny(
        'Blocked by AGY Studio Git Workflow: editing git-workflow-policy.json or the installed maga-git-workflow plugin directly is forbidden. Change project workflow modes via AGY Studio Projects Cockpit or AGY Studio Settings UI.',
        { tool: toolName, payload }
      );
    }

    if (payload.artifactDirectoryPath && isInsideDir(absPath, payload.artifactDirectoryPath)) {
      return { result: allowResult, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null };
    }

    const targetDir = path.dirname(absPath);
    const detailed = resolveGitContextDetailed(targetDir);
    if (!detailed.ctx) {
      if (detailed.error) {
        const probeCtx = buildFailClosedFallbackCtx(targetDir, detailed);
        if (isForeignRepoForLocalHook(probeCtx, evalOpts)) {
          return { result: allowResult, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null };
        }
        const effErr = resolveEffectiveProjectPolicy(probeCtx, policy, evalOpts);
        if (effErr.mode === 'protect-main' || effErr.mode === 'worktree-only') {
          return makeDeny(
            `Blocked by AGY Studio Git Workflow (${effErr.mode}): ${detailed.error}.`,
            { ctx: probeCtx, eff: effErr, tool: toolName, payload }
          );
        }
      }
      return { result: allowResult, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null };
    }

    const ctx = detailed.ctx;
    if (isForeignRepoForLocalHook(ctx, evalOpts)) {
      return { result: allowResult, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null };
    }
    const eff = resolveEffectiveProjectPolicy(ctx, policy, evalOpts);
    const hasLocal = shouldDeferToLocalGuardrail(ctx, evalOpts);

    if ((eff.mode === 'protect-main' || eff.mode === 'worktree-only' || hasLocal) && isRepoHooksTamperPath(absPath, ctx.mainRoot)) {
      return makeDeny(
        `Blocked by AGY Studio Git Workflow (${eff.mode}): editing '.agents/hooks.json' or '.agents/hooks/**' in an enforced repository is forbidden.`,
        { ctx, eff, tool: toolName, payload }
      );
    }

    const needsLocksForceAsk =
      process.env.MAGA_ALLOW_LOCKS_EDIT !== '1' &&
      (isRepoLocksTamperPath(absPath, ctx.mainRoot) || isRepoLocksTamperPath(absPath, ctx.topLevel)) &&
      (eff.mode === 'protect-main' ||
        eff.mode === 'worktree-only' ||
        hasLocal ||
        fs.existsSync(path.join(ctx.mainRoot, '.agents', 'locks.json')) ||
        fs.existsSync(path.join(ctx.topLevel, '.agents', 'locks.json')));

    const makeLocksForceAsk = () => ({
      result: {
        decision: 'force_ask',
        reason: `[AGY Studio Lock Guard] '.agents/locks.json' is user-managed. Review the exact diff and approve to apply this lock change.`,
      },
      resolvedCtx: null,
      recordCandidateDir: '',
      recordProtectedBranches: null,
      denyEvent: null,
    });

    const finalizeAllow = (payloadRes) => (needsLocksForceAsk ? makeLocksForceAsk() : payloadRes);

    // Untracked/local-only `.agents/locks.json` cannot dirty tracked `main` and is not copied into sibling
    // worktrees, so prompt directly; tracked `.agents/locks.json` must pass branch/worktree routing first.
    if (needsLocksForceAsk && !isFileTrackedInRepo(ctx.topLevel, absPath)) {
      return makeLocksForceAsk();
    }

    if (hasLocal) {
      return { result: allowResult, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null };
    }

    const prot = eff.protectedBranches;

    if (ctx.merging) {
      return finalizeAllow({ result: allowResult, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null });
    }

    if (eff.mode === 'observe') {
      return finalizeAllow({
        result: allowResult,
        resolvedCtx: ctx.isLinkedWorktree ? ctx : null,
        recordCandidateDir: '',
        recordProtectedBranches: prot,
        denyEvent: null,
      });
    }

    if (eff.mode === 'worktree-only') {
      if (!ctx.isLinkedWorktree) {
        if (
          isPrimaryLocalOnlyPath(absPath, ctx.mainRoot, eff.localOnlyPaths) ||
          isGitIgnoredUntrackedSlowPath(absPath, ctx.topLevel, ctx.commonDir, isFileTrackedInRepo)
        ) {
          return finalizeAllow({ result: allowResult, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null });
        }
        const onProtected = Boolean(ctx.branch && prot.has(ctx.branch));
        const unbornCheck = isUnbornHead(ctx.topLevel);
        if (unbornCheck.error) {
          return makeDeny(
            `Blocked by AGY Studio Worktree Policy: ${unbornCheck.error}.`,
            { ctx, eff, tool: toolName, payload }
          );
        }
        if (unbornCheck.unborn) {
          return finalizeAllow({ result: allowResult, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null });
        }
        const wtCmd = buildWtCommandHint(ctx, evalOpts);
        return makeDeny(
          onProtected
            ? `[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}) stays on protected branch '${ctx.branch}'. Create a sibling worktree and apply edits there: \`${wtCmd}\` (user-only override: \`MAGA_ALLOW_PRIMARY_CHECKOUT=1\`).`
            : `[AGY Studio Worktree Policy] Primary checkout (${ctx.topLevel}, on '${ctx.branch || 'HEAD'}') is reserved for clean main. Create a sibling worktree and apply edits there: \`${wtCmd}\` (user-only override: \`MAGA_ALLOW_PRIMARY_CHECKOUT=1\`).`,
          { ctx, eff, tool: toolName, payload }
        );
      }

      if (ctx.branch && prot.has(ctx.branch)) {
        const unbornCheck = isUnbornHead(ctx.topLevel);
        if (!unbornCheck.error && unbornCheck.unborn) {
          return finalizeAllow({ result: allowResult, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null });
        }
        const wtCmd = buildWtCommandHint(ctx, evalOpts);
        return makeDeny(
          `[AGY Studio Git Workflow] Linked worktree (${ctx.topLevel}) is on protected branch '${ctx.branch}'. Switch branches or create a worktree first: \`${wtCmd}\`.`,
          { ctx, eff, tool: toolName, payload }
        );
      }

      return finalizeAllow({
        result: allowResult,
        resolvedCtx: ctx,
        recordCandidateDir: '',
        recordProtectedBranches: prot,
        denyEvent: null,
      });
    }

    // eff.mode === 'protect-main'
    if (ctx.branch && prot.has(ctx.branch)) {
      if (
        isPrimaryLocalOnlyPath(absPath, ctx.mainRoot, eff.localOnlyPaths) ||
        isGitIgnoredUntrackedSlowPath(absPath, ctx.topLevel, ctx.commonDir, isFileTrackedInRepo)
      ) {
        return finalizeAllow({ result: allowResult, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null });
      }
      const unbornCheck = isUnbornHead(ctx.topLevel);
      if (unbornCheck.error) {
        return makeDeny(
          `[AGY Studio Git Workflow (protect-main)] ${unbornCheck.error}.`,
          { ctx, eff, tool: toolName, payload }
        );
      }
      if (!unbornCheck.unborn) {
        const wtCmd = buildWtCommandHint(ctx, evalOpts);
        return makeDeny(
          `[AGY Studio Git Workflow (protect-main)] Route edits off protected branch '${ctx.branch}' (${ctx.topLevel}) by switching branches or creating a worktree: \`${wtCmd}\`.`,
          { ctx, eff, tool: toolName, payload }
        );
      }
    }

    return finalizeAllow({
      result: allowResult,
      resolvedCtx: ctx.isLinkedWorktree ? ctx : null,
      recordCandidateDir: '',
      recordProtectedBranches: prot,
      denyEvent: null,
    });
  }

  if (toolName === 'run_command') {
    const commandLine = String(args.CommandLine || args.command || '');
    return evaluateRunCommandDetailed(commandLine, payload, policy, evalOpts);
  }

  return { result: allowResult, resolvedCtx: null, recordCandidateDir: '', recordProtectedBranches: null, denyEvent: null };
}

export function evaluateHookPayloadWithOptions(payload, opts = {}) {
  return evaluateHookPayloadDetailed(payload, opts).result;
}

export function evaluateHookPayload(payload, opts = {}) {
  return evaluateHookPayloadDetailed(payload, opts).result;
}

function emitGuardCliResult(payload, evalOut, opts) {
  const { result, resolvedCtx, recordCandidateDir, recordProtectedBranches, denyEvent, forceAskEvent } = evalOut;
  let resolvedMode = 'observe';
  if (result?.decision === 'deny' && denyEvent) {
    resolvedMode = denyEvent.mode || 'observe';
    recordGuardDenyEvent(denyEvent, { stateDir: opts.stateDir });
  } else if (result?.decision === 'force_ask') {
    loadLazyModSync('t0-guards').recordForceAskTelemetry(
      forceAskEvent || { cid: resolveConversationId(payload), ruleId: 'locks_or_guard', tool: String(payload?.toolCall?.name || '') },
      { stateDir: opts.stateDir }
    );
  }
  process.stdout.write(`${JSON.stringify(result || {})}\n`);
  if (result?.decision === 'allow') {
    const ctxToRecord = resolvedCtx || (recordCandidateDir ? resolveGitContext(recordCandidateDir) : null);
    if (ctxToRecord) {
      recordConversationWorktree(payload, ctxToRecord, {
        stateDir: opts.stateDir,
        protectedBranches: recordProtectedBranches || DEFAULT_PROTECTED_BRANCHES,
      });
    }
  }
  return resolvedMode;
}

function writeGuardCliErrorFallback(raw, err, opts, resolvedMode) {
  const isPre = raw.includes('PreToolUse') || raw.includes('"toolCall"');
  if (opts?.forcedPolicy?.mode === 'worktree-only' || resolvedMode === 'protect-main' || resolvedMode === 'worktree-only') {
    const failOut = isPre
      ? { decision: 'deny', reason: `Blocked by AGY Studio Git Workflow: guardrail evaluation failed (${String(err?.message || 'error')}). Escape hatch: MAGA_ALLOW_MAIN_COMMIT=1.` }
      : {};
    process.stdout.write(`${JSON.stringify(failOut)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(isPre ? { decision: 'allow' } : {})}\n`);
  }
}

export function runGuardCli(opts = {}) {
  let raw = '';
  let resolvedMode = 'observe';
  const cliOpts = opts?.isLocalRepoHook && !opts.hookScriptPath && process.argv[1] ? { ...opts, hookScriptPath: process.argv[1] } : opts;
  try {
    raw = fs.readFileSync(0, 'utf8').trim();
    const payload = raw ? JSON.parse(raw) : {};
    resolvedMode = emitGuardCliResult(payload, evaluateHookPayloadDetailed(payload, cliOpts), opts);
  } catch (err) {
    writeGuardCliErrorFallback(raw, err, opts, resolvedMode);
  }
}

export async function runGuardCliAsync(opts = {}) {
  let raw = '';
  let resolvedMode = 'observe';
  const cliOpts = opts?.isLocalRepoHook && !opts.hookScriptPath && process.argv[1] ? { ...opts, hookScriptPath: process.argv[1] } : opts;
  try {
    raw = fs.readFileSync(0, 'utf8').trim();
    const payload = raw ? JSON.parse(raw) : {};
    const eventName = String(payload?.hookEventName || '');
    const toolName = String(payload?.toolCall?.name || '').toLowerCase();
    if (eventName !== 'SessionStart' && (eventName === 'PreToolUse' || (!eventName && payload?.toolCall)) && toolName === 'run_command') {
      const cmd = String(payload?.toolCall?.args?.CommandLine || payload?.toolCall?.args?.command || '');
      const loads = [];
      if (!cliOpts.skipT0Guards && !cliOpts.isLocalRepoHook) loads.push(loadLazyModAsync('t0-guards'));
      if (/\bgit\b/.test(cmd) && /\b(?:commit|push)\b/.test(cmd)) loads.push(loadLazyModAsync('secret-scanner'));
      if (loads.length > 0) await Promise.all(loads);
    }
    const evalOut = evaluateHookPayloadDetailed(payload, cliOpts);
    if (evalOut.result?.decision === 'force_ask') await loadLazyModAsync('t0-guards');
    resolvedMode = emitGuardCliResult(payload, evalOut, opts);
  } catch (err) {
    writeGuardCliErrorFallback(raw, err, opts, resolvedMode);
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  const realpathNative = fs.realpathSync.native || fs.realpathSync;
  const norm = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
  const canon = (p) => {
    try {
      return norm(realpathNative(p));
    } catch {
      return norm(path.resolve(p));
    }
  };
  try {
    return canon(fileURLToPath(import.meta.url)) === canon(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void runGuardCliAsync({});
}
