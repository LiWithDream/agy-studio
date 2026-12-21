/**
 * Pure Subagent Collection, Metadata Enrichment & Active-Only Lifecycle Store.
 */
import { elementById, pageElement, SEL_BG_SIDEBAR, SEL_OVERVIEW_PANEL } from '../../core/dom.mjs';
import { asList, asText, hasDocument, isArray, isCallable, isFiniteNumber, isNumeric, isString, trimText } from '../../core/env.mjs';

let cachedStore = null, lastScanTs = 0;
const trim = (v) => trimText(v);

function tsToMs(ts) {
  if (!ts) return 0;
  const n = isNumeric(ts) ? ts : isString(ts) ? Number(ts.trim()) : Number(ts?.seconds);
  if (isFiniteNumber(n) && n > 0) return Math.floor(n > 1e12 ? n : n * 1000);
  if (!isString(ts)) return 0;
  const p = Date.parse(ts.includes('T') ? ts.trim() : ts.trim().replace(' ', 'T'));
  return isFiniteNumber(p) && p > 0 ? p : 0;
}

export const RECENT_DB_ACTIVITY_MS = 12_000;
export const STALE_DONE_CACHE_MS = 8_000;

export function findLiveReduxStore() {
  if (!hasDocument()) return null;
  try {
    if (cachedStore?.getState?.()?.trajectorySummaries?.summaries) return cachedStore;
    const now = Date.now();
    if (now - lastScanTs < 4000) return null;
    lastScanTs = now;
    const roots = [elementById('root'), pageElement(SEL_OVERVIEW_PANEL), pageElement(SEL_BG_SIDEBAR), document.body?.firstElementChild].filter(Boolean);
    for (const r of roots) {
      const fk = Object.keys(r).find((k) => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$'));
      if (!fk) continue;
      const st = [r[fk]], seen = new Set();
      for (let i = 0; st.length && i < 180; i++) {
        const f = st.pop();
        if (!f || seen.has(f)) continue;
        seen.add(f);
        const mp = f.memoizedProps;
        const store = mp?.store || mp?.sidebarStore || mp?.value?.store;
        if (store?.getState?.()?.trajectorySummaries?.summaries) { cachedStore = store; return store; }
        if (f.child) st.push(f.child);
        if (f.sibling) st.push(f.sibling);
      }
    }
  } catch {}
  return null;
}

export function readLiveReduxSummaries() { return findLiveReduxStore()?.getState?.()?.trajectorySummaries?.summaries || null; }

export function isReduxSummaryRunning(s) {
  if (!s || s.killed) return false;
  const st = s.status ?? '';
  return Boolean(s.notFullyIdle || st === 2 || st === 3 || st === 4 || /RUNNING|IN_PROGRESS|ACTIVE/i.test(String(st)));
}

const descendantIndexCache = new WeakMap();

function getDescendantIndex(reduxSummaries) {
  let idx = descendantIndexCache.get(reduxSummaries);
  if (idx) return idx;
  const byParent = new Map(), byRoot = new Map();
  for (const [id, s] of Object.entries(reduxSummaries)) {
    if (!s) continue;
    const p = s.parentConversationId || s.trajectoryMetadata?.parentConversationId || '';
    const r = s.rootConversationId || s.trajectoryMetadata?.rootConversationId || '';
    if (p) {
      let list = byParent.get(p);
      if (!list) { list = []; byParent.set(p, list); }
      list.push(id);
    }
    if (r) {
      let list = byRoot.get(r);
      if (!list) { list = []; byRoot.set(r, list); }
      list.push(id);
    }
  }
  idx = { byParent, byRoot };
  descendantIndexCache.set(reduxSummaries, idx);
  return idx;
}

export function collectReduxDescendantEntries(parentCid, reduxSummaries, byParentIndex = null) {
  if (!parentCid || !reduxSummaries || typeof reduxSummaries !== 'object') return [];
  const { byParent, byRoot } = getDescendantIndex(reduxSummaries);
  const direct = new Set();
  for (const id of byParent.get(parentCid) || []) { if (id !== parentCid) direct.add(id); }
  for (const id of byRoot.get(parentCid) || []) { if (id !== parentCid) direct.add(id); }
  if (direct.size === 0) return [];
  const queue = Array.from(direct), seen = new Set([parentCid, ...queue]);
  for (let i = 0; i < queue.length; i += 1) {
    const kids = byParent.get(queue[i]);
    if (!kids) continue;
    for (const kid of kids) { if (!seen.has(kid)) { seen.add(kid); queue.push(kid); } }
  }
  const out = [];
  for (const id of queue) { const s = reduxSummaries[id]; if (s) out.push([id, s]); }
  return out;
}

export function resetReduxStoreCache() { cachedStore = null; lastScanTs = 0; }

export function computeLiveTaskState(data, liveDeltaMs = 0) {
  if (!data) return { data: null, liveDeltaMs: 0, primary: null, elapsedMs: 0, silentMs: 0, isStale: false, isSilent: false, isBg: false, isLlm: false, stateAttr: 'done' };
  const delta = Math.max(0, Number(liveDeltaMs || 0)), tasks = asList(data.bgTasks);
  const primary = tasks.find((t) => t?.isStale) || tasks[0] || null;
  const hasBg = Number(data.activeBgCount || 0) > 0, isSilent = Boolean(data.state === 'silent' && !hasBg);
  const elapsedMs = Number(primary?.elapsedMs ?? data.elapsedMs ?? 0) + (hasBg ? delta : 0);
  const silentMs = Number(primary?.silentMs ?? data.silentMs ?? 0) + (hasBg || isSilent ? delta : 0);
  const cap = Number(primary?.effectiveStaleMs || 0);
  const isStale = Boolean(data.state === 'stale' || primary?.isStale || (hasBg && cap > 0 && silentMs >= cap));
  const isBg = Boolean(hasBg && !isStale);
  const isLlm = Boolean(
    !isSilent &&
    (data.llmRunning === true || data.state === 'running' || (!hasBg && data.llmRunning !== false && !data.state && data.running === true))
  );
  const stateAttr = isStale ? 'stale' : isSilent ? 'silent' : isLlm ? 'running' : isBg ? 'bg-running' : data.state || (data.running ? 'running' : 'done');
  return { data, liveDeltaMs: delta, primary, elapsedMs, silentMs, isStale, isSilent, isBg, isLlm, stateAttr };
}

export function getSubagentDisplayMeta(ch) {
  const role = trim(ch?.role), m = role.match(/^Swarm Worker\s*\(([^)]+)\)$/i);
  if (m?.[1].trim()) return { primary: m[1].trim(), tag: 'swarm', full: role };
  const ag = trim(ch?.agentName), tp = trim(ch?.typeName);
  const primary = role || trim(ch?.title) || ag || tp || asText(ch?.id).slice(0, 8) || 'subagent';
  const raw = ag || tp;
  const tag = raw && raw.toLowerCase() !== primary.toLowerCase() ? raw : '';
  return { primary, tag, full: tag ? `${primary} (${tag})` : primary };
}

