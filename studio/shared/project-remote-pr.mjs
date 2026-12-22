/**
 * Pure isomorphic Project Hub remote sync / PR prompt builders, model selector,
 * status normalizer, and conditional auto-archiver state machine (L0: zero DOM/node:*).
 */

import { parseNewChatModelPref, sanitizeNewChatModelPref } from './prefs-schema.mjs';

export const MAINT_CLEAN_MARKER = '[AGY-MAINT:CLEAN]';
export const EVENT_PROJECT_REMOTE_UPDATED = 'agy:project-remote-updated';

const AUTO_ARCHIVE_PREF_KEY = 'agy.maintAutoArchiveEnabled.v1';
const AUTO_ARCHIVE_STORE_KEY = 'agy.maintAutoArchive.v1';
const MAX_WATCHES = 24;
const WATCH_TTL_MS = 24 * 3600e3;
const MISSING_CHAT_TTL_MS = 10 * 60e3;
const EXCLUDED_MODEL_RE = /opus|carbon/i;
const FLAGSHIP_MODEL_RE = /neon|carbon|opus|ultra|\bpro\b|gpt-5/i;
const HIGH_EFFORT_RE = /^(?:xhigh|extra\s*high|max)$/i;
const EFFORT_NORM_MAP = {
  off: 'Off', minimal: 'Minimal', low: 'Low', med: 'Medium', medium: 'Medium',
  high: 'High', xhigh: 'XHigh', extra: 'XHigh', 'extra-high': 'XHigh', 'extra high': 'XHigh', max: 'Max',
};

function getDefaultStorage() {
  try { return typeof window !== 'undefined' ? window.localStorage : null; } catch { return null; }
}

function detectPlatformHint() {
  if (typeof process !== 'undefined' && process.platform) return process.platform;
  const ua = typeof navigator !== 'undefined' ? `${navigator.platform || ''} ${navigator.userAgent || ''}` : '';
  return /win/i.test(ua) ? 'win32' : (/mac/i.test(ua) ? 'darwin' : 'linux');
}

function isOrchOption(opt, modelApi) {
  if (!opt) return false;
  if (typeof modelApi?.isOrchestratorModelOpt === 'function') return Boolean(modelApi.isOrchestratorModelOpt(opt));
  const id = String(opt.modelId || '');
  return id === 'gemini-pro-coordinator' || id === 'gemini-pro-orchestrator' ||
    id.startsWith('gemini-pro-orchestrator-') || /orchestrator|编排器/i.test(String(opt.label || ''));
}

function parseEffort(opt, modelApi) {
  const fromApi = typeof modelApi?.parseModelLabelEffort === 'function' ? modelApi.parseModelLabelEffort(opt?.label)?.effort : '';
  if (fromApi) return String(fromApi);
  const m = `${opt?.label || ''} ${opt?.modelId || ''}`.match(/(?:\(|[-_\s])(xhigh|extra\s*high|max|high|medium|low)(?:\)|\b)/i);
  if (!m) return '';
  const raw = m[1].toLowerCase().replace(/\s+/g, '');
  return raw === 'xhigh' || raw === 'extrahigh' ? 'XHigh' : raw[0].toUpperCase() + raw.slice(1);
}

function isUsableModelOpt(o) {
  return Boolean(o && !o.disabled && !o.isDisabled && o.isAvailable !== false && String(o.label || '').trim());
}

function normLabelMatch(raw) {
  return String(raw || '').trim().replace(/\s+/g, ' ')
    .replace(/编排器\s*\(([^)]+)\)/g, 'Orchestrator ($1)')
    .replace(/\(\s*(?:extra\s+high|extra|xhigh)\s*\)/gi, '(XHigh)').toLowerCase();
}

