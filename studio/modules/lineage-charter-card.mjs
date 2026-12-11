/**
 * Pure-DOM Task Lineage Drawer (`studio/modules/lineage-charter-card.mjs`).
 * 4-section high-SNR drawer: Header (title + inline Workspace Truth + inline goal edit + refresh),
 * Top Hop Breadcrumb & Escort Receipt, Sec 1 Milestones, Sec 2 Dual-Column Core Memory
 * (dual-layer expandable cards), Sec 3 Footer (clickable Related Docs, default-collapsed Repo Pitfalls,
 * and default-collapsed Legacy English folding when `isZh`). Zero `innerHTML`, zero `.append(&&)`.
 */
import { makeOwnEl } from '../core/composer-dom.mjs';
import { setLeafText } from '../core/dom.mjs';

const CJK_RE = /[\u3400-\u9fff]/;
const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const onStop = (fn) => (e) => { e.preventDefault(); e.stopPropagation(); fn(e); };

export function getHardFactCounts(summary) {
  if (!summary || typeof summary !== 'object') return { vetoCount: 0, deadEndCount: 0, quantCount: 0, total: 0 };
  const c = summary.v4Counts || summary.counts || null;
  const vetoCount = Math.max(0, Number(summary.vetoCount ?? summary.userVetoCount ?? c?.user_veto ?? c?.veto ?? 0) || 0);
  const deadEndCount = Math.max(0, Number(summary.deadEndCount ?? summary.verifiedDeadEndCount ?? c?.verified_dead_end ?? c?.deadEnd ?? 0) || 0);
  const quantCount = Math.max(0, Number(summary.quantAnchorCount ?? summary.anchorCount ?? c?.quant_anchor ?? c?.quant ?? 0) || 0);
  return { vetoCount, deadEndCount, quantCount, total: vetoCount + deadEndCount + quantCount };
}

export function getMilestoneCount(summary, view = null) {
  const raw = summary && typeof summary === 'object' ? (summary.milestoneCount ?? summary.milestonesCount) : undefined;
  if (raw !== undefined && raw !== null && Number.isFinite(Number(raw))) return Math.max(0, Math.floor(Number(raw)));
  return Array.isArray(view?.milestones) ? view.milestones.filter((m) => m && m.status !== 'dismissed').length : 0;
}

function normalizeV4Kind(rawKind) {
  const k = str(rawKind).toLowerCase();
  if (k === 'user_veto' || k === 'veto' || k === 'guardrail') return 'user_veto';
  if (k === 'verified_dead_end' || k === 'dead_end' || k === 'deadend' || k === 'tombstone') return 'verified_dead_end';
  if (k === 'quant_anchor' || k === 'quant' || k === 'anchor' || k === 'pinned_target') return 'quant_anchor';
  return k || 'quant_anchor';
}

function getKindBadgeMeta(kind, tr) {
  const norm = normalizeV4Kind(kind);
  if (norm === 'user_veto') return { mod: 'veto', label: tr('约定', 'Decision') };
  if (norm === 'verified_dead_end') return { mod: 'dead', label: tr('已排除', 'Ruled out') };
  if (norm === 'quant_anchor') return { mod: 'quant', label: tr('指标', 'Metric') };
  return { mod: 'quant', label: tr('记录', 'Note') };
}

function formatEvidenceChip(item) {
  if (!item || typeof item !== 'object') return '';
  const ref = str(item.evidenceRef || item.evidence_ref);
  if (ref) return ref;
  const s = item.stepIndex ?? item.stepIdx ?? item.step;
  if (s !== undefined && s !== null && s !== '' && Number.isFinite(Number(s)) && Number(s) > 0) return `#S${Number(s)}`;
  return item.hopIndex !== undefined && item.hopIndex !== null && Number.isFinite(Number(item.hopIndex)) ? `H${Number(item.hopIndex)}` : '';
}

function formatAgeHours(item) {
  if (!item || typeof item !== 'object') return '';
  const ts = Number(item.updatedAtMs || item.createdAtMs || item.recordedAtMs || item.ts || 0);
  const h = typeof item.ageHours === 'number' && Number.isFinite(item.ageHours)
    ? Math.max(0, item.ageHours)
    : ts > 0 ? Math.max(0, (Date.now() - ts) / 3600000) : -1;
  return h < 0 ? '' : h < 1 ? '<1h' : `${Math.round(h)}h`;
}

function extractV4DualLayer(item, tr) {
  if (!item || typeof item !== 'object') return { main: '', valuePill: '', valueTitle: '', detailRows: [], langSample: '' };
  const norm = normalizeV4Kind(item.kind);
  const statement = str(item.statement || item.text);
  const tried = str(item.tried || item.attempted || item.approach);
  const whyFailed = str(item.whyFailed || item.why_failed || item.reason || item.failure || item.error);
  const reopenIf = str(item.reopenIf || item.reopen_if || item.reopenCondition);
  const detail = str(item.detail || item.details || item.rationale);
  const metricKey = str(item.metricOrKey || item.metric_or_key || item.metric || item.key).replace(/_/g, ' ').replace(/\s+/g, ' ');
  const val = str(item.value) || str(item.val);
  const ev = formatEvidenceChip(item);

  let main = statement;
  if (!main) {
    if (norm === 'verified_dead_end') main = tried && whyFailed ? `${tried} → ${whyFailed}` : tried || whyFailed || str(item.summary);
    else if (norm === 'quant_anchor') main = metricKey && val ? `${metricKey} = ${val}` : str(item.summary) || metricKey || val;
    else main = str(item.rule || item.constraint || item.summary);
  }

  const detailRows = [];
  if (tried) detailRows.push([tr('尝试方案', 'Tried'), tried]);
  if (whyFailed) detailRows.push([tr('失败原因', 'Why failed'), whyFailed]);
  if (reopenIf) detailRows.push([tr('重开条件', 'Reopen if'), reopenIf]);
  if (detail) detailRows.push([tr('详细说明', 'Detail'), detail]);
  if (metricKey && val) detailRows.push([tr('核心指标', 'Metric'), `${metricKey} = ${val}`]);
  if (ev) detailRows.push([tr('依据', 'Evidence'), ev]);

  return {
    main,
    valuePill: norm === 'quant_anchor' && val ? val : '',
    valueTitle: metricKey && val ? `${metricKey} = ${val}` : val,
    detailRows,
    langSample: statement || main,
  };
}

