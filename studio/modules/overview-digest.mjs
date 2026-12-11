/**
 * Workspace Hygiene v2 collapsible Overview card (`#agy-ov-digest-card`).
 * Pure-DOM, zero-DOM when disabled/snoozed/empty, strictly scoped to active workspace.
 */
import { markOwn, setAttr, setLeafText } from '../core/dom.mjs';
import { isZhUi, L } from '../core/env.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';

export const CARD_ID = 'agy-ov-digest-card';
const STORAGE_KEY = 'agy_studio_ov_digest_ui_v1';
const CACHE_TTL_MS = 60_000;
const UNDO_BANNER_MS = 10_000;
const MAX_VISIBLE_ROWS = 4;
const SVG_NS = 'http://www.w3.org/2000/svg';

const WT_ERROR_COPY = {
  worktree_dirty: ['工作树有未提交改动，已跳过清理', 'Worktree has uncommitted changes — skipped'],
  worktree_locked: ['工作树已锁定，无法清理', 'Worktree is locked — cannot remove'],
  worktree_not_merged: ['分支尚未合并到主干，拒绝清理', 'Branch is not merged — refused to remove'],
  worktree_active_in_conversation: ['工作树正被活跃对话占用，已跳过', 'Worktree is active in a chat — skipped'],
  worktree_active: ['工作树正被活跃对话占用，已跳过', 'Worktree is active in a chat — skipped'],
  worktree_running_conversation: ['工作树有运行中对话，已跳过清理', 'Worktree has a running chat — skipped'],
  cannot_remove_main_worktree: ['主工作树不可清理', 'Primary worktree cannot be removed'],
  worktree_main: ['主工作树不可清理', 'Primary worktree cannot be removed'],
  main_worktree: ['主工作树不可清理', 'Primary worktree cannot be removed'],
  protected_branch: ['受保护分支的工作树不可清理', 'Protected branch worktree cannot be removed'],
  worktree_protected_branch: ['受保护分支的工作树不可清理', 'Protected branch worktree cannot be removed'],
  branch_mismatch: ['分支状态已变更，请刷新后重试', 'Branch changed — refresh and try again'],
  worktree_bare: ['工作树状态异常，无法自动清理', 'Worktree state is unsupported — skipped'],
  worktree_detached: ['工作树处于游离 HEAD，无法自动清理', 'Detached HEAD worktree — skipped'],
  worktree_prunable: ['工作树目录已失效，请刷新后重试', 'Prunable worktree — refresh and try again'],
  worktree_not_found: ['工作树目录已不存在', 'Worktree directory no longer exists'],
  not_found: ['工作树目录已不存在', 'Worktree directory no longer exists'],
  unregistered_project_dir: ['工作树不在当前授权仓库范围内', 'Worktree is outside authorized repo'],
  not_git_repo: ['目录不是有效的 Git 仓库', 'Directory is not a Git repository'],
  unauthorized_repo: ['工作树不在当前授权仓库范围内', 'Worktree is outside authorized repo'],
  path_outside_project: ['工作树不在当前授权仓库范围内', 'Worktree is outside authorized repo'],
  out_of_scope: ['工作树不在当前授权仓库范围内', 'Worktree is outside authorized repo'],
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
  out_of_scope: ['其他工作区', 'other workspace'],
  cross_repo: ['其他工作区', 'other workspace'],
  subagent: ['子任务', 'subagent'],
};

function el(tag, className, text, attrs) {
  const node = tag === 'svg' || tag === 'path' ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
  if (className) setAttr(node, 'class', className);
  if (text !== undefined) setLeafText(node, text);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) setAttr(node, k, v);
    }
  }
  return node;
}

