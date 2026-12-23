/** Sidebar activity classification and rendering. Use bg-wait when SQLite cannot identify a background task. */
import { sameConversationMachine } from './projects/projection.mjs';
import { asList, asText, isArray, isCallable, isRecord, isString, trimText, indexesOf, summaryGet } from '../core/env.mjs';
import {
  bindEvent, dropAttr, findAll, findOne, nearest, readAttr, stopEvent, writeAttr, actionButton, classDiv, classSpan,
  ATTR_ACTIVE, ATTR_DRAGGING, ATTR_MODE, UI_AG_CLAUDE_FOLDER_BADGE, UI_AG_CLAUDE_UNREAD_DOT, h, strokeSvg, iconRecentPin,
  iconRecentMore, iconPendingGlyph,
} from '../core/dom.mjs';

export const RUNNING_SUBKIND_PRIORITY = Object.freeze({ orbit: 5, subagent: 4, command: 3, timer: 2, 'bg-wait': 1 });

const SUBKIND_ORDER = ['orbit', 'subagent', 'command', 'timer', 'bg-wait'];

// Reuses the footer capsule bot glyph path from desktop/modules/subagent/pills.mjs:39
export const RUN_BOT_SVG =
  '<svg class="ag-run-svg" width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><g class="ag-run-bot-body"><path class="ag-run-bot-antenna" d="M8 2.5V5"/><rect x="3" y="5" width="10" height="8" rx="2"/><path class="ag-run-bot-eyes" d="M6.2 8.8h.01M9.8 8.8h.01"/><path d="M6.2 11h3.6"/></g></svg>';

export const RUN_CLOCK_SVG =
  '<svg class="ag-run-svg" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path class="ag-run-clock-hour" d="M8 8l2.1 1.25"/><path class="ag-run-clock-min" d="M8 8V5"/></svg>';

export const RUN_TERMINAL_SVG =
  '<svg class="ag-run-svg" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="2"/><path class="ag-run-term-prompt" d="M4.8 6.5L7 8.3l-2.2 1.8"/><path class="ag-run-term-cursor" d="M8.3 10.2h2.8"/></svg>';

export function pickDominantRunningSubkind(subkinds) {
  let best = '', bestRank = -1;
  for (const raw of subkinds || []) {
    const k = isString(raw) ? raw : '', rank = RUNNING_SUBKIND_PRIORITY[k] || 0;
    if (rank > bestRank) { bestRank = rank; best = k; }
  }
  return best || 'orbit';
}

export function renderRunningGlyphHtml(subkind) {
  if (subkind === 'subagent') {
    return `<span class="ag-run-ico ag-run-ico-subagent" data-subkind="subagent" aria-hidden="true">${RUN_BOT_SVG}</span>`;
  }
  if (subkind === 'timer') {
    return `<span class="ag-run-ico ag-run-ico-timer" data-subkind="timer" aria-hidden="true">${RUN_CLOCK_SVG}</span>`;
  }
  if (subkind === 'command') {
    return `<span class="ag-run-ico ag-run-ico-command" data-subkind="command" aria-hidden="true">${RUN_TERMINAL_SVG}</span>`;
  }
  if (subkind === 'bg-wait') { return '<span class="ag-run-bg-dot" data-subkind="bg-wait" aria-hidden="true"></span>'; }
  return '<span class="ag-folder-orbit" aria-hidden="true"></span>';
}