export function normalizeEscortReceipt(rawReceipt, v4Items = [], { blockedIds = null } = {}) {
  if (!rawReceipt || typeof rawReceipt !== 'object') return null;
  const kindRaw = str(rawReceipt.kind || rawReceipt.type || rawReceipt.source).toLowerCase();
  if (kindRaw.includes('abstained') || kindRaw.includes('missed')) return null;

  const blocked = blockedIds instanceof Set ? blockedIds : Array.isArray(blockedIds) ? new Set(blockedIds.map(str).filter(Boolean)) : null;
  const byId = new Map();
  if (Array.isArray(v4Items)) for (const it of v4Items) if (it?.id) byId.set(String(it.id), it);
  const rawList = rawReceipt.items || rawReceipt.injectedItems || rawReceipt.reanchoredItems;
  const hadRawItems = Array.isArray(rawList) && rawList.length > 0;
  const items = [];
  for (const entry of Array.isArray(rawList) ? rawList : []) {
    if (!entry) continue;
    const isStr = typeof entry === 'string';
    const key = isStr ? str(entry) : entry.id ? String(entry.id) : '';
    if (isStr && !key) continue;
    const matched = key ? byId.get(key) : null;
    const item = isStr ? (matched ? { ...matched } : { id: key, statement: key }) : typeof entry === 'object' ? (matched ? { ...matched, ...entry } : entry) : null;
    if (!item) continue;
    const st = str(item.status || matched?.status).toLowerCase();
    if ((item.id && blocked?.has(String(item.id))) || st === 'dismissed' || st === 'resolved') continue;
    items.push(item);
  }
  if (hadRawItems && items.length === 0) return null;

  const count = items.length || Math.max(0, Number(rawReceipt.count ?? rawReceipt.injectedCount ?? rawReceipt.itemCount ?? 0) || 0);
  const summary = str(rawReceipt.summary);
  if (count <= 0 && !summary) return null;

  const isRepoPitfall = kindRaw.includes('pitfall') || kindRaw.includes('repo') || kindRaw === 'escort_injected' || Boolean(rawReceipt.escortRevision);
  const cpNum = Math.max(0, Number(rawReceipt.compactionNumber ?? rawReceipt.compactionNum ?? rawReceipt.compactionCount ?? rawReceipt.cpNum ?? rawReceipt.generation ?? rawReceipt.gen ?? 0) || 0);
  const ts = Number(rawReceipt.ts || rawReceipt.createdAtMs || rawReceipt.injectedAtMs || 0);
  const id = String(rawReceipt.id || `${kindRaw || 'compaction'}:${cpNum}:${rawReceipt.escortRevision || 0}:${count}:${ts}`);
  return { id, isRepoPitfall, cpNum, count, items, summary, ts };
}

export function collectBlockedReceiptIds({ view = null, summary = null, v4Items = [], repoPitfalls = [] } = {}) {
  const blocked = new Set();
  for (const list of [view?.dismissedIds, view?.resolvedIds, summary?.dismissedIds, summary?.resolvedIds]) {
    if (Array.isArray(list)) for (const rawId of list) { const id = str(rawId); if (id) blocked.add(id); }
  }
  for (const it of Array.isArray(v4Items) ? v4Items : []) if (it?.id && (it.status === 'dismissed' || it.status === 'resolved')) blocked.add(String(it.id));
  for (const p of Array.isArray(repoPitfalls) ? repoPitfalls : []) if (p?.id && p.status === 'dismissed') blocked.add(String(p.id));
  return blocked.size > 0 ? blocked : null;
}

const normMsStatus = (raw) => (/^(done|completed|finished)$/i.test(str(raw)) ? 'done' : /^(active|in[_-]progress|current|running)$/i.test(str(raw)) ? 'active' : /^(failed|error)$/i.test(str(raw)) ? 'failed' : 'pending');
const msGlyph = (st) => (st === 'done' ? '✓' : st === 'active' ? '▶' : st === 'failed' ? '✕' : '○');

export function formatEscortReceiptChip(receipt, isZh) {
  if (!receipt) return '';
  if (receipt.isRepoPitfall) return isZh ? `⚡ 已带入 ${receipt.count} 条避坑` : `⚡ +${receipt.count} pitfall${receipt.count === 1 ? '' : 's'} active`;
  if (receipt.cpNum > 0) return isZh ? `⚡ 压缩 #${receipt.cpNum} 已续接 ${receipt.count} 项` : `⚡ Compaction #${receipt.cpNum}: +${receipt.count} kept`;
  return isZh ? `⚡ 已续接 ${receipt.count} 项` : `⚡ +${receipt.count} kept`;
}

function formatEscortReceiptHeader(receipt, tr) {
  if (!receipt) return '';
  if (receipt.isRepoPitfall) return tr(`⚡ 已带入 ${receipt.count} 条同仓避坑`, `⚡ ${receipt.count} repo pitfall${receipt.count === 1 ? '' : 's'} active`);
  if (receipt.cpNum > 0) return tr(`⚡ 压缩 #${receipt.cpNum} 已续接 ${receipt.count} 项原生摘要遗漏`, `⚡ Compaction #${receipt.cpNum}: kept ${receipt.count} omitted item${receipt.count === 1 ? '' : 's'}`);
  return tr(`⚡ 已续接 ${receipt.count} 项原生摘要遗漏`, `⚡ Kept ${receipt.count} omitted item${receipt.count === 1 ? '' : 's'}`);
}

function normalizeWorkspaceTruth(rawTruth, fallbackWorktreeRoot = '') {
  const wt = rawTruth && typeof rawTruth === 'object' ? rawTruth : null;
  const topLevel = str(wt?.topLevel || wt?.worktreePath || fallbackWorktreeRoot);
  const branch = str(wt?.branch);
  const branchStatus = str(wt?.branchStatus || (branch ? 'ok' : ''));
  const headSha = str(wt?.headSha);
  const dirtyStatus = str(wt?.dirtyStatus);
  const dirtyCount = typeof wt?.dirtyCount === 'number' && Number.isFinite(wt.dirtyCount) ? wt.dirtyCount : null;
  const isWorktree = Boolean(wt?.isWorktree || (wt?.repoRoot && topLevel && wt.repoRoot !== topLevel));
  if (!branch && branchStatus !== 'unknown' && !topLevel && !headSha && !dirtyStatus && dirtyCount === null) return null;
  return { topLevel, branch, branchStatus, headSha, dirtyStatus, dirtyCount, isWorktree };
}

function runActionButton(btn, fn) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  void Promise.resolve(fn()).finally(() => { btn.disabled = false; });
}

