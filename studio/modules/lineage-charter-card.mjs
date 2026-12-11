/**
 * Pure-DOM Escort Receipt, Verified Session Anchors & Repo Pitfall Radar Drawer
 * (`studio/modules/lineage-charter-card.mjs`):
 * - De-formified, hide-empty drawer inside `#agy-handoff-lineage-bar`: zero manual CRUD forms,
 *   zero empty placeholder boxes, zero external-LLM distillation copy.
 * - Renders only non-empty, high-SNR sections:
 *   1. Escort Receipt (latest compaction re-anchor or repo pitfall escort)
 *   2. Verified Session Anchors (v4 `user_veto` / `verified_dead_end` / `quant_anchor`)
 *   3. Repo Verified Dead-Ends Radar (72h cross-session pitfalls with 1-click escort/dismiss)
 *   4. Lineage Path & Workspace Truth (hops > 1 and honest branch/worktree/dirty status)
 * - Strictly Pure-DOM (`createElement` + `textContent` + `markOwn`, zero `.append(&&)`).
 */
import { makeOwnEl } from '../core/composer-dom.mjs';
import { setLeafText } from '../core/dom.mjs';

export function getHardFactCounts(summary) {
  if (!summary || typeof summary !== 'object') {
    return { vetoCount: 0, deadEndCount: 0, quantCount: 0, total: 0 };
  }
  const c = summary.v4Counts || summary.counts || null;
  const vetoCount = Math.max(0, Number(summary.vetoCount ?? summary.userVetoCount ?? c?.user_veto ?? c?.veto ?? 0) || 0);
  const deadEndCount = Math.max(
    0,
    Number(summary.deadEndCount ?? summary.verifiedDeadEndCount ?? c?.verified_dead_end ?? c?.deadEnd ?? 0) || 0
  );
  const quantCount = Math.max(
    0,
    Number(summary.quantAnchorCount ?? summary.anchorCount ?? c?.quant_anchor ?? c?.quant ?? 0) || 0
  );
  return { vetoCount, deadEndCount, quantCount, total: vetoCount + deadEndCount + quantCount };
}

function normalizeV4Kind(rawKind) {
  const k = String(rawKind || '').trim().toLowerCase();
  if (k === 'user_veto' || k === 'veto' || k === 'guardrail') return 'user_veto';
  if (k === 'verified_dead_end' || k === 'dead_end' || k === 'deadend' || k === 'tombstone') {
    return 'verified_dead_end';
  }
  if (k === 'quant_anchor' || k === 'quant' || k === 'anchor' || k === 'pinned_target') return 'quant_anchor';
  return k || 'quant_anchor';
}

function getKindBadgeMeta(kind, tr) {
  const norm = normalizeV4Kind(kind);
  if (norm === 'user_veto') return { mod: 'veto', label: tr('否决', 'Veto') };
  if (norm === 'verified_dead_end') return { mod: 'dead', label: tr('死路', 'Dead-End') };
  if (norm === 'quant_anchor') return { mod: 'quant', label: tr('锚点', 'Anchor') };
  return { mod: 'quant', label: tr('事实', 'Fact') };
}

function formatV4ItemContent(item) {
  if (!item || typeof item !== 'object') return { main: '', reopenIf: '' };
  const norm = normalizeV4Kind(item.kind);
  if (norm === 'verified_dead_end') {
    const tried = String(item.tried || item.attempted || item.approach || '').trim();
    const why = String(item.whyFailed || item.reason || item.failure || item.error || '').trim();
    const reopenIf = String(item.reopenIf || item.reopenCondition || '').trim();
    if (tried && why) return { main: `${tried} → ${why}`, reopenIf };
    return { main: tried || why || String(item.text || item.summary || '').trim(), reopenIf };
  }
  if (norm === 'quant_anchor') {
    const key = String(item.metricOrKey || item.metric || item.key || '').trim();
    const hasVal = item.value !== undefined && item.value !== null && String(item.value).trim() !== '';
    const val = hasVal ? String(item.value).trim() : String(item.val || '').trim();
    const stmt = String(item.statement || '').trim();
    if (key && val) return { main: `${key} = ${val}`, reopenIf: '', detailTitle: stmt };
    return { main: String(item.text || stmt || item.summary || key || val || '').trim(), reopenIf: '', detailTitle: '' };
  }
  return {
    main: String(item.text || item.statement || item.rule || item.constraint || item.summary || '').trim(),
    reopenIf: '',
    detailTitle: '',
  };
}