export function isSubagentChildActive(ch) {
  if (!ch || ch.killed) return false;
  if (ch.needsAttention) return true;
  if (ch.silent || ch.state === 'silent') return false;
  return Boolean(ch.running || ch.bgRunning || ch.stale || ch.state === 'running' || ch.state === 'bg-running' || ch.state === 'stale');
}

const mkChild = (id) => ({ id, title: '', role: '', agentName: '', typeName: '', running: false, summaryRunning: false, fromRedux: false, killed: false, needsAttention: false, calls: 0, outTok: 0, lastModifiedMs: 0, bgRunning: false, stale: false, silent: false, activeBgCount: 0, elapsedMs: 0, silentMs: 0, state: 'done' });

export function collectEnrichedChildren(parentCid, { metricsPayload = null, reduxSummaries = null, subCacheByCid = null, now = Date.now() } = {}) {
  if (!parentCid) return [];
  const byId = new Map();
  const getOr = (id) => byId.get(id) || (byId.set(id, mkChild(id)), byId.get(id));
  if (metricsPayload && (!metricsPayload.cascadeId || metricsPayload.cascadeId === parentCid)) {
    for (const ch of asList(metricsPayload?.stats?.children)) {
      if (!ch?.id) continue;
      const killed = Boolean(ch.killed), running = Boolean(ch.running && !killed);
      Object.assign(getOr(ch.id), {
        title: trim(ch.title), role: trim(ch.role), agentName: trim(ch.agentName), typeName: trim(ch.typeName),
        running, summaryRunning: running, killed, needsAttention: Boolean(ch.needsAttention), calls: Number(ch.calls || 0), outTok: Number(ch.outTok || 0),
        lastModifiedMs: Number(ch.lastModifiedMs || 0), state: killed ? 'killed' : running ? 'running' : 'done',
      });
    }
  }
  if (reduxSummaries && typeof reduxSummaries === 'object') {
    for (const [id, s] of collectReduxDescendantEntries(parentCid, reduxSummaries)) {
      const tm = s.trajectoryMetadata, spec = tm?.subagentSpec, sp = tm?.sourceMetadata?.payload;
      const tp = trim(spec?.typeName), killed = Boolean(s.killed);
      const hasWaitingProp = isArray(s.waitingSteps);
      const attn = Boolean(!killed && hasWaitingProp && s.waitingSteps.length > 0);
      const rRun = isReduxSummaryRunning(s);
      const prev = getOr(id), mk = killed || prev.killed;
      const mr = !mk && rRun;
      const ma = !mk && (hasWaitingProp ? attn : prev.needsAttention);
      Object.assign(prev, {
        role: trim(spec?.role) || prev.role, typeName: tp || prev.typeName,
        title: trim(s.annotations?.title || (!spec && sp?.case === 'tool' ? sp.value?.title : '') || s.summary) || prev.title,
        agentName: trim(s.agentName) || tp || prev.agentName, killed: mk, needsAttention: ma, running: mr, summaryRunning: mr, fromRedux: true,
        lastModifiedMs: Math.max(tsToMs(s.lastModifiedTime), tsToMs(s.createdTime), prev.lastModifiedMs),
        state: mk ? 'killed' : ma ? 'needs-attention' : mr ? 'running' : 'done',
      });
    }
  }
  if (isCallable(subCacheByCid?.get)) {
    for (const [id, item] of byId) {
      const entry = subCacheByCid.get(id), d = entry?.data;
      if (!d?.ok || d.hasData !== true) continue;
      const live = computeLiveTaskState(d, entry.fetchedAt > 0 ? Math.max(0, now - entry.fetchedAt) : 0);
      const snapNowMs = Number(d.serverNowMs || entry.fetchedAt || 0);
      const lastActMs = Number(d.lastActivityMs || 0);
      const cacheAgeMs = entry.fetchedAt > 0 ? Math.max(0, now - entry.fetchedAt) : 0;
      const wokenByMtime = snapNowMs > 0 && item.lastModifiedMs > snapNowMs + 1000;
      if (live.stateAttr === 'done' && item.summaryRunning) {
        const refNowMs = Math.max(now, snapNowMs);
        const recentDbWrite = !d.ignoredBgOnly && lastActMs > 0 && refNowMs > 0 && (refNowMs - lastActMs) < RECENT_DB_ACTIVITY_MS;
        const staleDoneSnap = cacheAgeMs > STALE_DONE_CACHE_MS;
        if (wokenByMtime || recentDbWrite || staleDoneSnap) continue;
      }
      if (live.stateAttr === 'silent' && item.summaryRunning && wokenByMtime) continue;
      if (
        item.fromRedux && !item.summaryRunning && !item.needsAttention &&
        (live.stateAttr === 'running' || live.stateAttr === 'bg-running') &&
        wokenByMtime
      ) { continue; }
      const bg = !item.killed && live.isBg, llm = !item.killed && live.isLlm, stale = !item.killed && live.isStale;
      const silent = !item.killed && !item.needsAttention && live.isSilent;
      const activeBgCount = Number(d.activeBgCount || 0);
      Object.assign(item, {
        running: !item.killed && (llm || bg), bgRunning: bg, stale, silent, activeBgCount,
        elapsedMs: activeBgCount > 0 ? live.elapsedMs : 0,
        silentMs: activeBgCount > 0 || live.isSilent ? live.silentMs : 0,
        state: item.killed ? 'killed' : item.needsAttention ? 'needs-attention' : stale ? 'stale' : live.isSilent ? 'silent' : llm ? 'running' : bg ? 'bg-running' : 'done',
      });
    }
  }
  const rank = (x) => (x.killed ? 0 : x.needsAttention ? 5 : x.stale ? 4 : x.state === 'running' || (x.running && !x.bgRunning) ? 3 : x.bgRunning ? 2 : 1);
  return Array.from(byId.values()).sort((a, b) => rank(b) - rank(a) || (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0) || (b.calls || 0) - (a.calls || 0));
}

export function createSubagentLifecycleStore() {
  function classify(allChildren, { auxOpen = false, activeTabId = '' } = {}) {
    const all = asList(allChildren), active = [], history = [];
    const silent = [], pollCandidates = [];
    const linkedOpenChild = auxOpen && activeTabId ? all.find((c) => c.id === activeTabId) || null : null;
    for (const c of all) {
      if (isSubagentChildActive(c)) { active.push(c); pollCandidates.push(c); } else {
        history.push(c);
        if (!c?.killed && (c?.silent || c?.state === 'silent')) silent.push(c);
        else if (!c?.killed && c?.summaryRunning) pollCandidates.push(c);
      }
    }
    return {
      all, active, silent, pollCandidates, unreadDone: [], relevant: active, history, linkedOpenChild,
      shouldShowMainPill: active.length > 0,
    };
  }

  return { classify };
}