function extractTokensAndEffort(raw, modelApi) {
  const text = String(raw || '').trim();
  if (!text) return { tokens: [], effort: null };
  const parsed = typeof modelApi?.parseModelLabelEffort === 'function' ? modelApi.parseModelLabelEffort(text) : null;
  let base = String(parsed?.baseName || text).trim();
  let effKey = String(parsed?.effort || '').trim().toLowerCase().replace(/\s+/g, ' ');
  let effort = EFFORT_NORM_MAP[effKey] || null;
  if (!effort) {
    const m = base.match(/^(.*?)[\s_-]+(extra[\s_-]+high|xhigh|extra|medium|med|minimal|high|low|max|off)$/i);
    if (m && m[1].trim()) {
      base = m[1].trim();
      effort = EFFORT_NORM_MAP[m[2].toLowerCase().replace(/[_]+/g, '-')] || null;
    }
  }
  return { tokens: base.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean), effort };
}

function findPrefMatch(list, target, modelApi) {
  const needle = String(target || '').trim();
  if (!needle || !list.length) return null;
  const low = needle.toLowerCase();
  const byId = list.find((o) => String(o.modelId || '').toLowerCase() === low);
  if (byId) return byId;
  const byLbl = list.find((o) => String(o.label || '').trim().toLowerCase() === low);
  if (byLbl) return byLbl;
  const norm = normLabelMatch(needle);
  const byNorm = list.find((o) => normLabelMatch(o.label) === norm);
  if (byNorm) return byNorm;
  const want = extractTokensAndEffort(needle, modelApi);
  if (!want.tokens.length) return null;
  const sameTokens = (a, b) => a.length === b.length && a.every((t, i) => t === b[i]);
  for (const o of list) {
    const lp = extractTokensAndEffort(o.label, modelApi);
    if (sameTokens(lp.tokens, want.tokens) && lp.effort === want.effort) return o;
    if (o.modelId) {
      const ip = extractTokensAndEffort(o.modelId, modelApi);
      if (sameTokens(ip.tokens, want.tokens) && ip.effort === want.effort) return o;
    }
  }
  return null;
}

export function pickMaintenanceModelTarget(api, modelApi, studioPrefs) {
  const usableAll = [
    ...(Array.isArray(api?.modelOptions) ? api.modelOptions : []),
    ...(Array.isArray(api?.customModels) ? api.customModels : []),
  ].filter(isUsableModelOpt);
  if (!usableAll.length) return null;

  const prefsObj = typeof studioPrefs?.get === 'function' ? studioPrefs.get() : studioPrefs;
  const rawPref = prefsObj && typeof prefsObj === 'object' && 'newChatStandaloneModel' in prefsObj
    ? sanitizeNewChatModelPref(prefsObj.newChatStandaloneModel, '')
    : '';
  const parsedPref = rawPref ? parseNewChatModelPref(rawPref) : { enabled: false, orchestrator: false, target: '' };

  if (parsedPref.enabled) {
    if (parsedPref.orchestrator) {
      const orchOpts = usableAll.filter((o) => isOrchOption(o, modelApi));
      if (orchOpts.length) {
        const planners = (Array.isArray(api?.orchestratorPlanners) ? api.orchestratorPlanners : []).filter(isUsableModelOpt);
        if (planners.length && typeof api?.orchestratorPick?.select === 'function') {
          const rootOpt = isUsableModelOpt(api?.selectedModel) && isOrchOption(api.selectedModel, modelApi)
            ? api.selectedModel : orchOpts[0];
          const plannerOpt = parsedPref.target.toLowerCase() === 'default'
            ? (isUsableModelOpt(api?.orchestratorDefaultPlanner) ? api.orchestratorDefaultPlanner : planners[0])
            : findPrefMatch(planners, parsedPref.target, modelApi);
          if (plannerOpt) return { opt: rootOpt, plannerOpt, orchestrator: true };
        } else {
          const target = parsedPref.target;
          let directOrch = target.toLowerCase() === 'default' ? orchOpts[0] : findPrefMatch(orchOpts, target, modelApi);
          if (!directOrch && target.toLowerCase() !== 'default') {
            const targetToks = new Set(target.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
            const generic = new Set(['orchestrator', 'coordinator', 'default', 'low', 'medium', 'high', 'xhigh', 'extra', 'max']);
            let bestScore = 0;
            for (const opt of orchOpts) {
              const tags = [];
              const paren = String(opt.label || '').match(/\(([^)]+)\)/);
              if (paren?.[1]) tags.push(paren[1]);
              const suf = String(opt.modelId || '').match(/^gemini-pro-orchestrator-(.+)$/i);
              if (suf?.[1]) tags.push(suf[1]);
              for (const tag of tags) {
                const toks = tag.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t && !generic.has(t));
                if (toks.length > bestScore && toks.every((t) => targetToks.has(t))) {
                  directOrch = opt;
                  bestScore = toks.length;
                }
              }
            }
          }
          if (directOrch) return { opt: directOrch, plannerOpt: null, orchestrator: true };
        }
      }
    } else {
      const matched = findPrefMatch(usableAll.filter((o) => !isOrchOption(o, modelApi)), parsedPref.target, modelApi);
      if (matched) return { opt: matched, plannerOpt: null, orchestrator: false };
    }
  }

  const hay = (o) => `${o.modelId || ''} ${o.label || ''}`;
  const usable = usableAll.filter((o) =>
    !isOrchOption(o, modelApi) && !EXCLUDED_MODEL_RE.test(hay(o)) && !HIGH_EFFORT_RE.test(parseEffort(o, modelApi))
  );
  if (!usable.length) return null;
  const byFam = (famRe, eff) => usable.find((o) => famRe.test(hay(o)) && parseEffort(o, modelApi) === eff) || null;
  const flash = usable.find((o) => /flash/i.test(hay(o))) || null;
  const nonFlagship = usable.find((o) => !FLAGSHIP_MODEL_RE.test(hay(o))) || usable[0] || null;
  const opt =
    byFam(/helium/i, 'High') || byFam(/helium/i, 'Medium') || byFam(/helium/i, 'Low') ||
    byFam(/hydrogen/i, 'High') || byFam(/hydrogen/i, 'Medium') || byFam(/hydrogen/i, 'Low') ||
    flash || byFam(/neon/i, 'Low') || byFam(/neon/i, 'Medium') || byFam(/neon/i, 'High') || nonFlagship;
  return opt ? { opt, plannerOpt: null, orchestrator: false } : null;
}