function formatEvidenceChip(item) {
  if (!item || typeof item !== 'object') return '';
  const ref = String(item.evidenceRef || '').trim();
  if (ref) return ref;
  const rawStep = item.stepIndex ?? item.step;
  if (rawStep !== undefined && rawStep !== null && rawStep !== '' && Number.isFinite(Number(rawStep))) {
    return `#S${Number(rawStep)}`;
  }
  if (item.hopIndex !== undefined && item.hopIndex !== null && Number.isFinite(Number(item.hopIndex))) {
    return `H${Number(item.hopIndex)}`;
  }
  return '';
}

function formatAgeHours(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.ageHours === 'number' && Number.isFinite(item.ageHours)) {
    const h = Math.max(0, item.ageHours);
    return h < 1 ? '<1h' : `${Math.round(h)}h`;
  }
  const ts = Number(item.updatedAtMs || item.createdAtMs || item.recordedAtMs || item.ts || 0);
  if (ts > 0) {
    const h = Math.max(0, (Date.now() - ts) / 3600000);
    return h < 1 ? '<1h' : `${Math.round(h)}h`;
  }
  return '';
}

export function normalizeEscortReceipt(rawReceipt, v4Items = []) {
  if (!rawReceipt || typeof rawReceipt !== 'object') return null;
  const kindRaw = String(rawReceipt.kind || rawReceipt.type || rawReceipt.source || '').toLowerCase();
  if (kindRaw.includes('abstained') || kindRaw.includes('missed')) return null;

  const byId = new Map();
  if (Array.isArray(v4Items)) {
    for (const it of v4Items) {
      if (it && typeof it === 'object' && it.id) byId.set(String(it.id), it);
    }
  }
  const rawList = Array.isArray(rawReceipt.items)
    ? rawReceipt.items
    : Array.isArray(rawReceipt.injectedItems)
      ? rawReceipt.injectedItems
      : Array.isArray(rawReceipt.reanchoredItems)
        ? rawReceipt.reanchoredItems
        : [];
  const items = [];
  for (const entry of rawList) {
    if (!entry) continue;
    if (typeof entry === 'string') {
      const matched = byId.get(entry);
      items.push(matched ? { ...matched } : { id: entry, text: entry });
    } else if (typeof entry === 'object') {
      const matched = entry.id ? byId.get(String(entry.id)) : null;
      items.push(matched ? { ...matched, ...entry } : entry);
    }
  }
  const count =
    items.length > 0
      ? items.length
      : Math.max(0, Number(rawReceipt.count ?? rawReceipt.injectedCount ?? rawReceipt.itemCount ?? 0) || 0);
  if (count <= 0 && !rawReceipt.summary) return null;

  const isRepoPitfall =
    kindRaw.includes('pitfall') ||
    kindRaw.includes('repo') ||
    kindRaw === 'escort_injected' ||
    Boolean(rawReceipt.escortRevision);
  const cpNum = Math.max(
    0,
    Number(
      rawReceipt.compactionNumber ??
        rawReceipt.compactionNum ??
        rawReceipt.compactionCount ??
        rawReceipt.cpNum ??
        rawReceipt.generation ??
        rawReceipt.gen ??
        0
    ) || 0
  );
  const ts = Number(rawReceipt.ts || rawReceipt.createdAtMs || rawReceipt.injectedAtMs || 0);
  const id = String(
    rawReceipt.id || `${kindRaw || 'compaction'}:${cpNum}:${rawReceipt.escortRevision || 0}:${count}:${ts}`
  );
  return { id, isRepoPitfall, cpNum, count, items, ts };
}

export function formatEscortReceiptChip(receipt, isZh) {
  if (!receipt) return '';
  if (receipt.isRepoPitfall) {
    return isZh
      ? `⚡ 同仓避坑已护航 ${receipt.count} 条`
      : `⚡ Escorted ${receipt.count} repo pitfall${receipt.count === 1 ? '' : 's'}`;
  }
  if (receipt.cpNum > 0) {
    return isZh
      ? `⚡ 压缩 #${receipt.cpNum} 已补注 ${receipt.count} 条`
      : `⚡ Compaction #${receipt.cpNum}: +${receipt.count} re-anchored`;
  }
  return isZh ? `⚡ 已补注 ${receipt.count} 条` : `⚡ +${receipt.count} re-anchored`;
}

