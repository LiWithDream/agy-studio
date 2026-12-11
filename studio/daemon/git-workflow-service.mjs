/**
 * Daemon-side Git Workflow Service (`maga-git-workflow`):
 * - Atomically manages `~/.gemini/antigravity/anti-claude/git-workflow-policy.json` keyed by normalized `realpath(git-common-dir)`
 * - Surfaces recent deny telemetry from `git-workflow-events.json` & detects stale deleted repo keys
 * - Idempotently syncs/removes the native `maga-git-workflow` plugin with pinned Node executable
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  GIT_WORKFLOW_EVENTS_FILE,
  GIT_WORKFLOW_POLICY_FILE,
  NATIVE_PROJECTS_DIR,
  readJsonOrFallback,
  writeAtomicUtf8,
} from '../../core/daemon/env.mjs';
import {
  buildPinnedHooksJsonForPlugin,
  extractPluginHookNodeBin,
  isPluginInstalled,
  syncManagedPlugin,
  verifyPluginHookNodeRuntime,
} from './plugin-sync.mjs';
import { resolveLocalProjectDir } from '../../core/daemon/projects.mjs';
import { resolveCanonicalRpcAction } from '../shared/rpc-contract.mjs';
import { getAuthorizedProjectDirs, isAuthorizedProjectDir } from '../../core/daemon/worktrees.mjs';
import {
  hasValidLocalGuardrail,
  readWorkflowPolicy,
  resolveEffectiveProjectPolicy,
} from '../../core/shared/git-workflow-core.mjs';
import {
  VALID_WORKFLOW_MODES,
  findMatchingProjectEntry,
  resolveProjectGates,
  resolveProjectMode,
  sanitizeExcludeList,
  sanitizeLocalOnlyPaths,
  sanitizeProjectGates,
} from '../../core/shared/repo-profile.mjs';
import { writeFileAtomicAsync } from '../../core/shared/fs-atomic.mjs';
import {
  findGitRootsNoSpawn,
  inspectGitMarkerNoSpawn,
  invalidateCommonGitDirCache,
  normalizePolicyKey,
  resolveCommonGitDirAsync,
  withFileLock,
  withFileLockAsync,
} from '../../core/shared/git-paths.mjs';

const PLUGIN_NAME = 'maga-git-workflow';
export const GIT_WORKFLOW_PLUGIN_FILES = Object.freeze([
  'plugin.json',
  'hooks.json',
  'rules/AGENTS.md',
  'skills/git-workflow/SKILL.md',
  'skills/project-governance/SKILL.md',
  'hooks/git-guard.mjs',
  'lib/shell-parser.mjs',
  'lib/worktree-core.mjs',
  'lib/repo-profile.mjs',
  'lib/core.gen.mjs',
  'hooks/lib/core.gen.mjs',
  'lib/secret-scanner.mjs',
  'lib/t0-guards.mjs',
  'bin/wt.mjs',
]);
const REQUIRED_PLUGIN_FILES = [
  'plugin.json',
  'hooks.json',
  'hooks/git-guard.mjs',
  'lib/shell-parser.mjs',
  'lib/worktree-core.mjs',
  'lib/repo-profile.mjs',
  'lib/core.gen.mjs',
  'hooks/lib/core.gen.mjs',
  'lib/secret-scanner.mjs',
  'lib/t0-guards.mjs',
  'bin/wt.mjs',
];
const EXECUTABLE_PLUGIN_FILES = new Set(['hooks/git-guard.mjs', 'bin/wt.mjs']);
const LOCK_STALE_MS = 5000;

export const GIT_WORKFLOW_ACTIONS = new Set([
  'getGitWorkflowPolicy',
  'setGitWorkflowPolicy',
  'syncGitWorkflowPlugin',
  'initProjectGit',
]);

function withPolicyLock(policyFile, fn, { maxWaitMs = 400 } = {}) {
  return withFileLock(policyFile, fn, {
    maxWaitMs,
    staleMs: LOCK_STALE_MS,
    busyError: 'policy_locked',
  });
}

function withPolicyLockAsync(policyFile, asyncFn, { maxWaitMs = 400 } = {}) {
  return withFileLockAsync(policyFile, asyncFn, {
    maxWaitMs,
    staleMs: LOCK_STALE_MS,
    busyError: 'policy_locked',
  });
}

function getPolicyFilePath(opts = {}) {
  if (opts.policyFile) return opts.policyFile;
  if (opts.stateDir) return path.join(opts.stateDir, 'git-workflow-policy.json');
  return GIT_WORKFLOW_POLICY_FILE;
}

function getEventsFilePath(opts = {}) {
  if (opts.eventsFile) return opts.eventsFile;
  if (opts.stateDir) return path.join(opts.stateDir, 'git-workflow-events.json');
  return GIT_WORKFLOW_EVENTS_FILE;
}

export function isGitWorkflowPluginInstalled(opts = {}) {
  return isPluginInstalled(PLUGIN_NAME, REQUIRED_PLUGIN_FILES, opts);
}

export function buildPinnedGitWorkflowHooksJson(rawText, nodeBin = process.execPath) {
  return buildPinnedHooksJsonForPlugin(PLUGIN_NAME, rawText, nodeBin);
}

export function extractGitWorkflowHookNodeBin(hooksObj) {
  return extractPluginHookNodeBin(PLUGIN_NAME, hooksObj);
}

export function verifyGitWorkflowHookNodeRuntime(opts = {}) {
  return verifyPluginHookNodeRuntime(PLUGIN_NAME, {}, opts);
}

export function syncGitWorkflowPlugin({ remove = false } = {}, opts = {}) {
  return syncManagedPlugin(
    {
      pluginName: PLUGIN_NAME,
      pluginFiles: GIT_WORKFLOW_PLUGIN_FILES,
      requiredFiles: REQUIRED_PLUGIN_FILES,
      executableFiles: EXECUTABLE_PLUGIN_FILES,
      remove,
    },
    opts
  );
}

export function loadGitWorkflowPolicy(opts = {}) {
  const policyFile = getPolicyFilePath(opts);
  const raw = readWorkflowPolicy({ policyFile });
  const normalizedProjects = {};
  for (const [k, v] of Object.entries(raw.projects || {})) {
    const norm = normalizeProjectPolicyEntry(k, v);
    if (norm) normalizedProjects[k] = norm;
  }
  return { ...raw, projects: normalizedProjects };
}

function normalizeProjectPolicyEntry(key, val) {
  if (!val || typeof val !== 'object') return null;
  const mode = resolveProjectMode(val, '');
  if (!mode) return null;
  const cleanLocalOnly = sanitizeLocalOnlyPaths(val.localOnlyPaths);
  const cleanSanitizeExclude = sanitizeExcludeList(val.sanitizeExclude);
  const gates = resolveProjectGates(val, mode);
  const overrideReason = normalizeOverrideReason(val.overrideReason, gates.review);
  return {
    mode,
    gates,
    displayRoot: typeof val.displayRoot === 'string' ? val.displayRoot : '',
    commonDir: typeof val.commonDir === 'string' ? val.commonDir : key,
    ...(Array.isArray(val.protectedBranches) ? { protectedBranches: val.protectedBranches.filter(Boolean) } : {}),
    ...(typeof val.blockPushTags === 'boolean' ? { blockPushTags: val.blockPushTags } : {}),
    ...(cleanLocalOnly && cleanLocalOnly.length > 0 ? { localOnlyPaths: cleanLocalOnly } : {}),
    ...(cleanSanitizeExclude.length > 0 ? { sanitizeExclude: cleanSanitizeExclude } : {}),
    ...(overrideReason ? { overrideReason } : {}),
    updatedAt: Number(val.updatedAt) > 0 ? Number(val.updatedAt) : Date.now(),
  };
}

function normalizeOverrideReason(value, review) {
  const reason = typeof value === 'string' ? value.trim() : '';
  // Opus Gate still reads the old prefix as an automatic review marker.
  return (review === 'semi' ? reason.replace(/^evolution:\s*/i, '') : reason).slice(0, 200);
}