function basenameOfPath(p) {
  const clean = String(p || '').trim().replace(/[\\/]+$/, '');
  if (!clean) return '';
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

function joinDocPath(repoRoot, doc) {
  const rawDoc = String(doc || '').trim();
  if (!rawDoc) return '';
  if (rawDoc.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rawDoc)) return rawDoc;
  const root = String(repoRoot || '').trim().replace(/[\\/]+$/, '');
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
  try { bridgeCid = String(bridge?.getActiveConversationId?.() || '').trim(); } catch {}
  const routeCid = String(window?.location?.pathname || '').match(/\/(?:c|conversation)\/([^/?#]+)/i)?.[1] || '';
  return {
    cid: String(ctx?.cid || '').trim() || bridgeCid || routeCid,
    repoRoot: String(ctx?.repoRoot || '').trim(),
    projectId: String(ctx?.projectId || '').trim(),
    projectName: String(ctx?.projectName || '').trim(),
  };
}

function buildScopePayload(ctx, extra = null) {
  const payload = {};
  if (ctx?.repoRoot) payload.repoRoot = ctx.repoRoot;
  if (ctx?.cid) payload.activeCid = ctx.cid;
  if (extra) Object.assign(payload, extra);
  return payload;
}

function buildChevronSvg(isOpen) {
  const svg = el('svg', 'ag-ov-chev', undefined, {
    'data-open': isOpen ? 'true' : 'false',
    width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none',
    stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  });
  svg.appendChild(el('path', '', undefined, { d: 'M4.5 2.5L8 6L4.5 9.5' }));
  return svg;
}

function buildRefreshSvg(spinning) {
  const svg = el('svg', spinning ? 'ag-ov-spinning' : '', undefined, {
    width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  });
  svg.appendChild(el('path', '', undefined, { d: 'M13.5 8a5.5 5.5 0 1 1-1.35-3.6' }));
  svg.appendChild(el('path', '', undefined, { d: 'M13.5 2.5v2.8h-2.8' }));
  return svg;
}

function mapWorktreeError(errCode, res = null) {
  const obj = res && typeof res === 'object' ? res : (errCode && typeof errCode === 'object' ? errCode : null);
  const code = String(typeof errCode === 'string' ? errCode : (obj?.reason || obj?.error || '')).trim();
  if (code === 'has_ignored_files') {
    const samples = Array.isArray(obj?.ignoredPaths)
      ? obj.ignoredPaths.map((p) => String(p || '').trim()).filter(Boolean).slice(0, 3).join(', ')
      : '';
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
    const code = String(entry?.reason || '').trim();
    const pair = SKIP_REASON_COPY[code];
    const label = pair ? L(pair[0], pair[1]) : (code || L('不满足条件', 'ineligible'));
    if (!seen.has(label)) { seen.add(label); labels.push(label); }
  }
  return labels.slice(0, 3).join(L('、', ', '));
}

function isAllRecentlyActive(skipped) {
  return Array.isArray(skipped) && skipped.length > 0 && skipped.every((entry) => String(entry?.reason || '').trim() === 'recently_active');
}

function formatAllSkippedStatus(skipped) {
  const list = Array.isArray(skipped) ? skipped : [];
  if (!list.length) return L('暂无可归档对话', 'No eligible chats to archive');
  if (isAllRecentlyActive(list)) {
    return L('所选对话近期已重新活跃，已跳过归档', 'Selected chats became active recently — skipped');
  }
  const skipTxt = formatSkippedReasons(list);
  return skipTxt
    ? L(`已跳过 ${list.length} 项：${skipTxt}`, `Skipped ${list.length}: ${skipTxt}`)
    : L('暂无可归档对话', 'No eligible chats to archive');
}

function formatArchiveSuccessStatus(archivedCount, skippedList = []) {
  const baseMsg = L(`已归档 ${archivedCount} 个对话`, `Archived ${archivedCount} chats`);
  const list = Array.isArray(skippedList) ? skippedList : [];
  if (!list.length) return baseMsg;
  if (isAllRecentlyActive(list)) {
    return L(
      `已归档 ${archivedCount} 个对话（跳过 ${list.length} 个近期活跃）`,
      `Archived ${archivedCount} chats (${list.length} skipped: recently active)`
    );
  }
  const skipTxt = formatSkippedReasons(list);
  return skipTxt
    ? `${baseMsg}${L(`（已跳过 ${list.length} 项：${skipTxt}）`, ` (${list.length} skipped: ${skipTxt})`)}`
    : baseMsg;
}

function getUndoReceiptId(receipt) {
  if (!receipt || typeof receipt !== 'object') return '';
  return String(receipt.id || '').trim() || `${String(receipt.repoRoot || '').trim()}:${(receipt.archivedIds || []).join(',')}`;
}

function normalizeOtherWorkspaces(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawRepos = Array.isArray(raw.repos) ? raw.repos : Array.isArray(raw.workspaces) ? raw.workspaces : [];
  const repos = rawRepos
    .filter((r) => r && typeof r === 'object')
    .map((r) => {
      const repoRoot = String(r.repoRoot || r.canonicalRepoRoot || r.dirPath || '').trim();
      const projectId = String(r.projectId || r.id || '').trim();
      const projectName = String(r.projectName || r.name || basenameOfPath(repoRoot) || projectId).trim();
      const count = Number(r.itemCount ?? r.count ?? r.actionableCount ?? 0) || 0;
      return { projectId, projectName, repoRoot, count };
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
  const archivedIds = Array.isArray(raw.archivedIds) ? raw.archivedIds.map((x) => String(x || '').trim()).filter(Boolean) : [];
  if (!archivedIds.length) return null;
  return {
    id: String(raw.id || '').trim(),
    repoRoot: String(raw.repoRoot || raw.canonicalRepoRoot || '').trim(),
    archivedIds,
    titles: raw.titles && typeof raw.titles === 'object' ? raw.titles : {},
    expiresAtMs,
  };
}

function buildSectionShell(title, count, rightNode = null) {
  const sec = el('div', 'agy-digest-sec');
  const hdr = el('div', 'agy-digest-sec-hdr');
  const left = el('div', 'agy-digest-sec-hdr-l');
  left.appendChild(el('span', 'agy-digest-sec-title', title));
  left.appendChild(el('span', 'agy-digest-sec-cnt ag-ov-tabular', String(count)));
  hdr.appendChild(left);
  if (rightNode) hdr.appendChild(rightNode);
  sec.appendChild(hdr);
  const list = el('div', 'agy-digest-list');
  sec.appendChild(list);
  return { sec, list };
}

export function createOverviewDigestRuntime({ studioPrefs } = {}) {
  let disposed = false, cardEl = null, statusEl = null, digestData = null;
  let fetchInFlight = false, inFlightKey = '', lastFetchedKey = '', fetchSeq = 0, lastFetchTs = 0;
  let lastIsZh = isZhUi(), lastRenderSig = '', statusText = '', busyAction = '', busyTarget = '';
  let activeContextKey = null, activeRepoRoot = '', undoBanner = null, undoTimer = null, otherWorkspacesOpen = false;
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

  const storeDigest = (key, data, ts = Date.now()) => {
    digestData = data;
    lastFetchedKey = key;
    pruneLocalStale();
    pruneLocalWorktree('');
    lastFetchTs = ts;
    if (key) {
      if (digestCacheByKey.has(key)) digestCacheByKey.delete(key);
      digestCacheByKey.set(key, { data: digestData, ts });
      while (digestCacheByKey.size > 16) {
        digestCacheByKey.delete(digestCacheByKey.keys().next().value);
      }
    }
  };

  const isEnabled = () => studioPrefs?.get?.()?.maintenanceDigestEnabled !== false;

  const pruneExpiredCaches = (now = Date.now()) => {
    for (const [id, exp] of recentlyArchivedUntil) if (exp <= now) recentlyArchivedUntil.delete(id);
    for (const [wt, exp] of recentlyRemovedWtUntil) if (exp <= now) recentlyRemovedWtUntil.delete(wt);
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
      repoRoot: String(repoRoot || '').trim(),
      expiresAt: Date.now() + UNDO_BANNER_MS,
    };
    undoTimer = setTimeout(() => {
      undoTimer = null;
      undoBanner = null;
      if (!disposed) sync();
    }, UNDO_BANNER_MS);
    undoTimer?.unref?.();
  };

  const isUndoBannerVisible = (ctx = resolveActiveContext(), now = Date.now()) => {
    if (!undoBanner || !undoBanner.cids.length) return false;
    if (now >= undoBanner.expiresAt) { clearUndoBanner(); return false; }
    if (ctx?.repoRoot && undoBanner.repoRoot && ctx.repoRoot !== undoBanner.repoRoot) return false;
    return true;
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

  const pruneLocalStale = (doneIds = []) => {
    const now = Date.now();
    pruneExpiredCaches(now);
    for (const id of Array.isArray(doneIds) ? doneIds : []) {
      if (id) { recentlyArchivedUntil.set(id, now + CACHE_TTL_MS); uncheckedChatIds.delete(id); }
    }
    if (!recentlyArchivedUntil.size || !digestData) return;
    if (Array.isArray(digestData.staleChats)) digestData.staleChats = digestData.staleChats.filter((c) => !recentlyArchivedUntil.has(c?.cid || c?.id));
    if (Array.isArray(digestData.scoped?.staleChats)) digestData.scoped.staleChats = digestData.scoped.staleChats.filter((c) => !recentlyArchivedUntil.has(c?.cid || c?.id));
  };

  const pruneLocalWorktree = (wtKey) => {
    const now = Date.now();
    pruneExpiredCaches(now);
    if (wtKey) recentlyRemovedWtUntil.set(wtKey, now + CACHE_TTL_MS);
    if (!recentlyRemovedWtUntil.size || !digestData) return;
    const keep = (wt) => {
      const p = String(wt?.worktreePath || wt?.path || wt?.realPath || wt?.branch || '').trim();
      return !p || !recentlyRemovedWtUntil.has(p);
    };
    if (Array.isArray(digestData.orphanWorktrees)) digestData.orphanWorktrees = digestData.orphanWorktrees.filter(keep);
    if (Array.isArray(digestData.scoped?.orphanWorktrees)) digestData.scoped.orphanWorktrees = digestData.scoped.orphanWorktrees.filter(keep);
  };

  function normalizeDigest(data, ctx = resolveActiveContext(), now = Date.now()) {
    pruneExpiredCaches(now);
    const activeCid = String(ctx?.cid || '').trim();
    const hasScoped = Boolean(data && typeof data.scoped === 'object' && data.scoped !== null);
    const rawScope = data?.scope && typeof data.scope === 'object' ? data.scope : {};
    const topRepoRoot = String(rawScope.repoRoot || rawScope.canonicalRepoRoot || data?.activeRepoRoot || data?.canonicalRepoRoot || '').trim();
    const topProjectId = String(rawScope.projectId || data?.activeProjectId || '').trim();
    const topProjectName = String(rawScope.projectName || data?.activeProjectName || '').trim();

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
      const doc = String(item.doc || item.ruleDoc || item.sourceFile || item.file || '').trim();
      const line = Number(item.line || item.lineNumber || 0) || 0;
      const target = String(item.target || item.missingPath || item.relPath || item.path || '').trim();
      if (!doc || !target) continue;
      const fp = String(item.fingerprint || item.id || '').trim() || fallbackRotFp(doc, line, target);
      if (seenRuleFp.has(fp) || localDismissedFps.has(fp)) continue;
      seenRuleFp.add(fp);
      const repoRoot = String(item.repoRoot || item.canonicalRepoRoot || parent?.repoRoot || topRepoRoot || ctx?.repoRoot || '').trim();
      ruleHealth.push({
        fingerprint: fp, doc, line, target, repoRoot,
        projectName: String(item.projectName || parent?.projectName || topProjectName || ctx?.projectName || basenameOfPath(repoRoot)).trim(),
        projectId: String(item.projectId || parent?.projectId || topProjectId || ctx?.projectId || '').trim(),
        absDocPath: String(item.absDocPath || item.docPath || '').trim() || joinDocPath(repoRoot, doc),
      });
    }

    const rawTrees = hasScoped ? data.scoped.orphanWorktrees : data?.orphanWorktrees;
    const orphanWorktrees = [];
    const seenWt = new Set();
    for (const wt of Array.isArray(rawTrees) ? rawTrees : []) {
      if (!wt || typeof wt !== 'object') continue;
      const worktreePath = String(wt.worktreePath || wt.path || wt.realPath || '').trim();
      const branch = String(wt.branch || '').trim();
      const wtKey = worktreePath || branch;
      if (!wtKey) continue;
      const fp = String(wt.fingerprint || wt.id || '').trim() || `wt:${wtKey}`;
      if (seenWt.has(wtKey) || localDismissedFps.has(fp) || recentlyRemovedWtUntil.has(wtKey)) continue;
      seenWt.add(wtKey);
      orphanWorktrees.push({
        fingerprint: fp,
        repoRoot: String(wt.repoRoot || wt.canonicalRepoRoot || topRepoRoot || ctx?.repoRoot || '').trim(),
        worktreePath,
        branch: branch || basenameOfPath(worktreePath),
        mergeKind: String(wt.mergeKind || '').trim().toLowerCase(),
      });
    }

    const rawChats = hasScoped ? data.scoped.staleChats : data?.staleChats;
    const staleChats = [];
    const seenCid = new Set();
    for (const c of Array.isArray(rawChats) ? rawChats : []) {
      if (!c || typeof c !== 'object') continue;
      const cid = String(c.cid || c.id || '').trim();
      if (!cid || seenCid.has(cid) || (activeCid && cid === activeCid) || recentlyArchivedUntil.has(cid)) continue;
      const fp = String(c.fingerprint || c.id || '').trim() || `chat:${cid}`;
      if (localDismissedFps.has(fp)) continue;
      seenCid.add(cid);
      staleChats.push({
        fingerprint: fp, cid,
        title: String(c.title || c.summary || cid).trim(),
        reason: String(c.reason || 'stale').trim(),
        branch: String(c.branch || '').trim(),
        repoRoot: String(c.repoRoot || c.canonicalRepoRoot || topRepoRoot || ctx?.repoRoot || '').trim(),
        ageDays: Math.max(0, Number(c.ageDays || 0) || 0),
      });
    }

    const scopeRepoRoot = String(
      topRepoRoot || ruleHealth[0]?.repoRoot || orphanWorktrees[0]?.repoRoot || staleChats[0]?.repoRoot || ctx?.repoRoot || ''
    ).trim();
    const rawUndoReceipt = normalizeUndoReceipt(data?.undoReceipt, now);
    const undoReceipt = rawUndoReceipt && localClearedReceiptId && getUndoReceiptId(rawUndoReceipt) === localClearedReceiptId
      ? null
      : rawUndoReceipt;
    return {
      ruleHealth, orphanWorktrees, staleChats,
      visibleCount: ruleHealth.length + orphanWorktrees.length + staleChats.length,
      scope: {
        repoRoot: scopeRepoRoot,
        projectId: String(topProjectId || ruleHealth[0]?.projectId || ctx?.projectId || '').trim(),
        repoName: String(topProjectName || ruleHealth[0]?.projectName || ctx?.projectName || basenameOfPath(scopeRepoRoot) || '').trim(),
      },
      otherWorkspaces: normalizeOtherWorkspaces(data?.otherWorkspaces),
      undoReceipt,
    };
  }

  function shouldShowCard(view, undoBannerVisible) {
    if (!isEnabled() || !digestData || digestData.ok === false || digestData.enabled === false || digestData.snoozed) return false;
    const hasPersistedUndo = Boolean(view?.undoReceipt?.archivedIds?.length > 0);
    return Boolean((view?.visibleCount || 0) > 0 || undoBannerVisible || hasPersistedUndo);
  }

  function getRenderState(ctx = resolveActiveContext(), now = Date.now()) {
    const reqKey = `${ctx?.repoRoot || ''}|${ctx?.cid || ''}`;
    if (
      !isEnabled() ||
      !digestData ||
      (lastFetchedKey && reqKey && lastFetchedKey !== reqKey) ||
      digestData.ok === false ||
      digestData.enabled === false ||
      digestData.snoozed
    ) {
      return { show: false, normalized: null, undoBannerVisible: false, hasPersistedUndo: false, undoOnly: false };
    }
    const normalized = normalizeDigest(digestData, ctx, now);
    const undoBannerVisible = isUndoBannerVisible(ctx, now);
    const hasPersistedUndo = Boolean(normalized?.undoReceipt?.archivedIds?.length > 0);
    const show = shouldShowCard(normalized, undoBannerVisible);
    const undoOnly = show && normalized.visibleCount === 0 && !undoBannerVisible && hasPersistedUndo;
    return { show, normalized, undoBannerVisible, hasPersistedUndo, undoOnly };
  }

  function appendMoreIfNeeded(sec, key, totalCount) {
    if (totalCount <= MAX_VISIBLE_ROWS) return;
    const isExpanded = expandedSections.has(key);
    sec.appendChild(el(
      'button',
      'agy-digest-more',
      isExpanded ? L('收起', 'Show less') : L(`展开其余 ${totalCount - MAX_VISIBLE_ROWS} 项`, `Show ${totalCount - MAX_VISIBLE_ROWS} more`),
      { type: 'button', 'data-agy-digest-action': 'toggle-section', 'data-section': key }
    ));
  }

  function renderDismissButton(fp) {
    const lbl = L('忽略', 'Dismiss');
    const btn = el('button', 'agy-digest-dismiss', '×', {
      type: 'button', 'data-agy-digest-action': 'dismiss', 'data-fp': fp, 'aria-label': lbl, title: lbl,
    });
    btn.disabled = Boolean(busyAction);
    return btn;
  }

  function renderDismissUndoButton() {
    const lbl = L('忽略撤销', 'Dismiss undo');
    const btn = el('button', 'agy-digest-dismiss', '×', {
      type: 'button', 'data-agy-digest-action': 'dismiss-undo', 'aria-label': lbl, title: lbl,
    });
    btn.disabled = Boolean(busyAction);
    return btn;
  }

  function renderCard(ctx = resolveActiveContext()) {
    if (!cardEl) return;
    const state = getRenderState(ctx);
    if (!state.show || !state.normalized) { removeCardElement(); return; }
    const { normalized, undoBannerVisible, hasPersistedUndo, undoOnly } = state;
    const { ruleHealth, orphanWorktrees, staleChats, visibleCount, scope, otherWorkspaces, undoReceipt } = normalized;
    const selectedCount = staleChats.reduce((n, c) => n + (uncheckedChatIds.has(c.cid) ? 0 : 1), 0);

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
      const n = undoReceipt.archivedIds.length;
      const strip = el('div', 'agy-digest-undo-footer');
      const undoFootTxt = L(`最近归档 ${n} 项`, `Recently archived ${n}`);
      strip.appendChild(el('span', 'agy-digest-undo-footer-text', undoFootTxt, { title: undoFootTxt }));
      const ctrl = el('div', 'agy-digest-undo-footer-ctrl');
      const undoBtn = el('button', 'agy-digest-link-btn', busyAction === 'undo' ? L('恢复中…', 'Undoing…') : L('撤销', 'Undo'), {
        type: 'button', 'data-agy-digest-action': 'undo-archive',
      });
      undoBtn.disabled = Boolean(busyAction);
      ctrl.appendChild(undoBtn);
      ctrl.appendChild(renderDismissUndoButton());
      strip.appendChild(ctrl);
      const nodes = [strip];
      if (statusText) {
        statusEl = el('div', 'agy-digest-status ag-ov-muted', statusText);
        nodes.push(statusEl);
      } else {
        statusEl = null;
      }
      cardEl.replaceChildren(...nodes);
      return;
    }
    cardEl.removeAttribute('data-agy-digest-mode');

    const toggleBtn = el('button', 'ag-ov-hdr-toggle', undefined, { type: 'button', 'data-agy-digest-action': 'toggle', 'aria-expanded': open ? 'true' : 'false' });
    toggleBtn.appendChild(buildChevronSvg(open));
    toggleBtn.appendChild(el('span', 'agy-digest-hdr-title', L('工作区整理', 'Workspace Hygiene')));

    const refreshLbl = L('刷新工作区整理', 'Refresh workspace hygiene');
    const refreshBtn = el('button', 'ag-ov-icon-btn agy-digest-refresh', undefined, {
      type: 'button', 'data-agy-digest-action': 'refresh', title: refreshLbl, 'aria-label': refreshLbl,
    });
    refreshBtn.disabled = Boolean(busyAction || fetchInFlight);
    refreshBtn.appendChild(buildRefreshSvg(busyAction === 'refresh' || fetchInFlight));

    const hdrRight = el('div', 'agy-digest-hdr-right');
    hdrRight.appendChild(refreshBtn);
    if (visibleCount > 0) hdrRight.appendChild(el('span', 'agy-digest-count ag-ov-tabular', String(visibleCount)));

    const hdr = el('div', 'ag-ov-card-hdr');
    hdr.appendChild(toggleBtn);
    hdr.appendChild(hdrRight);

    const nodes = [hdr];
    if (open) {
      const body = el('div', 'ag-ov-card-body agy-digest-body');

      if (undoBannerVisible) {
        const n = undoBanner.cids.length;
        const bar = el('div', 'agy-digest-undo');
        const undoBarTxt = L(`已归档 ${n} 项`, `Archived ${n}`);
        bar.appendChild(el('span', 'agy-digest-undo-text', undoBarTxt, { title: undoBarTxt }));
        const undoBtn = el('button', 'agy-digest-link-btn', busyAction === 'undo' ? L('恢复中…', 'Undoing…') : L('撤销', 'Undo'), {
          type: 'button', 'data-agy-digest-action': 'undo-archive',
        });
        undoBtn.disabled = Boolean(busyAction);
        bar.appendChild(undoBtn);
        body.appendChild(bar);
      }

      if (ruleHealth.length > 0) {
        const { sec, list } = buildSectionShell(L('规范过期路径', 'Stale Rule Paths'), ruleHealth.length);
        for (const item of expandedSections.has('rule') ? ruleHealth : ruleHealth.slice(0, MAX_VISIBLE_ROWS)) {
          const row = el('div', 'agy-digest-item', undefined, { 'data-agy-digest-item': '1', 'data-agy-digest-kind': 'rule', 'data-agy-digest-fp': item.fingerprint });
          const primary = `${item.doc}${item.line ? `:${item.line}` : ''}`;
          const mainBtn = el('button', 'agy-digest-item-btn agy-digest-item-main', undefined, {
            type: 'button', 'data-agy-digest-action': 'reveal-rule', 'data-path': item.absDocPath, 'data-dir-path': item.repoRoot, title: `${primary} → ${item.target}`,
          });
          const rotTargetTxt = `→ ${item.target}`;
          mainBtn.appendChild(el('span', 'agy-digest-item-title agy-digest-mono', primary, { title: primary }));
          mainBtn.appendChild(el('span', 'agy-digest-item-meta agy-digest-mono', rotTargetTxt, { title: item.target }));
          row.appendChild(mainBtn);
          row.appendChild(renderDismissButton(item.fingerprint));
          list.appendChild(row);
        }
        appendMoreIfNeeded(sec, 'rule', ruleHealth.length);
        const repoLabel = scope.repoName || L('当前工作区', 'this workspace');
        const distillLabel = busyAction === 'distill' ? L('扫描中…', 'Scanning…') : L(`为 ${repoLabel} 发起规范整理`, `Distill Rules for ${repoLabel}`);
        const distillBtn = el('button', 'agy-digest-btn is-full', distillLabel, {
          type: 'button', 'data-agy-digest-action': 'distill', title: distillLabel,
        });
        distillBtn.disabled = Boolean(busyAction);
        const actWrap = el('div', 'agy-digest-sec-act');
        actWrap.appendChild(distillBtn);
        sec.appendChild(actWrap);
        body.appendChild(sec);
      }

      if (orphanWorktrees.length > 0) {
        const { sec, list } = buildSectionShell(L('已合并工作树', 'Merged Worktrees'), orphanWorktrees.length);
        for (const wt of expandedSections.has('worktree') ? orphanWorktrees : orphanWorktrees.slice(0, MAX_VISIBLE_ROWS)) {
          const row = el('div', 'agy-digest-item', undefined, { 'data-agy-digest-item': '1', 'data-agy-digest-kind': 'worktree', 'data-agy-digest-fp': wt.fingerprint });
          const info = el('div', 'agy-digest-item-main', undefined, { title: wt.worktreePath || wt.branch });
          const wtMeta = wt.mergeKind === 'squash'
            ? L('Squash 已合并 · 干净（保留分支）', 'Squash-merged · clean (keeps branch)')
            : L('已合并 · 干净（保留分支）', 'Merged · clean (keeps branch)');
          info.appendChild(el('span', 'agy-digest-item-title agy-digest-mono', wt.branch, { title: wt.worktreePath ? `${wt.branch} (${wt.worktreePath})` : wt.branch }));
          info.appendChild(el('span', 'agy-digest-item-meta', wtMeta, { title: wtMeta }));
          const isThisBusy = busyAction === 'remove-wt' && busyTarget === (wt.worktreePath || wt.branch);
          const cleanBtn = el('button', 'agy-digest-chip-btn', isThisBusy ? L('清理中…', 'Cleaning…') : L('清理', 'Clean'), {
            type: 'button', 'data-agy-digest-action': 'remove-wt', 'data-wt-path': wt.worktreePath, 'data-branch': wt.branch, 'data-repo-root': wt.repoRoot,
          });
          cleanBtn.disabled = Boolean(busyAction);
          const ctrl = el('div', 'agy-digest-item-ctrl');
          ctrl.appendChild(cleanBtn);
          ctrl.appendChild(renderDismissButton(wt.fingerprint));
          row.appendChild(info);
          row.appendChild(ctrl);
          list.appendChild(row);
        }
        appendMoreIfNeeded(sec, 'worktree', orphanWorktrees.length);
        body.appendChild(sec);
      }

      if (staleChats.length > 0) {
        const toggleAllBtn = el(
          'button', 'agy-digest-link-btn',
          selectedCount === staleChats.length ? L('取消全选', 'Clear') : L('全选', 'Select all'),
          { type: 'button', 'data-agy-digest-action': 'toggle-all-chats' }
        );
        toggleAllBtn.disabled = Boolean(busyAction);
        const { sec, list } = buildSectionShell(L('可归档对话', 'Finished Chats'), staleChats.length, toggleAllBtn);
        for (const chat of expandedSections.has('chat') ? staleChats : staleChats.slice(0, MAX_VISIBLE_ROWS)) {
          const row = el('div', 'agy-digest-item', undefined, { 'data-agy-digest-item': '1', 'data-agy-digest-kind': 'chat', 'data-agy-digest-fp': chat.fingerprint });
          const isChecked = !uncheckedChatIds.has(chat.cid);
          const chk = el('input', 'agy-digest-chk', undefined, { type: 'checkbox', 'data-agy-digest-check': chat.cid, 'aria-label': chat.title || chat.cid });
          chk.checked = isChecked;
          if (isChecked) setAttr(chk, 'checked', '');
          chk.disabled = Boolean(busyAction);
          const info = el('div', 'agy-digest-item-main');
          const openBtn = el('button', 'agy-digest-item-btn agy-digest-item-title', chat.title || chat.cid, {
            type: 'button', 'data-agy-digest-action': 'open-chat', 'data-cid': chat.cid,
            title: chat.branch ? `${chat.title || chat.cid} (${chat.branch})` : (chat.title || chat.cid),
          });
          info.appendChild(openBtn);
          const chatMeta = chat.reason === 'merged'
            ? L(`已合并 · ${chat.ageDays} 天前`, `Merged · ${chat.ageDays}d ago`)
            : L(`沉寂 ${chat.ageDays} 天`, `Idle ${chat.ageDays}d`);
          info.appendChild(el('span', 'agy-digest-item-meta', chatMeta, { title: chatMeta }));
          row.appendChild(chk);
          row.appendChild(info);
          row.appendChild(renderDismissButton(chat.fingerprint));
          list.appendChild(row);
        }
        appendMoreIfNeeded(sec, 'chat', staleChats.length);
        const archiveBtn = el(
          'button', 'agy-digest-btn is-primary is-full',
          busyAction === 'archive' ? L('归档中…', 'Archiving…') : L(`归档已选 (${selectedCount})`, `Archive Selected (${selectedCount})`),
          { type: 'button', 'data-agy-digest-action': 'archive' }
        );
        archiveBtn.disabled = Boolean(busyAction) || selectedCount === 0;
        const actWrap = el('div', 'agy-digest-sec-act');
        actWrap.appendChild(archiveBtn);
        sec.appendChild(actWrap);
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
          const undoRow = el('div', 'agy-digest-undo-footer');
          const undoLinkTxt = L(`最近归档 ${n} 项 · 撤销`, `Recently archived ${n} · Undo`);
          const undoLink = el('button', 'agy-digest-footer-link', undoLinkTxt, {
            type: 'button', 'data-agy-digest-action': 'undo-archive', title: undoLinkTxt,
          });
          undoLink.disabled = Boolean(busyAction);
          undoRow.appendChild(undoLink);
          undoRow.appendChild(renderDismissUndoButton());
          footer.appendChild(undoRow);
        }
        if (showOtherWs) {
          const { repoCount, itemCount, repos } = otherWorkspaces;
          const otherWsTxt = L(`其他 ${repoCount} 个工作区 · ${itemCount} 项`, `${repoCount} other workspace${repoCount > 1 ? 's' : ''} · ${itemCount} items`);
          footer.appendChild(el('button', 'agy-digest-footer-link', otherWsTxt, {
            type: 'button', 'data-agy-digest-action': 'other-workspaces', title: otherWsTxt,
            ...(repos.length > 1 ? { 'aria-expanded': otherWorkspacesOpen ? 'true' : 'false' } : {}),
          }));
          if (repos.length > 1 && otherWorkspacesOpen) {
            const wsList = el('div', 'agy-digest-other-list');
            for (const repo of repos) {
              const wsBtn = el('button', 'agy-digest-other-btn', undefined, {
                type: 'button', 'data-agy-digest-action': 'open-project', 'data-project-id': repo.projectId, title: repo.repoRoot || repo.projectName,
              });
              const wsLabel = `${repo.projectName} (${repo.count}) ↗`;
              wsBtn.appendChild(el('span', 'agy-digest-other-name', wsLabel, { title: repo.repoRoot || wsLabel }));
              wsList.appendChild(wsBtn);
            }
            footer.appendChild(wsList);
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
      if (!disposed) {
        if (!getRenderState().show) sync();
        else if (cardEl) renderCard();
      }
    }
  }

  async function refreshAfterMutation(extra = null) {
    digestCacheByKey.clear();
    const ctx = resolveActiveContext();
    const key = `${ctx.repoRoot}|${ctx.cid}`;
    const refreshed = await desktopRpc.maintenance.digest.refresh(buildScopePayload(ctx, { force: true, ...(extra || {}) }));
    if (disposed) return;
    const curCtx = resolveActiveContext();
    if (`${curCtx.repoRoot}|${curCtx.cid}` !== key) return;
    if (refreshed?.ok) {
      storeDigest(key, refreshed);
      sync();
    } else {
      await fetchDigest(true, ctx);
    }
  }

  async function handleAction(act, triggerEl) {
    if (act === 'toggle') {
      open = !open;
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ open })); } catch {}
      renderCard();
      return;
    }
    if (act === 'toggle-section') {
      const secKey = String(triggerEl?.getAttribute('data-section') || '').trim();
      if (!secKey) return;
      if (expandedSections.has(secKey)) expandedSections.delete(secKey); else expandedSections.add(secKey);
      renderCard();
      return;
    }
    if (act === 'toggle-all-chats') {
      const chats = getRenderState().normalized?.staleChats || [];
      if (!chats.length) return;
      const allSelected = chats.every((c) => !uncheckedChatIds.has(c.cid));
      for (const c of chats) { if (allSelected) uncheckedChatIds.add(c.cid); else uncheckedChatIds.delete(c.cid); }
      renderCard();
      return;
    }
    if (act === 'open-chat') {
      const cid = String(triggerEl?.getAttribute('data-cid') || '').trim();
      const opener = window.__agClaudeUxBridge?.openConversationFromProject || window.__agClaudeUxBridge?.openConversation;
      if (cid && typeof opener === 'function') opener(cid);
      return;
    }
    if (act === 'reveal-rule') {
      const targetPath = String(triggerEl?.getAttribute('data-path') || '').trim();
      const dirPath = String(triggerEl?.getAttribute('data-dir-path') || '').trim();
      if (!targetPath || !desktopRpc.isAvailable()) return;
      const res = await desktopRpc.host.file.reveal({ targetPath, ...(dirPath ? { dirPath } : {}) });
      if (!disposed && res?.ok === false) setStatus(L('无法定位该文件', 'Could not reveal file'));
      return;
    }
    if (act === 'other-workspaces') {
      const repos = getRenderState().normalized?.otherWorkspaces?.repos || [];
      if (repos.length === 1) {
        if (repos[0]?.projectId) window.__agClaudeUxBridge?.openProjectById?.(repos[0].projectId);
      } else if (repos.length > 1) {
        otherWorkspacesOpen = !otherWorkspacesOpen;
        renderCard();
      }
      return;
    }
    if (act === 'open-project') {
      const pid = String(triggerEl?.getAttribute('data-project-id') || '').trim();
      if (pid) window.__agClaudeUxBridge?.openProjectById?.(pid);
      return;
    }
    if (act === 'dismiss') {
      if (busyAction) return;
      const fp = String(triggerEl?.getAttribute('data-fp') || '').trim();
      if (!fp) return;
      localDismissedFps.add(fp);
      digestCacheByKey.clear();
      sync();
      if (desktopRpc.isAvailable()) {
        const ctx = resolveActiveContext();
        const key = `${ctx.repoRoot}|${ctx.cid}`;
        desktopRpc.maintenance.item.dismiss({ fingerprint: fp, ...buildScopePayload(ctx) }).then((res) => {
          const curCtx = resolveActiveContext();
          if (!disposed && `${curCtx.repoRoot}|${curCtx.cid}` === key && res?.digest?.ok) {
            storeDigest(key, res.digest);
            sync();
          }
        }).catch(() => {});
      }
      return;
    }
    if (act === 'dismiss-undo') {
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
        desktopRpc.maintenance.receipt.record({
          mode: 'clear',
          ...(repoRoot ? { repoRoot } : {}),
          ...(rcpt?.id ? { receiptId: rcpt.id } : {}),
        }).catch(() => {});
      }
      sync();
      return;
    }
    if (act === 'refresh') {
      await runBusy('refresh', L('刷新失败，请稍后重试', 'Refresh failed — try again'), () => refreshAfterMutation());
      return;
    }
    if (act === 'remove-wt') {
      const worktreePath = String(triggerEl?.getAttribute('data-wt-path') || '').trim();
      const branch = String(triggerEl?.getAttribute('data-branch') || '').trim();
      const repoRoot = String(triggerEl?.getAttribute('data-repo-root') || '').trim();
      const wtKey = worktreePath || branch;
      if (!wtKey) return;
      await runBusy('remove-wt', L('清理工作树失败，请稍后重试', 'Failed to remove worktree — try again'), async () => {
        const ctx = resolveActiveContext();
        const res = await desktopRpc.maintenance.worktree.remove({
          repoRoot: repoRoot || ctx.repoRoot, worktreePath, branch, ...(ctx.cid ? { activeCid: ctx.cid } : {}),
        });
        if (disposed) return;
        if (!res?.ok) { setStatus(mapWorktreeError(res?.reason || res?.error, res)); return; }
        pruneLocalWorktree(wtKey);
        digestCacheByKey.clear();
        setStatus(L(`已清理工作树 ${branch || basenameOfPath(worktreePath)}`, `Removed worktree ${branch || basenameOfPath(worktreePath)}`));
        if (res.digest?.ok) {
          const key = `${ctx.repoRoot}|${ctx.cid}`;
          const curCtx = resolveActiveContext();
          if (`${curCtx.repoRoot}|${curCtx.cid}` === key) {
            storeDigest(key, res.digest);
            pruneLocalWorktree(wtKey);
            sync();
          }
        } else {
          await refreshAfterMutation();
        }
      }, wtKey);
      return;
    }
    if (act === 'archive') {
      const ctx = resolveActiveContext();
      const activeCid = ctx.cid;
      const isActiveCid = (id) => {
        if (!id) return false;
        const cur = resolveActiveContext().cid;
        return Boolean(id === activeCid || (cur && id === cur));
      };
      const excludeCids = activeCid ? [activeCid] : [];
      const { normalized } = getRenderState(ctx);
      const selectedChats = (normalized?.staleChats || []).filter(
        (c) => c.cid && !uncheckedChatIds.has(c.cid) && !isActiveCid(c.cid) && !recentlyArchivedUntil.has(c.cid)
      );
      if (!selectedChats.length) { setStatus(L('暂无可归档对话', 'No eligible chats to archive')); return; }
      const cids = selectedChats.map((c) => c.cid);
      const titleByCid = new Map(selectedChats.map((c) => [c.cid, c.title]));
      const repoRoot = normalized?.scope?.repoRoot || ctx.repoRoot || '';

      const collectTitles = (ids) => {
        const out = {};
        for (const id of ids) { const t = titleByCid.get(id); if (t) out[id] = t; }
        return out;
      };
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
          const vetted = await desktopRpc.maintenance.conversations.archive({ cids, dryRun: true, excludeCids, ...(repoRoot ? { repoRoot } : {}) });
          if (disposed) return;
          if (vetted && vetted.ok !== false) {
            lastSkipped = Array.isArray(vetted.skipped) ? vetted.skipped : [];
            const candidates = (Array.isArray(vetted.candidates) ? vetted.candidates : []).filter((id) => !isActiveCid(id));
            if (!candidates.length) {
              setStatus(formatAllSkippedStatus(lastSkipped));
              await fetchDigest(true);
              return;
            }
            rendererAttemptedWithCandidates = true;
            const archived = [];
            for (const cid of candidates) {
              if (isActiveCid(cid)) continue;
              try { if ((await archiveBridge(cid, true)) !== false) archived.push(cid); } catch {}
            }
            if (disposed) return;
            if (archived.length > 0) {
              try {
                await desktopRpc.maintenance.receipt.record({ mode: 'archive', cids: archived, titles: collectTitles(archived), ...(repoRoot ? { repoRoot } : {}) });
              } catch {}
              if (disposed) return;
              await finishArchiveSuccess(archived, lastSkipped);
              return;
            }
          }
        }
        const res = await desktopRpc.maintenance.conversations.archive({ cids, excludeCids, ...(repoRoot ? { repoRoot } : {}) });
        if (disposed) return;
        const skipped = Array.isArray(res?.skipped) ? res.skipped : lastSkipped;
        const daemonArchived = Array.isArray(res?.archived) ? res.archived.filter(Boolean) : null;
        if (res?.ok) {
          if (daemonArchived && daemonArchived.length === 0) {
            const noCandidates = !rendererAttemptedWithCandidates && (
              (Array.isArray(res.candidates) && res.candidates.length === 0) ||
              (!Array.isArray(res.candidates) && skipped.length > 0)
            );
            setStatus(noCandidates
              ? formatAllSkippedStatus(skipped)
              : L('归档未生效，请打开主窗口重试', 'Archive failed — retry in main window'));
            return;
          }
          await finishArchiveSuccess(daemonArchived || cids, skipped);
          return;
        }
        if (rendererAttemptedWithCandidates) { setStatus(L('归档未生效，请打开主窗口重试', 'Archive failed — retry in main window')); return; }
        setStatus(res?.reason === 'needs_window' ? L('需在活跃桌面窗口内执行', 'Open an active window to archive') : L('归档失败，请稍后重试', 'Archive failed — try again'));
      });
      return;
    }
    if (act === 'undo-archive') {
      const ctx = resolveActiveContext();
      const { normalized, undoBannerVisible } = getRenderState(ctx);
      const target = undoBannerVisible ? undoBanner : normalized?.undoReceipt;
      const cids = target ? (target.cids || target.archivedIds || []).filter(Boolean) : [];
      if (!cids.length) return;
      const repoRoot = target?.repoRoot || normalized?.scope?.repoRoot || ctx.repoRoot || '';

      await runBusy('undo', L('撤销归档失败，请稍后重试', 'Undo archive failed — try again'), async () => {
        const archiveBridge = window.__agClaudeUxBridge?.archiveConversation;
        let restored = [];
        if (typeof archiveBridge === 'function') {
          for (const cid of cids) {
            try { if ((await archiveBridge(cid, false)) !== false) restored.push(cid); } catch {}
          }
          if (disposed) return;
          if (restored.length > 0) {
            try { await desktopRpc.maintenance.receipt.record({ mode: 'unarchive', cids: restored, ...(repoRoot ? { repoRoot } : {}) }); } catch {}
          }
        } else {
          const res = await desktopRpc.maintenance.conversations.unarchive({ cids, ...(repoRoot ? { repoRoot } : {}) });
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
        if (digestData?.undoReceipt && Array.isArray(digestData.undoReceipt.archivedIds)) {
          const rem = digestData.undoReceipt.archivedIds.filter((id) => !restoredSet.has(id));
          digestData = { ...digestData, undoReceipt: rem.length ? { ...digestData.undoReceipt, archivedIds: rem } : null };
        }
        setStatus(L(`已恢复 ${restored.length} 个对话`, `Restored ${restored.length} chats`));
        await refreshAfterMutation();
      });
      return;
    }
    if (act === 'distill') {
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
        if (!btn || btn.disabled || !cardEl?.contains(btn)) return;
        handleAction(btn.getAttribute('data-agy-digest-action'), btn);
      });
      cardEl.addEventListener('change', (e) => {
        const chk = e.target?.closest?.('[data-agy-digest-check]');
        if (!chk || !cardEl?.contains(chk)) return;
        const cid = String(chk.getAttribute('data-agy-digest-check') || '').trim();
        if (!cid) return;
        if (chk.checked) uncheckedChatIds.delete(cid); else uncheckedChatIds.add(cid);
        renderCard();
      });
    }
    const usageCard = Array.from(sections.children || []).find((c) => c.id === 'agy-ov-usage-card');
    if (usageCard) {
      if (cardEl.parentElement !== sections || usageCard.nextElementSibling !== cardEl) sections.insertBefore(cardEl, usageCard.nextSibling);
    } else if (cardEl.parentElement !== sections) {
      sections.appendChild(cardEl);
    }
  }

  function fetchDigest(force = false, ctxArg = null) {
    if (disposed || !desktopRpc.isAvailable()) return Promise.resolve(null);
    const ctx = ctxArg || resolveActiveContext();
    const key = `${ctx.repoRoot}|${ctx.cid}`;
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
        const curCtx = resolveActiveContext();
        const curKey = `${curCtx.repoRoot}|${curCtx.cid}`;
        if (curKey !== key || (activeContextKey !== null && activeContextKey !== key)) return res;
        if (res && res.ok) {
          storeDigest(key, res);
        }
        return res;
      })
      .catch(() => null)
      .finally(() => {
        if (seq === fetchSeq) {
          fetchInFlight = false;
          if (!disposed) sync();
        }
      });
  }

  function applySections(sections, now = Date.now()) {
    if (!sections) { removeCardElement(); return; }
    const ctx = resolveActiveContext();
    const nextKey = `${ctx.repoRoot}|${ctx.cid}`;
    const contextChanged = activeContextKey !== null && nextKey !== activeContextKey;
    if (contextChanged) {
      fetchSeq += 1;
      fetchInFlight = false;
      inFlightKey = '';
      activeContextKey = nextKey;
      activeRepoRoot = ctx.repoRoot;
      expandedSections.clear();
      otherWorkspacesOpen = false;
      statusText = '';
      const cached = digestCacheByKey.get(nextKey);
      if (cached && now - cached.ts < CACHE_TTL_MS) {
        digestData = cached.data;
        lastFetchedKey = nextKey;
        lastFetchTs = cached.ts;
      } else {
        digestData = null;
        lastFetchedKey = '';
        lastFetchTs = 0;
      }
    } else if (activeContextKey === null) {
      activeContextKey = nextKey;
      activeRepoRoot = ctx.repoRoot;
    }

    if (getRenderState(ctx, now).show) { anchorCardInSections(sections); renderCard(ctx); }
    else { removeCardElement(); }

    const needsFetch = !digestData || lastFetchedKey !== nextKey || now - lastFetchTs >= CACHE_TTL_MS;
    if (needsFetch) fetchDigest(contextChanged || lastFetchedKey !== nextKey, ctx);
  }

  const offStudioPrefs = studioPrefs?.subscribe?.((nextPrefs) => {
    if (disposed) return;
    if (nextPrefs?.maintenanceDigestEnabled === false) { removeCardElement(); return; }
    const curZh = isZhUi();
    if (curZh !== lastIsZh) { lastIsZh = curZh; if (cardEl) renderCard(); }
    sync();
  });

  const onOverviewRendered = () => {
    if (disposed || !isEnabled()) { removeCardElement(); return; }
    const sections = document.getElementById('ag-claude-ov-sections');
    if (sections && sections.isConnected) applySections(sections);
  };
  window.addEventListener('agy:overview-rendered', onOverviewRendered);

  function read(snapshot = null) {
    if (disposed) return null;
    if (!isEnabled()) return { enabled: false };
    const panel = !snapshot ? document.querySelector('[data-testid="overview-panel"]') : null;
    const overviewOpen = snapshot ? snapshot.overviewOpen : Boolean(panel && !panel.hidden && panel.getAttribute('aria-hidden') !== 'true');
    if (!overviewOpen) return { enabled: true, overviewOpen: false };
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
    disposed = true; fetchSeq += 1; digestCacheByKey.clear(); clearUndoBanner(); offStudioPrefs?.();
    window.removeEventListener('agy:overview-rendered', onOverviewRendered); removeCardElement();
  }

  return { topics: ['overview'], read, write, sync, dispose };
}
