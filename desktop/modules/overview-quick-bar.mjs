import {
  ATTR_ACTIVE, ATTR_AG_I18N_IGNORE, ATTR_MAGA_OWN, EVENT_GUIDELINES_UPDATED, SEL_AUTOSCROLL_VIEWPORT, SEL_CONVERSATION_VIEW,
  SEL_USER_MESSAGE_CONTENT, UI_AG_OV_QUICK_BAR, findAll, findOne, pageElement, setAttr, setChildren, strokeSvg,
} from '../core/dom.mjs';
import { summaryGet, trimText } from '../core/env.mjs';
import { bindWindowEvent } from '../core/ui-helpers.mjs';
import { isReadOnlyProject } from './projects/projection.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';
import { createDomKit } from '../../studio/shared/dom-kit.mjs';

const USER_STEP = '[data-testid="user-input-step"]';
const EXPORT_STEPS = USER_STEP + ', [data-testid="agent-response"], [data-testid="planner-response-text"]';
const RESPONSE_CONTROLS = '[data-testid="thinking-collapsible-trigger"], [data-testid="worked-for-collapsible"], ' +
  '[data-testid="cascade-system-message-toolbar"], [data-testid="user-message-actions"], button';
const viewport = () => pageElement(SEL_AUTOSCROLL_VIEWPORT) || pageElement(SEL_CONVERSATION_VIEW) || document;
const nativeTerminal = () => pageElement('button[data-testid="overview-panel-row-terminal"]');
const promptText = el => (findOne(el, SEL_USER_MESSAGE_CONTENT) || el).textContent.replace(/\s+/g, ' ').trim();