export function pickMaintenanceModelOption(api, modelApi, studioPrefs) {
  return pickMaintenanceModelTarget(api, modelApi, studioPrefs)?.opt || null;
}

export function formatCommitPreview(item) {
  if (!item) return '';
  if (typeof item === 'string') return item.trim();
  const sha = String(item.shortHash || item.sha || item.hash || '').slice(0, 8);
  const msg = String(item.subject || item.title || item.message || '').trim().split(/\r?\n/)[0];
  const author = typeof item.author === 'string' ? item.author : (item.author?.login || item.author?.name || '');
  return [sha, msg].filter(Boolean).join(' ') + (author ? ` (${author})` : '');
}

export function buildRemoteSyncPrompt({ project, status, platformHint } = {}) {
  const dirPath = project?.dirPath || status?.dirPath || '';
  const name = project?.name || dirPath.split(/[\\/]/).filter(Boolean).pop() || 'project';
  const branch = status?.branch || status?.currentBranch || 'HEAD';
  const behind = Number(status?.behind ?? 0) || 0;
  const ahead = Number(status?.ahead ?? 0) || 0;
  const platform = platformHint || detectPlatformHint();
  const commits = (status?.incomingCommits || status?.commits || []).slice(0, 6).map(formatCommitPreview).filter(Boolean);
  return [
    `Maintenance task: Sync remote changes for project "${name}".`,
    `- Repo path: ${dirPath || '(current workspace)'} | Platform: ${platform}`,
    `- Branch: ${branch}${status?.upstream ? ` (${status.upstream})` : ''} | behind: ${behind}, ahead: ${ahead}${status?.dirty || status?.isDirty || Number(status?.dirtyCount) > 0 ? ', dirty' : ''}`,
    ...(commits.length ? ['- Incoming commits:', ...commits.map((c) => `  - ${c}`)] : []),
    '',
    'Instructions:',
    '1. Read `AGENTS.md` (and relevant `.agents/rules/*.md`) first to follow repository workflow and safety rules.',
    '2. Run `git fetch --prune` and check `git status -sb`. Perform a clean linear pull/rebase (`git pull --rebase` or `--ff-only` per repo workflow) only when safe; if dirty, diverged, or conflicted, stop without destructive resets and report clearly.',
    `3. Inspect incoming commits for OS parity items (especially \`TODO(parity:${platform})\` or platform-specific changes).`,
    '4. Run the repo\'s documented affected build/tests; if this is a clean primary checkout on `dev` with a documented local deploy step in `AGENTS.md`, run and verify it.',
    `5. Output contract: Emit \`✅ ${MAINT_CLEAN_MARKER}\` on line 1 ONLY if everything succeeded with zero unresolved issues, parity blockers, or pending user decisions. Otherwise emit \`⚠️\` or \`❌\` on line 1 WITHOUT \`${MAINT_CLEAN_MARKER}\`.`,
  ].join('\n');
}