function makeActionBtn(cls, label, { title = '', onAction } = {}) {
  const btn = makeOwnEl('button', cls, label, { ...(title ? { title } : {}), onClick: onStop(() => runActionButton(btn, onAction)) });
  return btn;
}

function bindCollapsibleDetail({ key, expandedSet, headEl, detailsEl, tr }) {
  const isOpen = expandedSet.has(key);
  detailsEl.hidden = !isOpen;
  let btn = null;
  const flip = onStop(() => {
    const next = detailsEl.hidden;
    detailsEl.hidden = !next;
    if (next) expandedSet.add(key); else expandedSet.delete(key);
    setLeafText(btn, next ? tr('收起 ▴', 'Hide ▴') : tr('详情 ▾', 'Details ▾'));
    btn.setAttribute('aria-expanded', next ? 'true' : 'false');
  });
  btn = makeOwnEl('button', 'agy-hlb-v4-act is-toggle', isOpen ? tr('收起 ▴', 'Hide ▴') : tr('详情 ▾', 'Details ▾'), {
    'aria-expanded': isOpen ? 'true' : 'false', onClick: flip,
  });
  headEl.addEventListener('click', (e) => { if (!e.target?.closest?.('button')) flip(e); });
  return btn;
}

function mkTitledSec(cls, listCls = 'agy-hlb-v4-list', titleCls = 'agy-hlb-sec-title') {
  const sec = makeOwnEl('div', `agy-hlb-sec ${cls}`, null, { hidden: true });
  const hdr = makeOwnEl('div', 'agy-hlb-sec-hdr');
  const title = makeOwnEl('span', titleCls, '');
  hdr.appendChild(title);
  const list = makeOwnEl('div', listCls);
  sec.append(hdr, list);
  return { sec, hdr, title, list };
}

function mkAccordionSec(cls, extraBtn) {
  const sec = makeOwnEl('div', `agy-hlb-sec ${cls}`, null, { hidden: true });
  const hdr = makeOwnEl('div', 'agy-hlb-sec-hdr');
  const toggleBtn = makeOwnEl('button', 'agy-hlb-collapse-hdr', '', { 'aria-expanded': 'false' });
  hdr.append(toggleBtn, extraBtn);
  const list = makeOwnEl('div', 'agy-hlb-v4-list', null, { hidden: true });
  sec.append(hdr, list);
  return { sec, toggleBtn, list };
}