export function renderRunningGlyphEl(subkind, doc = null) {
  const p = doc ? { doc } : {};
  if (subkind === 'subagent') {
    return h(
      'span',
      { ...p, className: 'ag-run-ico ag-run-ico-subagent', 'data-subkind': 'subagent', 'aria-hidden': 'true' },
      strokeSvg(
        12.5,
        [
          [
            'g', { class: 'ag-run-bot-body' }, ['path', { class: 'ag-run-bot-antenna', d: 'M8 2.5V5' }],
            ['rect', { x: 3, y: 5, width: 10, height: 8, rx: 2 }],
            ['path', { class: 'ag-run-bot-eyes', d: 'M6.2 8.8h.01M9.8 8.8h.01' }], 'M6.2 11h3.6',
          ],
        ],
        { class: 'ag-run-svg', 'stroke-width': '1.45' }, '0 0 16 16', doc
      )
    );
  }
  if (subkind === 'timer') {
    return h(
      'span',
      { ...p, className: 'ag-run-ico ag-run-ico-timer', 'data-subkind': 'timer', 'aria-hidden': 'true' },
      strokeSvg(
        12,
        [
          ['circle', { cx: 8, cy: 8, r: 5.5 }], ['path', { class: 'ag-run-clock-hour', d: 'M8 8l2.1 1.25' }],
          ['path', { class: 'ag-run-clock-min', d: 'M8 8V5' }],
        ],
        { class: 'ag-run-svg', 'stroke-width': '1.5' }, '0 0 16 16', doc
      )
    );
  }
  if (subkind === 'command') {
    return h(
      'span',
      { ...p, className: 'ag-run-ico ag-run-ico-command', 'data-subkind': 'command', 'aria-hidden': 'true' },
      strokeSvg(
        12,
        [
          ['rect', { x: 2, y: 3, width: 12, height: 10, rx: 2 }],
          ['path', { class: 'ag-run-term-prompt', d: 'M4.8 6.5L7 8.3l-2.2 1.8' }],
          ['path', { class: 'ag-run-term-cursor', d: 'M8.3 10.2h2.8' }],
        ],
        { class: 'ag-run-svg', 'stroke-width': '1.5' }, '0 0 16 16', doc
      )
    );
  }
  if (subkind === 'bg-wait') {
    return h('span', { ...p, className: 'ag-run-bg-dot', 'data-subkind': 'bg-wait', 'aria-hidden': 'true' });
  }
  return h('span', { ...p, className: 'ag-folder-orbit', 'aria-hidden': 'true' });
}

export function* liveChildren(id, state) {
  const raw = summaryGet(indexesOf(state)?.byParent, id);
  if (!raw) return;
  for (const cid of isCallable(raw[Symbol.iterator]) ? raw : Object.keys(raw)) {
    const ch = summaryGet(state, cid);
    if (!ch || ch.killed || ch.offlineRemoteControlCache || ch.annotations?.archived) continue;
    if (sameConversationMachine(id, cid)) yield ch;
  }
}

function hasActiveChildInRedux(id, state) {
  for (const ch of liveChildren(id, state)) {
    if ([2, 3, 4].includes(ch.status) || ch.hasRunningSubagents || ch.hasActiveChildren || ch.notFullyIdle) return true;
  }
  return false;
}

export function classifyRunningSubkind(id, summary, state, bgTaskState = null) {
  if (!summary || summary.killed || summary.offlineRemoteControlCache) return null;
  const status = summary.status ?? 0;
  if (status === 2 || status === 3 || status === 4) { return { subkind: 'orbit', detail: '', needsBgLookup: false }; }
  if (
    Boolean(summary.hasRunningSubagents) || Boolean(summary.hasActiveChildren) || hasActiveChildInRedux(id, state)
  ) { return { subkind: 'subagent', detail: '', needsBgLookup: false }; }
  if (Boolean(summary.notFullyIdle) || Number(summary.backgroundTaskCount || 0) > 0) {
    const kind = bgTaskState && isString(bgTaskState.kind) ? bgTaskState.kind : '';
    if (kind === 'subagent' || kind === 'command' || kind === 'timer' || kind === 'bg-wait') {
      return { subkind: kind, detail: asText(bgTaskState.detail), needsBgLookup: true };
    }
    return { subkind: 'bg-wait', detail: '', needsBgLookup: true };
  }
  return null;
}