export function buildHandlePrPrompt({ project, pr, status } = {}) {
  const dirPath = project?.dirPath || status?.dirPath || '';
  const name = project?.name || dirPath.split(/[\\/]/).filter(Boolean).pop() || 'project';
  const num = pr?.number ?? '?';
  const author = typeof pr?.author === 'string' ? pr.author : (pr?.author?.login || pr?.author?.name || 'unknown');
  const head = pr?.headRefName || pr?.head || '';
  const base = pr?.baseRefName || pr?.base || '';
  return [
    `Maintenance task: Review and handle Pull Request #${num} for project "${name}".`,
    `- Repo path: ${dirPath || '(current workspace)'}`,
    `- PR: #${num} ${pr?.title || ''}${pr?.isDraft ? ' [Draft]' : ''}`,
    `- Author: ${author}${head || base ? ` | Branches: ${head || '?'} -> ${base || '?'}` : ''}`,
    ...(pr?.url ? [`- URL: ${pr.url}`] : []),
    '',
    'Instructions:',
    '1. Read `AGENTS.md` and the repo\'s git-workflow / worktree rules first.',
    `2. Fetch \`origin pull/${num}/head\` into an isolated sibling worktree (NEVER pollute protected branches such as \`main\` or \`dev\`).`,
    '3. Inspect the PR diff for correctness, architecture invariants, risks, and cross-platform (`darwin`/`win32`) impact.',
    '4. Run the repo\'s documented build and targeted/affected tests in the PR worktree.',
    `5. Output contract: When human review, approval, or merge decision is needed (or any risk/failure remains), emit \`⚠️\` (or \`❌\`) on line 1 with a concise verdict WITHOUT \`${MAINT_CLEAN_MARKER}\`. ONLY emit \`✅ ${MAINT_CLEAN_MARKER}\` on line 1 if completely finished with zero pending user decisions.`,
  ].join('\n');
}

export function normalizeRemoteStatusData(res) {
  if (!res?.ok) return null;
  const prs = Array.isArray(res.prs) ? res.prs : (Array.isArray(res.openPrs) ? res.openPrs : []);
  const remoteUrl = res.remoteUrl || res.repoUrl || '';
  const isGithub = Boolean(res.isGithub || res.githubRepo || res.provider === 'github' || /github\.com/i.test(remoteUrl));
  const isGitRepo = res.hasGit !== undefined ? Boolean(res.hasGit) : (res.isGitRepo !== false);
  const prsAvailable = res.prsAvailable !== undefined ? Boolean(res.prsAvailable) : (res.ghAvailable !== false);
  return {
    ...res, prs, remoteUrl, isGithub, isGitRepo, prsAvailable,
    branch: res.branch || res.currentBranch || '',
    ahead: Number(res.ahead ?? res.aheadCount ?? 0) || 0,
    behind: Number(res.behind ?? res.behindCount ?? 0) || 0,
    dirty: Boolean(res.dirty ?? res.isDirty ?? (Number(res.dirtyCount) > 0)),
    stale: Boolean(res.staleRemote ?? res.stale),
    hasRemote: Boolean(res.hasRemote ?? (remoteUrl || res.remoteLabel || res.upstream)),
    remoteLabel: res.remoteLabel || res.githubRepo || res.repoSlug || (isGithub ? 'GitHub' : ''),
    pullsUrl: res.pullsUrl || (remoteUrl && isGithub ? remoteUrl.replace(/\/+$/, '') + '/pulls' : ''),
    incomingCommits: Array.isArray(res.incomingCommits) ? res.incomingCommits : (Array.isArray(res.commits) ? res.commits : []),
    openPrCount: Number(res.openPrCount ?? res.prCount ?? prs.length) || 0,
  };
}