export function createLineageCharterCardView({
  onOpenHop, onMutate, onEscortRepoPitfalls, onDismissRepoPitfall, onDismissRepoPitfalls,
  onDismissV4Item, onDismissV4Items, onResolveV4Item, onDismissMilestone, onSetGoal, onOpenArtifact,
} = {}) {
  const drawerEl = makeOwnEl('div', 'agy-hlb-drawer', null, { hidden: true });
  const loadingEl = makeOwnEl('div', 'agy-hlb-loading', '', { hidden: true });

  const hdrBar = makeOwnEl('div', 'agy-hlb-drawer-hdr');
  const hdrLeft = makeOwnEl('div', 'agy-hlb-hdr-left');
  const hdrTitle = makeOwnEl('span', 'agy-hlb-drawer-title', '');
  const truthRow = makeOwnEl('div', 'agy-hlb-truth-row', null, { hidden: true });
  hdrLeft.append(hdrTitle, truthRow);
  const hdrRight = makeOwnEl('div', 'agy-hlb-hdr-right');
  const syncPill = makeOwnEl('span', 'agy-hlb-sync-pill', '', { hidden: true });
  const goalEditBtn = makeOwnEl('button', 'agy-hlb-goal-btn', '');
  const refreshBtn = makeOwnEl('button', 'agy-hlb-redistill-btn', '');
  hdrRight.append(syncPill, goalEditBtn, refreshBtn);
  hdrBar.append(hdrLeft, hdrRight);

  const goalEditWrap = makeOwnEl('div', 'agy-hlb-goal-edit', null, { hidden: true });
  const secGoal = makeOwnEl('div', 'agy-hlb-sec agy-hlb-sec-goal', null, { hidden: true });
  const goalTextEl = makeOwnEl('div', 'agy-hlb-goal-text', '');
  secGoal.appendChild(goalTextEl);

  const secHops = makeOwnEl('div', 'agy-hlb-sec agy-hlb-sec-hops', null, { hidden: true });
  const hopsTrail = makeOwnEl('div', 'agy-hlb-hops-trail');
  secHops.appendChild(hopsTrail);

  const { sec: secReceipt, title: receiptTitle, list: receiptList } = mkTitledSec('agy-hlb-sec-receipt', 'agy-hlb-v4-list', 'agy-hlb-sec-title agy-hlb-receipt-title');
  const { sec: secMilestones, title: milestonesTitle, list: milestonesList } = mkTitledSec('agy-hlb-sec-milestones', 'agy-hlb-ms-list');

  const secAnchors = makeOwnEl('div', 'agy-hlb-sec agy-hlb-sec-anchors', null, { hidden: true });
  const gridEl = makeOwnEl('div', 'agy-hlb-grid');
  const mkCol = (cls) => {
    const col = makeOwnEl('div', `agy-hlb-col ${cls}`, null, { hidden: true });
    const hdr = makeOwnEl('div', 'agy-hlb-col-hdr', '');
    const list = makeOwnEl('div', 'agy-hlb-v4-list');
    col.append(hdr, list);
    return { col, hdr, list };
  };
  const agreeCol = mkCol('agy-hlb-col-agreements');
  const deadCol = mkCol('agy-hlb-col-dead');
  gridEl.append(agreeCol.col, deadCol.col);
  secAnchors.appendChild(gridEl);

  const emptyNoteEl = makeOwnEl('div', 'agy-hlb-empty', '', { hidden: true });
  const { sec: secArtifacts, title: artifactsTitle, list: artifactsRow } = mkTitledSec('agy-hlb-sec-artifacts', 'agy-hlb-art-row');

  const escortAllBtn = makeOwnEl('button', 'agy-hlb-radar-btn', '', { hidden: true });
  const { sec: secPitfalls, toggleBtn: pitfallsToggleBtn, list: pitfallsList } = mkAccordionSec('agy-hlb-sec-pitfalls', escortAllBtn);

  const legacyClearBtn = makeOwnEl('button', 'agy-hlb-v4-act is-dismiss agy-hlb-legacy-clear', '');
  const { sec: secLegacy, toggleBtn: legacyToggleBtn, list: legacyList } = mkAccordionSec('agy-hlb-sec-legacy', legacyClearBtn);

  drawerEl.append(loadingEl, hdrBar, goalEditWrap, secGoal, secHops, secReceipt, secMilestones, secAnchors, emptyNoteEl, secArtifacts, secPitfalls, secLegacy);

  let activeCid = '', refreshBusy = false, lastRenderSig = '', currentIsZh = true, currentGoalOverride = '';
  let goalEditing = false, goalInputEl = null, pitfallsExpanded = false, pitfallsCountCache = 0;
  let pitfallsNormalCountCache = 0, pitfallsLegacyCountCache = 0, pitfallsLegacyExpanded = false;
  let legacyExpanded = false, legacyCountCache = 0, legacyIdsCache = [];
  const expandedDetailIds = new Set();
  const expandedMilestoneIds = new Set();

  const trNow = (zh, en) => (currentIsZh ? zh : en);
  const callIdOp = (cb, op, id) => (!id ? Promise.resolve(false) : typeof cb === 'function' ? cb(id) : onMutate?.({ op, id }));
  const triggerEscortPitfalls = (ids = null) => (
    typeof onEscortRepoPitfalls === 'function'
      ? onEscortRepoPitfalls(ids)
      : onMutate?.(Array.isArray(ids) && ids.length > 0 ? { op: 'escort_repo_pitfalls', ids, id: ids[0] } : { op: 'escort_repo_pitfalls' })
  );
  const triggerDismissRepoPitfalls = (ids) => {
    const cleanIds = (Array.isArray(ids) ? ids : []).filter(Boolean);
    if (cleanIds.length === 0) return Promise.resolve(false);
    return typeof onDismissRepoPitfalls === 'function'
      ? onDismissRepoPitfalls(cleanIds)
      : onMutate?.({ op: 'dismiss_repo_pitfalls', ids: cleanIds });
  };

  function syncPitfallsToggleUi() {
    pitfallsList.hidden = !pitfallsExpanded;
    pitfallsToggleBtn.setAttribute('aria-expanded', pitfallsExpanded ? 'true' : 'false');
    const a = pitfallsExpanded ? '▴' : '▾';
    if (currentIsZh && pitfallsLegacyCountCache > 0 && pitfallsNormalCountCache === 0) {
      setLeafText(pitfallsToggleBtn, `同仓避坑 (${pitfallsCountCache} · 早期英文) ${a}`);
    } else {
      setLeafText(pitfallsToggleBtn, trNow(`同仓避坑 (${pitfallsCountCache}) ${a}`, `Repo Pitfalls (${pitfallsCountCache}) ${a}`));
    }
  }

  function syncLegacyToggleUi() {
    legacyList.hidden = !legacyExpanded;
    legacyToggleBtn.setAttribute('aria-expanded', legacyExpanded ? 'true' : 'false');
    setLeafText(legacyToggleBtn, `早期记录 (${legacyCountCache}) ${legacyExpanded ? '▴' : '▾'}`);
  }

  function closeGoalEditor() {
    goalEditing = false; goalInputEl = null;
    goalEditWrap.replaceChildren(); goalEditWrap.hidden = true;
    secGoal.hidden = !currentGoalOverride;
  }

  function openGoalEditor() {
    if (goalEditing) { closeGoalEditor(); return; }
    goalEditing = true; secGoal.hidden = true; goalEditWrap.replaceChildren();
    const input = makeOwnEl('input', 'agy-hlb-goal-input', null, {
      type: 'text', placeholder: trNow('输入任务目标（留空保存可清除）…', 'Enter task goal (empty to clear)…'), maxlength: '300',
    });
    input.value = currentGoalOverride;
    goalInputEl = input;
    const submit = () => {
      const v = str(input.value);
      closeGoalEditor();
      void Promise.resolve(typeof onSetGoal === 'function' ? onSetGoal(v) : onMutate?.({ op: 'set_goal', text: v }));
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
      else if (e.key === 'Escape') { e.preventDefault(); closeGoalEditor(); }
    });
    goalEditWrap.append(
      input,
      makeOwnEl('button', 'agy-hlb-goal-act is-save', trNow('保存', 'Save'), { onClick: onStop(submit) }),
      makeOwnEl('button', 'agy-hlb-goal-act', trNow('取消', 'Cancel'), { onClick: onStop(closeGoalEditor) })
    );
    goalEditWrap.hidden = false;
    try { input.focus(); input.select?.(); } catch {}
  }

  goalEditBtn.addEventListener('click', onStop(openGoalEditor));
  pitfallsToggleBtn.addEventListener('click', onStop(() => { pitfallsExpanded = !pitfallsExpanded; syncPitfallsToggleUi(); }));
  legacyToggleBtn.addEventListener('click', onStop(() => { legacyExpanded = !legacyExpanded; syncLegacyToggleUi(); }));
  legacyClearBtn.addEventListener('click', onStop(() => {
    if (legacyIdsCache.length === 0) return;
    const ids = [...legacyIdsCache];
    runActionButton(legacyClearBtn, () => (typeof onDismissV4Items === 'function' ? onDismissV4Items(ids) : onMutate?.({ op: 'dismiss_v4_items', ids })));
  }));
  refreshBtn.addEventListener('click', onStop(() => {
    if (refreshBusy) return;
    refreshBusy = true; refreshBtn.disabled = true;
    setLeafText(refreshBtn, refreshBtn.getAttribute('data-busy-lbl') || '…');
    void Promise.resolve(onMutate?.({ op: 'redistill' })).finally(() => {
      refreshBusy = false; refreshBtn.disabled = false;
      setLeafText(refreshBtn, refreshBtn.getAttribute('data-idle-lbl') || '↻');
    });
  }));
  escortAllBtn.addEventListener('click', onStop(() => runActionButton(escortAllBtn, () => triggerEscortPitfalls(null))));

  function buildDualLayerCard({ cardKey, mod, badgeLabel, main, valuePill = '', valueTitle = '', subMeta = '', detailRows = [], actionNodes = [], tr }) {
    const hasDetails = detailRows.length > 0;
    const card = makeOwnEl('div', `agy-hlb-v4-card agy-hlb-v4-item is-${mod}${hasDetails ? ' is-expandable' : ''}`);
    const head = makeOwnEl('div', 'agy-hlb-v4-head');
    head.appendChild(makeOwnEl('span', `agy-hlb-kind-badge agy-hlb-kind-badge--${mod}`, badgeLabel));
    if (valuePill) head.appendChild(makeOwnEl('span', 'agy-hlb-val-pill', valuePill, valueTitle ? { title: valueTitle } : null));
    head.appendChild(makeOwnEl('div', 'agy-hlb-v4-main', main));
    if (subMeta) head.appendChild(makeOwnEl('span', 'agy-hlb-v4-age', subMeta));

    let toggleBtn = null, detailsEl = null;
    if (hasDetails) {
      detailsEl = makeOwnEl('div', 'agy-hlb-v4-details');
      for (const [lbl, val] of detailRows) {
        const row = makeOwnEl('div', 'agy-hlb-detail-row');
        row.append(makeOwnEl('span', 'agy-hlb-detail-lbl', lbl), makeOwnEl('span', 'agy-hlb-detail-val', val));
        detailsEl.appendChild(row);
      }
      toggleBtn = bindCollapsibleDetail({ key: cardKey, expandedSet: expandedDetailIds, headEl: head, detailsEl, tr });
    }

    const allActions = toggleBtn ? [toggleBtn, ...actionNodes] : actionNodes;
    if (allActions.length > 0) {
      const wrap = makeOwnEl('div', 'agy-hlb-v4-actions');
      wrap.append(...allActions);
      head.appendChild(wrap);
    }
    card.appendChild(head);
    if (detailsEl) card.appendChild(detailsEl);
    return card;
  }

  function renderV4Card(item, { tr, mode = 'anchor', isRepoReceipt = false, keyPrefix = 'a' }) {
    const { mod, label } = getKindBadgeMeta(item.kind, tr);
    const { main, valuePill, valueTitle, detailRows } = extractV4DualLayer(item, tr);
    if (!main) return null;
    const actionNodes = [];
    if (item.id && mode === 'receipt') {
      actionNodes.push(makeActionBtn('agy-hlb-v4-act is-dismiss', tr('× 误报', '× Dismiss'), {
        title: isRepoReceipt ? tr('忽略此同仓避坑', 'Ignore repo pitfall') : tr('误报或已过时，下轮不再续接', 'Dismiss false positive'),
        onAction: () => (isRepoReceipt ? callIdOp(onDismissRepoPitfall, 'dismiss_repo_pitfall', item.id) : callIdOp(onDismissV4Item, 'dismiss_v4_item', item.id)),
      }));
    } else if (item.id && mode === 'anchor') {
      actionNodes.push(
        makeActionBtn('agy-hlb-v4-act is-resolve', '✓', { title: tr('标记已解决', 'Mark resolved'), onAction: () => callIdOp(onResolveV4Item, 'resolve_v4_item', item.id) }),
        makeActionBtn('agy-hlb-v4-act is-dismiss', '×', { title: tr('忽略此项', 'Dismiss item'), onAction: () => callIdOp(onDismissV4Item, 'dismiss_v4_item', item.id) })
      );
    }
    return buildDualLayerCard({
      cardKey: `${keyPrefix}:${item.id || main.slice(0, 40)}`, mod, badgeLabel: label,
      main, valuePill, valueTitle, detailRows, actionNodes, tr,
    });
  }

  function buildPitfallCard(p, tr, preExtracted = null) {
    const { main, detailRows } = preExtracted || extractV4DualLayer({ ...p, kind: 'verified_dead_end' }, tr);
    if (!main) return null;
    const rows = [...detailRows];
    const rawCid = str(p.sourceCid || p.cid || p.fromCid);
    if (rawCid) rows.push([tr('来源会话', 'Source chat'), rawCid.slice(0, 8)]);
    const actionNodes = [
      p.escorted || p.status === 'escorted'
        ? makeOwnEl('span', 'agy-hlb-v4-chip is-escorted', tr('已带入 ✓', 'Active ✓'))
        : makeActionBtn('agy-hlb-radar-btn', tr('带入会话', 'Bring in'), { onAction: () => triggerEscortPitfalls(p.id ? [p.id] : null) }),
    ];
    if (p.id) {
      actionNodes.push(makeActionBtn('agy-hlb-v4-act is-dismiss', tr('× 忽略', '× Ignore'), {
        onAction: () => callIdOp(onDismissRepoPitfall, 'dismiss_repo_pitfall', p.id),
      }));
    }
    return buildDualLayerCard({
      cardKey: `pit:${p.id || main.slice(0, 40)}`, mod: 'dead', badgeLabel: tr('避坑', 'Pitfall'),
      main, subMeta: formatAgeHours(p), detailRows: rows, actionNodes, tr,
    });
  }

  function renderMilestoneRow(m, tr) {
    const title = str(m.title || m.statement || m.text || m.label);
    if (!title) return null;
    const status = normMsStatus(m.status);
    const detail = str(m.detail || m.summary || m.description);
    const subSteps = Array.isArray(m.subSteps) ? m.subSteps.filter((s) => s && str(s.title)) : [];
    const ev = str(m.evidenceRef || m.evidence_ref);
    const hasDetails = Boolean(detail || subSteps.length > 0 || ev);

    const row = makeOwnEl('div', `agy-hlb-ms-row is-${status}${hasDetails ? ' is-expandable' : ''}`);
    const head = makeOwnEl('div', 'agy-hlb-ms-head');
    head.append(makeOwnEl('span', `agy-hlb-ms-glyph is-${status}`, msGlyph(status), { 'aria-hidden': 'true' }), makeOwnEl('span', 'agy-hlb-ms-title', title));

    let detailsEl = null, toggleBtn = null;
    if (hasDetails) {
      detailsEl = makeOwnEl('div', 'agy-hlb-ms-detail');
      if (subSteps.length > 0) {
        const subList = makeOwnEl('div', 'agy-hlb-ms-substeps');
        for (const s of subSteps) {
          const st = normMsStatus(s.status);
          const subEl = makeOwnEl('div', `agy-hlb-ms-substep is-${st}`);
          subEl.append(makeOwnEl('span', `agy-hlb-ms-substep-glyph is-${st}`, msGlyph(st), { 'aria-hidden': 'true' }), makeOwnEl('span', 'agy-hlb-ms-substep-title', str(s.title)));
          subList.appendChild(subEl);
        }
        detailsEl.appendChild(subList);
      } else if (detail) {
        detailsEl.appendChild(makeOwnEl('div', 'agy-hlb-ms-detail-txt', detail));
      }
      if (ev) {
        const evRow = makeOwnEl('div', 'agy-hlb-detail-row');
        evRow.append(makeOwnEl('span', 'agy-hlb-detail-lbl', tr('依据', 'Evidence')), makeOwnEl('span', 'agy-hlb-detail-val', ev));
        detailsEl.appendChild(evRow);
      }
      toggleBtn = bindCollapsibleDetail({ key: `ms:${m.id || title.slice(0, 40)}`, expandedSet: expandedMilestoneIds, headEl: head, detailsEl, tr });
    }

    const actions = makeOwnEl('div', 'agy-hlb-v4-actions');
    if (toggleBtn) actions.appendChild(toggleBtn);
    if (m.id) actions.appendChild(makeActionBtn('agy-hlb-v4-act is-dismiss agy-hlb-ms-dismiss', '×', { title: tr('移除该阶段进展', 'Dismiss milestone'), onAction: () => callIdOp(onDismissMilestone, 'dismiss_milestone', m.id) }));
    if (actions.childNodes.length > 0) head.appendChild(actions);

    row.appendChild(head);
    if (detailsEl) row.appendChild(detailsEl);
    return row;
  }

  function renderWorkspaceTruthChips(wtTruth, tr) {
    truthRow.replaceChildren();
    truthRow.hidden = !wtTruth;
    if (!wtTruth) return;
    if (wtTruth.branch) truthRow.appendChild(makeOwnEl('span', 'agy-hlb-truth-chip', `⎇ ${wtTruth.branch}`, wtTruth.headSha ? { title: `${wtTruth.branch} (${wtTruth.headSha})` } : null));
    else if (wtTruth.branchStatus === 'unknown') truthRow.appendChild(makeOwnEl('span', 'agy-hlb-truth-chip is-unknown', tr('分支未知', 'branch unknown')));
    const wtName = wtTruth.topLevel ? wtTruth.topLevel.split(/[\\/]/).filter(Boolean).pop() : '';
    if (wtName) truthRow.appendChild(makeOwnEl('span', 'agy-hlb-truth-chip', wtTruth.isWorktree ? `WT: ${wtName}` : wtName, { title: wtTruth.topLevel }));
    if (wtTruth.dirtyStatus === 'unknown') truthRow.appendChild(makeOwnEl('span', 'agy-hlb-truth-chip is-unknown', tr('状态未知', 'unknown')));
    else if (typeof wtTruth.dirtyCount === 'number') {
      truthRow.appendChild(makeOwnEl('span', `agy-hlb-truth-chip${wtTruth.dirtyCount > 0 ? ' is-dirty' : ''}`, wtTruth.dirtyCount === 0 ? tr('工作树干净', 'clean') : tr(`${wtTruth.dirtyCount} 项未提交`, `${wtTruth.dirtyCount} dirty`)));
    }
  }

  function resetChatUiState(nextCid) {
    activeCid = nextCid || ''; lastRenderSig = ''; pitfallsExpanded = false; pitfallsLegacyExpanded = false;
    pitfallsCountCache = 0; pitfallsNormalCountCache = 0; pitfallsLegacyCountCache = 0; legacyExpanded = false;
    expandedDetailIds.clear(); expandedMilestoneIds.clear(); closeGoalEditor();
  }

  function setPitfallsExpanded(open, cidFor = '') {
    if (cidFor && cidFor !== activeCid) resetChatUiState(cidFor);
    pitfallsExpanded = Boolean(open);
    syncPitfallsToggleUi();
  }

  const isEditingGoal = () => Boolean(goalEditing && goalInputEl && goalInputEl.ownerDocument?.activeElement === goalInputEl);

  function render({ cid, expanded, loading, view, isZh, saveNotice = '', repoPitfalls: propPitfalls = null, workspaceTruth: propTruth = null }) {
    currentIsZh = Boolean(isZh);
    const tr = (zh, en) => (currentIsZh ? zh : en);
    if (cid !== activeCid) resetChatUiState(cid);
    drawerEl.hidden = !expanded;
    if (!expanded) { if (goalEditing) closeGoalEditor(); return; }

    const mergedPitfalls = Array.isArray(view?.repoPitfalls) && view.repoPitfalls.length > 0 ? view.repoPitfalls : Array.isArray(propPitfalls) ? propPitfalls : [];
    const activePitfalls = mergedPitfalls.filter((p) => p && p.status !== 'dismissed');
    const showLoading = Boolean(loading && !view && activePitfalls.length === 0);
    loadingEl.hidden = !showLoading;
    if (showLoading) setLeafText(loadingEl, tr('正在加载任务谱系…', 'Loading task lineage…'));

    const noData = showLoading || (!view && activePitfalls.length === 0);
    hdrBar.hidden = noData;
    if (noData) {
      if (goalEditing) closeGoalEditor();
      for (const el of [secGoal, secHops, secReceipt, secMilestones, secAnchors, secArtifacts, secPitfalls, secLegacy, emptyNoteEl]) el.hidden = true;
      return;
    }

    setLeafText(hdrTitle, tr('任务谱系', 'Task Lineage'));
    setLeafText(goalEditBtn, tr('✎ 目标', '✎ Goal'));
    goalEditBtn.title = tr('设定或修改当前任务目标', 'Set or edit task goal');
    const idleLbl = tr('↻ 刷新', '↻ Refresh'), busyLbl = tr('刷新中…', 'Refreshing…');
    refreshBtn.setAttribute('data-idle-lbl', idleLbl);
    refreshBtn.setAttribute('data-busy-lbl', busyLbl);
    refreshBtn.disabled = refreshBusy;
    setLeafText(refreshBtn, refreshBusy ? busyLbl : idleLbl);
    refreshBtn.title = tr('刷新本地任务谱系与工作树状态', 'Refresh local task lineage & workspace state');
    syncPill.hidden = !saveNotice;
    if (saveNotice) setLeafText(syncPill, saveNotice);

    const rawV4 = Array.isArray(view?.v4Items) ? view.v4Items : Array.isArray(view?.items) ? view.items : [];
    const activeV4 = rawV4.filter((it) => it && it.status !== 'dismissed' && it.status !== 'resolved');
    const activeMilestones = (Array.isArray(view?.milestones) ? view.milestones : []).filter((m) => m && m.status !== 'dismissed').slice(0, 8);
    const chainArtifacts = (Array.isArray(view?.chainArtifacts) ? view.chainArtifacts : []).filter((a) => a && a.name && a.path).slice(0, 6);
    const blockedReceiptIds = collectBlockedReceiptIds({ view, v4Items: rawV4, repoPitfalls: mergedPitfalls });
    const receipt = normalizeEscortReceipt(view?.latestReceipt || null, rawV4, { blockedIds: blockedReceiptIds });
    const goalText = str(view?.userGoalOverride);
    currentGoalOverride = goalText;
    const hopNodes = Array.isArray(view?.hopNodes) ? view.hopNodes : [];
    const wtTruth = normalizeWorkspaceTruth(view?.workspaceTruth || propTruth || null, view?.activeWorktreeRoot || view?.worktreePath || '');

    const viewSig = JSON.stringify([
      cid, currentIsZh ? 1 : 0, goalText, wtTruth,
      receipt ? [receipt.id, receipt.isRepoPitfall ? 1 : 0, receipt.cpNum, receipt.count, receipt.summary, receipt.items.map((x) => [x.id, x.kind, x.statement, x.text, x.tried, x.whyFailed, x.detail])] : null,
      activeMilestones.map((m) => [
        m.id, m.status, m.title || m.statement || m.text || m.label,
        m.detail || m.summary || m.description, m.evidenceRef || m.evidence_ref,
        Array.isArray(m.subSteps) ? m.subSteps.map((s) => (s ? [s.status, s.title] : null)) : null,
      ]),
      activeV4.map((x) => [x.id, x.kind, x.statement, x.text, x.tried, x.whyFailed, x.reopenIf, x.detail, x.metricOrKey, x.value, x.evidenceRef, x.stepIndex ?? x.stepIdx]),
      chainArtifacts.map((a) => [a.hopIndex, a.name, a.path, a.mtimeMs]),
      activePitfalls.map((p) => [p.id, p.statement, p.tried, p.whyFailed, p.reopenIf, p.detail, p.evidenceRef, p.escorted ? 1 : 0, p.status, formatAgeHours(p), p.sourceCid || p.cid]),
      hopNodes.map((n) => [n.hopIndex, n.cid, n.title, n.isCurrent ? 1 : 0]),
    ]);
    if (viewSig === lastRenderSig) return;
    lastRenderSig = viewSig;

    renderWorkspaceTruthChips(wtTruth, tr);
    secGoal.hidden = !(goalText && !goalEditing);
    if (goalText && !goalEditing) setLeafText(goalTextEl, goalText);

    hopsTrail.replaceChildren();
    secHops.hidden = hopNodes.length <= 1;
    if (hopNodes.length > 1) {
      hopNodes.forEach((node, idx) => {
        if (idx > 0) hopsTrail.appendChild(makeOwnEl('span', 'agy-hlb-hop-sep', '→'));
        const label = node.isCurrent ? `H${node.hopIndex} · ${node.title} (${tr('当前', 'Now')})` : `H${node.hopIndex} · ${node.title}`;
        hopsTrail.appendChild(makeOwnEl('button', `agy-hlb-hop-chip${node.isCurrent ? ' is-current' : ''}`, label, {
          disabled: Boolean(node.isCurrent),
          ...(!node.isCurrent ? { title: tr(`切换到历史窗口：${node.title}`, `Switch to hop: ${node.title}`), onClick: onStop(() => onOpenHop?.(node.cid)) } : {}),
        }));
      });
    }

    receiptList.replaceChildren();
    secReceipt.hidden = !receipt;
    if (receipt) {
      setLeafText(receiptTitle, formatEscortReceiptHeader(receipt, tr));
      for (const item of receipt.items) {
        const card = renderV4Card(item, { tr, mode: 'receipt', isRepoReceipt: Boolean(receipt.isRepoPitfall), keyPrefix: 'rcpt' });
        if (card) receiptList.appendChild(card);
      }
      if (receiptList.childNodes.length === 0 && receipt.summary) receiptList.appendChild(makeOwnEl('div', 'agy-hlb-receipt-summary', receipt.summary));
      receiptList.hidden = receiptList.childNodes.length === 0;
    }

    milestonesList.replaceChildren();
    if (activeMilestones.length > 0) {
      setLeafText(milestonesTitle, tr('阶段进展', 'Milestones'));
      for (const m of activeMilestones) { const row = renderMilestoneRow(m, tr); if (row) milestonesList.appendChild(row); }
    }
    secMilestones.hidden = milestonesList.childNodes.length === 0;

    const normalV4 = [], legacyEnV4 = [];
    for (const item of activeV4) {
      const { main, langSample } = extractV4DualLayer(item, tr);
      if (!main) continue;
      if (currentIsZh && !CJK_RE.test(langSample)) legacyEnV4.push(item);
      else normalV4.push(item);
    }

    agreeCol.list.replaceChildren();
    deadCol.list.replaceChildren();
    setLeafText(agreeCol.hdr, tr('关键约定', 'Key Agreements'));
    setLeafText(deadCol.hdr, tr('已排除方案', 'Ruled-Out Approaches'));
    for (const item of normalV4) {
      const card = renderV4Card(item, { tr, mode: 'anchor', keyPrefix: 'v4' });
      if (!card) continue;
      (normalizeV4Kind(item.kind) === 'verified_dead_end' ? deadCol.list : agreeCol.list).appendChild(card);
    }
    agreeCol.col.hidden = agreeCol.list.childNodes.length === 0;
    deadCol.col.hidden = deadCol.list.childNodes.length === 0;
    secAnchors.hidden = agreeCol.col.hidden && deadCol.col.hidden;

    artifactsRow.replaceChildren();
    secArtifacts.hidden = chainArtifacts.length === 0;
    if (chainArtifacts.length > 0) {
      setLeafText(artifactsTitle, tr('关联文档', 'Related Docs'));
      for (const art of chainArtifacts) {
        const pfx = Number.isFinite(Number(art.hopIndex)) ? `H${Number(art.hopIndex)} · ` : '';
        artifactsRow.appendChild(makeOwnEl('button', 'agy-hlb-art-chip', `${pfx}${art.name}`, { title: art.path, onClick: onStop(() => onOpenArtifact?.(art.path)) }));
      }
    }

    pitfallsList.replaceChildren();
    const normalPitfalls = [], legacyEnPitfalls = [];
    for (const p of activePitfalls) {
      const extracted = extractV4DualLayer({ ...p, kind: 'verified_dead_end' }, tr);
      if (!extracted.main) continue;
      if (currentIsZh && !CJK_RE.test(extracted.langSample)) legacyEnPitfalls.push({ p, extracted });
      else normalPitfalls.push({ p, extracted });
    }
    pitfallsNormalCountCache = normalPitfalls.length;
    pitfallsLegacyCountCache = legacyEnPitfalls.length;
    pitfallsCountCache = normalPitfalls.length + legacyEnPitfalls.length;
    if (pitfallsCountCache > 0) {
      secPitfalls.hidden = false;
      syncPitfallsToggleUi();
      const unescorted = [...normalPitfalls, ...legacyEnPitfalls].filter(({ p }) => !p.escorted && p.status !== 'escorted').length;
      escortAllBtn.hidden = unescorted === 0;
      if (unescorted > 0) setLeafText(escortAllBtn, tr('全部带入', 'Bring all in'));
      const appendPitCards = (host, list) => { for (const { p, extracted } of list) { const c = buildPitfallCard(p, tr, extracted); if (c) host.appendChild(c); } };
      appendPitCards(pitfallsList, normalPitfalls);
      if (currentIsZh && legacyEnPitfalls.length > 0) {
        const legacyPitfallIds = legacyEnPitfalls.map(({ p }) => p.id).filter(Boolean);
        const legacyBar = makeOwnEl('div', 'agy-hlb-pitfalls-legacy-bar');
        const clearBtn = legacyPitfallIds.length > 0
          ? makeActionBtn('agy-hlb-v4-act is-dismiss agy-hlb-pitfalls-legacy-clear', '清理早期英文', {
              title: '一键批量忽略这些早期英文避坑记录',
              onAction: () => triggerDismissRepoPitfalls(legacyPitfallIds),
            })
          : null;
        if (normalPitfalls.length === 0) {
          legacyBar.appendChild(makeOwnEl('span', 'agy-hlb-pitfalls-legacy-lbl', '早期英文避坑（可一键清理）'));
          if (clearBtn) legacyBar.appendChild(clearBtn);
          pitfallsList.appendChild(legacyBar);
          appendPitCards(pitfallsList, legacyEnPitfalls);
        } else {
          const legSubList = makeOwnEl('div', 'agy-hlb-pitfalls-legacy-list', null, { hidden: !pitfallsLegacyExpanded });
          const legToggleBtn = makeOwnEl('button', 'agy-hlb-collapse-hdr agy-hlb-pitfalls-legacy-toggle', '', { 'aria-expanded': pitfallsLegacyExpanded ? 'true' : 'false' });
          const syncLegSub = () => {
            legSubList.hidden = !pitfallsLegacyExpanded;
            legToggleBtn.setAttribute('aria-expanded', pitfallsLegacyExpanded ? 'true' : 'false');
            setLeafText(legToggleBtn, `早期英文避坑 (${legacyEnPitfalls.length}) ${pitfallsLegacyExpanded ? '▴' : '▾'}`);
          };
          syncLegSub();
          legToggleBtn.addEventListener('click', onStop(() => { pitfallsLegacyExpanded = !pitfallsLegacyExpanded; syncLegSub(); }));
          legacyBar.appendChild(legToggleBtn);
          if (clearBtn) legacyBar.appendChild(clearBtn);
          appendPitCards(legSubList, legacyEnPitfalls);
          pitfallsList.append(legacyBar, legSubList);
        }
      }
      if (pitfallsList.childNodes.length === 0) secPitfalls.hidden = true;
    } else {
      secPitfalls.hidden = true;
    }

    legacyList.replaceChildren();
    legacyCountCache = legacyEnV4.length;
    legacyIdsCache = legacyEnV4.map((it) => it.id).filter(Boolean);
    if (currentIsZh && legacyEnV4.length > 0) {
      secLegacy.hidden = false;
      syncLegacyToggleUi();
      setLeafText(legacyClearBtn, '清理早期记录');
      legacyClearBtn.hidden = legacyIdsCache.length === 0;
      legacyClearBtn.title = '一键批量忽略这些早期英文记录';
      for (const item of legacyEnV4) { const card = renderV4Card(item, { tr, mode: 'anchor', keyPrefix: 'leg' }); if (card) legacyList.appendChild(card); }
      if (legacyList.childNodes.length === 0) secLegacy.hidden = true;
    } else {
      secLegacy.hidden = true;
    }

    const noContent = !receipt && activeMilestones.length === 0 && activeV4.length === 0 && activePitfalls.length === 0 && chainArtifacts.length === 0;
    emptyNoteEl.hidden = !noContent;
    if (noContent) {
      setLeafText(emptyNoteEl, tr(
        '本会话暂无任务谱系记录 — 遇到阶段进展、关键约定、已排除方案或核心指标时会自动捕获',
        'No task lineage records yet — captured automatically on milestones, key agreements, ruled-out approaches, or locked metrics'
      ));
    }
  }

  return { el: drawerEl, render, setPitfallsExpanded, isEditingGoal };
}