export function getRunningSubkindLabel(subkind, L) {
  const tr = typeof L === 'function' ? L : (_zh, en) => en;
  if (subkind === 'subagent') return tr('等待子代理 / Swarm', 'Waiting on subagent / Swarm');
  if (subkind === 'timer') return tr('等待定时器 / Cron', 'Waiting on timer / Cron');
  if (subkind === 'command') return tr('后台命令运行中', 'Background command running');
  if (subkind === 'bg-wait') return tr('后台等待中', 'Waiting in background');
  return tr('主代理执行中', 'Agent running');
}

export function formatRunningStatusTooltip(statusOrSubkind, L) {
  const subkind = isString(statusOrSubkind) ? statusOrSubkind : statusOrSubkind?.subkind || 'orbit';
  const detail = typeof statusOrSubkind === 'object' && statusOrSubkind ? trimText(statusOrSubkind.detail) : '';
  const base = getRunningSubkindLabel(subkind, L);
  return detail ? `${base} · ${detail}` : base;
}

export function formatRunningPillText(subkind, count, isMixed, L) {
  const tr = typeof L === 'function' ? L : (_zh, en) => en;
  const n = Math.max(1, Number(count) || 1);
  if (isMixed || !subkind || subkind === 'orbit') { return tr(`${n} 运行中`, `${n} running`); }
  if (subkind === 'subagent') return tr(`${n} 子代理`, `${n} subagent`);
  if (subkind === 'command') return tr(`${n} 后台命令`, `${n} command`);
  if (subkind === 'timer') return tr(`${n} 定时等待`, `${n} timer`);
  return tr(`${n} 后台等待`, `${n} waiting`);
}

export function formatRunningBreakdownTooltip(runningItems, L) {
  const tr = typeof L === 'function' ? L : (_zh, en) => en;
  const items = asList(runningItems);
  if (!items.length) return '';
  const counts = Object.create(null);
  for (const it of items) {
    const k = RUNNING_SUBKIND_PRIORITY[it?.subkind] ? it.subkind : 'orbit';
    counts[k] = (counts[k] || 0) + 1;
  }
  const summaryParts = [];
  for (const k of SUBKIND_ORDER) {
    const c = counts[k] || 0;
    if (!c) continue;
    summaryParts.push(tr(`${c} 个${getRunningSubkindLabel(k, tr)}`, `${c} ${getRunningSubkindLabel(k, tr).toLowerCase()}`));
  }
  const detailLines = [];
  for (const it of items) {
    if (detailLines.length >= 3) break;
    const statusDesc = formatRunningStatusTooltip(it, tr);
    const line = it?.title ? `${it.title} · ${statusDesc}` : statusDesc;
    if (line) detailLines.push(line);
  }
  return detailLines.length > 0 && (items.length > 1 || items[0]?.detail || items[0]?.title)
    ? `${summaryParts.join(' · ')}\n${detailLines.join('\n')}`
    : summaryParts.join(' · ');
}

