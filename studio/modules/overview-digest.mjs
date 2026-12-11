/**
 * Workspace Hygiene v2 collapsible Overview card (`#agy-ov-digest-card`).
 * Pure-DOM, zero-DOM when disabled/snoozed/empty, strictly scoped to active workspace.
 */
import { markOwn, setAttr, setLeafText } from '../core/dom.mjs';
import { isZhUi, L } from '../core/env.mjs';
import {
  anchorOverviewCard,
  bindWindowEvent,
  buildOverviewChevronSvg,
  buildOverviewRefreshSvg,
  isOverviewPanelOpen,
  setBoundedMapEntry,
} from '../core/ui-helpers.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';

export const CARD_ID = 'agy-ov-digest-card';
const STORAGE_KEY = 'agy_studio_ov_digest_ui_v1';
const CACHE_TTL_MS = 60_000;
const UNDO_BANNER_MS = 10_000;
const MAX_VISIBLE_ROWS = 4;

const E_ACTIVE = ['工作树正被活跃对话占用，已跳过', 'Worktree is active in a chat — skipped'];
const E_MAIN = ['主工作树不可清理', 'Primary worktree cannot be removed'];
const E_PROT = ['受保护分支的工作树不可清理', 'Protected branch worktree cannot be removed'];
const E_GONE = ['工作树目录已不存在', 'Worktree directory no longer exists'];
const E_SCOPE = ['工作树不在当前授权仓库范围内', 'Worktree is outside authorized repo'];
const E_OTHER_WS = ['其他工作区', 'other workspace'];

const WT_ERROR_COPY = {
  worktree_dirty: ['工作树有未提交改动，已跳过清理', 'Worktree has uncommitted changes — skipped'],
  worktree_locked: ['工作树已锁定，无法清理', 'Worktree is locked — cannot remove'],
  worktree_not_merged: ['分支尚未合并到主干，拒绝清理', 'Branch is not merged — refused to remove'],
  worktree_active_in_conversation: E_ACTIVE,
  worktree_active: E_ACTIVE,
  worktree_running_conversation: ['工作树有运行中对话，已跳过清理', 'Worktree has a running chat — skipped'],
  cannot_remove_main_worktree: E_MAIN,
  worktree_main: E_MAIN,
  main_worktree: E_MAIN,
  protected_branch: E_PROT,
  worktree_protected_branch: E_PROT,
  branch_mismatch: ['分支状态已变更，请刷新后重试', 'Branch changed — refresh and try again'],
  worktree_bare: ['工作树状态异常，无法自动清理', 'Worktree state is unsupported — skipped'],
  worktree_detached: ['工作树处于游离 HEAD，无法自动清理', 'Detached HEAD worktree — skipped'],
  worktree_prunable: ['工作树目录已失效，请刷新后重试', 'Prunable worktree — refresh and try again'],
  worktree_not_found: E_GONE,
  not_found: E_GONE,
  unregistered_project_dir: E_SCOPE,
  not_git_repo: ['目录不是有效的 Git 仓库', 'Directory is not a Git repository'],
  unauthorized_repo: E_SCOPE,
  path_outside_project: E_SCOPE,
  out_of_scope: E_SCOPE,
  git_worktree_remove_failed: ['Git 清理工作树失败，请稍后重试', 'Git failed to remove worktree — try again'],
};

const SKIP_REASON_COPY = {
  recently_active: ['近期活跃', 'recently active'],
  dirty_worktree: ['工作树有改动', 'dirty worktree'],
  running: ['运行中', 'running'],
  active_window: ['当前窗口打开', 'active window'],
  active_cron: ['定时任务活跃', 'active schedule'],
  pinned_or_starred: ['已置顶', 'pinned'],
  already_archived: ['已归档', 'already archived'],
  out_of_scope: E_OTHER_WS,
  cross_repo: E_OTHER_WS,
  subagent: ['子任务', 'subagent'],
};

const str = (v) => String(v || '').trim();
const attr = (node, name) => str(node?.getAttribute?.(name));
const ctxKey = (ctx) => `${ctx?.repoRoot || ''}|${ctx?.cid || ''}`;

function el(tag, className, text, attrs, ...children) {
  const node = document.createElement(tag);
  if (className) setAttr(node, 'class', className);
  if (text !== undefined && text !== null) setLeafText(node, text);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) setAttr(node, k, v);
    }
  }
  for (const child of children) {
    if (child) node.appendChild(child);
  }
  return node;
}

function basenameOfPath(p) {
  const clean = str(p).replace(/[\\/]+$/, '');
  return clean ? clean.split(/[\\/]/).pop() || '' : '';
}

function joinDocPath(repoRoot, doc) {
  const rawDoc = str(doc);
  if (!rawDoc || rawDoc.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rawDoc)) return rawDoc;
  const root = str(repoRoot).replace(/[\\/]+$/, '');
  if (!root) return rawDoc;
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  const rel = rawDoc.replace(/^[\\/]+/, '');
  return `${root}${sep}${sep === '\\' ? rel.replace(/\//g, '\\') : rel}`;
}

function fallbackRotFp(doc, line, target) {
  return `rot:${`${doc}:${line}:${target}`.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 120) || 'finding'}`;
}