function formatEscortReceiptHeader(receipt, tr) {
  if (!receipt) return '';
  if (receipt.isRepoPitfall) {
    return tr(`⚡ 同仓避坑已护航 ${receipt.count} 条`, `⚡ Escorted ${receipt.count} repo pitfall${receipt.count === 1 ? '' : 's'}`);
  }
  if (receipt.cpNum > 0) {
    return tr(
      `⚡ 压缩 #${receipt.cpNum} 已补注 ${receipt.count} 条原生摘要遗漏项`,
      `⚡ Compaction #${receipt.cpNum}: re-anchored ${receipt.count} omitted item${receipt.count === 1 ? '' : 's'}`
    );
  }
  return tr(
    `⚡ 已补注 ${receipt.count} 条原生摘要遗漏项`,
    `⚡ Re-anchored ${receipt.count} omitted item${receipt.count === 1 ? '' : 's'}`
  );
}

function normalizeWorkspaceTruth(rawTruth, fallbackWorktreeRoot = '') {
  const wt = rawTruth && typeof rawTruth === 'object' ? rawTruth : null;
  const topLevel = String(wt?.topLevel || wt?.worktreePath || fallbackWorktreeRoot || '').trim();
  const branch = String(wt?.branch || '').trim();
  const branchStatus = String(wt?.branchStatus || (branch ? 'ok' : '')).trim();
  const headSha = String(wt?.headSha || '').trim();
  const dirtyStatus = String(wt?.dirtyStatus || '').trim();
  const dirtyCount =
    wt?.dirtyCount === null
      ? null
      : typeof wt?.dirtyCount === 'number' && Number.isFinite(wt.dirtyCount)
        ? wt.dirtyCount
        : null;
  const isWorktree = Boolean(wt?.isWorktree || (wt?.repoRoot && topLevel && wt.repoRoot !== topLevel));
  const hasInfo = Boolean(branch || branchStatus === 'unknown' || topLevel || headSha || dirtyStatus || dirtyCount !== null);
  if (!hasInfo) return null;
  return { topLevel, branch, branchStatus, headSha, dirtyStatus, dirtyCount, isWorktree };
}

function runActionButton(btn, fn) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  void Promise.resolve(fn()).finally(() => {
    btn.disabled = false;
  });
}

function makeActionBtn(className, label, { title = '', onAction } = {}) {
  const btn = makeOwnEl('button', className, label, {
    ...(title ? { title } : {}),
    onClick: (e) => {
      e.preventDefault();
      e.stopPropagation();
      runActionButton(btn, onAction);
    },
  });
  return btn;
}

function buildFactRow({ mod, badgeLabel, main, detailTitle = '', reopenIf = '', tr, metaChips = [], actionNodes = [] }) {
  const row = makeOwnEl('div', `agy-hlb-v4-item is-${mod}`);
  const badge = makeOwnEl('span', `agy-hlb-kind-badge agy-hlb-kind-badge--${mod}`, badgeLabel);
  const body = makeOwnEl('div', 'agy-hlb-v4-body');
  const mainEl = makeOwnEl('div', 'agy-hlb-v4-main', main, detailTitle && detailTitle !== main ? { title: detailTitle } : null);
  body.appendChild(mainEl);
  if (reopenIf) body.appendChild(makeOwnEl('div', 'agy-hlb-v4-sub', `${tr('重开条件：', 'Reopen if: ')}${reopenIf}`));
  row.append(badge, body);

  if (metaChips.length > 0) {
    const metaWrap = makeOwnEl('div', 'agy-hlb-v4-meta');
    for (const chip of metaChips) metaWrap.appendChild(makeOwnEl('span', 'agy-hlb-v4-chip', chip));
    row.appendChild(metaWrap);
  }
  if (actionNodes.length > 0) {
    const actions = makeOwnEl('div', 'agy-hlb-v4-actions');
    actions.append(...actionNodes);
    row.appendChild(actions);
  }
  return row;
}