export function buildRemoteCardModel(raw, L = (zh) => zh) {
  const data = normalizeRemoteStatusData(raw);
  if (!data || data.isGitRepo === false) return { data, ready: false };
  const { branch, ahead, behind, dirty, stale } = data;
  const pillState = behind > 0 && ahead > 0 ? 'diverged' : behind > 0 ? 'behind' : dirty ? 'dirty' : stale ? 'stale' : 'clean';
  const pillText = behind > 0 && ahead > 0 ? `↓${behind} ↑${ahead}`
    : behind > 0 ? L(`落后 ${behind}`, `Behind ${behind}`) : ahead > 0 ? L(`领先 ${ahead}`, `Ahead ${ahead}`)
    : dirty ? L('有未提交改动', 'Dirty') : stale ? L('未同步远端', 'Stale') : L('已同步', 'Synced');
  const syncLabel = behind > 0 ? L(`同步远端 (↓${behind})`, `Sync remote (↓${behind})`) : L('检查并同步', 'Check & sync');
  return {
    data, ready: true, branch: branch || L('无分支', 'Detached'), pillState, pillText,
    showDirtyPill: Boolean(dirty && pillState !== 'dirty'),
    commits: behind > 0 ? data.incomingCommits.slice(0, 3) : [],
    syncLabel, syncSecondary: behind <= 0,
  };
}

export async function runMaintenanceLaunch({
  project, kind = 'sync', status = null, pr = null, autoArchive = true,
  isReadOnly = false, modelApi, studioPrefs, handoffLaunch,
  buildLock, setLock, trackAutoArchive, showNotice, L = (zh) => zh,
} = {}) {
  if (!project?.dirPath || isReadOnly) {
    showNotice?.(L('此项目为只读。', 'This project is read-only.'));
    return { ok: false, error: 'read_only' };
  }
  const draftApi = modelApi?.buildReduxModelSelectorApi?.() || modelApi?.discoverModelSelectorApi?.() || null;
  const prevOpt = draftApi?.selectedModel || null;
  const prevIsOrch = Boolean(prevOpt && modelApi?.isOrchestratorModelOpt?.(prevOpt));
  const prevPlannerVal = prevIsOrch ? draftApi?.orchestratorPick?.model : null;
  const prevPlanner = prevIsOrch
    ? (draftApi?.orchestratorPlanners || []).find((p) => prevPlannerVal != null && String(p.value) === String(prevPlannerVal)) ||
      draftApi?.orchestratorDefaultPlanner || null
    : null;
  const api = modelApi?.discoverModelSelectorApi?.() || draftApi;
  const maintTarget = pickMaintenanceModelTarget(api, modelApi, studioPrefs);
  const maintOpt = maintTarget?.opt || null;
  const maintPlanner = maintTarget?.plannerOpt || null;
  const maintIsOrch = Boolean(maintTarget?.orchestrator);
  const prompt = kind === 'pr' ? buildHandlePrPrompt({ project, pr, status }) : buildRemoteSyncPrompt({ project, status });
  const matchToken = kind === 'pr'
    ? `Pull Request #${pr?.number ?? ''}`
    : `Sync remote changes for project "${project.name || ''}"`;

  let res = null;
  try {
    res = await handoffLaunch.launchMilestoneHandoffChat({
      projectId: project.id || '',
      repoRoot: project.dirPath,
      prompt,
      matchToken,
      skipRunningCheck: true,
      beforeSubmit: async () => {
        if (!maintOpt) return;
        const submitApi = modelApi?.discoverModelSelectorApi?.() || modelApi?.buildReduxModelSelectorApi?.() || api;
        modelApi?.applyModelSelectionOption?.(submitApi, maintOpt, maintPlanner);
      },
    });
  } finally {
    if (maintOpt && prevOpt) {
      const restoreApi = modelApi?.buildReduxModelSelectorApi?.();
      if (restoreApi) {
        try { modelApi?.applyModelSelectionOption?.(restoreApi, prevOpt, prevPlanner); } catch {}
      }
    }
  }
  if (res?.ok && res.newConversationId) {
    const newCid = res.newConversationId;
    if (maintOpt) {
      const liveApi = modelApi?.discoverModelSelectorApi?.() || modelApi?.buildReduxModelSelectorApi?.() || api;
      try { modelApi?.applyModelSelectionOption?.(liveApi, maintOpt, maintPlanner, newCid); } catch {}
      const lock = buildLock?.({ opt: maintOpt, isOrchestrator: maintIsOrch, plannerOpt: maintPlanner, origin: 'conversation' }, 'manual');
      if (lock && setLock) Promise.resolve(setLock({ cascadeId: newCid, overwrite: true, lock })).catch(() => {});
    }
    if (autoArchive) trackAutoArchive?.({ cid: newCid, dirPath: project.dirPath, projectId: project.id || '', kind });
  } else if (res && !res.ok) {
    showNotice?.(L('未能发起维护对话，请重试', 'Could not start maintenance chat'));
  }
  return res;
}

