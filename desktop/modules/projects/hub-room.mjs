import { EVENT_GUIDELINES_UPDATED, h, iconFolder16, iconRecentPin, setAttr, setChildren, setLeafText, strokeSvg } from '../../core/dom.mjs';
import { bindWindowEvent } from '../../core/ui-helpers.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import { createProjectModelMenu } from './model-menu.mjs';
import { isManualChat, isReadOnlyProject, isRemoteProjectId } from './projection.mjs';
import { shortAge } from './hub-decision-strip.mjs';
import { createProjectRemotePrCard } from './remote-pr-ui.mjs';

const button = (label, onClick, attrs = {}) => h('button', { type: 'button', onClick, ...attrs }, label);
function status(chat) {
  const kind = chat.statusKind || chat.status;
  if (chat.waiting || chat.waitingSteps?.length || ['waiting', 'pending'].includes(kind)) return 'waiting';
  if (chat.running || kind === 'running') return 'running';
  return chat.unread || kind === 'unread' ? 'unread' : 'idle';
}
const cid = chat => chat.cid || chat.id;
const GUIDELINES_TTL = 15000;

function instructionsPreview(text) {
  return text.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/\*\*|__|`/g, '')
    .split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !/^#{1,6}(?:\s|$)/.test(line))
    .slice(0, 3).join(' ').slice(0, 320);
}

export function createProjectRoomView({
  L = zh => zh, formatAge = sec => shortAge(sec, L), onBack, onSwitchProject, onOpenChat, onStartNewChat,
  onOpenDir, onOpenGuidelines, onOpenProjectMenu, onMutateChat, onRowsChanged, defaultModel, modelApi, formatShortHomePath,
  pState, onLaunchMaint, onOpenUrl,
} = {}) {
  const drafts = new Map(), expandedSubchats = new Set();
  let current;

  function environmentCard(local) {
    const { dirPath } = local;
    const open = () => onOpenDir?.(current.local);
    const monitor = strokeSvg(14, [
      ['rect', { x: 1.8, y: 2.5, width: 12.4, height: 8.5, rx: 1.4 }], 'M5.5 13.5h5M8 11v2.5',
    ], { 'aria-hidden': 'true' });
    return h('section', { className: 'ag-pd-env-card' },
      h('div', { className: 'ag-pd-env-head' }, L('工作环境', 'Environment'),
        button(L('打开目录 ↗', 'Open folder ↗'), open, { disabled: !dirPath })),
      h('div', { className: 'ag-pd-env-row' }, monitor, L('本机工作区', 'This computer')),
      button([iconFolder16(), h('span', { className: 'ag-proj-truncate' }, local.name || local.id),
        h('span', { className: 'ag-pd-path ag-proj-truncate' },
          dirPath ? formatShortHomePath?.(dirPath) || local.shortPath || dirPath : L('未绑定目录', 'No folder'))],
      open, {
        className: 'ag-pd-env-row', title: dirPath, disabled: !dirPath,
        async onContextmenu(event) {
          if (!dirPath || !window.navigator.clipboard?.writeText) return;
          event.preventDefault();
          try { await window.navigator.clipboard.writeText(dirPath); } catch {}
        },
      }));
  }

  function rulesCard(dirPath) {
    const openDoc = (target) => {
      if (dirPath && current?.rules?.el === el) onOpenGuidelines?.(current.local, target, () => refresh(true));
    };
    const docs = h('div', { className: 'ag-pd-docs' },
      dirPath ? L('读取中…', 'Loading…') : L('此项目没有本地目录', 'No local folder for this project'));
    const el = h('section', { className: 'ag-pd-rules-card' },
      h('div', { className: 'ag-pd-rules-head' }, L('项目文档与记忆', 'Project docs & memory'),
        button(L('编辑', 'Edit'), () => openDoc({ kind: 'agents', name: 'AGENTS.md' }), { disabled: !dirPath, 'aria-label': L('编辑项目文档', 'Edit project docs') })),
      docs);

    function docRow({ name, relPath, lineCount, description }, target, preview) {
      return button([
        h('span', { className: 'ag-pd-doc-name ag-proj-truncate' }, name),
        Number.isFinite(lineCount) && h('span', { className: 'ag-pd-doc-count' },
          lineCount + L(' 行', lineCount === 1 ? ' line' : ' lines')),
        preview && h('span', { className: 'ag-pd-rules-preview' }, preview),
        description && h('span', { className: 'ag-pd-doc-description ag-proj-truncate' }, description),
      ], () => openDoc(target), { className: 'ag-pd-doc-row', 'data-ag-pd-doc': relPath || name, title: [relPath, description].filter(Boolean).join('\n') });
    }

    const ruleGroup = h('details', { className: 'ag-pd-doc-group', open: true });
    const memoryGroup = h('details', { className: 'ag-pd-doc-group', open: true });
    function group(section, label, files, extraNodes = []) {
      if (!files.length && !extraNodes.length) return null;
      return setChildren(section, h('summary', null, label), ...extraNodes, files.map((file) => docRow(file, {
        kind: 'doc', relPath: file.relPath, name: file.name,
      })));
    }

    // The room key includes dirPath. Leaving drops both the cached card and its pending request.
    let refreshAt = 0, generation = 0;
    async function refresh(force = false) {
      if (!dirPath || (!force && Date.now() < refreshAt)) return;
      const request = ++generation;
      refreshAt = Infinity;
      const data = await desktopRpc.studio.guidelines.get({ repoRoot: dirPath });
      if (current?.rules?.el !== el || request !== generation) return;
      const root = data?.ok && data.rootAgents;
      // The daemon returns file metadata. Project context supplies the unmanaged AGENTS.md body.
      let content = root?.content;
      if (root?.exists && content == null) {
        const context = await desktopRpc.project.context.read({ dirPath: data.repoRoot || dirPath });
        if (current?.rules?.el !== el || request !== generation) return;
        if (context?.ok) content = context.instructions;
      }
      refreshAt = Date.now() + GUIDELINES_TTL;
      if (!root) {
        setLeafText(docs, L('暂时无法读取项目规范', 'Project rules unavailable'));
        return;
      }
      const preview = !root.exists
        ? L('尚未配置，点击创建', 'Not configured. Click to create.')
        : instructionsPreview(content || '') || L('点击编辑 AGENTS.md', 'Edit AGENTS.md');
      const topics = data.memory?.topics || [];
      const notes = data.memoryNotes ?? [];
      const memoryItems = [
        {
          name: 'MEMORY.md',
          relPath: '.agents/memory/MEMORY.md',
          description: data.memoryIndexMounted
            ? L('✓ 新对话已加载目录（点击编辑索引）', '✓ Index mounted for new chats (click to edit)')
            : L('记忆目录索引（点击编辑或启用新对话加载）', 'Memory index (click to edit or mount for new chats)'),
        },
        ...(topics.length ? topics : notes.map((note) => ({
          name: note.relPath?.split('/').pop() || note.topic || L('记忆', 'Memory'),
          relPath: note.relPath, description: note.text,
        }))),
      ];
      const mountChip = !data.memoryIndexMounted && (topics.length > 0 || data.memory?.indexExists)
        ? button(L('新对话未加载记忆 · 一键启用', 'Not loaded in new chats · Enable'), async () => {
            const res = await desktopRpc.project.doc.mountMemoryIndex({ repoRoot: dirPath }).catch(() => null);
            if (res?.ok) refresh(true);
          }, { className: 'ag-pd-mem-mount-btn', 'data-ag-pd-mount-inline': '1' })
        : null;
      const { count, threshold = 5, ready } = data.anchorCuration || {};
      const progress = count + '/' + threshold;
      const curation = count > 0 && button(L('待提炼踩坑 ' + progress, 'Pending lessons ' + progress),
        () => openDoc({ kind: 'curation' }), {
          'data-ag-pd-curation': count, 'data-ready': ready || count >= threshold ? '1' : null,
        });
      const locks = data.deterministicLocks;
      const locksTotal = locks?.present
        ? (Number(locks.lockedFilesCount) || 0) + (Number(locks.paramLocksCount) || 0) + (Number(locks.bannedPatternsCount) || 0)
        : 0;
      setChildren(docs,
        docRow({ name: 'AGENTS.md', relPath: 'AGENTS.md', lineCount: root.exists ? root.lineCount : null }, { kind: 'agents', name: 'AGENTS.md' }, preview),
        group(ruleGroup, L('项目规则', 'Project rules'), data.onDemandRules ?? []),
        group(memoryGroup, L('项目记忆', 'Project memory'), memoryItems, [curation, mountChip]),
        locks?.present && docRow(
          { name: L('确定性锁', 'Deterministic locks'), relPath: '.agents/locks.json', description: L(`只读查看 ${locksTotal} 项保护`, `Read-only (${locksTotal} guards)`) },
          { kind: 'locks', name: L('确定性锁', 'Deterministic locks') }
        ));
    }
    const unsubscribe = bindWindowEvent(EVENT_GUIDELINES_UPDATED, event => {
      if (event.detail?.repoRoot === dirPath) refresh(true);
    });
    return { el, refresh, unsubscribe };
  }

  // The shared shadow picker observes this trigger for changes to the live selection.
  function capsuleAnchor() {
    const trigger = h('button', {
      type: 'button', id: 'ag-pd-model-btn', className: 'ag-pd-model-btn', 'data-ag-pd-model-trigger': 'true',
      tabindex: -1, 'aria-hidden': 'true',
    });
    return {
      trigger,
      sync(model) {
        const selected = modelApi?.discoverModelSelectorApi?.(trigger)?.selectedModel;
        setLeafText(trigger, selected?.label || model || L('项目默认模型', 'Project default model'));
      },
    };
  }

  function composer(local, picker) {
    const name = local.name || local.id;
    const placeholder = L('在「' + name + '」中发起新对话…', 'Start a chat in ' + name + '…');
    const key = local.instanceKey || local.id;
    const input = h('textarea', {
      className: 'ag-pd-composer-input', placeholder, 'aria-label': placeholder, rows: 2, value: drafts.get(key) || '',
      onInput() { drafts.set(key, input.value); resize(); },
      onKeydown(event) {
        if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.shiftKey) return;
        event.preventDefault();
        submit();
      },
    });
    const send = button(strokeSvg(18, ['M8 13V3M3 8l5-5 5 5'], { 'aria-hidden': 'true', 'stroke-width': 1.8 }),
      submit, { className: 'ag-pd-send-btn', 'aria-label': L('发起对话', 'Start chat') });
    function resize() {
      send.disabled = !input.value.trim();
      input.style.height = 'auto';
      input.style.height = Math.min(200, Math.max(54, input.scrollHeight)) + 'px';
    }
    function submit() {
      const text = input.value.trim();
      if (!text || onStartNewChat?.(current.local, text) === false) return;
      drafts.delete(key);
      input.value = '';
      resize();
    }
    resize();
    if (input.value) queueMicrotask(() => { if (input.isConnected) resize(); });
    return h('div', { className: 'ag-pd-composer-wrap' },
      h('div', { className: 'ag-pd-composer-box' }, input,
        h('footer', { className: 'ag-pd-composer-foot' },
          h('div', { className: 'ag-pd-composer-right' }, picker.trigger, send))));
  }

  function header(project, local, machine, choices) {
    const switcher = h('select', {
      className: 'ag-pd-switcher', 'aria-label': L('切换项目', 'Switch project'),
      onChange() { onSwitchProject?.(current.choices[switcher.selectedIndex]); },
    }, choices.map(lp => h('option', {
      value: lp.logicalId || lp.id, selected: lp === project,
    }, lp.name)));
    return h('header', { className: 'ag-pd-header ag-ledger-header' },
      button(L('← 项目总览', '← Projects'), onBack, { className: 'ag-pd-back' }),
      '/', switcher,
      h('span', { className: 'ag-pd-terminal' }, h('span', { className: 'ag-machine-dot' }),
        local ? L('本机', 'Local') : machine?.label || machine?.hostId || L('远程', 'Remote')),
      local && h('span', { id: 'agy-pd-hero-usage', className: 'ag-pd-chip', hidden: true }),
      local && h('div', { className: 'ag-pd-tools' },
        button(L('打开目录', 'Open folder'), () => onOpenDir?.(current.local), { disabled: !local.dirPath }),
        button(L('项目文档', 'Project docs'), () => onOpenGuidelines?.(current.local, { kind: 'agents', name: 'AGENTS.md' }, () => current?.rules?.refresh?.(true)), { disabled: !local.dirPath }),
        button('⋯', event => onOpenProjectMenu?.(current.local, event.currentTarget), {
          'aria-label': L('项目操作', 'Project actions'),
        })));
  }

  function rename(id, title) {
    let done = false;
    const input = h('input', {
      className: 'ag-pd-rename', 'data-ag-recent-rename-input': '', 'aria-label': L('重命名', 'Rename'),
      value: title.textContent, maxlength: 120, onBlur: () => finish(true),
      onClick: e => e.stopPropagation(),
      onKeydown(event) {
        event.stopPropagation();
        if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
        event.preventDefault();
        finish(event.key === 'Enter');
      },
    });
    function finish(save) {
      if (done) return;
      done = true;
      input.replaceWith(title);
      const text = input.value.trim();
      if (save && text && text !== title.textContent) onMutateChat?.(id, { title: text });
    }
    title.replaceWith(input);
    input.focus();
    input.select();
  }

  function chatRow([id, label, kind, pinned, age, editable, kids = [], expanded = false], onToggle) {
    const title = h('span', { className: 'ag-pd-title ag-proj-truncate', title: label }, label);
    const open = () => onOpenChat?.(id);
    const toggle = kids.length > 0 && button((expanded ? '▾ ' : '▸ ') + kids.length, event => {
      event.stopPropagation();
      if (expandedSubchats.has(id)) expandedSubchats.delete(id);
      else expandedSubchats.add(id);
      onToggle?.();
    }, { className: 'ag-pd-sub-toggle', 'aria-expanded': String(expanded) });
    const row = h('div', {
      className: 'ag-pd-chat-row ag-ledger-entry', 'data-cid': id, 'data-editable': editable ? 'true' : null, tabindex: 0,
      onClick: open, onKeydown(event) {
        if (event.target === event.currentTarget && event.key === 'Enter') open();
      },
    },
    h('span', { className: 'ag-pd-dot', 'data-status': kind }),
    toggle, pinned && iconRecentPin(), title,
    h('span', { className: 'ag-pd-chat-meta' },
      h('span', { className: 'ag-pd-chat-usage', 'data-ag-pd-chat-usage': id, hidden: true }),
      h('time', null, age)),
    editable && h('div', { className: 'ag-pd-chat-actions', onClick: e => e.stopPropagation() },
      button(pinned ? L('取消置顶', 'Unpin') : L('置顶', 'Pin'),
        () => onMutateChat?.(id, { pinned: !pinned }), { 'data-action': 'pin' }),
      button(L('重命名', 'Rename'), () => rename(id, title), { 'data-action': 'rename' }),
      button(L('归档', 'Archive'), () => onMutateChat?.(id, { archived: true }), { 'data-action': 'archive' })));
    if (!expanded || !kids.length) return [row];
    return [row, h('div', { className: 'ag-pd-sub-list', 'data-parent-cid': id },
      kids.map(([kid, kTitle, kKind, kAge]) => h('div', {
        className: 'ag-pd-sub-row', 'data-cid': kid, tabindex: 0,
        onClick: () => onOpenChat?.(kid),
        onKeydown(event) { if (event.target === event.currentTarget && event.key === 'Enter') onOpenChat?.(kid); },
      }, h('span', { className: 'ag-pd-dot', 'data-status': kKind }),
      h('span', { className: 'ag-pd-title ag-proj-truncate', title: kTitle }, kTitle),
      kAge && h('time', { className: 'ag-pd-sub-age' }, kAge))))];
  }

  function conversations(local) {
    let filter = 'all', chats = [], rowsKey, pillsKey;
    const pills = h('div', { className: 'ag-pd-filters' });
    const rows = h('div', { className: 'ag-pd-rows ag-ledger-body' });
    const count = h('strong');
    const placeholder = L('筛选对话…', 'Filter chats…');
    const search = h('input', { type: 'search', placeholder, 'aria-label': placeholder, onInput: filterRows });
    function filterRows() {
      draw();
      onRowsChanged?.();
    }
    const labels = {
      all: L('全部', 'All'), waiting: L('待确认', 'Pending'), running: L('运行中', 'Running'), pinned: L('已置顶', 'Pinned'),
    };
    function matches(chat, key) {
      return key === 'all' || (key === 'pinned' ? chat.pinned : status(chat) === key);
    }
    function draw() {
      const query = search.value.trim().toLowerCase();
      const visible = chats.filter(chat => matches(chat, filter) && (chat.title || '').toLowerCase().includes(query));
      const entries = visible.map(chat => {
        const id = cid(chat);
        const kids = (chat.children || []).map(c => [cid(c), c.title || cid(c), status(c), c.lastSec ? formatAge(c.lastSec) : '']);
        return [
          id, chat.title, status(chat), !!chat.pinned, formatAge(chat.lastSec),
          !!local && !chat.isRemote && !chat.readOnly && !chat.remoteHostId && !isRemoteProjectId(id),
          kids, kids.length > 0 && expandedSubchats.has(id),
        ];
      });
      const signature = JSON.stringify([filter, query, entries]);
      if (signature !== rowsKey) {
        setChildren(rows, entries.flatMap(entry => chatRow(entry, draw)),
          !visible.length && h('p', { className: 'ag-proj-empty' }, L('暂无对话', 'No chats')));
        rowsKey = signature;
      }
      // Chats outside the search results can still change the available filters.
      const keys = Object.keys(labels).filter(key => key === 'all' || filter === key || chats.some(chat => matches(chat, key)));
      const nextPills = JSON.stringify([filter, keys]);
      if (nextPills === pillsKey) return;
      setChildren(pills, keys.map(key => button(labels[key], () => { filter = key; filterRows(); },
        { 'data-filter': key, 'aria-pressed': key === filter })));
      pillsKey = nextPills;
    }
    return {
      el: h('section', null, h('div', { className: 'ag-pd-controls' }, count, pills, search), rows),
      update(items) {
        chats = items.filter(isManualChat).sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.lastSec - a.lastSec);
        setLeafText(count, L('对话', 'Chats') + ' (' + chats.length + ')');
        if (!rows.querySelector('.ag-pd-rename')) draw();
      },
    };
  }

  function render({ logicalProject: project, coreProjects = [], instanceKey, model = defaultModel, modelEffortPicker = true }) {
    const selected = project.instances?.find(p => p.instanceKey === instanceKey);
    const candidate = selected || project.primaryLocalProject || project;
    const local = !project.readOnly && !candidate.isRemote && !isReadOnlyProject(candidate) &&
      (!candidate.machineKey || candidate.machineKey === 'local') &&
      !isRemoteProjectId(candidate.instanceKey || project.logicalId) ? candidate : null;
    const machine = project.machines?.find(m => m.hostId === candidate.remoteHostId) || project.machines?.[0];
    const key = JSON.stringify([project.logicalId, project.seriesKey, candidate.instanceKey, local?.id,
      candidate.name, local?.dirPath, modelEffortPicker, L('中', 'en')]);
    if (key !== current?.key) {
      leave();
      const list = conversations(local);
      const picker = local && (modelEffortPicker === false ? createProjectModelMenu(modelApi, L) : capsuleAnchor());
      const slot = local && h('div', { id: 'agy-pd-usage-slot' });
      const remoteCard = local && createProjectRemotePrCard({
        dirPath: local.dirPath, project: local, L, pState, onLaunchMaint, onOpenUrl,
      });
      const rules = local && rulesCard(local.dirPath);
      const el = h('div', { className: 'ag-hub-room' }, h('header'),
        h('div', { className: 'ag-pd-columns', 'data-single': local ? null : 'true' },
          h('div', { className: 'ag-pd-main' }, local && composer(local, picker), list.el),
          local && h('aside', { className: 'ag-pd-side' }, environmentCard(local), remoteCard.el, slot, rules.el)));
      current = { key, el, slot, list, picker, rules, remoteCard };
    }
    const { el, slot, list } = current;
    current.local = local;
    current.choices = coreProjects.includes(project) ? coreProjects : [project, ...coreProjects];
    const headerKey = JSON.stringify([project.logicalId, project.name, machine?.hostId, machine?.label,
      local?.id, !!local?.dirPath, current.choices.map(p => [p.logicalId || p.id, p.name, p === project])]);
    if (headerKey !== current.headerKey) {
      el.firstElementChild.replaceWith(header(project, local, machine, current.choices));
      current.headerKey = headerKey;
    }
    if (slot) {
      current.remoteCard?.refresh();
      current.rules.refresh();
      syncModel(model);
      const ids = local.usageChatIds || project.usageChatIds || project.chats.map(cid);
      setAttr(slot, 'data-ag-pd-proj-id', local.id);
      setAttr(slot, 'data-ag-pd-chat-ids', ids.filter(id => !isRemoteProjectId(id)).join(','));
      setAttr(slot, 'data-ag-pd-dir', local.dirPath || '');
    }
    const children = new Set((project.parentEdges || []).map(edge => edge.childId));
    for (const chat of project.chats) for (const child of chat.children || []) children.add(cid(child));
    list.update(project.chats.filter(chat => !children.has(cid(chat))));
    return el;
  }

  function syncModel(model) { current?.picker?.sync(model); }
  function leave() {
    current?.remoteCard?.dispose?.();
    current?.rules?.unsubscribe();
    current?.picker?.close?.();
    current = null;
  }
  function dispose() { leave(); drafts.clear(); expandedSubchats.clear(); }
  return { render, syncModel, leave, dispose };
}