function responseText(el) {
  const clone = el.cloneNode(true);
  for (const control of findAll(clone, RESPONSE_CONTROLS)) control.remove();
  return (clone.innerText ?? clone.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
}

function collectMarkdown(L) {
  const blocks = [];
  let prompts = 0, previous = null;
  for (const el of findAll(viewport(), EXPORT_STEPS)) {
    // Document order keeps descendants contiguous under their outermost match.
    if (previous?.contains(el)) continue;
    previous = el;
    const user = el.matches(USER_STEP);
    const text = user ? promptText(el) : responseText(el);
    if (!text) continue;
    const heading = user ? '## ' + L('提问', 'Prompt') + ' ' + (++prompts) : '### ' + L('回复', 'Response');
    blocks.push(heading + '\n\n' + text);
  }
  return { blocks, turnCount: prompts || blocks.length };
}

export function createOverviewQuickBar(rt, {
  getActiveCascadeId, resolveActiveOverviewWorkspace, showNotice, openProjectDocModal,
}) {
  const { L } = rt;
  const { h, setLeafText } = createDomKit(document);
  let cid, anchorsDrawer, memoryDrawer, workspace;

  function ensureWorkspace(force = false) {
    const { project } = resolveActiveOverviewWorkspace(force);
    const root = (!isReadOnlyProject(project) && project?.dirPath) || '';
    const activeCid = trimText(getActiveCascadeId?.() || cid || '');
    const lang = L('zh', 'en');
    if (workspace?.cid !== activeCid || workspace?.root !== root || workspace?.lang !== lang ||
        workspace?.project?.id !== project?.id || workspace?.project?.name !== project?.name) {
      workspace = { cid: activeCid, root, project, lang, next: 0, guidelinesNext: 0 };
      renderAnchors();
      renderMemory();
    }
    return workspace;
  }

  function closeAnchors() {
    anchorsDrawer?.remove();
    anchorsDrawer = null;
    pressed(anchorsBtn, false);
  }

  function toggleAnchors() {
    if (anchorsDrawer) return closeAnchors();
    closeMemory();
    anchorsDrawer = h('div', { className: 'ag-ov-anchors-drawer' });
    barEl.appendChild(anchorsDrawer);
    pressed(anchorsBtn, true);
    const previous = workspace;
    refreshAnchors(true);
    if (previous === workspace) renderAnchors();
  }

  function closeMemory() {
    memoryDrawer?.remove();
    memoryDrawer = null;
    pressed(memoryBtn, false);
  }

  function toggleMemory() {
    if (memoryDrawer) return closeMemory();
    closeAnchors();
    memoryDrawer = h('div', { className: 'ag-ov-memory-drawer' });
    barEl.appendChild(memoryDrawer);
    pressed(memoryBtn, true);
    const previous = workspace;
    refreshGuidelines(true);
    if (previous === workspace) renderMemory();
  }

  async function refreshAnchors(force = false) {
    const current = ensureWorkspace(force);
    const { cid: activeCid, root } = current;
    if ((!activeCid && !root) || (!force && Date.now() < current.next)) return;
    current.next = Infinity;
    const request = desktopRpc.anchors.status.get({ cascadeId: activeCid, repoRoot: root });
    current.request = request;
    const data = await request.catch(() => null);
    if (current !== workspace || request !== current.request) return;
    current.next = Date.now() + 5000;
    if (!force && current.data && JSON.stringify(current.data) === JSON.stringify(data)) return;
    current.data = data;
    renderAnchors();
  }

  async function refreshGuidelines(force = false) {
    const current = ensureWorkspace(force);
    if (!force && Date.now() < current.guidelinesNext) return;
    current.guidelinesNext = Infinity;
    const request = desktopRpc.studio.guidelines.get({ repoRoot: current.root });
    current.guidelinesRequest = request;
    const guidelines = await request.catch(() => null);
    if (current !== workspace || request !== current.guidelinesRequest) return;
    current.guidelinesNext = Date.now() + 5000;
    if (!force && current.guidelines && JSON.stringify(current.guidelines) === JSON.stringify(guidelines)) return;
    current.guidelines = guidelines;
    renderMemory();
  }

  function refreshMemory(force = false) {
    return Promise.all([refreshAnchors(force), memoryDrawer ? refreshGuidelines(force) : null]);
  }

  function renderAnchors() {
    const current = workspace;
    if (!current) return;
    const { data, project, root, cid: activeCid } = current;
    const activeAnchors = Array.isArray(data?.activeAnchors)
      ? data.activeAnchors
      : Array.isArray(data?.sessionAnchors) ? data.sessionAnchors : [];
    const uncompiledBtw = Array.isArray(data?.uncompiledBtw) ? data.uncompiledBtw : [];
    const compactionCount = Math.max(0, Number(data?.compactionCount || 0));
    const lastReanchor = data?.lastReanchor || null;
    const count = activeAnchors.length;
    setLeafText(badge, count > 0 ? String(count) : '');
    setAttr(badge, 'hidden', count > 0 ? null : '');
    if (!anchorsDrawer) return;

    const kindLabel = (kind) => {
      if (kind === 'boundary') return L('边界', 'Boundary');
      if (kind === 'dead_end') return L('死胡同', 'Dead-end');
      if (kind === 'quant') return L('定量', 'Quant');
      return L('否决', 'Veto');
    };

    const reanchorSummary = () => {
      if (!lastReanchor && !compactionCount) return null;
      const reanchorCount = lastReanchor?.count ?? lastReanchor?.anchorCount;
      const statusHint = lastReanchor?.status === 'read_error'
        ? L('读取失败', 'Read error')
        : lastReanchor?.status === 'budget_folded'
          ? L('超预算已折叠', 'Budget folded')
          : '';
      const parts = [
        L('压缩 ' + compactionCount + ' 次', compactionCount + ' compactions'),
        lastReanchor?.checkpointStep != null && L('上次重锚点 #' + lastReanchor.checkpointStep, 'Last re-anchor #' + lastReanchor.checkpointStep),
        reanchorCount != null && L('保留 ' + reanchorCount + ' 条锚点', reanchorCount + ' anchors'),
        statusHint,
      ].filter(Boolean);
      const text = parts.length ? parts.join(' · ') : trimText(lastReanchor?.summary);
      if (!text) return null;
      return h('div', { className: 'ag-pm-doc-muted ag-ov-memory-reanchor', 'data-ov-mem-reanchor': '1' }, text);
    };

    const openSessionDoc = () => openProjectDocModal(project, {
      kind: 'anchorDoc',
      scope: 'session',
      cascadeId: activeCid,
      title: L('会话锚点 (.md)', 'Session Anchors (.md)'),
    });

    const promoteAnchor = async (item, target, btn) => {
      if (!activeCid || btn.disabled) return;
      btn.disabled = true;
      try {
        const res = await desktopRpc.anchors.session.promote({
          cascadeId: activeCid,
          anchorId: item.anchorId || '',
          rev: item.rev,
          target,
          ...(target === 'project' ? { repoRoot: root } : {}),
        });
        if (current !== workspace) return;
        if (res?.ok) {
          showNotice?.(target === 'project'
            ? L('已提升至项目边界', 'Promoted to project boundaries')
            : L('已提升至全局边界', 'Promoted to global boundaries'));
          current.next = 0;
          current.guidelinesNext = 0;
          refreshAnchors(true);
          return;
        }
        showNotice?.(res?.error === 'missing_subjects'
          ? L('请先点「编辑 .md」补充 subjects 关键词后再提升至全局', 'Add subjects in Edit .md before promoting to global')
          : L('提升失败', 'Promote failed'));
      } catch {
        showNotice?.(res?.error === 'missing_subjects'
          ? L('请先点「编辑 .md」补充 subjects 关键词后再提升至全局', 'Add subjects in Edit .md before promoting to global')
          : L('提升失败', 'Promote failed'));
      }
      btn.disabled = false;
    };

    const removeAnchor = async (item, btn) => {
      if (!activeCid || btn.disabled) return;
      btn.disabled = true;
      try {
        const res = await desktopRpc.anchors.session.delete({
          cascadeId: activeCid,
          anchorId: item.anchorId || '',
          kind: item.kind || '',
          text: item.text || '',
          when: item.when || '',
        });
        if (current !== workspace) return;
        if (res?.ok) {
          const nextAnchors = Array.isArray(res.activeAnchors)
            ? res.activeAnchors
            : activeAnchors.filter((x) => x !== item);
          current.data = { ...(current.data || {}), ok: true, activeAnchors: nextAnchors };
          current.next = 0;
          renderAnchors();
          return;
        }
      } catch {}
      btn.disabled = false;
    };

    const anchorNodes = activeAnchors.map((item, idx) => {
      const allowText = trimText(item.allow);
      const denyText = trimText(item.deny);
      const bodyText = trimText(item.text);
      const subjects = Array.isArray(item.subjects) ? item.subjects.map(trimText).filter(Boolean) : [];
      return h('div', {
        className: 'ag-pm-doc-card', 'data-ov-anchor-kind': item.kind || 'veto',
      },
      h('div', { className: 'ag-pm-doc-card-hdr' },
        h('div', { className: 'ag-pm-doc-card-actions' },
          h('span', { className: 'ag-pm-doc-chip' }, kindLabel(item.kind)),
          item.missingAllowBoundary && h('span', { className: 'ag-pm-doc-chip ag-ov-anchor-warn' }, L('缺豁免边界', 'Missing allow boundary'))),
        activeCid && h('div', { className: 'ag-pm-doc-card-actions' },
          root && h('button', {
            type: 'button',
            className: 'ag-ov-anchor-promote',
            'data-ov-anchor-promote': 'project',
            title: L('提升至项目', 'Promote to project'),
            onClick: (ev) => promoteAnchor(item, 'project', ev.currentTarget),
          }, L('↑ 项目', '↑ Project')),
          h('button', {
            type: 'button',
            className: 'ag-ov-anchor-promote',
            'data-ov-anchor-promote': 'global',
            title: L('提升至全局', 'Promote to global'),
            onClick: (ev) => promoteAnchor(item, 'global', ev.currentTarget),
          }, L('↑ 全局', '↑ Global')),
          h('button', {
            type: 'button',
            className: 'ag-ov-anchor-del',
            title: L('删除此锚点', 'Remove anchor'),
            'aria-label': L('删除此锚点', 'Remove anchor'),
            'data-ov-anchor-del': item.anchorId || String(idx),
            onClick: (ev) => removeAnchor(item, ev.currentTarget),
          }, '×'))),
      allowText && h('div', { className: 'ag-ov-anchor-allow' }, L('✓ 允许：', '✓ Allow: ') + allowText),
      denyText && h('div', { className: 'ag-ov-anchor-deny' }, L('✗ 禁止：', '✗ Deny: ') + denyText),
      item.when && h('div', { className: 'ag-pm-doc-muted' }, L('语境：', 'When: ') + item.when),
      bodyText && h('div', null, bodyText),
      subjects.length > 0 && h('div', { className: 'ag-ov-anchor-subjects' },
        subjects.map((s) => h('span', { className: 'ag-pm-doc-chip' }, s))));
    });

    const btwBlock = uncompiledBtw.length > 0 && h('div', { className: 'ag-ov-memory-section ag-ov-btw-block' },
      h('div', { className: 'ag-ov-memory-section-hdr' },
        h('span', null, L('未归并侧聊 (/btw)', 'Uncompiled side-chats (/btw)') + ' · ' + uncompiledBtw.length)),
      uncompiledBtw.map((entry) => {
        const text = typeof entry === 'string'
          ? trimText(entry)
          : trimText(entry?.summary || entry?.text || entry?.title || '');
        const when = typeof entry === 'object' ? trimText(entry?.when || '') : '';
        return h('div', { className: 'ag-ov-btw-item' },
          when && h('div', { className: 'ag-pm-doc-muted' }, when),
          h('div', null, text || '—'));
      }));

    setChildren(anchorsDrawer,
      h('div', { className: 'ag-ov-memory-header' },
        h('strong', null, L('会话锚点', 'Session anchors') + (count > 0 ? ' · ' + count : '')),
        activeCid && h('button', {
          type: 'button',
          'data-ov-anchor-edit': 'session',
          onClick: openSessionDoc,
        }, L('编辑 .md', 'Edit .md'))),
      reanchorSummary(),
      (activeCid || root) && !data?.ok
        ? h('div', { className: 'ag-pm-doc-muted' }, data ? L('读取失败', 'Load failed') : L('读取中…', 'Loading…'))
        : count > 0
          ? anchorNodes
          : h('div', { className: 'ag-pm-doc-muted' }, L('当前对话暂无活跃锚点', 'No active anchors in this chat')),
      btwBlock);
  }

  function renderMemory() {
    const current = workspace;
    if (!current || !memoryDrawer) return;
    const { guidelines, project, root } = current;
    const button = (label, onClick, attrs) => h('button', { type: 'button', onClick, ...attrs }, label);
    const openMemoryIndex = () => openProjectDocModal(project, { kind: 'doc', relPath: '.agents/memory/MEMORY.md' });
    const openAgents = () => openProjectDocModal(project, { kind: 'agents', name: 'AGENTS.md' });
    const openLocks = () => openProjectDocModal(project, { kind: 'locks' });
    const openGlobalDoc = () => openProjectDocModal(project, {
      kind: 'anchorDoc',
      scope: 'global',
      title: L('全局环境边界 (.md)', 'Global Boundaries (.md)'),
    });

    const topics = Array.isArray(guidelines?.memory?.topics) ? guidelines.memory.topics : [];
    const mounted = Boolean(guidelines?.memoryIndexMounted);
    const locks = guidelines?.deterministicLocks;
    const lockCount = locks?.present
      ? ((Number(locks.lockedFilesCount) || 0) + (Number(locks.paramLocksCount) || 0) + (Number(locks.bannedPatternsCount) || 0) ||
        (Array.isArray(locks.items) ? locks.items.length : 0))
      : 0;

    const gb = guidelines?.globalBoundaries || null;
    const gbItems = gb?.itemCount ?? gb?.count ?? null;
    const gbLines = gb?.lineCount ?? null;
    const gbMeta = [
      gbItems != null && L(gbItems + ' 条', gbItems + ' items'),
      gbLines != null && L(gbLines + ' 行', gbLines + ' lines'),
    ].filter(Boolean).join(' · ');

    setChildren(memoryDrawer,
      h('div', { className: 'ag-ov-memory-header' },
        h('strong', null, L('长期记忆', 'Long-term memory'))),
      root && h('div', { className: 'ag-ov-memory-section' },
        h('div', { className: 'ag-ov-memory-section-hdr' },
          h('span', null, L('项目记忆 (.agents/memory/)', 'Project memory (.agents/memory/)')),
          guidelines?.ok && h('span', { className: 'ag-pm-doc-chip' }, mounted ? L('已挂载', 'Mounted') : L('未挂载', 'Unmounted'))),
        h('div', { className: 'ag-ov-memory-links' },
          button(L('打开 MEMORY.md', 'Open MEMORY.md'), openMemoryIndex, { 'data-ov-mem-open': 'memory' }),
          topics.map((t) => button(
            t.name || t.relPath,
            () => openProjectDocModal(project, { kind: 'doc', relPath: t.relPath }),
            { 'data-ov-mem-topic': t.relPath, title: t.lineCount != null ? t.relPath + ' · ' + t.lineCount : t.relPath }
          )))),
      h('div', { className: 'ag-ov-memory-section' },
        h('div', { className: 'ag-ov-memory-section-hdr' },
          h('span', null, L('全局环境 (global-boundaries.md)', 'Global environment (global-boundaries.md)')),
          gbMeta && h('span', { className: 'ag-pm-doc-muted' }, gbMeta)),
        h('div', { className: 'ag-ov-memory-links' },
          button(L('编辑全局边界 .md', 'Edit global boundaries .md'), openGlobalDoc, { 'data-ov-mem-open': 'global' }))),
      root && h('div', { className: 'ag-ov-memory-section' },
        h('div', { className: 'ag-ov-memory-section-hdr' },
          h('span', null, L('项目规范与锁', 'Project rules & locks'))),
        h('div', { className: 'ag-ov-memory-links' },
          button(L('编辑 AGENTS.md', 'Edit AGENTS.md'), openAgents, { 'data-ov-mem-open': 'agents' }),
          locks?.present && button(
            L('确定性锁 (' + lockCount + ')', 'Locks (' + lockCount + ')'),
            openLocks,
            { 'data-ov-mem-open': 'locks' }
          ))));
  }

  function syncTerminal() {
    const btn = nativeTerminal();
    setAttr(terminal, 'disabled', btn ? null : '');
    pressed(terminal, btn?.getAttribute('aria-pressed') === 'true' || btn?.getAttribute('aria-expanded') === 'true');
  }

  function openTerminal() {
    const btn = nativeTerminal();
    if (btn) btn.click();
    else showNotice?.(L('当前页面无可用终端', 'Terminal is unavailable here'));
    syncTerminal();
  }

  async function exportChat() {
    const { blocks, turnCount } = collectMarkdown(L);
    if (!blocks.length) return showNotice?.(L('当前对话暂无可导出内容', 'Nothing to export in this chat'));
    const ws = resolveActiveOverviewWorkspace();
    const summary = summaryGet(ws.summaries, getActiveCascadeId());
    const title = trimText(summary?.annotations?.title) || trimText(summary?.title) || trimText(summary?.summary) ||
      document.title.replace(/\s*-\s*Antigravity$/i, '').trim() || L('对话导出', 'Chat Export');
    const meta = L('项目', 'Project') + ': ' + (ws.project?.name || '—') + ' · ' + L('日期', 'Date') + ': ' + new Date().toLocaleDateString();
    const md = ['# ' + title, meta, ...blocks].join('\n\n') + '\n';

    function downloadMd() {
      const slug = title.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 90).replace(/^-+|-+$/g, '') || 'chat';
      const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown;charset=utf-8' }));
      const link = h('a', { href: url, download: slug + '.md', hidden: true });
      try {
        document.body.appendChild(link);
        link.click();
      } finally {
        link.remove();
        URL.revokeObjectURL(url);
      }
    }

    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(md);
        copied = true;
      }
    } catch {}
    if (copied) {
      showNotice?.(L('已复制对话 Markdown（' + turnCount + ' 轮）', 'Copied Markdown (' + turnCount + ' turns)'),
        { actionLabel: L('保存 .md', 'Save .md'), onAction: downloadMd });
    } else {
      downloadMd();
      showNotice?.(L('已下载对话 Markdown（' + turnCount + ' 轮）', 'Downloaded Markdown (' + turnCount + ' turns)'));
    }
  }

  function pressed(button, active) {
    setAttr(button, 'aria-pressed', active);
    setAttr(button, ATTR_ACTIVE, active ? '1' : '0');
  }

  function tile(key, shapes, onClick) {
    return h('button', { type: 'button', className: 'ag-ov-quick-btn', 'data-ov-quick': key, onClick },
      strokeSvg(16, shapes, { 'aria-hidden': 'true' }), h('span'));
  }

  const anchorsBtn = tile('anchors', ['M8 2.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z', 'M8 5.5v8', 'M5.5 8h5', 'M3.5 10.5a4.5 4.5 0 0 0 9 0'], toggleAnchors);
  const badge = h('span', { className: 'ag-ov-quick-badge', hidden: true });
  anchorsBtn.insertBefore(badge, anchorsBtn.lastElementChild);
  const memoryBtn = tile('memory', ['M3 13V3.5a2 2 0 0 1 2-2h8v13H5a1.5 1.5 0 0 1 0-3h8M6 5h4M6 8h2'], toggleMemory);
  const terminal = tile('terminal', ['M2 2.5h12v11H2zM4.5 5.5 7 8l-2.5 2.5M9 10.5h2.5'], openTerminal);
  const exportBtn = tile('export', ['M8 1.5v9M4.5 7 8 10.5 11.5 7M2 10v4h12v-4'], exportChat);
  const barEl = h('div', { id: UI_AG_OV_QUICK_BAR, [ATTR_MAGA_OWN]: '1', [ATTR_AG_I18N_IGNORE]: '1' },
    h('div', { className: 'ag-ov-quick-grid' }, anchorsBtn, memoryBtn, terminal, exportBtn));
  const unsubscribe = bindWindowEvent(EVENT_GUIDELINES_UPDATED, () => {
    if (workspace) refreshMemory(true);
  });

  function sync(scrollBody, sectionsEl, curCid, force) {
    if (cid !== curCid) {
      closeAnchors();
      closeMemory();
      cid = curCid;
    }
    setLeafText(anchorsBtn.lastElementChild, L('锚点', 'Anchors'));
    setLeafText(memoryBtn.lastElementChild, L('记忆', 'Memory'));
    setLeafText(terminal.lastElementChild, L('终端', 'Terminal'));
    setLeafText(exportBtn.lastElementChild, L('导出', 'Export'));
    pressed(anchorsBtn, !!anchorsDrawer);
    pressed(memoryBtn, !!memoryDrawer);
    refreshMemory(force);
    syncTerminal();
    if (barEl.nextElementSibling !== sectionsEl) scrollBody.insertBefore(barEl, sectionsEl);
  }

  function teardown() {
    closeAnchors();
    closeMemory();
    workspace = null;
    barEl.remove();
    cid = null;
  }

  function dispose() {
    teardown();
    unsubscribe();
  }

  return { sync, refreshMemory, teardown, dispose };
}