export function createLineageCharterCardView({
  onOpenHop,
  onMutate,
  onEscortRepoPitfalls,
  onDismissRepoPitfall,
  onDismissV4Item,
  onResolveV4Item,
} = {}) {
  const drawerEl = makeOwnEl('div', 'agy-hlb-drawer', null, { hidden: true });
  const loadingEl = makeOwnEl('div', 'agy-hlb-loading', '', { hidden: true });

  // Compact header bar with lightweight local refresh button
  const hdrBar = makeOwnEl('div', 'agy-hlb-drawer-hdr');
  const hdrTitle = makeOwnEl('span', 'agy-hlb-sec-title', '');
  const hdrRight = makeOwnEl('div', 'agy-hlb-hdr-right');
  const syncPill = makeOwnEl('span', 'agy-hlb-sync-pill', '', { hidden: true });
  const refreshBtn = makeOwnEl('button', 'agy-hlb-redistill-btn', '');
  hdrRight.append(syncPill, refreshBtn);
  hdrBar.append(hdrTitle, hdrRight);

  // Optional explicit user goal override (never raw Turn 1 chat text)
  const secGoal = makeOwnEl('div', 'agy-hlb-sec agy-hlb-sec-goal', null, { hidden: true });
  const goalTextEl = makeOwnEl('div', 'agy-hlb-goal-text', '');
  secGoal.appendChild(goalTextEl);

  // 1. Escort Receipt section (shown ONLY when latestReceipt exists)
  const secReceipt = makeOwnEl('div', 'agy-hlb-sec agy-hlb-sec-receipt', null, { hidden: true });
  const receiptHdr = makeOwnEl('div', 'agy-hlb-sec-hdr');
  const receiptTitle = makeOwnEl('span', 'agy-hlb-sec-title agy-hlb-receipt-title', '');
  receiptHdr.appendChild(receiptTitle);
  const receiptList = makeOwnEl('div', 'agy-hlb-v4-list');
  secReceipt.append(receiptHdr, receiptList);

  // 2. Verified Session Anchors (shown ONLY when v4Items or legacy non-empty items exist)
  const secAnchors = makeOwnEl('div', 'agy-hlb-sec agy-hlb-sec-anchors', null, { hidden: true });
  const anchorsHdr = makeOwnEl('div', 'agy-hlb-sec-hdr');
  const anchorsTitle = makeOwnEl('span', 'agy-hlb-sec-title', '');
  anchorsHdr.appendChild(anchorsTitle);
  const anchorsList = makeOwnEl('div', 'agy-hlb-v4-list');
  secAnchors.append(anchorsHdr, anchorsList);

  // 3. Repo Pitfall Radar 72h (shown ONLY when repoPitfalls.length > 0)
  const secPitfalls = makeOwnEl('div', 'agy-hlb-sec agy-hlb-sec-pitfalls', null, { hidden: true });
  const pitfallsHdr = makeOwnEl('div', 'agy-hlb-sec-hdr');
  const pitfallsTitle = makeOwnEl('span', 'agy-hlb-sec-title', '');
  const escortAllBtn = makeOwnEl('button', 'agy-hlb-radar-btn', '', { hidden: true });
  pitfallsHdr.append(pitfallsTitle, escortAllBtn);
  const pitfallsList = makeOwnEl('div', 'agy-hlb-v4-list');
  secPitfalls.append(pitfallsHdr, pitfallsList);

  // 4. Lineage Path & Workspace Truth (shown ONLY when hopNodes.length > 1 or workspaceTruth has info)
  const secLineage = makeOwnEl('div', 'agy-hlb-sec agy-hlb-sec-hops', null, { hidden: true });
  const lineageHdr = makeOwnEl('div', 'agy-hlb-sec-hdr');
  const lineageTitle = makeOwnEl('span', 'agy-hlb-sec-title', '');
  lineageHdr.appendChild(lineageTitle);
  const hopsTrail = makeOwnEl('div', 'agy-hlb-hops-trail', null, { hidden: true });
  const truthRow = makeOwnEl('div', 'agy-hlb-truth-row', null, { hidden: true });
  secLineage.append(lineageHdr, hopsTrail, truthRow);

  const emptyNoteEl = makeOwnEl('div', 'agy-hlb-empty', '', { hidden: true });

  drawerEl.append(loadingEl, hdrBar, secGoal, secReceipt, secAnchors, emptyNoteEl, secPitfalls, secLineage);

  let activeCid = '';
  let refreshBusy = false;
  let lastRenderSig = '';

  const callIdOp = (cb, op, id) => {
    if (!id) return Promise.resolve(false);
    return typeof cb === 'function' ? cb(id) : onMutate?.({ op, id });
  };
  const triggerDismissV4 = (id) => callIdOp(onDismissV4Item, 'dismiss_v4_item', id);
  const triggerResolveV4 = (id) => callIdOp(onResolveV4Item, 'resolve_v4_item', id);
  const triggerDismissPitfall = (id) => callIdOp(onDismissRepoPitfall, 'dismiss_repo_pitfall', id);
  const triggerEscortPitfalls = (ids = null) => {
    if (typeof onEscortRepoPitfalls === 'function') return onEscortRepoPitfalls(ids);
    return onMutate?.(Array.isArray(ids) && ids.length > 0 ? { op: 'escort_repo_pitfalls', ids, id: ids[0] } : { op: 'escort_repo_pitfalls' });
  };

  refreshBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (refreshBusy) return;
    refreshBusy = true;
    refreshBtn.disabled = true;
    setLeafText(refreshBtn, refreshBtn.getAttribute('data-busy-lbl') || '…');
    void Promise.resolve(onMutate?.({ op: 'redistill' })).finally(() => {
      refreshBusy = false;
      refreshBtn.disabled = false;
      setLeafText(refreshBtn, refreshBtn.getAttribute('data-idle-lbl') || '↻');
    });
  });

  escortAllBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    runActionButton(escortAllBtn, () => triggerEscortPitfalls(null));
  });

  function renderV4Row(item, { tr, mode = 'anchor', isRepoReceipt = false }) {
    const badgeMeta = getKindBadgeMeta(item.kind, tr);
    const { main, reopenIf, detailTitle } = formatV4ItemContent(item);
    if (!main) return null;
    const ev = formatEvidenceChip(item);
    const actionNodes = [];
    if (item.id && mode === 'receipt') {
      actionNodes.push(
        makeActionBtn('agy-hlb-v4-act is-dismiss', tr('× 误报/划掉', '× Dismiss'), {
          title: isRepoReceipt
            ? tr('忽略此同仓避坑（从 72h 雷达移除）', 'Dismiss repo pitfall (remove from 72h radar)')
            : tr('误报或已过时，划掉后下轮不再补注', 'Dismiss false positive (excluded next turn)'),
          onAction: () => (isRepoReceipt ? triggerDismissPitfall(item.id) : triggerDismissV4(item.id)),
        })
      );
    } else if (item.id && mode === 'anchor') {
      actionNodes.push(
        makeActionBtn('agy-hlb-v4-act is-resolve', tr('✓ 已解决', '✓ Resolved'), {
          title: tr('标记已解决（归档不再注入）', 'Mark resolved'),
          onAction: () => triggerResolveV4(item.id),
        }),
        makeActionBtn('agy-hlb-v4-act is-dismiss', tr('× 划掉', '× Dismiss'), {
          title: tr('划掉此项（不再注入）', 'Dismiss hard fact'),
          onAction: () => triggerDismissV4(item.id),
        })
      );
    }
    return buildFactRow({
      mod: badgeMeta.mod,
      badgeLabel: badgeMeta.label,
      main,
      detailTitle,
      reopenIf,
      tr,
      metaChips: ev ? [ev] : [],
      actionNodes,
    });
  }

  function render({
    cid,
    expanded,
    loading,
    view,
    isZh,
    saveNotice = '',
    repoPitfalls: propPitfalls = null,
    workspaceTruth: propTruth = null,
  }) {
    const tr = (zh, en) => (isZh ? zh : en);
    if (cid !== activeCid) {
      activeCid = cid || '';
      lastRenderSig = '';
    }
    drawerEl.hidden = !expanded;
    if (!expanded) return;

    const mergedPitfalls =
      Array.isArray(view?.repoPitfalls) && view.repoPitfalls.length > 0
        ? view.repoPitfalls
        : Array.isArray(propPitfalls)
          ? propPitfalls
          : [];
    const activePitfalls = mergedPitfalls.filter((p) => p && p.status !== 'dismissed');

    const showLoading = Boolean(loading && !view && activePitfalls.length === 0);
    loadingEl.hidden = !showLoading;
    if (showLoading) {
      setLeafText(loadingEl, tr('正在加载护航信息…', 'Loading escort details…'));
    }

    const noData = showLoading || (!view && activePitfalls.length === 0);
    hdrBar.hidden = noData;
    if (noData) {
      secGoal.hidden = true;
      secReceipt.hidden = true;
      secAnchors.hidden = true;
      secPitfalls.hidden = true;
      secLineage.hidden = true;
      emptyNoteEl.hidden = true;
      return;
    }

    setLeafText(hdrTitle, tr('护航详情', 'Escort Details'));
    const idleRefreshLbl = tr('↻ 刷新', '↻ Refresh');
    const busyRefreshLbl = tr('刷新中…', 'Refreshing…');
    refreshBtn.setAttribute('data-idle-lbl', idleRefreshLbl);
    refreshBtn.setAttribute('data-busy-lbl', busyRefreshLbl);
    refreshBtn.disabled = refreshBusy;
    setLeafText(refreshBtn, refreshBusy ? busyRefreshLbl : idleRefreshLbl);
    refreshBtn.title = tr('刷新本地硬事实与工作树状态', 'Refresh local hard facts & workspace state');

    if (saveNotice) {
      syncPill.hidden = false;
      setLeafText(syncPill, saveNotice);
    } else {
      syncPill.hidden = true;
    }

    const rawV4 = Array.isArray(view?.v4Items)
      ? view.v4Items
      : Array.isArray(view?.items)
        ? view.items
        : [];
    const activeV4 = rawV4.filter((it) => it && it.status !== 'dismissed' && it.status !== 'resolved');

    const receipt = normalizeEscortReceipt(view?.latestReceipt || null, rawV4);
    const goalText = String(view?.userGoalOverride || '').trim();
    const hopNodes = Array.isArray(view?.hopNodes) ? view.hopNodes : [];
    const wtTruth = normalizeWorkspaceTruth(
      view?.workspaceTruth || propTruth || null,
      view?.activeWorktreeRoot || view?.worktreePath || ''
    );

    const viewSig = JSON.stringify({
      cid,
      isZh,
      goalText,
      receipt: receipt
        ? {
            id: receipt.id,
            isRepoPitfall: receipt.isRepoPitfall,
            cpNum: receipt.cpNum,
            count: receipt.count,
            items: receipt.items.map(
              (x) => `${x.id || ''}:${x.kind || ''}:${x.text || ''}:${x.statement || ''}:${x.tried || ''}:${x.whyFailed || ''}`
            ),
          }
        : null,
      v4: activeV4.map(
        (x) =>
          `${x.id || ''}:${x.kind || ''}:${x.text || ''}:${x.statement || ''}:${x.tried || ''}:${x.whyFailed || ''}:${x.reopenIf || ''}:${x.metricOrKey || ''}:${x.value ?? ''}:${x.evidenceRef || ''}:${x.stepIndex ?? ''}`
      ),
      pitfalls: activePitfalls.map(
        (p) =>
          `${p.id || ''}:${p.tried || ''}:${p.whyFailed || ''}:${p.escorted ? 1 : 0}:${p.status || ''}:${formatAgeHours(p)}:${p.sourceCid || p.cid || ''}`
      ),
      hops: hopNodes.map((n) => `${n.hopIndex}:${n.cid}:${n.title}:${n.isCurrent ? 1 : 0}`),
      wtTruth,
    });
    if (viewSig === lastRenderSig) return;
    lastRenderSig = viewSig;

    // Optional read-only goal text (only when explicit userGoalOverride is set)
    if (goalText) {
      secGoal.hidden = false;
      setLeafText(goalTextEl, goalText);
    } else {
      secGoal.hidden = true;
    }

    // 1. Escort Receipt
    receiptList.replaceChildren();
    if (receipt) {
      secReceipt.hidden = false;
      setLeafText(receiptTitle, formatEscortReceiptHeader(receipt, tr));
      for (const item of receipt.items) {
        const row = renderV4Row(item, { tr, mode: 'receipt', isRepoReceipt: Boolean(receipt.isRepoPitfall) });
        if (row) receiptList.appendChild(row);
      }
      receiptList.hidden = receiptList.childNodes.length === 0;
    } else {
      secReceipt.hidden = true;
    }

    // 2. Verified Session Anchors
    anchorsList.replaceChildren();
    if (activeV4.length > 0) {
      secAnchors.hidden = false;
      setLeafText(anchorsTitle, tr('活跃硬事实', 'Verified Session Anchors'));
      for (const item of activeV4) {
        const row = renderV4Row(item, { tr, mode: 'anchor' });
        if (row) anchorsList.appendChild(row);
      }
      if (anchorsList.childNodes.length === 0) secAnchors.hidden = true;
    } else {
      secAnchors.hidden = true;
    }

    // 3. Repo Pitfall Radar (72h)
    pitfallsList.replaceChildren();
    if (activePitfalls.length > 0) {
      secPitfalls.hidden = false;
      setLeafText(pitfallsTitle, tr('同仓近 72h 实测死路', 'Repo Verified Dead-Ends (72h)'));
      const unescortedCount = activePitfalls.filter((p) => !p.escorted && p.status !== 'escorted').length;
      escortAllBtn.hidden = unescortedCount === 0;
      if (unescortedCount > 0) {
        setLeafText(escortAllBtn, tr('一键护航', 'Escort All'));
      }
      for (const p of activePitfalls) {
        const { main, reopenIf } = formatV4ItemContent({ ...p, kind: 'verified_dead_end' });
        if (!main) continue;
        const metaChips = [];
        const age = formatAgeHours(p);
        if (age) metaChips.push(age);
        const rawCid = String(p.sourceCid || p.cid || p.fromCid || '').trim();
        if (rawCid) metaChips.push(rawCid.slice(0, 8));

        const actionNodes = [];
        if (p.escorted || p.status === 'escorted') {
          actionNodes.push(makeOwnEl('span', 'agy-hlb-v4-chip is-escorted', tr('已护航 ✓', 'Escorted ✓')));
        } else {
          actionNodes.push(
            makeActionBtn('agy-hlb-radar-btn', tr('一键护航', 'Escort'), {
              onAction: () => triggerEscortPitfalls(p.id ? [p.id] : null),
            })
          );
        }
        if (p.id) {
          actionNodes.push(
            makeActionBtn('agy-hlb-v4-act is-dismiss', tr('× 忽略', '× Ignore'), {
              onAction: () => triggerDismissPitfall(p.id),
            })
          );
        }
        pitfallsList.appendChild(
          buildFactRow({
            mod: 'dead',
            badgeLabel: tr('死路', 'Dead-End'),
            main,
            reopenIf,
            tr,
            metaChips,
            actionNodes,
          })
        );
      }
      if (pitfallsList.childNodes.length === 0) secPitfalls.hidden = true;
    } else {
      secPitfalls.hidden = true;
    }

    // 4. Lineage Path & Workspace Truth
    const showHops = hopNodes.length > 1;
    const showTruth = Boolean(wtTruth);
    hopsTrail.replaceChildren();
    truthRow.replaceChildren();
    if (showHops || showTruth) {
      secLineage.hidden = false;
      setLeafText(
        lineageTitle,
        showHops && showTruth
          ? tr('谱系路径 & 工作树真值', 'Lineage Path & Workspace Truth')
          : showHops
            ? tr('谱系路径', 'Lineage Path')
            : tr('工作树真值', 'Workspace Truth')
      );
      hopsTrail.hidden = !showHops;
      if (showHops) {
        hopNodes.forEach((node, idx) => {
          if (idx > 0) hopsTrail.appendChild(makeOwnEl('span', 'agy-hlb-hop-sep', '→'));
          const label = node.isCurrent
            ? `H${node.hopIndex} · ${node.title} (${tr('当前', 'Now')})`
            : `H${node.hopIndex} · ${node.title}`;
          hopsTrail.appendChild(
            makeOwnEl('button', `agy-hlb-hop-chip${node.isCurrent ? ' is-current' : ''}`, label, {
              disabled: Boolean(node.isCurrent),
              ...(!node.isCurrent
                ? {
                    title: tr(`切换到历史窗口：${node.title}`, `Switch to hop: ${node.title}`),
                    onClick: (e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onOpenHop?.(node.cid);
                    },
                  }
                : {}),
            })
          );
        });
      }

      truthRow.hidden = !showTruth;
      if (showTruth) {
        if (wtTruth.branch) {
          truthRow.appendChild(makeOwnEl('span', 'agy-hlb-truth-chip', `⎇ ${wtTruth.branch}`));
        } else if (wtTruth.branchStatus === 'unknown') {
          truthRow.appendChild(makeOwnEl('span', 'agy-hlb-truth-chip is-unknown', tr('分支未知', 'branch unknown')));
        }
        if (wtTruth.topLevel) {
          const wtName = wtTruth.topLevel.split(/[\\/]/).filter(Boolean).pop();
          if (wtName) {
            truthRow.appendChild(
              makeOwnEl('span', 'agy-hlb-truth-chip', wtTruth.isWorktree ? `WT: ${wtName}` : wtName, {
                title: wtTruth.topLevel,
              })
            );
          }
        }
        if (wtTruth.headSha) {
          truthRow.appendChild(makeOwnEl('span', 'agy-hlb-truth-chip', wtTruth.headSha));
        }
        if (wtTruth.dirtyStatus === 'unknown') {
          truthRow.appendChild(makeOwnEl('span', 'agy-hlb-truth-chip is-unknown', tr('状态未知', 'unknown')));
        } else if (typeof wtTruth.dirtyCount === 'number') {
          const dirtyTxt =
            wtTruth.dirtyCount === 0
              ? tr('工作树干净', 'clean')
              : tr(`${wtTruth.dirtyCount} 项未提交`, `${wtTruth.dirtyCount} dirty`);
          truthRow.appendChild(makeOwnEl('span', `agy-hlb-truth-chip${wtTruth.dirtyCount > 0 ? ' is-dirty' : ''}`, dirtyTxt));
        }
      }
    } else {
      secLineage.hidden = true;
    }

    const noVerifiedFacts = !receipt && activeV4.length === 0 && activePitfalls.length === 0;
    const anyVisible = !secGoal.hidden || !secReceipt.hidden || !secAnchors.hidden || !secPitfalls.hidden || !secLineage.hidden;
    const showEmptyNote = noVerifiedFacts || !anyVisible;
    emptyNoteEl.hidden = !showEmptyNote;
    if (showEmptyNote) {
      setLeafText(
        emptyNoteEl,
        tr(
          '本会话暂无已验证硬事实 — 遇到明确否决、实证死路或关键指标时会自动捕获',
          'No verified session anchors yet — captured automatically on user vetoes, verified dead-ends, or locked metrics'
        )
      );
    }
  }

  return {
    el: drawerEl,
    render,
  };
}

