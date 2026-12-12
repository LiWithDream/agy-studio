import { btnSm, clearNode, div, el, span } from './ui-helpers.mjs';

// Keep the read-only page separate from live approvals, unread counts and drafts.
const pages = new WeakMap();
export function invalidateHistory(state, engine) {
  const cache = pages.get(state);
  if (engine) cache?.delete(engine);
  else pages.delete(state);
}

export function historyForInbox(state, ws, engine, render) {
  if (!ws?.fetchInboxHistory || !state.identity) return null;
  if (!pages.has(state)) pages.set(state, new Map());
  const cache = pages.get(state);
  const projectId = engine === 'agy' ? state.selectedProjectId || '' : '';
  const role = state.identity.role;
  const scope = JSON.stringify([state.identity.deviceId, role, projectId]);
  let page = cache.get(engine);
  if (page?.scope !== scope || page?.ws !== ws) {
    page = { scope, ws, engine, projectId, ready: false, loading: false, items: [], total: 0, next: null, error: '' };
    cache.set(engine, page);
  }
  const active = () => pages.get(state)?.get(engine) === page && state.identity && state.identity.role === role;
  async function load(mode = 'refresh') {
    if (page.loading || !active() || state.wsStatus !== 'connected') return;
    page.loading = true;
    page.error = '';
    const before = mode === 'more' ? page.next : null;
    try {
      const data = mode === 'clear'
        ? await ws.clearInboxHistory(engine, projectId)
        : await ws.fetchInboxHistory(engine, projectId, before);
      if (!active()) return;
      if (!Array.isArray(data?.items)) throw new Error('inbox_history_unavailable');
      page.items = before ? page.items.concat(data.items) : data.items;
      page.next = data.next;
      page.total = data.total;
      page.ready = true;
    } catch {
      page.error = mode === 'clear' ? '清空失败，请刷新后重试' : '历史记录暂时无法加载';
    } finally {
      page.loading = false;
      if (active() && state.activeEngine === engine) render();
    }
  }
  page.refresh = () => load();
  page.more = () => load('more');
  page.clear = ['steer', 'admin'].includes(role) && state.wsStatus === 'connected' ? () => load('clear') : null;
  if (!page.ready && !page.error) void load();
  return page;
}

const labels = { question: '提问', approval: '审批', lock: '权限', swarm_alert: '告警', review: '审查', landable: '合入回执' };
export function appendHistory(list, page, filter, jump) {
  if (!page || !['all', 'handled'].includes(filter)) return;
  if (page.error) list.appendChild(div('rc-inbox-status is-err', page.error, btnSm('', '重试', page.refresh)));
  if (!page.ready) {
    if (page.loading) list.appendChild(div('rc-inbox-status', '正在读取历史记录…'));
    return;
  }
  if (!page.total) {
    if (filter === 'handled') list.appendChild(div('rc-empty rc-inbox-empty', '近 30 天暂无已处理记录'));
    return;
  }
  const bar = div('rc-history-tools');
  const reset = () => {
    clearNode(bar);
    bar.appendChild(span('', '已处理 · 近 30 天'));
    if (page.clear) bar.appendChild(btnSm('rc-history-clear', '清空历史', () => {
      clearNode(bar);
      const target = page.projectId ? 'AGY 当前项目' : page.engine === 'agy' ? 'AGY 全部项目' : 'Codex 全部会话';
      bar.appendChild(span('', '清空' + target + '的历史？所有设备同步删除，待处理事项保留。'));
      bar.appendChild(btnSm('', '取消', reset));
      bar.appendChild(btnSm('rc-history-confirm', '确认清空', () => {
        if (page.loading) return;
        clearNode(bar);
        bar.appendChild(span('', '正在清空…'));
        void page.clear();
      }));
    }));
  };
  reset();
  list.appendChild(bar);
  for (const row of page.items) {
    const time = new Date(row.handledAt).toLocaleString('zh-CN', { hour12: false });
    const status = row.state === 'closed' ? '已结束' : row.kind === 'question' ? '已回答' : '已处理';
    const title = row.title || (row.cid ? '会话 ' + row.cid.slice(0, 10) : '项目事项');
    list.appendChild(el('article', { className: 'rc-inbox-card rc-history-card', 'data-history-id': row.id },
      div('rc-inbox-card-top', span('rc-inbox-kind-pill', labels[row.kind] || '记录'), span('rc-inbox-tag', status), span('rc-inbox-time', time)),
      div('rc-inbox-card-title', title),
      row.summary ? div('rc-inbox-card-summary', row.summary) : null,
      row.outcome ? div('rc-history-outcome', row.outcome) : null,
      row.cid && jump ? div('rc-inbox-card-actions', btnSm('', '打开会话', () => jump(row.cid))) : null
    ));
  }
  if (page.next) list.appendChild(btnSm('rc-history-more', '加载更早记录', () => {
    const top = list.scrollTop;
    const parent = list.closest('.rc-inbox-backdrop')?.parentNode || list.parentNode?.parentNode;
    void page.more().then(() => {
      const next = parent?.querySelector('.rc-inbox-list');
      if (next) next.scrollTop = top;
    });
  }));
}