function resolveActiveContext() {
  const bridge = typeof window !== 'undefined' ? window.__agClaudeUxBridge : null;
  let ctx = null;
  try {
    if (typeof bridge?.resolveActiveConversationContext === 'function') ctx = bridge.resolveActiveConversationContext() || null;
  } catch {}
  let bridgeCid = '';
  try { bridgeCid = str(bridge?.getActiveConversationId?.()); } catch {}
  const routeCid = String(window?.location?.pathname || '').match(/\/(?:c|conversation)\/([^/?#]+)/i)?.[1] || '';
  return {
    cid: str(ctx?.cid) || bridgeCid || routeCid,
    repoRoot: str(ctx?.repoRoot),
    projectId: str(ctx?.projectId),
    projectName: str(ctx?.projectName),
  };
}

function buildScopePayload(ctx, extra = null) {
  const payload = {};
  if (ctx?.repoRoot) payload.repoRoot = ctx.repoRoot;
  if (ctx?.cid) payload.activeCid = ctx.cid;
  return extra ? Object.assign(payload, extra) : payload;
}

function mapWorktreeError(errCode, res = null) {
  const obj = res && typeof res === 'object' ? res : (errCode && typeof errCode === 'object' ? errCode : null);
  const code = str(typeof errCode === 'string' ? errCode : (obj?.reason || obj?.error));
  if (code === 'has_ignored_files') {
    const samples = Array.isArray(obj?.ignoredPaths) ? obj.ignoredPaths.map(str).filter(Boolean).slice(0, 3).join(', ') : '';
    return L(
      samples ? `包含未入库/忽略文件（${samples}），已拒绝清理` : '包含未入库/忽略文件，已拒绝清理',
      samples ? `Refused: ignored files present (${samples})` : 'Refused: ignored files present'
    );
  }
  const pair = WT_ERROR_COPY[code];
  return pair ? L(pair[0], pair[1]) : L('清理工作树失败，请稍后重试', 'Failed to remove worktree — try again');
}

function formatSkippedReasons(skipped) {
  const seen = new Set();
  const labels = [];
  for (const entry of Array.isArray(skipped) ? skipped : []) {
    const code = str(entry?.reason);
    const pair = SKIP_REASON_COPY[code];
    const label = pair ? L(pair[0], pair[1]) : (code || L('不满足条件', 'ineligible'));
    if (!seen.has(label)) { seen.add(label); labels.push(label); }
  }
  return labels.slice(0, 3).join(L('、', ', '));
}

const isAllRecentlyActive = (list) =>
  Array.isArray(list) && list.length > 0 && list.every((e) => str(e?.reason) === 'recently_active');

function formatAllSkippedStatus(skipped) {
  const list = Array.isArray(skipped) ? skipped : [];
  if (!list.length) return L('暂无可归档对话', 'No eligible chats to archive');
  if (isAllRecentlyActive(list)) return L('所选对话近期已重新活跃，已跳过归档', 'Selected chats became active recently — skipped');
  const skipTxt = formatSkippedReasons(list);
  return skipTxt ? L(`已跳过 ${list.length} 项：${skipTxt}`, `Skipped ${list.length}: ${skipTxt}`) : L('暂无可归档对话', 'No eligible chats to archive');
}

function formatArchiveSuccessStatus(archivedCount, skippedList = []) {
  const baseMsg = L(`已归档 ${archivedCount} 个对话`, `Archived ${archivedCount} chats`);
  const list = Array.isArray(skippedList) ? skippedList : [];
  if (!list.length) return baseMsg;
  if (isAllRecentlyActive(list)) {
    return L(`已归档 ${archivedCount} 个对话（跳过 ${list.length} 个近期活跃）`, `Archived ${archivedCount} chats (${list.length} skipped: recently active)`);
  }
  const skipTxt = formatSkippedReasons(list);
  return skipTxt ? `${baseMsg}${L(`（已跳过 ${list.length} 项：${skipTxt}）`, ` (${list.length} skipped: ${skipTxt})`)}` : baseMsg;
}

function getUndoReceiptId(receipt) {
  if (!receipt || typeof receipt !== 'object') return '';
  return str(receipt.id) || `${str(receipt.repoRoot)}:${(receipt.archivedIds || []).join(',')}`;
}

function normalizeOtherWorkspaces(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawRepos = Array.isArray(raw.repos) ? raw.repos : Array.isArray(raw.workspaces) ? raw.workspaces : [];
  const repos = rawRepos
    .filter((r) => r && typeof r === 'object')
    .map((r) => {
      const repoRoot = str(r.repoRoot || r.canonicalRepoRoot || r.dirPath);
      const projectId = str(r.projectId || r.id);
      return {
        projectId,
        projectName: str(r.projectName || r.name || basenameOfPath(repoRoot) || projectId),
        repoRoot,
        count: Number(r.itemCount ?? r.count ?? r.actionableCount ?? 0) || 0,
      };
    })
    .filter((r) => r.count > 0 && (r.projectName || r.projectId));
  const itemCount = Number(raw.itemCount ?? raw.totalItems ?? repos.reduce((s, r) => s + r.count, 0)) || 0;
  const repoCount = Number(raw.repoCount ?? raw.count ?? repos.length) || repos.length;
  return itemCount > 0 && repoCount > 0 ? { repoCount, itemCount, repos } : null;
}

function normalizeUndoReceipt(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const expiresAtMs = Number(raw.expiresAtMs) || 0;
  if (expiresAtMs > 0 && now > expiresAtMs) return null;
  const archivedIds = Array.isArray(raw.archivedIds) ? raw.archivedIds.map(str).filter(Boolean) : [];
  if (!archivedIds.length) return null;
  return {
    id: str(raw.id),
    repoRoot: str(raw.repoRoot || raw.canonicalRepoRoot),
    archivedIds,
    titles: raw.titles && typeof raw.titles === 'object' ? raw.titles : {},
    expiresAtMs,
  };
}

function buildSectionShell(title, count, rightNode = null) {
  const list = el('div', 'agy-digest-list');
  const sec = el(
    'div',
    'agy-digest-sec',
    undefined,
    null,
    el(
      'div',
      'agy-digest-sec-hdr',
      undefined,
      null,
      el('div', 'agy-digest-sec-hdr-l', undefined, null, el('span', 'agy-digest-sec-title', title), el('span', 'agy-digest-sec-cnt ag-ov-tabular', String(count))),
      rightNode
    ),
    list
  );
  return { sec, list };
}

export function createOverviewDigestRuntime({ studioPrefs } = {}) {
  let disposed = false, cardEl = null, statusEl = null, digestData = null;
  let fetchInFlight = false, inFlightKey = '', lastFetchedKey = '', fetchSeq = 0, lastFetchTs = 0;
  let lastIsZh = isZhUi(), lastRenderSig = '', statusText = '', busyAction = '', busyTarget = '';
  let activeContextKey = null, undoBanner = null, undoTimer = null, otherWorkspacesOpen = false;
  let localClearedReceiptId = '';
  let open = (() => {
    try { const p = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); return typeof p.open === 'boolean' ? p.open : true; } catch { return true; }
  })();

  const recentlyArchivedUntil = new Map();
  const recentlyRemovedWtUntil = new Map();
  const digestCacheByKey = new Map();
  const localDismissedFps = new Set();
  const uncheckedChatIds = new Set();
  const expandedSections = new Set();

  const isEnabled = () => studioPrefs?.get?.()?.maintenanceDigestEnabled !== false;
  const isCurrentCtx = (key) => ctxKey(resolveActiveContext()) === key;

  const pruneExpiredCaches = (now = Date.now()) => {
    for (const [id, exp] of recentlyArchivedUntil) if (exp <= now) recentlyArchivedUntil.delete(id);
    for (const [wt, exp] of recentlyRemovedWtUntil) if (exp <= now) recentlyRemovedWtUntil.delete(wt);
  };

  const pruneLocalList = (field, pred) => {
    if (!digestData) return;
    if (Array.isArray(digestData[field])) digestData[field] = digestData[field].filter(pred);
    if (Array.isArray(digestData.scoped?.[field])) digestData.scoped[field] = digestData.scoped[field].filter(pred);
  };

  const pruneLocalStale = (doneIds = []) => {
    const now = Date.now();
    pruneExpiredCaches(now);
    for (const id of Array.isArray(doneIds) ? doneIds : []) {
      if (id) { recentlyArchivedUntil.set(id, now + CACHE_TTL_MS); uncheckedChatIds.delete(id); }
    }
    if (recentlyArchivedUntil.size) pruneLocalList('staleChats', (c) => !recentlyArchivedUntil.has(c?.cid || c?.id));
  };

  const pruneLocalWorktree = (wtKey) => {
    const now = Date.now();
    pruneExpiredCaches(now);
    if (wtKey) recentlyRemovedWtUntil.set(wtKey, now + CACHE_TTL_MS);
    if (recentlyRemovedWtUntil.size) {
      pruneLocalList('orphanWorktrees', (wt) => {
        const p = str(wt?.worktreePath || wt?.path || wt?.realPath || wt?.branch);
        return !p || !recentlyRemovedWtUntil.has(p);
      });
    }
  };

  const storeDigest = (key, data, ts = Date.now()) => {
    digestData = data;
    lastFetchedKey = key;
    pruneLocalStale();
    pruneLocalWorktree('');
    lastFetchTs = ts;
    setBoundedMapEntry(digestCacheByKey, key, { data: digestData, ts }, 16);
  };

  const clearUndoBanner = () => {
    if (undoTimer) { clearTimeout(undoTimer); undoTimer = null; }
    undoBanner = null;
  };

  const startUndoBanner = ({ cids, titles, repoRoot }) => {
    clearUndoBanner();
    const list = Array.isArray(cids) ? cids.filter(Boolean) : [];
    if (!list.length) return;
    undoBanner = {
      cids: [...list],
      titles: titles && typeof titles === 'object' ? { ...titles } : {},
      repoRoot: str(repoRoot),
      expiresAt: Date.now() + UNDO_BANNER_MS,
    };
    undoTimer = setTimeout(() => { undoTimer = null; undoBanner = null; if (!disposed) sync(); }, UNDO_BANNER_MS);
    undoTimer?.unref?.();
  };

  const isUndoBannerVisible = (ctx = resolveActiveContext(), now = Date.now()) => {
    if (!undoBanner || !undoBanner.cids.length) return false;
    if (now >= undoBanner.expiresAt) { clearUndoBanner(); return false; }
    return !(ctx?.repoRoot && undoBanner.repoRoot && ctx.repoRoot !== undoBanner.repoRoot);
  };

  const setStatus = (msg) => {
    statusText = String(msg || '');
    if (statusEl) { setLeafText(statusEl, statusText); statusEl.hidden = !statusText; }
    else if (statusText && cardEl?.getAttribute('data-agy-digest-mode') === 'undo-only') {
      statusEl = el('div', 'agy-digest-status ag-ov-muted', statusText);
      cardEl.appendChild(statusEl);
    }
  };

  const removeCardElement = () => {
    if (cardEl) { try { cardEl.remove(); } catch {} cardEl = null; }
    statusEl = null; lastRenderSig = ''; statusText = '';
  };

  function normalizeDigest(data, ctx = resolveActiveContext(), now = Date.now()) {
    pruneExpiredCaches(now);
    const activeCid = str(ctx?.cid);
    const hasScoped = Boolean(data && typeof data.scoped === 'object' && data.scoped !== null);
    const rawScope = data?.scope && typeof data.scope === 'object' ? data.scope : {};
    const topRepoRoot = str(rawScope.repoRoot || rawScope.canonicalRepoRoot || data?.activeRepoRoot || data?.canonicalRepoRoot);
    const topProjectId = str(rawScope.projectId || data?.activeProjectId);
    const topProjectName = str(rawScope.projectName || data?.activeProjectName);

    const rawRules = [];
    if (hasScoped) {
      for (const item of Array.isArray(data.scoped.ruleHealth) ? data.scoped.ruleHealth : []) {
        if (item && typeof item === 'object') rawRules.push({ item, parent: rawScope });
      }
    } else if (Array.isArray(data?.learnRadar)) {
      for (const repoEntry of data.learnRadar) {
        if (!repoEntry || typeof repoEntry !== 'object') continue;
        for (const item of Array.isArray(repoEntry.structuralRotFindings) ? repoEntry.structuralRotFindings : []) {
          if (item && typeof item === 'object') rawRules.push({ item, parent: repoEntry });
        }
      }
    }

    const ruleHealth = [];
    const seenRuleFp = new Set();
    for (const { item, parent } of rawRules) {
      const doc = str(item.doc || item.ruleDoc || item.sourceFile || item.file);
      const line = Number(item.line || item.lineNumber || 0) || 0;
      const target = str(item.target || item.missingPath || item.relPath || item.path);
      if (!doc || !target) continue;
      const fp = str(item.fingerprint || item.id) || fallbackRotFp(doc, line, target);
      if (seenRuleFp.has(fp) || localDismissedFps.has(fp)) continue;
      seenRuleFp.add(fp);
      const repoRoot = str(item.repoRoot || item.canonicalRepoRoot || parent?.repoRoot || topRepoRoot || ctx?.repoRoot);
      ruleHealth.push({
        fingerprint: fp, doc, line, target, repoRoot,
        projectName: str(item.projectName || parent?.projectName || topProjectName || ctx?.projectName || basenameOfPath(repoRoot)),
        projectId: str(item.projectId || parent?.projectId || topProjectId || ctx?.projectId),
        absDocPath: str(item.absDocPath || item.docPath) || joinDocPath(repoRoot, doc),
      });
    }

    const orphanWorktrees = [];
    const seenWt = new Set();
    for (const wt of Array.isArray(hasScoped ? data.scoped.orphanWorktrees : data?.orphanWorktrees) ? (hasScoped ? data.scoped.orphanWorktrees : data.orphanWorktrees) : []) {
      if (!wt || typeof wt !== 'object') continue;
      const worktreePath = str(wt.worktreePath || wt.path || wt.realPath);
      const branch = str(wt.branch);
      const wtKey = worktreePath || branch;
      if (!wtKey) continue;
      const fp = str(wt.fingerprint || wt.id) || `wt:${wtKey}`;
      if (seenWt.has(wtKey) || localDismissedFps.has(fp) || recentlyRemovedWtUntil.has(wtKey)) continue;
      seenWt.add(wtKey);
      orphanWorktrees.push({
        fingerprint: fp,
        repoRoot: str(wt.repoRoot || wt.canonicalRepoRoot || topRepoRoot || ctx?.repoRoot),
        worktreePath,
        branch: branch || basenameOfPath(worktreePath),
        mergeKind: str(wt.mergeKind).toLowerCase(),
      });
    }

    const staleChats = [];
    const seenCid = new Set();
    for (const c of Array.isArray(hasScoped ? data.scoped.staleChats : data?.staleChats) ? (hasScoped ? data.scoped.staleChats : data.staleChats) : []) {
      if (!c || typeof c !== 'object') continue;
      const cid = str(c.cid || c.id);
      if (!cid || seenCid.has(cid) || (activeCid && cid === activeCid) || recentlyArchivedUntil.has(cid)) continue;
      const fp = str(c.fingerprint || c.id) || `chat:${cid}`;
      if (localDismissedFps.has(fp)) continue;
      seenCid.add(cid);
      staleChats.push({
        fingerprint: fp, cid,
        title: str(c.title || c.summary || cid),
        reason: str(c.reason || 'stale'),
        branch: str(c.branch),
        repoRoot: str(c.repoRoot || c.canonicalRepoRoot || topRepoRoot || ctx?.repoRoot),
        ageDays: Math.max(0, Number(c.ageDays || 0) || 0),
      });
    }

    const scopeRepoRoot = str(topRepoRoot || ruleHealth[0]?.repoRoot || orphanWorktrees[0]?.repoRoot || staleChats[0]?.repoRoot || ctx?.repoRoot);
    const rawUndoReceipt = normalizeUndoReceipt(data?.undoReceipt, now);
    const undoReceipt = rawUndoReceipt && localClearedReceiptId && getUndoReceiptId(rawUndoReceipt) === localClearedReceiptId ? null : rawUndoReceipt;
    return {
      ruleHealth, orphanWorktrees, staleChats,
      visibleCount: ruleHealth.length + orphanWorktrees.length + staleChats.length,
      scope: {
        repoRoot: scopeRepoRoot,
        projectId: str(topProjectId || ruleHealth[0]?.projectId || ctx?.projectId),
        repoName: str(topProjectName || ruleHealth[0]?.projectName || ctx?.projectName || basenameOfPath(scopeRepoRoot)),
      },
      otherWorkspaces: normalizeOtherWorkspaces(data?.otherWorkspaces),
      undoReceipt,
    };
  }

  function getRenderState(ctx = resolveActiveContext(), now = Date.now()) {
    const reqKey = ctxKey(ctx);
    if (!isEnabled() || !digestData || (lastFetchedKey && reqKey && lastFetchedKey !== reqKey) || digestData.ok === false || digestData.enabled === false || digestData.snoozed) {
      return { show: false, normalized: null, undoBannerVisible: false, hasPersistedUndo: false, undoOnly: false };
    }
    const normalized = normalizeDigest(digestData, ctx, now);
    const undoBannerVisible = isUndoBannerVisible(ctx, now);
    const hasPersistedUndo = Boolean(normalized?.undoReceipt?.archivedIds?.length > 0);
    const show = Boolean(normalized.visibleCount > 0 || undoBannerVisible || hasPersistedUndo);
    return { show, normalized, undoBannerVisible, hasPersistedUndo, undoOnly: show && normalized.visibleCount === 0 && !undoBannerVisible && hasPersistedUndo };
  }

  function actBtn(cls, text, action, attrs = null, disabled = false, ...kids) {
    const btn = el('button', cls, text, { type: 'button', 'data-agy-digest-action': action, ...(attrs || {}) }, ...kids);
    if (disabled) btn.disabled = true;
    return btn;
  }

  const dismissBtn = (action, lbl, fp) => actBtn('agy-digest-dismiss', '×', action, { ...(fp ? { 'data-fp': fp } : {}), 'aria-label': lbl, title: lbl }, Boolean(busyAction));
  const dismissItemBtn = (fp) => dismissBtn('dismiss', L('忽略', 'Dismiss'), fp);
  const dismissUndoBtn = () => dismissBtn('dismiss-undo', L('忽略撤销', 'Dismiss undo'));

  function appendMoreIfNeeded(sec, key, totalCount) {
    if (totalCount <= MAX_VISIBLE_ROWS) return;
    sec.appendChild(actBtn('agy-digest-more', expandedSections.has(key) ? L('收起', 'Show less') : L(`展开其余 ${totalCount - MAX_VISIBLE_ROWS} 项`, `Show ${totalCount - MAX_VISIBLE_ROWS} more`), 'toggle-section', { 'data-section': key }));
  }

  function renderCard(ctx = resolveActiveContext()) {
    if (!cardEl) return;
    const state = getRenderState(ctx);
    if (!state.show || !state.normalized) { removeCardElement(); return; }
    const { normalized, undoBannerVisible, hasPersistedUndo, undoOnly } = state;
    const { ruleHealth, orphanWorktrees, staleChats, visibleCount, scope, otherWorkspaces, undoReceipt } = normalized;
    const selectedCount = staleChats.reduce((n, c) => n + (uncheckedChatIds.has(c.cid) ? 0 : 1), 0);
    const isBusy = Boolean(busyAction);

    const sig = [
      lastIsZh ? 'zh' : 'en', undoOnly ? 'undo-only' : 'full', open ? 1 : 0, busyAction, busyTarget, fetchInFlight ? 1 : 0, visibleCount,
      undoBannerVisible ? `ub:${undoBanner.cids.length}` : '',
      undoReceipt ? `ur:${getUndoReceiptId(undoReceipt)}:${undoReceipt.archivedIds.length}` : '',
      undoOnly ? `st:${statusText}` : '',
      otherWorkspaces ? `ow:${otherWorkspaces.repoCount}:${otherWorkspaces.itemCount}:${otherWorkspacesOpen ? 1 : 0}` : '',
      [...expandedSections].sort().join(','), scope.repoName,
      ruleHealth.map((r) => `${r.fingerprint}:${r.doc}:${r.line}:${r.target}`).join(';'),
      orphanWorktrees.map((w) => `${w.fingerprint}:${w.branch}:${w.mergeKind}`).join(';'),
      staleChats.map((c) => `${c.fingerprint}:${uncheckedChatIds.has(c.cid) ? 0 : 1}:${c.ageDays}:${c.reason}`).join(';'),
    ].join('|');
    if (sig === lastRenderSig && cardEl.firstElementChild) { setStatus(statusText); return; }
    lastRenderSig = sig;

    if (undoOnly) {
      setAttr(cardEl, 'data-agy-digest-mode', 'undo-only');
      const undoFootTxt = L(`最近归档 ${undoReceipt.archivedIds.length} 项`, `Recently archived ${undoReceipt.archivedIds.length}`);
      const strip = el(
        'div', 'agy-digest-undo-footer', undefined, null,
        el('span', 'agy-digest-undo-footer-text', undoFootTxt, { title: undoFootTxt }),
        el('div', 'agy-digest-undo-footer-ctrl', undefined, null, actBtn('agy-digest-link-btn', busyAction === 'undo' ? L('恢复中…', 'Undoing…') : L('撤销', 'Undo'), 'undo-archive', null, isBusy), dismissUndoBtn())
      );
      statusEl = statusText ? el('div', 'agy-digest-status ag-ov-muted', statusText) : null;
      cardEl.replaceChildren(...(statusEl ? [strip, statusEl] : [strip]));
      return;
    }
    cardEl.removeAttribute('data-agy-digest-mode');

    const refreshLbl = L('刷新工作区整理', 'Refresh workspace hygiene');
    const hdr = el(
      'div', 'ag-ov-card-hdr', undefined, null,
      actBtn('ag-ov-hdr-toggle', undefined, 'toggle', { 'aria-expanded': open ? 'true' : 'false' }, false, buildOverviewChevronSvg(open, document), el('span', 'agy-digest-hdr-title', L('工作区整理', 'Workspace Hygiene'))),
      el(
        'div', 'agy-digest-hdr-right', undefined, null,
        actBtn('ag-ov-icon-btn agy-digest-refresh', undefined, 'refresh', { title: refreshLbl, 'aria-label': refreshLbl }, Boolean(busyAction || fetchInFlight), buildOverviewRefreshSvg(busyAction === 'refresh' || fetchInFlight, document)),
        visibleCount > 0 ? el('span', 'agy-digest-count ag-ov-tabular', String(visibleCount)) : null
      )
    );

    const nodes = [hdr];
    if (open) {
      const body = el('div', 'ag-ov-card-body agy-digest-body');

      if (undoBannerVisible) {
        const undoBarTxt = L(`已归档 ${undoBanner.cids.length} 项`, `Archived ${undoBanner.cids.length}`);
        body.appendChild(el('div', 'agy-digest-undo', undefined, null, el('span', 'agy-digest-undo-text', undoBarTxt, { title: undoBarTxt }), actBtn('agy-digest-link-btn', busyAction === 'undo' ? L('恢复中…', 'Undoing…') : L('撤销', 'Undo'), 'undo-archive', null, isBusy)));
      }

      if (ruleHealth.length > 0) {
        const { sec, list } = buildSectionShell(L('规范过期路径', 'Stale Rule Paths'), ruleHealth.length);
        for (const item of expandedSections.has('rule') ? ruleHealth : ruleHealth.slice(0, MAX_VISIBLE_ROWS)) {
          const primary = `${item.doc}${item.line ? `:${item.line}` : ''}`;
          list.appendChild(el(
            'div', 'agy-digest-item', undefined, { 'data-agy-digest-item': '1', 'data-agy-digest-kind': 'rule', 'data-agy-digest-fp': item.fingerprint },
            actBtn(
              'agy-digest-item-btn agy-digest-item-main', undefined, 'reveal-rule',
              { 'data-path': item.absDocPath, 'data-dir-path': item.repoRoot, title: `${primary} → ${item.target}` }, false,
              el('span', 'agy-digest-item-title agy-digest-mono', primary, { title: primary }),
              el('span', 'agy-digest-item-meta agy-digest-mono', `→ ${item.target}`, { title: item.target })
            ),
            dismissItemBtn(item.fingerprint)
          ));
        }
        appendMoreIfNeeded(sec, 'rule', ruleHealth.length);
        const repoLabel = scope.repoName || L('当前工作区', 'this workspace');
        const distillLabel = busyAction === 'distill' ? L('扫描中…', 'Scanning…') : L(`为 ${repoLabel} 发起规范整理`, `Distill Rules for ${repoLabel}`);
        sec.appendChild(el('div', 'agy-digest-sec-act', undefined, null, actBtn('agy-digest-btn is-full', distillLabel, 'distill', { title: distillLabel }, isBusy)));
        body.appendChild(sec);
      }

      if (orphanWorktrees.length > 0) {
        const { sec, list } = buildSectionShell(L('已合并工作树', 'Merged Worktrees'), orphanWorktrees.length);
        for (const wt of expandedSections.has('worktree') ? orphanWorktrees : orphanWorktrees.slice(0, MAX_VISIBLE_ROWS)) {
          const wtMeta = wt.mergeKind === 'squash'
            ? L('Squash 已合并 · 干净（保留分支）', 'Squash-merged · clean (keeps branch)')
            : L('已合并 · 干净（保留分支）', 'Merged · clean (keeps branch)');
          const isThisBusy = busyAction === 'remove-wt' && busyTarget === (wt.worktreePath || wt.branch);
          list.appendChild(el(
            'div', 'agy-digest-item', undefined, { 'data-agy-digest-item': '1', 'data-agy-digest-kind': 'worktree', 'data-agy-digest-fp': wt.fingerprint },
            el(
              'div', 'agy-digest-item-main', undefined, { title: wt.worktreePath || wt.branch },
              el('span', 'agy-digest-item-title agy-digest-mono', wt.branch, { title: wt.worktreePath ? `${wt.branch} (${wt.worktreePath})` : wt.branch }),
              el('span', 'agy-digest-item-meta', wtMeta, { title: wtMeta })
            ),
            el(
              'div', 'agy-digest-item-ctrl', undefined, null,
              actBtn('agy-digest-chip-btn', isThisBusy ? L('清理中…', 'Cleaning…') : L('清理', 'Clean'), 'remove-wt', { 'data-wt-path': wt.worktreePath, 'data-branch': wt.branch, 'data-repo-root': wt.repoRoot }, isBusy),
              dismissItemBtn(wt.fingerprint)
            )
          ));
        }
        appendMoreIfNeeded(sec, 'worktree', orphanWorktrees.length);
        body.appendChild(sec);
      }

      if (staleChats.length > 0) {
        const { sec, list } = buildSectionShell(
          L('可归档对话', 'Finished Chats'), staleChats.length,
          actBtn('agy-digest-link-btn', selectedCount === staleChats.length ? L('取消全选', 'Clear') : L('全选', 'Select all'), 'toggle-all-chats', null, isBusy)
        );
        for (const chat of expandedSections.has('chat') ? staleChats : staleChats.slice(0, MAX_VISIBLE_ROWS)) {
          const isChecked = !uncheckedChatIds.has(chat.cid);
          const chk = el('input', 'agy-digest-chk', undefined, { type: 'checkbox', 'data-agy-digest-check': chat.cid, 'aria-label': chat.title || chat.cid });
          chk.checked = isChecked;
          if (isChecked) setAttr(chk, 'checked', '');
          chk.disabled = isBusy;
          const chatMeta = chat.reason === 'merged' ? L(`已合并 · ${chat.ageDays} 天前`, `Merged · ${chat.ageDays}d ago`) : L(`沉寂 ${chat.ageDays} 天`, `Idle ${chat.ageDays}d`);
          list.appendChild(el(
            'div', 'agy-digest-item', undefined, { 'data-agy-digest-item': '1', 'data-agy-digest-kind': 'chat', 'data-agy-digest-fp': chat.fingerprint },
            chk,
            el(
              'div', 'agy-digest-item-main', undefined, null,
              actBtn('agy-digest-item-btn agy-digest-item-title', chat.title || chat.cid, 'open-chat', { 'data-cid': chat.cid, title: chat.branch ? `${chat.title || chat.cid} (${chat.branch})` : (chat.title || chat.cid) }),
              el('span', 'agy-digest-item-meta', chatMeta, { title: chatMeta })
            ),
            dismissItemBtn(chat.fingerprint)
          ));
        }
        appendMoreIfNeeded(sec, 'chat', staleChats.length);
        sec.appendChild(el(
          'div', 'agy-digest-sec-act', undefined, null,
          actBtn('agy-digest-btn is-primary is-full', busyAction === 'archive' ? L('归档中…', 'Archiving…') : L(`归档已选 (${selectedCount})`, `Archive Selected (${selectedCount})`), 'archive', null, isBusy || selectedCount === 0)
        ));
        body.appendChild(sec);
      }

      statusEl = el('div', 'agy-digest-status ag-ov-muted', statusText);
      statusEl.hidden = !statusText;
      body.appendChild(statusEl);

      const showPersistedUndo = Boolean(!undoBannerVisible && hasPersistedUndo && visibleCount > 0);
      const showOtherWs = Boolean(otherWorkspaces && otherWorkspaces.itemCount > 0);
      if (showPersistedUndo || showOtherWs) {
        const footer = el('div', 'agy-digest-footer');
        if (showPersistedUndo) {
          const n = undoReceipt.archivedIds.length;
          const undoLinkTxt = L(`最近归档 ${n} 项 · 撤销`, `Recently archived ${n} · Undo`);
          footer.appendChild(el('div', 'agy-digest-undo-footer', undefined, null, actBtn('agy-digest-footer-link', undoLinkTxt, 'undo-archive', { title: undoLinkTxt }, isBusy), dismissUndoBtn()));
        }
        if (showOtherWs) {
          const { repoCount, itemCount, repos } = otherWorkspaces;
          const otherWsTxt = L(`其他 ${repoCount} 个工作区 · ${itemCount} 项`, `${repoCount} other workspace${repoCount > 1 ? 's' : ''} · ${itemCount} items`);
          footer.appendChild(actBtn('agy-digest-footer-link', otherWsTxt, 'other-workspaces', { title: otherWsTxt, ...(repos.length > 1 ? { 'aria-expanded': otherWorkspacesOpen ? 'true' : 'false' } : {}) }));
          if (repos.length > 1 && otherWorkspacesOpen) {
            footer.appendChild(el(
              'div', 'agy-digest-other-list', undefined, null,
              ...repos.map((repo) => {
                const wsLabel = `${repo.projectName} (${repo.count}) ↗`;
                return actBtn('agy-digest-other-btn', undefined, 'open-project', { 'data-project-id': repo.projectId, title: repo.repoRoot || repo.projectName }, false, el('span', 'agy-digest-other-name', wsLabel, { title: repo.repoRoot || wsLabel }));
              })
            ));
          }
        }
        body.appendChild(footer);
      }
      nodes.push(body);
    } else {
      statusEl = null;
    }
    cardEl.replaceChildren(...nodes);
  }

  async function runBusy(act, errText, fn, target = '') {
    if (busyAction || !desktopRpc.isAvailable()) return;
    busyAction = act; busyTarget = target; setStatus(''); renderCard();
    try { await fn(); } catch { if (!disposed) setStatus(errText); } finally {
      busyAction = ''; busyTarget = '';
      if (!disposed) { if (!getRenderState().show) sync(); else if (cardEl) renderCard(); }
    }
  }

  async function refreshAfterMutation(extra = null) {
    digestCacheByKey.clear();
    const ctx = resolveActiveContext();
    const key = ctxKey(ctx);
    const refreshed = await desktopRpc.maintenance.digest.refresh(buildScopePayload(ctx, { force: true, ...(extra || {}) }));
    if (disposed || !isCurrentCtx(key)) return;
    if (refreshed?.ok) { storeDigest(key, refreshed); sync(); }
    else await fetchDigest(true, ctx);
  }

  async function handleAction(act, triggerEl) {
    if (act === 'toggle') {
      open = !open;
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ open })); } catch {}
      renderCard();
    } else if (act === 'toggle-section') {
      const secKey = attr(triggerEl, 'data-section');
      if (!secKey) return;
      if (expandedSections.has(secKey)) expandedSections.delete(secKey); else expandedSections.add(secKey);
      renderCard();
    } else if (act === 'toggle-all-chats') {
      const chats = getRenderState().normalized?.staleChats || [];
      if (!chats.length) return;
      const allSelected = chats.every((c) => !uncheckedChatIds.has(c.cid));
      for (const c of chats) { if (allSelected) uncheckedChatIds.add(c.cid); else uncheckedChatIds.delete(c.cid); }
      renderCard();
    } else if (act === 'open-chat') {
      const cid = attr(triggerEl, 'data-cid');
      const opener = window.__agClaudeUxBridge?.openConversationFromProject || window.__agClaudeUxBridge?.openConversation;
      if (cid && typeof opener === 'function') opener(cid);
    } else if (act === 'reveal-rule') {
      const targetPath = attr(triggerEl, 'data-path');
      const dirPath = attr(triggerEl, 'data-dir-path');
      if (!targetPath || !desktopRpc.isAvailable()) return;
      const res = await desktopRpc.host.file.reveal({ targetPath, ...(dirPath ? { dirPath } : {}) });
      if (!disposed && res?.ok === false) setStatus(L('无法定位该文件', 'Could not reveal file'));
    } else if (act === 'other-workspaces') {
      const repos = getRenderState().normalized?.otherWorkspaces?.repos || [];
      if (repos.length === 1) { if (repos[0]?.projectId) window.__agClaudeUxBridge?.openProjectById?.(repos[0].projectId); }
      else if (repos.length > 1) { otherWorkspacesOpen = !otherWorkspacesOpen; renderCard(); }
    } else if (act === 'open-project') {
      const pid = attr(triggerEl, 'data-project-id');
      if (pid) window.__agClaudeUxBridge?.openProjectById?.(pid);
    } else if (act === 'dismiss') {
      if (busyAction) return;
      const fp = attr(triggerEl, 'data-fp');
      if (!fp) return;
      localDismissedFps.add(fp);
      digestCacheByKey.clear();
      sync();
      if (desktopRpc.isAvailable()) {
        const ctx = resolveActiveContext();
        const key = ctxKey(ctx);
        desktopRpc.maintenance.item.dismiss({ fingerprint: fp, ...buildScopePayload(ctx) }).then((res) => {
          if (!disposed && isCurrentCtx(key) && res?.digest?.ok) { storeDigest(key, res.digest); sync(); }
        }).catch(() => {});
      }
    } else if (act === 'dismiss-undo') {
      if (busyAction) return;
      const ctx = resolveActiveContext();
      const { normalized } = getRenderState(ctx);
      const rcpt = normalized?.undoReceipt || normalizeUndoReceipt(digestData?.undoReceipt);
      const receiptId = getUndoReceiptId(rcpt);
      const repoRoot = rcpt?.repoRoot || normalized?.scope?.repoRoot || ctx.repoRoot || '';
      if (receiptId) localClearedReceiptId = receiptId;
      if (digestData && typeof digestData === 'object') {
        digestData = { ...digestData, undoReceipt: null };
        if (lastFetchedKey && digestCacheByKey.has(lastFetchedKey)) {
          digestCacheByKey.set(lastFetchedKey, { data: digestData, ts: lastFetchTs || Date.now() });
        }
      }
      if (desktopRpc.isAvailable() && (repoRoot || rcpt?.id)) {
        desktopRpc.maintenance.receipt.record({ mode: 'clear', ...(repoRoot ? { repoRoot } : {}), ...(rcpt?.id ? { receiptId: rcpt.id } : {}) }).catch(() => {});
      }
      sync();
    } else if (act === 'refresh') {
      await runBusy('refresh', L('刷新失败，请稍后重试', 'Refresh failed — try again'), () => refreshAfterMutation());
    } else if (act === 'remove-wt') {
      const worktreePath = attr(triggerEl, 'data-wt-path');
      const branch = attr(triggerEl, 'data-branch');
      const repoRoot = attr(triggerEl, 'data-repo-root');
      const wtKey = worktreePath || branch;
      if (!wtKey) return;
      await runBusy('remove-wt', L('清理工作树失败，请稍后重试', 'Failed to remove worktree — try again'), async () => {
        const ctx = resolveActiveContext();
        const res = await desktopRpc.maintenance.worktree.remove({ repoRoot: repoRoot || ctx.repoRoot, worktreePath, branch, ...(ctx.cid ? { activeCid: ctx.cid } : {}) });
        if (disposed) return;
        if (!res?.ok) { setStatus(mapWorktreeError(res?.reason || res?.error, res)); return; }
        pruneLocalWorktree(wtKey);
        digestCacheByKey.clear();
        const name = branch || basenameOfPath(worktreePath);
        setStatus(L(`已清理工作树 ${name}`, `Removed worktree ${name}`));
        if (res.digest?.ok) {
          const key = ctxKey(ctx);
          if (isCurrentCtx(key)) { storeDigest(key, res.digest); pruneLocalWorktree(wtKey); sync(); }
        } else {
          await refreshAfterMutation();
        }
      }, wtKey);
    } else if (act === 'archive') {
      const ctx = resolveActiveContext();
      const activeCid = ctx.cid;
      const isActiveCid = (id) => Boolean(id && (id === activeCid || (resolveActiveContext().cid && id === resolveActiveContext().cid)));
      const excludeCids = activeCid ? [activeCid] : [];
      const { normalized } = getRenderState(ctx);
      const selectedChats = (normalized?.staleChats || []).filter((c) => c.cid && !uncheckedChatIds.has(c.cid) && !isActiveCid(c.cid) && !recentlyArchivedUntil.has(c.cid));
      if (!selectedChats.length) { setStatus(L('暂无可归档对话', 'No eligible chats to archive')); return; }
      const cids = selectedChats.map((c) => c.cid);
      const titleByCid = new Map(selectedChats.map((c) => [c.cid, c.title]));
      const repoRoot = normalized?.scope?.repoRoot || ctx.repoRoot || '';
      const repoOpt = repoRoot ? { repoRoot } : {};
      const collectTitles = (ids) => Object.fromEntries(ids.map((id) => [id, titleByCid.get(id)]).filter(([, t]) => t));
      const finishArchiveSuccess = async (archivedIds, skippedList = []) => {
        localClearedReceiptId = '';
        pruneLocalStale(archivedIds);
        startUndoBanner({ cids: archivedIds, titles: collectTitles(archivedIds), repoRoot });
        lastFetchTs = Date.now();
        setStatus(formatArchiveSuccessStatus(archivedIds.length, skippedList));
        await refreshAfterMutation();
      };

      await runBusy('archive', L('归档失败，请稍后重试', 'Archive failed — try again'), async () => {
        const archiveBridge = window.__agClaudeUxBridge?.archiveConversation;
        let rendererAttemptedWithCandidates = false;
        let lastSkipped = [];
        if (typeof archiveBridge === 'function') {
          const vetted = await desktopRpc.maintenance.conversations.archive({ cids, dryRun: true, excludeCids, ...repoOpt });
          if (disposed) return;
          if (vetted && vetted.ok !== false) {
            lastSkipped = Array.isArray(vetted.skipped) ? vetted.skipped : [];
            const candidates = (Array.isArray(vetted.candidates) ? vetted.candidates : []).filter((id) => !isActiveCid(id));
            if (!candidates.length) { setStatus(formatAllSkippedStatus(lastSkipped)); await fetchDigest(true); return; }
            rendererAttemptedWithCandidates = true;
            const archived = [];
            for (const cid of candidates) {
              if (!isActiveCid(cid)) {
                try { if ((await archiveBridge(cid, true)) !== false) archived.push(cid); } catch {}
              }
            }
            if (disposed) return;
            if (archived.length > 0) {
              try { await desktopRpc.maintenance.receipt.record({ mode: 'archive', cids: archived, titles: collectTitles(archived), ...repoOpt }); } catch {}
              if (!disposed) await finishArchiveSuccess(archived, lastSkipped);
              return;
            }
          }
        }
        const res = await desktopRpc.maintenance.conversations.archive({ cids, excludeCids, ...repoOpt });
        if (disposed) return;
        const skipped = Array.isArray(res?.skipped) ? res.skipped : lastSkipped;
        const daemonArchived = Array.isArray(res?.archived) ? res.archived.filter(Boolean) : null;
        const retryMainMsg = L('归档未生效，请打开主窗口重试', 'Archive failed — retry in main window');
        if (res?.ok) {
          if (daemonArchived && daemonArchived.length === 0) {
            const noCandidates = !rendererAttemptedWithCandidates && ((Array.isArray(res.candidates) && res.candidates.length === 0) || (!Array.isArray(res.candidates) && skipped.length > 0));
            setStatus(noCandidates ? formatAllSkippedStatus(skipped) : retryMainMsg);
            return;
          }
          await finishArchiveSuccess(daemonArchived || cids, skipped);
          return;
        }
        if (rendererAttemptedWithCandidates) { setStatus(retryMainMsg); return; }
        setStatus(res?.reason === 'needs_window' ? L('需在活跃桌面窗口内执行', 'Open an active window to archive') : L('归档失败，请稍后重试', 'Archive failed — try again'));
      });
    } else if (act === 'undo-archive') {
      const ctx = resolveActiveContext();
      const { normalized, undoBannerVisible } = getRenderState(ctx);
      const target = undoBannerVisible ? undoBanner : normalized?.undoReceipt;
      const cids = target ? (target.cids || target.archivedIds || []).filter(Boolean) : [];
      if (!cids.length) return;
      const repoRoot = target?.repoRoot || normalized?.scope?.repoRoot || ctx.repoRoot || '';
      const repoOpt = repoRoot ? { repoRoot } : {};

      await runBusy('undo', L('撤销归档失败，请稍后重试', 'Undo archive failed — try again'), async () => {
        const archiveBridge = window.__agClaudeUxBridge?.archiveConversation;
        let restored = [];
        if (typeof archiveBridge === 'function') {
          for (const cid of cids) { try { if ((await archiveBridge(cid, false)) !== false) restored.push(cid); } catch {} }
          if (disposed) return;
          if (restored.length > 0) { try { await desktopRpc.maintenance.receipt.record({ mode: 'unarchive', cids: restored, ...repoOpt }); } catch {} }
        } else {
          const res = await desktopRpc.maintenance.conversations.unarchive({ cids, ...repoOpt });
          if (disposed) return;
          if (!res?.ok) {
            setStatus(res?.reason === 'needs_window' ? L('需在活跃桌面窗口内撤销归档', 'Open an active window to undo archive') : L('撤销归档失败，请稍后重试', 'Undo archive failed — try again'));
            return;
          }
          restored = Array.isArray(res.restored) ? res.restored.filter(Boolean) : Array.isArray(res.unarchived) ? res.unarchived.filter(Boolean) : cids;
        }
        if (disposed) return;
        if (!restored.length) { setStatus(L('撤销归档未生效，请重试', 'Undo did not take effect — try again')); return; }
        const restoredSet = new Set(restored);
        for (const id of restored) { recentlyArchivedUntil.delete(id); uncheckedChatIds.delete(id); }
        clearUndoBanner();
        if (Array.isArray(digestData?.undoReceipt?.archivedIds)) {
          const rem = digestData.undoReceipt.archivedIds.filter((id) => !restoredSet.has(id));
          digestData = { ...digestData, undoReceipt: rem.length ? { ...digestData.undoReceipt, archivedIds: rem } : null };
        }
        setStatus(L(`已恢复 ${restored.length} 个对话`, `Restored ${restored.length} chats`));
        await refreshAfterMutation();
      });
    } else if (act === 'distill') {
      const ctx = resolveActiveContext();
      const { normalized } = getRenderState(ctx);
      const firstRule = normalized?.ruleHealth?.[0] || null;
      const dirPath = normalized?.scope?.repoRoot || firstRule?.repoRoot || ctx.repoRoot || '';
      const projectId = normalized?.scope?.projectId || firstRule?.projectId || ctx.projectId || '';
      const projectName = normalized?.scope?.repoName || firstRule?.projectName || ctx.projectName || basenameOfPath(dirPath);
      if (!dirPath && !projectId) return;

      await runBusy('distill', L('规范整理扫描失败', 'Rule distill scan failed'), async () => {
        const res = await desktopRpc.project.learnPack.build({ projectId, projectName, dirPath, days: 14, lang: isZhUi() ? 'zh' : 'en' });
        if (disposed) return;
        if (!res?.ok) { setStatus(L('规范整理扫描失败', 'Rule distill scan failed')); return; }
        if (res.empty) { setStatus(L('暂无可整理的新增规范', 'No new rule candidates found')); return; }
        const launcher = window.__agClaudeUxBridge?.launchMilestoneHandoffChat;
        if (typeof launcher !== 'function') { setStatus(L('请在桌面窗口内执行规范整理', 'Open a desktop chat window to launch distill')); return; }
        const launchRes = await launcher({ projectId, repoRoot: dirPath, prompt: res.prompt, matchToken: '[agy-learn-pack:v1]' });
        if (disposed) return;
        setStatus(launchRes?.ok ? L('已发起规范整理会话', 'Rule distill session launched') : L('未能拉起整理会话', 'Could not launch distill session'));
        if (launchRes?.ok && launchRes.newConversationId) {
          desktopRpc.project.learnSession
            .record({ projectId, dirPath, cid: launchRes.newConversationId, packId: res.packId || '', watermarkMs: res.nextWatermarkMs || Date.now(), targetHashes: res.targetHashes || {} })
            .then(() => refreshAfterMutation({ forceWeekly: true }))
            .catch(() => {});
        }
      });
    }
  }

  function anchorCardInSections(sections) {
    if (!cardEl) {
      cardEl = el('section', 'ag-ov-card agy-digest-card', undefined, { id: CARD_ID, 'data-ov-card': 'digest', 'data-ag-i18n-ignore': '1' });
      markOwn(cardEl);
      cardEl.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('[data-agy-digest-action]');
        if (btn && !btn.disabled && cardEl?.contains(btn)) handleAction(btn.getAttribute('data-agy-digest-action'), btn);
      });
      cardEl.addEventListener('change', (e) => {
        const chk = e.target?.closest?.('[data-agy-digest-check]');
        if (!chk || !cardEl?.contains(chk)) return;
        const cid = attr(chk, 'data-agy-digest-check');
        if (!cid) return;
        if (chk.checked) uncheckedChatIds.delete(cid); else uncheckedChatIds.add(cid);
        renderCard();
      });
    }
    const usageCard = Array.from(sections.children || []).find((c) => c.id === 'agy-ov-usage-card') || null;
    anchorOverviewCard(sections, cardEl, usageCard);
  }

  function fetchDigest(force = false, ctxArg = null) {
    if (disposed || !desktopRpc.isAvailable()) return Promise.resolve(null);
    const ctx = ctxArg || resolveActiveContext();
    const key = ctxKey(ctx);
    if (fetchInFlight && inFlightKey === key && !force) return Promise.resolve(null);
    if (!force && digestData && lastFetchedKey === key && Date.now() - lastFetchTs < CACHE_TTL_MS) return Promise.resolve(digestData);
    const seq = ++fetchSeq;
    fetchInFlight = true;
    inFlightKey = key;
    if (cardEl) renderCard(ctx);
    return desktopRpc.maintenance.digest
      .get(buildScopePayload(ctx))
      .then((res) => {
        if (disposed || seq !== fetchSeq) return res;
        if (!isCurrentCtx(key) || (activeContextKey !== null && activeContextKey !== key)) return res;
        if (res?.ok) storeDigest(key, res);
        return res;
      })
      .catch(() => null)
      .finally(() => {
        if (seq === fetchSeq) { fetchInFlight = false; if (!disposed) sync(); }
      });
  }

  function applySections(sections, now = Date.now()) {
    if (!sections) { removeCardElement(); return; }
    const ctx = resolveActiveContext();
    const nextKey = ctxKey(ctx);
    const contextChanged = activeContextKey !== null && nextKey !== activeContextKey;
    if (contextChanged) {
      fetchSeq += 1; fetchInFlight = false; inFlightKey = '';
      activeContextKey = nextKey;
      expandedSections.clear(); otherWorkspacesOpen = false; statusText = '';
      const cached = digestCacheByKey.get(nextKey);
      if (cached && now - cached.ts < CACHE_TTL_MS) {
        digestData = cached.data; lastFetchedKey = nextKey; lastFetchTs = cached.ts;
      } else {
        digestData = null; lastFetchedKey = ''; lastFetchTs = 0;
      }
    } else if (activeContextKey === null) {
      activeContextKey = nextKey;
    }

    if (getRenderState(ctx, now).show) { anchorCardInSections(sections); renderCard(ctx); }
    else removeCardElement();

    if (!digestData || lastFetchedKey !== nextKey || now - lastFetchTs >= CACHE_TTL_MS) {
      fetchDigest(contextChanged || lastFetchedKey !== nextKey, ctx);
    }
  }

  const offStudioPrefs = studioPrefs?.subscribe?.((nextPrefs) => {
    if (disposed) return;
    if (nextPrefs?.maintenanceDigestEnabled === false) { removeCardElement(); return; }
    const curZh = isZhUi();
    if (curZh !== lastIsZh) { lastIsZh = curZh; if (cardEl) renderCard(); }
    sync();
  });

  const offOverviewRendered = bindWindowEvent('agy:overview-rendered', () => {
    if (disposed || !isEnabled()) { removeCardElement(); return; }
    const sections = document.getElementById('ag-claude-ov-sections');
    if (sections?.isConnected) applySections(sections);
  });

  function read(snapshot = null) {
    if (disposed) return null;
    if (!isEnabled()) return { enabled: false };
    if (!isOverviewPanelOpen(snapshot)) return { enabled: true, overviewOpen: false };
    return { enabled: true, overviewOpen: true, sections: document.getElementById('ag-claude-ov-sections'), curZh: snapshot ? snapshot.isZh : isZhUi(), now: snapshot ? snapshot.now : Date.now() };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    if (!plan.enabled) { removeCardElement(); return; }
    if (!plan.overviewOpen) return;
    if (plan.curZh !== lastIsZh) { lastIsZh = plan.curZh; if (cardEl) renderCard(); }
    applySections(plan.sections, plan.now);
  }

  function sync() { if (!disposed) write(null, read(null)); }
  function dispose() {
    if (disposed) return;
    disposed = true; fetchSeq += 1; digestCacheByKey.clear(); clearUndoBanner();
    offStudioPrefs?.(); offOverviewRendered(); removeCardElement();
  }

  return { topics: ['overview'], read, write, sync, dispose };
}