export function appendCharterPreviewToHandoffCard(cardEl, { charterSummary, isZh }) {
  if (!cardEl || !charterSummary) return;
  const tr = (zh, en) => (isZh ? zh : en);
  const counts = getHardFactCounts(charterSummary);
  const receipt = normalizeEscortReceipt(charterSummary.latestReceipt || null);
  const box = makeOwnEl('div', 'agy-am-charter-preview');

  const top = makeOwnEl('div', 'agy-am-cp-top');
  top.append(
    makeOwnEl('span', 'agy-am-cp-title', tr('已验证硬事实', 'Verified Hard Facts')),
    makeOwnEl('button', 'agy-am-cp-btn', tr('查看详情', 'Inspect'), {
      'data-agy-auto-action': 'handoff-inspect-charter',
    })
  );
  box.appendChild(top);

  if (charterSummary.rootGoal) {
    box.appendChild(makeOwnEl('div', 'agy-am-cp-goal', charterSummary.rootGoal, { title: charterSummary.rootGoal }));
  }

  const statParts = [];
  if (counts.vetoCount > 0) {
    statParts.push(tr(`${counts.vetoCount} 否决`, `${counts.vetoCount} veto${counts.vetoCount > 1 ? 'es' : ''}`));
  }
  if (counts.deadEndCount > 0) {
    statParts.push(tr(`${counts.deadEndCount} 死路`, `${counts.deadEndCount} dead-end${counts.deadEndCount > 1 ? 's' : ''}`));
  }
  if (counts.quantCount > 0) {
    statParts.push(tr(`${counts.quantCount} 锚点`, `${counts.quantCount} anchor${counts.quantCount > 1 ? 's' : ''}`));
  }
  if (receipt) {
    statParts.push(formatEscortReceiptChip(receipt, isZh));
  }
  if (statParts.length > 0) {
    box.appendChild(makeOwnEl('div', 'agy-am-cp-stats', statParts.join(' · ')));
  }

  cardEl.appendChild(box);
}