export function createBgTaskStatusClient({ onUpdated, callRpc, nowFn = () => Date.now(), ttlMs = 6000 } = {}) {
  const cache = new Map(); // cid -> { kind, detail, toolName, sig, fetchedAt }
  let inFlightKey = '', pollTimer = 0, lastCandidates = [];
  let disposed = false;

  function clearPollTimer() { if (pollTimer) { clearTimeout(pollTimer); pollTimer = 0; } }

  function schedulePoll() {
    clearPollTimer();
    if (disposed || !lastCandidates.length || !isCallable(callRpc)) return;
    pollTimer = setTimeout(() => {
      pollTimer = 0;
      if (disposed || !lastCandidates.length) return;
      syncCandidates(lastCandidates);
    }, ttlMs);
    if (isCallable(pollTimer.unref)) pollTimer.unref();
  }

  function getCachedState(cid) { return cache.get(cid) || null; }

  function syncCandidates(rawCandidates) {
    if (disposed) return false;
    const candidates = isArray(rawCandidates) ? rawCandidates.filter((c) => c && c.id) : [];
    lastCandidates = candidates;
    const activeIds = new Set(candidates.map((c) => c.id));
    for (const key of cache.keys()) { if (!activeIds.has(key)) cache.delete(key); }
    if (!candidates.length) { clearPollTimer(); return false; }
    if (!isCallable(callRpc)) return false;
    const now = nowFn(), toFetch = [];
    for (const c of candidates) {
      const hit = cache.get(c.id);
      if (!hit || hit.sig !== c.sig || now - hit.fetchedAt >= ttlMs) { toFetch.push(c); }
    }
    schedulePoll();
    if (!toFetch.length) return false;
    const batchKey = toFetch .map((c) => `${c.id}:${c.sig || ''}`) .sort() .join('|');
    if (inFlightKey === batchKey) return false;
    inFlightKey = batchKey;
    const cascadeIds = toFetch.map((c) => c.id);
    const sigById = new Map(toFetch.map((c) => [c.id, c.sig || '']));
    Promise.resolve(callRpc('conversation.backgroundTasks.get', { cascadeIds }, 3000))
      .then((res) => {
        if (disposed || !res || !res.ok || !res.states || typeof res.states !== 'object') return;
        let changed = false;
        const fetchedAt = nowFn();
        for (const cid of cascadeIds) {
          const next = res.states[cid];
          if (!isRecord(next)) continue;
          const nextKind = isString(next.kind) && next.kind ? next.kind : 'bg-wait';
          const nextDetail = asText(next.detail), nextTool = asText(next.toolName), prev = cache.get(cid);
          if (!prev || prev.kind !== nextKind || prev.detail !== nextDetail || prev.toolName !== nextTool) { changed = true; }
          cache.set(cid, { kind: nextKind, detail: nextDetail, toolName: nextTool, sig: sigById.get(cid) || '', fetchedAt, });
        }
        if (changed) onUpdated?.();
      })
      .catch(() => {})
      .finally(() => { if (inFlightKey === batchKey) inFlightKey = ''; });
    return true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearPollTimer();
    cache.clear();
    lastCandidates = [];
    inFlightKey = '';
  }

  return { getCachedState, syncCandidates, dispose };
}

export function renderConversationRow(item, {
  prefix, activeId, age, branch, renaming, actions = true, indented = false, kh, doc, L, runningTip = formatRunningStatusTooltip,
}) {
  const { id, title, project, status } = item;
  const recent = prefix === 'recent';
  const cls = 'ag-' + prefix, data = 'data-' + cls;
  const tip = [title], side = [];
  if (recent && project) side.push(kh('span', { className: 'ag-recent-proj-tag' }, project));
  if (status?.kind === 'pending') {
    side.push(kh('span', { className: UI_AG_CLAUDE_FOLDER_BADGE, 'data-kind': 'pending' }, iconPendingGlyph(status.subkind, doc)));
  } else if (status?.kind === 'running') {
    side.push(renderRunningGlyphEl(status.subkind, doc));
    tip.push(runningTip(status, L));
  } else {
    if (status?.kind === 'unread') {
      side.push(classSpan(kh, UI_AG_CLAUDE_UNREAD_DOT, null));
      if (!recent) tip.push(L('未读对话', 'Unread conversation'));
    }
    if (age || (recent && status?.kind !== 'unread')) side.push(kh('span', { 'data-ag-age': '1' }, age));
  }
  if (project) tip.push(L('所属项目：', 'Project: ') + project);
  if (branch) tip.push('Worktree: ' + branch);
  const action = (key, label, icon) => actionButton(kh, { className: cls + '-act-btn', [data + '-' + key]: id, title: label, 'aria-label': label }, icon(doc));
  const content = renaming
    ? kh('input', { type: 'text', className: cls + '-rename-input', [data + '-rename-input']: id, 'data-orig-title': title, value: title })
    : classDiv(kh, cls + '-title', null, title);
  return kh('div', {
    className: cls + '-row' + (indented ? ' is-indented' : ''), role: 'button', tabindex: '0',
    ...(renaming ? { 'data-renaming': 'true' } : { draggable: 'true' }),
    [data + '-id']: id, [data + '-title']: title, 'data-active': id === activeId ? 'true' : 'false',
    ...(recent ? (project ? { 'data-has-project': 'true' } : {}) : { 'data-status': status?.kind || 'idle' }),
    title: tip.join('\n'),
  }, classDiv(kh, cls + '-main', null, content), !renaming && classDiv(kh, cls + '-side', null, side),
  actions && !renaming && classDiv(kh, cls + '-actions', null, action('pin', L('置顶对话', 'Pin'), iconRecentPin), action('menu', L('更多选项', 'More options'), iconRecentMore)));
}