function buildNormalizedPolicyDoc(current, next) {
  const cleanProjects = {};
  for (const [k, v] of Object.entries(next.projects || {})) {
    const normalized = normalizeProjectPolicyEntry(k, v);
    if (normalized) cleanProjects[k] = normalized;
  }
  return {
    schema: 1,
    defaultMode: VALID_WORKFLOW_MODES.includes(next.defaultMode) ? next.defaultMode : 'observe',
    blockForcePushProtected: next.blockForcePushProtected !== false,
    blockPushTags: next.blockPushTags === true,
    projects: cleanProjects,
  };
}

function clonePolicyForMutation(current) {
  return {
    schema: 1,
    defaultMode: current.defaultMode,
    blockForcePushProtected: current.blockForcePushProtected,
    blockPushTags: current.blockPushTags,
    projects: { ...(current.projects || {}) },
  };
}

export function saveGitWorkflowPolicyMutation(mutator, opts = {}) {
  const policyFile = getPolicyFilePath(opts);
  const maxWaitMs = opts.lockMaxWaitMs ?? opts.maxWaitMs ?? 400;
  return withPolicyLock(
    policyFile,
    () => {
      const current = loadGitWorkflowPolicy(opts);
      const cloned = clonePolicyForMutation(current);
      const next = mutator(cloned) || cloned;
      const finalDoc = buildNormalizedPolicyDoc(current, next);
      writeAtomicUtf8(policyFile, `${JSON.stringify(finalDoc, null, 2)}\n`);
      return finalDoc;
    },
    { maxWaitMs }
  );
}