export function appendCharterPreviewToHandoffCard(cardEl, { charterSummary, isZh }) {
  if (!cardEl || !charterSummary) return;
  const tr = (zh, en) => (isZh ? zh : en);
  const counts = getHardFactCounts(charterSummary);
  const ms = getMilestoneCount(charterSummary);
  const agree = counts.vetoCount + counts.quantCount;
  const blockedReceiptIds = collectBlockedReceiptIds({ summary: charterSummary });
  const receipt = normalizeEscortReceipt(charterSummary.latestReceipt || null, [], { blockedIds: blockedReceiptIds });
  const box = makeOwnEl('div', 'agy-am-charter-preview');
  const top = makeOwnEl('div', 'agy-am-cp-top');
  top.append(
    makeOwnEl('span', 'agy-am-cp-title', tr('任务谱系', 'Task Lineage')),
    makeOwnEl('button', 'agy-am-cp-btn', tr('查看详情', 'Inspect'), { 'data-agy-auto-action': 'handoff-inspect-charter' })
  );
  box.appendChild(top);

  const explicitGoal = str(charterSummary.userGoalOverride);
  if (explicitGoal) box.appendChild(makeOwnEl('div', 'agy-am-cp-goal', explicitGoal, { title: explicitGoal }));

  const stats = [];
  if (ms > 0) stats.push(tr(`${ms} 进展`, `${ms} stage${ms > 1 ? 's' : ''}`));
  if (agree > 0) stats.push(tr(`${agree} 约定`, `${agree} rule${agree > 1 ? 's' : ''}`));
  if (counts.deadEndCount > 0) stats.push(tr(`${counts.deadEndCount} 已排除`, `${counts.deadEndCount} ruled out`));
  if (receipt) stats.push(formatEscortReceiptChip(receipt, isZh));
  if (stats.length > 0) box.appendChild(makeOwnEl('div', 'agy-am-cp-stats', stats.join(' · ')));
  cardEl.appendChild(box);
}
