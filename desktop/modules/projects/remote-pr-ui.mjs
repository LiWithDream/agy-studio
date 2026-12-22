/** Project Hub remote sync & GitHub PR Pure-DOM card and badge hydrator (L3). */
import { h, setChildren } from '../../core/dom.mjs';
import { bindWindowEvent, rpcReady } from '../../core/ui-helpers.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import {
  EVENT_PROJECT_REMOTE_UPDATED, MAX_PORTFOLIO_BADGE_DIRS, REMOTE_CARD_CACHE_TTL_MS,
  buildPrSectionModel, buildRemoteBadgeItems, buildRemoteCardModel, buildRemoteEmptyMessage,
  fetchCachedRemoteStatus, formatCommitParts, normalizeRemoteStatusData, readAutoArchivePref, writeAutoArchivePref,
} from '../../../studio/shared/project-remote-pr.mjs';

const btn = (label, onClick, attrs = {}) => h('button', { type: 'button', onClick, ...attrs }, label);

export function createProjectRemotePrCard({
  dirPath, project, L = zh => zh, pState, onLaunchMaint, onOpenUrl, rpc = desktopRpc,
} = {}) {
  const headActions = h('div', { className: 'ag-pd-remote-head-actions' });
  const autoCheck = h('input', { type: 'checkbox', checked: readAutoArchivePref(), onChange: () => writeAutoArchivePref(autoCheck.checked) });
  const head = h('div', { className: 'ag-pd-remote-head' }, h('span', null, L('远端与 PR', 'Remote & PRs')), headActions);
  const foot = h('div', { className: 'ag-pd-remote-foot' },
    h('label', { className: 'ag-pd-remote-toggle' }, autoCheck, h('span', null, L('顺利完成后自动归档', 'Auto-archive when clean'))),
    h('span', { className: 'ag-pd-remote-model-tag' }, L('工程模型 · Neon', 'Eng model · Neon')));
  const el = h('section', { className: 'ag-pd-remote-card' }, head, foot);
  let loading = false, launching = false, disposed = false, lastData = null, generation = 0, localRefreshAt = 0;

  const renderHead = data => setChildren(headActions,
    data?.remoteUrl && data?.remoteLabel && btn(`${data.remoteLabel} ↗`, () => onOpenUrl?.(data.remoteUrl), { title: data.remoteUrl }),
    dirPath && btn('↻', () => refresh(true), { disabled: loading, 'aria-label': L('刷新远端状态', 'Refresh remote status'), title: L('刷新远端状态', 'Refresh remote status') }));

  const triggerLaunch = (kind, pr = null) => {
    if (launching || !onLaunchMaint) return;
    launching = true; renderBody(lastData);
    Promise.resolve(onLaunchMaint({ project, kind, status: lastData, pr, autoArchive: autoCheck.checked }))
      .finally(() => { launching = false; if (!disposed) renderBody(lastData); });
  };

  function renderBody(raw) {
    const vm = buildRemoteCardModel(raw, L);
    renderHead(vm.data);
    if (!dirPath || !vm.ready) {
      setChildren(el, head, h('div', { className: 'ag-pd-pr-empty' }, buildRemoteEmptyMessage({ dirPath, loading, raw, data: vm.data }, L)), foot);
      return;
    }
    const prModel = buildPrSectionModel(vm.data, L);
    const prNodes = prModel.title
      ? [
          h('div', { className: 'ag-pd-pr-head' }, h('span', null, prModel.title), prModel.pullsUrl && btn(prModel.pullsLabel, () => onOpenUrl?.(prModel.pullsUrl))),
          prModel.empty ? h('div', { className: 'ag-pd-pr-empty' }, prModel.empty) : prModel.items.map(item => h('div', { className: 'ag-pd-pr-row' },
            h('div', null, h('span', { className: 'ag-pd-pr-title', title: item.title }, item.title), item.meta && h('span', { className: 'ag-pd-pr-meta', title: item.meta }, item.meta)),
            h('div', { className: 'ag-pd-pr-actions' },
              btn(L('处理 PR', 'Handle PR'), () => triggerLaunch('pr', item.pr), { className: 'ag-pd-pr-act-btn', disabled: launching }),
              item.url && btn('↗', () => onOpenUrl?.(item.url), { className: 'ag-pd-pr-ext-btn', title: item.url, 'aria-label': L('在浏览器打开 PR', 'Open PR') })))),
        ]
      : [h('div', { className: 'ag-pd-pr-empty' }, prModel.empty)];
    setChildren(el, head,
      h('div', { className: 'ag-pd-remote-status-row' },
        h('span', { className: 'ag-pd-remote-branch', title: vm.data.branch || '' }, vm.branch),
        h('span', { className: 'ag-pd-remote-pill', 'data-state': vm.pillState }, vm.pillText),
        vm.showDirtyPill && h('span', { className: 'ag-pd-remote-pill', 'data-state': 'dirty' }, L('未提交', 'Dirty'))),
      vm.commits.length > 0 && h('ul', { className: 'ag-pd-remote-commits' }, vm.commits.map(c => {
        const part = formatCommitParts(c);
        return h('li', { className: 'ag-pd-remote-commit-row', title: part.preview }, part.sha && h('span', { className: 'ag-pd-remote-commit-sha' }, part.sha), h('span', null, part.subject));
      })),
      vm.data.hasRemote && btn(vm.syncLabel, () => triggerLaunch('sync'),
        { className: 'ag-pd-remote-primary-btn', 'data-secondary': vm.syncSecondary ? 'true' : null, disabled: launching || loading }),
      h('div', { className: 'ag-pd-pr-section' }, ...prNodes), foot);
  }

  async function refresh(force = false) {
    if (disposed || !dirPath) { renderBody(null); return; }
    if (!force && Date.now() < localRefreshAt) { renderBody(lastData); return; }
    if (loading || (rpc === desktopRpc && !rpcReady())) { renderBody(lastData); return; }
    const req = ++generation;
    loading = true; localRefreshAt = Infinity;
    renderHead(normalizeRemoteStatusData(lastData));
    if (!lastData) renderBody(null);
    const out = await fetchCachedRemoteStatus({ dirPath, mode: 'full', force, pState, rpc });
    if (disposed || req !== generation) return;
    localRefreshAt = out.status === 'error' ? 0 : Date.now() + REMOTE_CARD_CACHE_TTL_MS;
    if (out.data && (out.status === 'ok' || out.status === 'cached' || !lastData)) lastData = out.data;
    loading = false; renderBody(lastData);
  }

  const unsub = bindWindowEvent(EVENT_PROJECT_REMOTE_UPDATED, ev => { if (ev.detail?.dirPath === dirPath) refresh(true); });
  renderBody(pState?.projectsRemoteStatusMap?.[dirPath] || null);
  return { el, refresh, dispose() { disposed = true; unsub?.(); } };
}