export async function saveGitWorkflowPolicyMutationAsync(mutator, opts = {}) {
  const policyFile = getPolicyFilePath(opts);
  const maxWaitMs = opts.lockMaxWaitMs ?? opts.maxWaitMs ?? 400;
  return withPolicyLockAsync(
    policyFile,
    async () => {
      const current = loadGitWorkflowPolicy(opts);
      const cloned = clonePolicyForMutation(current);
      const next = (await mutator(cloned)) || cloned;
      const finalDoc = buildNormalizedPolicyDoc(current, next);
      await writeFileAtomicAsync(policyFile, `${JSON.stringify(finalDoc, null, 2)}\n`, {
        followSymlink: true,
        preserveMode: true,
      });
      return finalDoc;
    },
    { maxWaitMs }
  );
}

export function findStalePolicyProjects(policy) {
  const stale = [];
  const projects = policy?.projects && typeof policy.projects === 'object' ? policy.projects : {};
  for (const [key, entry] of Object.entries(projects)) {
    const commonExists = Boolean(entry?.commonDir && fs.existsSync(entry.commonDir));
    const keyExists = Boolean(key && fs.existsSync(key));
    const rootExists = Boolean(entry?.displayRoot && fs.existsSync(entry.displayRoot));
    if (!commonExists && !keyExists && !rootExists) {
      stale.push({
        commonDirKey: key,
        displayRoot: entry?.displayRoot || key,
        mode: entry?.mode || 'observe',
      });
    }
  }
  return stale;
}

export function readRecentGuardEvents(opts = {}) {
  const eventsFile = getEventsFilePath(opts);
  const raw = readJsonOrFallback(eventsFile, null);
  const all = Array.isArray(raw?.events) ? raw.events : [];
  const cutoff24h = Date.now() - 24 * 60 * 60 * 1000;
  let denyCount24h = 0;
  for (const ev of all) {
    if (Number(ev?.ts || 0) >= cutoff24h) denyCount24h += 1;
  }
  const recentEvents = all
    .slice(-10)
    .reverse()
    .map((ev) => ({
      ts: Number(ev.ts || 0),
      cid: String(ev.cid || ''),
      repo: String(ev.repo || ''),
      repoName: ev.repo ? path.basename(ev.repo) : '',
      mode: String(ev.mode || 'observe'),
      tool: String(ev.tool || ''),
      reason: String(ev.reason || ''),
    }));
  return { denyCount24h, totalStored: all.length, recentEvents };
}

export async function getProjectWorkflowPolicyBadgeAsync(dirPath, opts = {}) {
  const absDir = resolveLocalProjectDir(dirPath);
  if (!absDir) return null;
  const policy = loadGitWorkflowPolicy(opts);
  const fsInspect = inspectGitMarkerNoSpawn(absDir, { stopAtHome: true, homeDir: opts.homeDir });
  const gitCtx = fsInspect.state === 'corrupt' ? await resolveCommonGitDirAsync(absDir) : fsInspect.roots;
  const mainRoot = gitCtx?.mainRoot || absDir;
  const localGuardrailActive = hasValidLocalGuardrail(mainRoot);

  if (gitCtx) {
    const eff = resolveEffectiveProjectPolicy(gitCtx, policy);
    return {
      gitState: 'ready',
      mode: localGuardrailActive ? 'worktree-only' : eff.mode,
      source: localGuardrailActive ? 'local-guardrail' : eff.source,
      localGuardrailActive,
      commonDirKey: gitCtx.commonDirKey,
      mainRoot,
      gates: resolveProjectGates(eff.entry, eff.mode),
    };
  }

  const dirKey = normalizePolicyKey(absDir);
  const { entry, source } = findMatchingProjectEntry(policy.projects, { mainRoot });
  if (localGuardrailActive) {
    return {
      gitState: 'ready',
      mode: 'worktree-only',
      source: 'local-guardrail',
      localGuardrailActive,
      commonDirKey: entry?.commonDir ? normalizePolicyKey(entry.commonDir) : dirKey,
      mainRoot,
      gates: resolveProjectGates(entry),
    };
  }

  const gitState = fsInspect.state === 'corrupt' || entry ? 'unknown' : 'none';
  return {
    gitState,
    mode: entry?.mode || 'observe',
    source: gitState === 'unknown' && source === 'default' ? 'unknown' : source,
    localGuardrailActive,
    dirKey,
    mainRoot,
    gates: resolveProjectGates(entry),
  };
}