export function syncRowMeta(sec, prefix, activeId, previous, ages, setText) {
  if (activeId === previous && !ages) return;
  const attr = 'data-ag-' + prefix + '-id';
  findAll(sec, '.ag-' + prefix + '-row[' + attr + ']').forEach(row => {
    const id = readAttr(row, attr), active = String(id === activeId);
    if (activeId !== previous && readAttr(row, ATTR_ACTIVE) !== active) writeAttr(row, ATTR_ACTIVE, active);
    const age = ages && findOne(row, '[data-ag-age="1"]');
    if (!age) return;
    const next = ages.get(id) || '';
    if (setText) setText(age, next); else if (age.textContent !== next) age.textContent = next;
  });
}

// Resolve the current item and rename target at event time. Rows can be reused
// across store updates and the initial render's bindings may have gone stale.
export function bindConversationRows(sec, prefix, { getItem, getRenaming, commit, menu, drag, dragEnded, navigate }) {
  const data = 'data-ag-' + prefix + '-';
  const rowFor = ev => ev.target?.closest?.('[' + data + 'id]');
  const inputFor = ev => ev.target?.closest?.('[' + data + 'rename-input]');
  const disabled = ['pin', 'menu', 'rename-input', ...(prefix === 'recent' ? ['open-proj'] : [])]
    .map(key => '[' + data + key + ']').join(', ');
  bindEvent(sec, 'dragstart', ev => {
    if (nearest(ev.target, disabled)) return ev.preventDefault();
    const row = rowFor(ev);
    if (!row) return;
    const id = readAttr(row, data + 'id');
    if (!id || getRenaming() === id) return ev.preventDefault();
    drag(ev.dataTransfer, id, getItem(id)?.title || readAttr(row, data + 'title') || '');
    writeAttr(row, ATTR_DRAGGING, 'true');
  });
  bindEvent(sec, 'dragend', ev => {
    dragEnded(Date.now());
    dropAttr(rowFor(ev), ATTR_DRAGGING);
    findAll(sec, '[data-dragging="true"]').forEach(n => dropAttr(n, ATTR_DRAGGING));
  });
  bindEvent(sec, 'contextmenu', ev => {
    if (prefix === 'recent' && readAttr(sec, ATTR_MODE) !== 'unified') return;
    const id = rowFor(ev)?.getAttribute(data + 'id');
    if (!id || getRenaming() === id) return;
    const item = getItem(id);
    if (!item) return;
    stopEvent(ev);
    menu(item, ev.clientX + 2, ev.clientY + 2);
  });
  bindEvent(sec, 'keydown', ev => {
    const input = inputFor(ev);
    if (input) {
      if (ev.key !== 'Enter' && ev.key !== 'Escape') return;
      stopEvent(ev);
      commit(input, ev.key === 'Enter');
      return;
    }
    const row = rowFor(ev);
    if (row && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); navigate(readAttr(row, data + 'id')); }
  });
  bindEvent(sec, 'blur', ev => { const input = inputFor(ev); if (input) commit(input, true); }, true);
}