export function hydratePortfolioRemoteBadges(rootEl, projects, { pState, L = zh => zh, rpc = desktopRpc } = {}) {
  const slots = rootEl ? [...rootEl.querySelectorAll('[data-ag-proj-remote-dir]')] : [];
  if (!slots.length) return;
  const allowed = Array.isArray(projects) && projects.length ? new Set(projects.map(p => p?.primaryLocalProject?.dirPath || (!p?.readOnly && p?.dirPath) || '').filter(Boolean)) : null;
  const byDir = new Map();
  for (const el of slots) {
    const dir = el.getAttribute('data-ag-proj-remote-dir') || '';
    if (!dir || (allowed && !allowed.has(dir)) || (!byDir.has(dir) && byDir.size >= MAX_PORTFOLIO_BADGE_DIRS)) continue;
    (byDir.get(dir) || byDir.set(dir, []).get(dir)).push(el);
  }
  for (const [dirPath, els] of byDir) {
    if (rpc === desktopRpc && !rpcReady()) continue;
    fetchCachedRemoteStatus({ dirPath, mode: 'light', pState, rpc }).then(out => {
      if (!out.data || (out.status !== 'ok' && out.status !== 'cached')) return;
      const items = buildRemoteBadgeItems(out.data, L);
      for (const el of els) {
        if (!rootEl.contains(el)) continue;
        el.hidden = items.length === 0;
        setChildren(el, items.map(it => h('span', { className: 'ag-proj-remote-badge', 'data-kind': it.kind, title: it.title }, it.text)));
      }
    });
  }
}