export async function getGitWorkflowStatus(payload = {}, opts = {}) {
  const policy = loadGitWorkflowPolicy(opts);
  const pluginInstalled = isGitWorkflowPluginInstalled(opts);
  const hookNode = verifyGitWorkflowHookNodeRuntime(opts);
  const eventsMeta = readRecentGuardEvents(opts);
  const staleProjects = findStalePolicyProjects(policy);

  const authorizedDirs = Array.isArray(opts.authorizedDirs)
    ? opts.authorizedDirs
    : getAuthorizedProjectDirs({ nativeProjectsDir: opts.nativeProjectsDir || NATIVE_PROJECTS_DIR });

  const seenKeys = new Set();
  const projectsSummary = [];
  for (const dir of authorizedDirs) {
    const gitCtx = await resolveCommonGitDirAsync(dir);
    if (!gitCtx || seenKeys.has(gitCtx.commonDirKey)) continue;
    seenKeys.add(gitCtx.commonDirKey);
    const localGuardrailActive = hasValidLocalGuardrail(gitCtx.mainRoot);
    const eff = resolveEffectiveProjectPolicy(gitCtx, policy);
    const overrideEntry = policy.projects?.[gitCtx.commonDirKey] || null;
    const gates = resolveProjectGates(eff.entry, eff.mode);
    projectsSummary.push({
      id: gitCtx.commonDirKey,
      name: path.basename(gitCtx.mainRoot) || gitCtx.mainRoot,
      dirPath: gitCtx.mainRoot,
      commonDir: gitCtx.commonDir,
      mode: localGuardrailActive ? 'worktree-only' : eff.mode,
      source: localGuardrailActive ? 'local-guardrail' : eff.source,
      overrideMode: overrideEntry?.mode || '',
      gates,
      remoteKill: gates.remoteKill,
      localGuardrailActive,
      protectedBranches: Array.from(eff.protectedBranches),
    });
  }

  for (const [key, entry] of Object.entries(policy.projects || {})) {
    if (seenKeys.has(key)) continue;
    if (!entry?.commonDir && !entry?.displayRoot) continue;
    const isStale = staleProjects.some((s) => s.commonDirKey === key);
    if (isStale) continue;
    projectsSummary.push({
      id: key,
      name: path.basename(entry.displayRoot || key) || key,
      dirPath: entry.displayRoot || key,
      commonDir: entry.commonDir || key,
      mode: entry.mode,
      source: 'project',
      overrideMode: entry.mode,
      gates: entry.gates,
      remoteKill: entry.gates.remoteKill,
      localGuardrailActive: false,
      protectedBranches: Array.isArray(entry.protectedBranches) ? entry.protectedBranches : ['main', 'master'],
    });
  }

  return {
    ok: true,
    pluginInstalled,
    hookNode,
    guardActive: Boolean(pluginInstalled && hookNode?.ok && hookNode?.pinned !== false),
    policy,
    projectsSummary,
    staleProjects,
    recentEvents: eventsMeta.recentEvents,
    denyCount24h: eventsMeta.denyCount24h,
  };
}