export const REMOTE_BADGE_CACHE_TTL_MS = 90e3;
export const REMOTE_CARD_CACHE_TTL_MS = 60e3;
export const MAX_PORTFOLIO_BADGE_DIRS = 8;

export function formatCommitParts(c) {
  const sha = typeof c === 'string' ? '' : String(c.shortHash || c.sha || c.hash || '').slice(0, 7);
  const subject = typeof c === 'string' ? c : String(c.subject || c.title || c.message || '').split(/\r?\n/)[0];
  return { sha, subject, preview: formatCommitPreview(c) };
}

export function formatPrItemView(pr, L = (zh) => zh) {
  const author = typeof pr.author === 'string' ? pr.author : (pr.author?.login || '');
  const meta = [author && `@${author}`, pr.isDraft && L('草稿', 'Draft'), pr.headRefName].filter(Boolean).join(' · ');
  return { title: `#${pr.number} ${pr.title || ''}`, meta, url: pr.url || '' };
}

export function buildPrSectionModel(data, L = (zh) => zh) {
  if (!data.hasRemote) return { empty: L('未配置远端仓库', 'No remote configured') };
  if (!data.isGithub || !data.prsAvailable) {
    return {
      empty: data.isGithub
        ? L('未检测到 gh CLI 或无权读取 PR', 'gh CLI unavailable for PRs')
        : L('非 GitHub 仓库，跳过 PR 检查', 'Non-GitHub remote'),
    };
  }
  const items = data.prs.slice(0, 5).map((pr) => ({ pr, ...formatPrItemView(pr, L) }));
  return {
    title: L(`待处理 PR (${data.openPrCount})`, `Open PRs (${data.openPrCount})`),
    pullsUrl: data.pullsUrl || '',
    pullsLabel: L('PR 列表 ↗', 'PRs ↗'),
    empty: items.length ? '' : L('暂无待处理 PR', 'No open PRs'),
    items,
  };
}

export function buildRemoteEmptyMessage({ dirPath, loading, raw, data }, L = (zh) => zh) {
  if (!dirPath) return L('此项目没有本地目录', 'No local folder for this project');
  if (loading) return L('正在检查远端与 PR…', 'Checking remote & PRs…');
  if (raw?.hasGit === false || data?.isGitRepo === false) return L('当前目录不是 Git 仓库', 'Not a Git repository');
  return L('暂无法获取远端状态', 'Remote status unavailable');
}