export async function setGitWorkflowPolicy(payload = {}, opts = {}) {
  const updatesGlobal =
    typeof payload.defaultMode === 'string' ||
    typeof payload.blockForcePushProtected === 'boolean' ||
    typeof payload.blockPushTags === 'boolean' ||
    payload.pruneStale === true;

  let projectChange = null;
  if (typeof payload.dirPath === 'string' && payload.dirPath.trim()) {
    const absProj = resolveLocalProjectDir(payload.dirPath);
    if (!absProj) return { ok: false, error: 'invalid_project_dir' };
    if (
      !opts.allowUnregistered &&
      !isAuthorizedProjectDir(absProj, {
        authorizedDirs: opts.authorizedDirs || null,
        nativeProjectsDir: opts.nativeProjectsDir || NATIVE_PROJECTS_DIR,
      })
    ) {
      return { ok: false, error: 'unregistered_project_dir' };
    }
    const gitCtx = await resolveCommonGitDirAsync(absProj);
    if (!gitCtx) return { ok: false, error: 'not_git_repo' };
    const nextMode = String(payload.mode || '').trim();
    if (nextMode && nextMode !== 'default' && !VALID_WORKFLOW_MODES.includes(nextMode)) {
      return { ok: false, error: 'invalid_workflow_mode' };
    }
    const gatesPatch = sanitizeProjectGates(payload.gatesPatch);
    if (payload.gatesPatch !== undefined && !gatesPatch) {
      return { ok: false, error: 'invalid_project_gates' };
    }
    projectChange = { gitCtx, nextMode, gatesPatch };
  } else if (typeof payload.commonDirKey === 'string' && payload.commonDirKey.trim() && (payload.mode === 'default' || !payload.mode)) {
    projectChange = { deleteKey: payload.commonDirKey.trim() };
  } else if (!updatesGlobal) {
    return { ok: false, error: 'missing_policy_update' };
  }

  const lockRes = await saveGitWorkflowPolicyMutationAsync(
    (draft) => {
      if (typeof payload.defaultMode === 'string' && VALID_WORKFLOW_MODES.includes(payload.defaultMode)) {
        draft.defaultMode = payload.defaultMode;
      }
      if (typeof payload.blockForcePushProtected === 'boolean') {
        draft.blockForcePushProtected = payload.blockForcePushProtected;
      }
      if (typeof payload.blockPushTags === 'boolean') {
        draft.blockPushTags = payload.blockPushTags;
      }
      if (payload.pruneStale === true) {
        for (const stale of findStalePolicyProjects(draft)) {
          delete draft.projects[stale.commonDirKey];
        }
      }
      if (projectChange?.deleteKey) {
        delete draft.projects[projectChange.deleteKey];
      } else if (projectChange?.gitCtx) {
        const { gitCtx, nextMode, gatesPatch } = projectChange;
        const hasProjectFieldUpdates =
          gatesPatch ||
          payload.gates !== undefined ||
          Array.isArray(payload.localOnlyPaths) ||
          Array.isArray(payload.sanitizeExclude) ||
          typeof payload.overrideReason === 'string';
        if (nextMode === 'default' || (!nextMode && !hasProjectFieldUpdates)) {
          delete draft.projects[gitCtx.commonDirKey];
          const normRoot = normalizePolicyKey(gitCtx.mainRoot);
          if (normRoot && normRoot !== gitCtx.commonDirKey) {
            delete draft.projects[normRoot];
          }
        } else {
          const { entry: matched, source } = findMatchingProjectEntry(draft.projects, gitCtx);
          const prevEntry = source === 'project' ? matched : null;
          const mode = nextMode || matched?.mode || draft.defaultMode;
          const gates = payload.gates === undefined ? matched?.gates : sanitizeProjectGates(payload.gates);
          const nextGates = { ...gates, ...gatesPatch };
          const overrideReason = typeof payload.overrideReason === 'string' ? payload.overrideReason : prevEntry?.overrideReason;
          draft.projects[gitCtx.commonDirKey] = {
            ...prevEntry,
            mode,
            gates: nextGates,
            displayRoot: gitCtx.mainRoot,
            commonDir: gitCtx.commonDir,
            localOnlyPaths: Array.isArray(payload.localOnlyPaths) ? payload.localOnlyPaths : prevEntry?.localOnlyPaths,
            sanitizeExclude: Array.isArray(payload.sanitizeExclude) ? payload.sanitizeExclude : prevEntry?.sanitizeExclude,
            overrideReason: normalizeOverrideReason(overrideReason, nextGates.review),
            updatedAt: Date.now(),
          };
        }
      }
      return draft;
    },
    opts
  );

  if (!lockRes?.ok) {
    return {
      ok: false,
      error: lockRes?.error || 'policy_locked',
      retryable: lockRes?.retryable !== false,
    };
  }

  return getGitWorkflowStatus(payload, opts);
}

function authorizeProjectGovernanceDir(dirPath, opts = {}) {
  const absProj = resolveLocalProjectDir(dirPath);
  if (!absProj) return { ok: false, error: 'invalid_project_dir', absProj: '' };
  if (
    !opts.allowUnregistered &&
    !isAuthorizedProjectDir(absProj, {
      authorizedDirs: opts.authorizedDirs || null,
      nativeProjectsDir: opts.nativeProjectsDir || NATIVE_PROJECTS_DIR,
    })
  ) {
    return { ok: false, error: 'unregistered_project_dir', absProj: '' };
  }
  return { ok: true, absProj };
}

export async function initProjectGit(payload = {}, opts = {}) {
  const auth = authorizeProjectGovernanceDir(payload.dirPath, opts);
  if (!auth.ok) return { ok: false, error: auth.error };

  const rawMode = typeof payload.mode === 'string' ? payload.mode.trim() : '';
  const requestedMode = rawMode || 'observe';
  if (!VALID_WORKFLOW_MODES.includes(requestedMode)) {
    return { ok: false, error: 'invalid_workflow_mode' };
  }

  const execGit =
    typeof opts.execGitSync === 'function'
      ? (args) => opts.execGitSync(auth.absProj, args)
      : (args) =>
          execFileSync('git', args, {
            cwd: auth.absProj,
            encoding: 'utf8',
            windowsHide: true,
            timeout: 5000,
            stdio: ['ignore', 'pipe', 'pipe'],
          });

  const fsInspect = inspectGitMarkerNoSpawn(auth.absProj, { stopAtHome: true, homeDir: opts.homeDir });
  if (fsInspect.state !== 'none') {
    return { ok: false, error: 'already_git' };
  }

  try {
    execGit(['init', '-b', 'main']);
  } catch {
    try {
      execGit(['init']);
      execGit(['symbolic-ref', 'HEAD', 'refs/heads/main']);
    } catch (err) {
      return { ok: false, error: String(err?.message || 'git_init_failed') };
    }
  }
  invalidateCommonGitDirCache(auth.absProj);

  const gitCtx = findGitRootsNoSpawn(auth.absProj, { stopAtHome: true, homeDir: opts.homeDir }) || (await resolveCommonGitDirAsync(auth.absProj));
  if (!gitCtx) {
    return { ok: false, error: 'git_init_failed' };
  }

  let hasCommit = false;
  try {
    execGit(['rev-parse', '--verify', 'HEAD']);
    hasCommit = true;
  } catch {
    hasCommit = false;
  }

  let appliedMode = requestedMode;
  let downgradedFromWorktree = false;
  let downgradeReason = '';

  if (!hasCommit && requestedMode === 'worktree-only') {
    // Only create an empty root commit — NEVER stage untracked files or secrets
    try {
      execGit(['commit', '--allow-empty', '-m', 'chore: initialize repository']);
      hasCommit = true;
    } catch {
      appliedMode = 'protect-main';
      downgradedFromWorktree = true;
      downgradeReason = 'missing_git_identity_for_initial_commit';
    }
  }

  const setRes = await setGitWorkflowPolicy(
    {
      dirPath: auth.absProj,
      mode: appliedMode,
      gates: payload.gates,
      localOnlyPaths: payload.localOnlyPaths,
      overrideReason: typeof payload.overrideReason === 'string' && payload.overrideReason.trim()
        ? payload.overrideReason.trim()
        : 'initProjectGit',
    },
    { ...opts, allowUnregistered: true }
  );
  if (!setRes?.ok) {
    return setRes || { ok: false, error: 'policy_apply_failed' };
  }

  const workflowPolicy = await getProjectWorkflowPolicyBadgeAsync(auth.absProj, opts);
  return {
    ok: true,
    initialized: true,
    appliedMode,
    downgradedFromWorktree,
    downgradeReason,
    workflowPolicy,
  };
}

export async function handleGitWorkflowRpc(action, payload = {}, opts = {}) {
  switch (resolveCanonicalRpcAction(action)) {
    case 'git.policy.get':
      return getGitWorkflowStatus(payload, opts);
    case 'git.policy.set':
      return setGitWorkflowPolicy(payload, opts);
    case 'git.plugin.sync':
      return syncGitWorkflowPlugin(payload, opts);
    case 'git.repo.init':
      return initProjectGit(payload, opts);
    default:
      return { ok: false, error: 'unknown_git_workflow_action' };
  }
}