export function buildRemoteBadgeItems(data, L = (zh) => zh) {
  const behind = Number(data?.behind ?? 0) || 0;
  const prs = Number(data?.openPrCount ?? data?.prs?.length ?? 0) || 0;
  const items = [];
  if (behind > 0) items.push({ kind: 'behind', text: `↓${behind}`, title: L(`落后远端 ${behind} 个提交`, `${behind} commits behind`) });
  if (prs > 0) items.push({ kind: 'pr', text: `PR ${prs}`, title: L(`${prs} 个待处理 PR`, `${prs} open PRs`) });
  return items;
}

export async function fetchCachedRemoteStatus({
  dirPath, mode = 'full', force = false, pState = null, rpc = null,
  ttlMs = mode === 'light' ? REMOTE_BADGE_CACHE_TTL_MS : REMOTE_CARD_CACHE_TTL_MS,
  now = Date.now,
} = {}) {
  const cache = pState?.projectsRemoteStatusMap;
  const busy = pState?.projectsRemoteBusyDirs;
  const cached = cache?.[dirPath] || null;
  const nowMs = now();
  if (!force && cached && (mode === 'light' || cached._mode === 'full') && nowMs - (cached.fetchedAt || 0) < ttlMs) {
    return { status: 'cached', data: cached };
  }
  const busyKey = `${mode}::${dirPath}`;
  if (busy?.has(busyKey)) return { status: 'busy', data: cached };
  busy?.add(busyKey);
  try {
    const res = await rpc?.git?.remoteStatus?.get?.({ dirPath, mode, ...(mode === 'full' ? { force } : {}) });
    if (res?.ok) {
      const entry = { ...res, fetchedAt: res.fetchedAt || now(), _mode: mode };
      if (cache && !(mode === 'light' && cache[dirPath]?._mode === 'full' && (cache[dirPath].fetchedAt || 0) > entry.fetchedAt)) {
        cache[dirPath] = entry;
      }
      return { status: 'ok', data: entry };
    }
    return { status: 'error', data: res || null };
  } catch {
    return { status: 'error', data: null };
  } finally {
    busy?.delete(busyKey);
  }
}

export function readAutoArchivePref(storage = getDefaultStorage()) {
  try {
    const raw = storage?.getItem?.(AUTO_ARCHIVE_PREF_KEY);
    if (raw === '0' || raw === 'false') return false;
  } catch {}
  return true;
}

export function writeAutoArchivePref(enabled, storage = getDefaultStorage()) {
  try { storage?.setItem?.(AUTO_ARCHIVE_PREF_KEY, enabled ? '1' : '0'); } catch {}
}

export function createMaintenanceAutoArchiver({
  onArchive, onRefreshRemote, showNotice, L = (zh) => zh,
  rpc = null, storage = getDefaultStorage(), now = Date.now,
} = {}) {
  const inFlight = new Set();
  let latestActiveCid = '';
  let latestSnapshot = null;
  const prune = (list) => list.filter(
    (e) => e && typeof e.cid === 'string' && e.cid && now() - Number(e.createdAt || 0) <= WATCH_TTL_MS
  ).slice(-MAX_WATCHES);
  const save = (list) => {
    const clean = prune(list);
    try { storage?.setItem?.(AUTO_ARCHIVE_STORE_KEY, JSON.stringify(clean)); } catch {}
    return clean;
  };
  let watches = (() => {
    try { const p = JSON.parse(storage?.getItem?.(AUTO_ARCHIVE_STORE_KEY) || '[]'); return Array.isArray(p) ? prune(p) : []; } catch { return []; }
  })();

  const remove = (cid) => {
    const next = watches.filter((w) => w.cid !== cid);
    if (next.length !== watches.length) watches = save(next);
  };
  const bumpCheck = (cid) => {
    const live = watches.find((w) => w.cid === cid);
    if (!live) return;
    live.checks = (live.checks || 0) + 1;
    if (live.checks >= 3) remove(cid);
    else watches = save(watches);
  };
  const archiveNow = (cid) => {
    remove(cid);
    onArchive?.(cid);
    showNotice?.(L('已完成维护任务并自动归档', 'Maintenance chat auto-archived'));
  };

  function track({ cid, dirPath = '', projectId = '', kind = 'sync' } = {}) {
    if (!cid) return;
    watches = save([...watches.filter((w) => w.cid !== cid), {
      cid, dirPath, projectId, kind, createdAt: now(), sawActive: false, readyOnLeave: false, checks: 0, lastCheckAt: 0,
    }]);
  }

  function tick(snapshot, activeCid = '') {
    latestSnapshot = snapshot || null;
    latestActiveCid = activeCid || '';
    if (!watches.length) return;
    const t = now();
    const pruned = prune(watches);
    if (pruned.length !== watches.length) watches = save(pruned);
    let dirty = false;
    for (const entry of [...watches]) {
      const chat = snapshot?.byChatId?.get(entry.cid);
      if (chat && (chat.running || chat.waiting)) {
        if (entry.readyOnLeave || !entry.sawActive) {
          entry.readyOnLeave = false;
          entry.sawActive = true;
          entry.checks = 0;
          entry.lastCheckAt = 0;
          dirty = true;
        }
        continue;
      }
      if (entry.readyOnLeave) {
        if (latestActiveCid === entry.cid || inFlight.has(entry.cid)) continue;
        inFlight.add(entry.cid);
        Promise.resolve(rpc?.conversation?.maintOutcome?.get?.({ cascadeId: entry.cid })).then((res) => {
          const live = watches.find((w) => w.cid === entry.cid);
          if (!live) return;
          const liveChat = latestSnapshot?.byChatId?.get(entry.cid);
          const st = res?.status;
          if (liveChat?.running || liveChat?.waiting || st === 'running' || st === 'pending') {
            live.readyOnLeave = false;
            live.sawActive = true;
            live.checks = 0;
            live.lastCheckAt = now();
            watches = save(watches);
            return;
          }
          if (st === 'attention') { remove(entry.cid); return; }
          if (st === 'clean') {
            if (latestActiveCid !== entry.cid) archiveNow(entry.cid);
            return;
          }
          live.readyOnLeave = false;
          bumpCheck(entry.cid);
        }).catch(() => {
          const live = watches.find((w) => w.cid === entry.cid);
          if (live) live.readyOnLeave = false;
          bumpCheck(entry.cid);
        }).finally(() => inFlight.delete(entry.cid));
        continue;
      }
      if (!chat) { if (t - entry.createdAt > MISSING_CHAT_TTL_MS) remove(entry.cid); continue; }
      if (entry.checks >= 3) { remove(entry.cid); continue; }
      if (!(entry.sawActive || t - entry.createdAt >= 4000) || t - entry.lastCheckAt < 5000 || inFlight.has(entry.cid)) continue;

      entry.lastCheckAt = t;
      dirty = true;
      inFlight.add(entry.cid);
      Promise.resolve(rpc?.conversation?.maintOutcome?.get?.({ cascadeId: entry.cid })).then((res) => {
        const live = watches.find((w) => w.cid === entry.cid);
        if (!live) return;
        const liveChat = latestSnapshot?.byChatId?.get(entry.cid);
        if (liveChat?.running || liveChat?.waiting) {
          live.readyOnLeave = false;
          live.sawActive = true;
          live.checks = 0;
          watches = save(watches);
          return;
        }
        const st = res?.status;
        if (st === 'running') { live.sawActive = true; watches = save(watches); }
        else if (st === 'attention') remove(entry.cid);
        else if (st === 'clean') {
          onRefreshRemote?.(live.dirPath, true);
          if (latestActiveCid === entry.cid) {
            live.readyOnLeave = true;
            watches = save(watches);
            showNotice?.(L('维护任务已完成，离开后将自动归档', 'Task finished; will auto-archive when you leave'), {
              actionLabel: L('立即归档', 'Archive now'),
              onAction: () => {
                const curChat = latestSnapshot?.byChatId?.get(entry.cid);
                if (curChat?.running || curChat?.waiting) return;
                remove(entry.cid);
                onArchive?.(entry.cid);
              },
            });
          } else archiveNow(entry.cid);
        } else bumpCheck(entry.cid);
      }).catch(() => bumpCheck(entry.cid)).finally(() => inFlight.delete(entry.cid));
    }
    if (dirty) watches = save(watches);
  }
  return { track, tick, remove, list: () => [...watches] };
}
