/**
 * Pure-DOM in-place Project Document, Memory & Locks modal for the Project Workbench.
 * - AGENTS.md uses project.context.{read,save} (preserving managed metadata & attachments).
 * - .agents/rules/*.md & .agents/memory/*.md use sandboxed project.doc.{read,save} with baseHash.
 * - Never jumps out to generic AGY Studio Settings.
 */
import {
  actionButton, bindEvent, classDiv, classSpan, findOne, h, setChildren,
} from '../../core/dom.mjs';
import { asList, asText, lowerText, trimText } from '../../core/env.mjs';
import { dispatchWindowCustomEvent, rpcReady } from '../../core/ui-helpers.mjs';
import { EVENT_GUIDELINES_UPDATED } from '../../core/dom.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import { ensureModalHost } from './shared.mjs';

const UI_PRIMARY_BTN = 'ag-pm-btn ag-pm-primary';
const UI_SECONDARY_BTN = 'ag-pm-btn ag-pm-secondary';
const UI_SM_BTN = 'ag-pm-btn ag-pm-secondary ag-pm-doc-sm-btn';

function formatLockKind(kind, L) {
  const norm = lowerText(kind);
  if (norm === 'file' || norm === 'locked_file' || norm === 'lockedfile') return L('文件', 'File');
  if (norm === 'param' || norm === 'param_lock' || norm === 'paramlock') return L('参数', 'Param');
  if (norm === 'pattern' || norm === 'banned' || norm === 'banned_pattern' || norm === 'bannedpattern') return L('禁用', 'Banned');
  return norm ? String(kind) : L('锁', 'Lock');
}

function isMemoryRelPath(relPath) {
  return /^\.agents\/memory\/[^/]+\.md$/i.test(String(relPath || '').trim());
}

function topicFromRelPath(relPath) {
  const m = /^\.agents\/memory\/([^/]+)\.md$/i.exec(String(relPath || '').trim());
  if (!m) return '';
  return m[1].toLowerCase() === 'memory' ? '' : m[1];
}

export function createProjectDocModal({ rtState, L, closeProjectsModal, showProjectsFloatingNotice }) {
  function isCurrent(modalRef) {
    return rtState.projectsModalState === modalRef && modalRef?.kind === 'projectDoc';
  }

  async function refreshGuidelines(st) {
    if (!rpcReady() || !st.dirPath) return;
    const gl = await desktopRpc.studio.guidelines.get({ repoRoot: st.dirPath }).catch(() => null);
    if (!isCurrent(st) || !gl?.ok) return;
    st.guidelines = gl;
  }

  async function loadTarget(st) {
    st.loading = true;
    st.error = '';
    st.conflict = false;
    render();
    try {
      await refreshGuidelines(st);
      if (!isCurrent(st)) return;
      if (st.mode === 'agents') {
        const res = await desktopRpc.project.context.read({ dirPath: st.dirPath }).catch(() => null);
        if (!isCurrent(st)) return;
        if (!res?.ok) {
          st.error = L(`读取 AGENTS.md 失败（${res?.error || 'unavailable'}）`, `Failed to load AGENTS.md (${res?.error || 'unavailable'})`);
        } else {
          st.contextSnap = res;
          st.absPath = st.guidelines?.rootAgents?.path || `${st.dirPath}/AGENTS.md`;
          st.exists = Boolean(st.guidelines?.rootAgents?.exists || res.instructions);
          st.initialContent = String(res.instructions ?? '');
          st.content = st.initialContent;
          st.baseHash = '';
        }
      } else if (st.mode === 'doc') {
        const res = await desktopRpc.project.doc.read({ repoRoot: st.dirPath, relPath: st.relPath }).catch(() => null);
        if (!isCurrent(st)) return;
        if (!res?.ok) {
          st.error = L(`读取文档失败（${res?.error || 'unavailable'}）`, `Failed to load document (${res?.error || 'unavailable'})`);
        } else {
          st.absPath = res.absPath || '';
          st.exists = Boolean(res.exists);
          st.initialContent = String(res.content ?? '');
          st.content = st.initialContent;
          st.baseHash = String(res.hash || '');
        }
      } else if (st.mode === 'anchorDoc') {
        const res = await desktopRpc.anchors.doc.read({
          scope: st.scope,
          ...(st.cascadeId ? { cascadeId: st.cascadeId } : {}),
        }).catch(() => null);
        if (!isCurrent(st)) return;
        if (!res?.ok) {
          st.error = L(`读取锚点文档失败（${res?.error || 'unavailable'}）`, `Failed to load anchor document (${res?.error || 'unavailable'})`);
        } else {
          st.absPath = res.absPath || res.path || '';
          st.exists = Boolean(res.exists);
          st.initialContent = String(res.content ?? '');
          st.content = st.initialContent;
          st.baseHash = String(res.hash || res.baseHash || '');
        }
      }
    } finally {
      if (isCurrent(st)) {
        st.loading = false;
        render();
      }
    }
  }

  async function saveCurrent(st) {
    if (st.saving || !rpcReady()) return;
    st.saving = true;
    st.error = '';
    st.conflict = false;
    render();
    try {
      if (st.mode === 'agents') {
        const cur = st.contextSnap || (await desktopRpc.project.context.read({ dirPath: st.dirPath }).catch(() => null));
        if (!cur?.ok) {
          st.error = L('读取项目上下文失败，已中止保存以防丢失附件。', 'Failed to read project context; aborted to protect attachments.');
          return;
        }
        const files = asList(cur.files).map((f) => ({ action: 'keep', relPath: f.relPath, name: f.name }));
        const extraFolders = asList(cur.extraFolders).map((f) => ({ name: f.name, absPath: f.absPath }));
        const saved = await desktopRpc.project.context.save({
          dirPath: st.dirPath, instructions: st.content, files, extraFolders,
        }).catch(() => null);
        if (!isCurrent(st)) return;
        if (!saved?.ok) {
          st.error = L(`保存失败（${saved?.error || 'save_failed'}）`, `Save failed (${saved?.error || 'save_failed'})`);
          return;
        }
        st.contextSnap = saved;
        if (typeof saved.content === 'string') st.content = saved.content;
        st.initialContent = st.content;
        st.exists = true;
      } else if (st.mode === 'doc') {
        const saved = await desktopRpc.project.doc.save({
          repoRoot: st.dirPath, relPath: st.relPath, content: st.content, baseHash: st.baseHash,
        }).catch(() => null);
        if (!isCurrent(st)) return;
        if (!saved?.ok) {
          if (saved?.error === 'conflict_stale_hash') {
            st.conflict = true;
            st.error = L('文件已被后台更新，请先重新加载最新内容后再保存。', 'File changed on disk. Reload the latest version before saving.');
          } else {
            st.error = L(`保存失败（${saved?.error || 'save_failed'}）`, `Save failed (${saved?.error || 'save_failed'})`);
          }
          return;
        }
        if (typeof saved.content === 'string') st.content = saved.content;
        st.initialContent = st.content;
        st.baseHash = String(saved.hash || '');
        st.absPath = saved.absPath || st.absPath;
        st.exists = true;
      } else if (st.mode === 'anchorDoc') {
        const saved = await desktopRpc.anchors.doc.save({
          scope: st.scope,
          ...(st.cascadeId ? { cascadeId: st.cascadeId } : {}),
          content: st.content,
          baseHash: st.baseHash,
        }).catch(() => null);
        if (!isCurrent(st)) return;
        if (!saved?.ok) {
          if (saved?.error === 'conflict_stale_hash') {
            st.conflict = true;
            st.error = L('文件已被后台更新，请先重新加载最新内容后再保存。', 'File changed on disk. Reload the latest version before saving.');
          } else {
            st.error = L(`保存失败（${saved?.error || 'save_failed'}）`, `Save failed (${saved?.error || 'save_failed'})`);
          }
          return;
        }
        if (typeof saved.content === 'string') st.content = saved.content;
        st.initialContent = st.content;
        st.baseHash = String(saved.hash || saved.baseHash || '');
        st.absPath = saved.absPath || saved.path || st.absPath;
        st.exists = true;
      }
      await refreshGuidelines(st);
      if (!isCurrent(st)) return;
      st.onUpdated?.();
      dispatchWindowCustomEvent(EVENT_GUIDELINES_UPDATED);
      showProjectsFloatingNotice?.(L('✓ 已保存项目文档', '✓ Saved project document'));
    } finally {
      if (isCurrent(st)) {
        st.saving = false;
        render();
      }
    }
  }

  async function mountMemoryIndex(st) {
    if (st.busy || !rpcReady()) return;
    st.busy = true;
    st.error = '';
    render();
    try {
      const res = await desktopRpc.project.doc.mountMemoryIndex({ repoRoot: st.dirPath }).catch(() => null);
      if (!isCurrent(st)) return;
      if (!res?.ok) {
        st.error = L(`启用失败（${res?.error || 'mount_failed'}）`, `Failed to enable (${res?.error || 'mount_failed'})`);
        return;
      }
      await refreshGuidelines(st);
      if (!isCurrent(st)) return;
      st.onUpdated?.();
      showProjectsFloatingNotice?.(L('✓ 已启用新对话自动加载项目记忆目录', '✓ Enabled project memory directory in new chats'));
    } finally {
      if (isCurrent(st)) {
        st.busy = false;
        render();
      }
    }
  }

  async function handleMemoryAction(st, request, success) {
    if (st.busy || !rpcReady()) return;
    st.busy = true;
    st.error = '';
    render();
    try {
      const res = await request();
      if (!res?.ok) {
        st.error = L('操作失败', 'Action failed') + ' · ' + (res?.error || 'unavailable');
        return;
      }
      st.onUpdated?.();
      dispatchWindowCustomEvent(EVENT_GUIDELINES_UPDATED);
      if (!isCurrent(st)) return;
      showProjectsFloatingNotice?.(success);
      await loadTarget(st);
    } finally {
      if (isCurrent(st)) {
        st.busy = false;
        render();
      }
    }
  }

  function handleUndoNote(st, noteId, cid) {
    return handleMemoryAction(st, () => desktopRpc.studio.guidelines.undo({
      noteId, cascadeId: cid || '', repoRoot: st.dirPath,
    }), L('✓ 已移除该条记忆', '✓ Memory note removed'));
  }

  function revealFile(st, targetPath) {
    if (!targetPath || !rpcReady()) return;
    desktopRpc.host.file.reveal({ dirPath: st.dirPath, targetPath }).catch(() => null);
  }

  function renderMemoryMountBar(st, doc) {
    if (!st.guidelines) return null;
    const mounted = Boolean(st.guidelines.memoryIndexMounted);
    const ruleRel = trimText(st.guidelines.memoryIndexRuleRel);
    return classDiv(
      h,
      `ag-pm-doc-banner${mounted ? ' is-ok' : ' is-warn'}`,
      doc,
      classSpan(
        h,
        'ag-pm-doc-banner-txt',
        doc,
        mounted
          ? L(`✓ 新对话已原生加载记忆目录（${ruleRel || 'MEMORY.md'}）`, `✓ Memory index mounted for new chats (${ruleRel || 'MEMORY.md'})`)
          : L('新对话尚未接入记忆目录（启用后按需翻阅主题卡，零钩子注入）', 'Memory index is not yet mounted in new chats (pure Markdown, zero hooks)')
      ),
      !mounted && actionButton(h, {
        doc, className: UI_SM_BTN, 'data-ag-pd-mount-memory': '1', disabled: st.busy,
        onclick: () => mountMemoryIndex(st),
      }, st.busy ? L('启用中…', 'Enabling…') : L('一键启用新对话加载', 'Enable for new chats'))
    );
  }

  function renderLocksBody(st, doc) {
    const locks = st.guidelines?.deterministicLocks || null;
    if (!locks?.present) {
      return classDiv(h, 'ag-pm-doc-empty', doc, L('当前项目未配置 .agents/locks.json', 'No .agents/locks.json configured for this project'));
    }
    const items = asList(locks.items);
    return h(
      'div',
      { doc, className: 'ag-pm-doc-locks', 'data-ag-pd-locks': 'present' },
      classDiv(
        h,
        'ag-pm-doc-counts',
        doc,
        classSpan(h, 'ag-pm-doc-chip', doc, L(`锁定文件 ${Number(locks.lockedFilesCount) || 0}`, `${Number(locks.lockedFilesCount) || 0} locked files`)),
        classSpan(h, 'ag-pm-doc-chip', doc, L(`参数锁 ${Number(locks.paramLocksCount) || 0}`, `${Number(locks.paramLocksCount) || 0} param locks`)),
        classSpan(h, 'ag-pm-doc-chip', doc, L(`禁用模式 ${Number(locks.bannedPatternsCount) || 0}`, `${Number(locks.bannedPatternsCount) || 0} banned patterns`))
      ),
      items.length > 0 && h(
        'ul',
        { doc, className: 'ag-pm-doc-lock-list' },
        items.map((item) => h(
          'li',
          { doc, className: 'ag-pm-doc-lock-item' },
          classSpan(h, 'ag-pm-doc-lock-kind', doc, formatLockKind(item?.kind, L)),
          h('code', { doc, className: 'ag-pm-doc-lock-lbl' }, asText(item?.label)),
          item?.quote && classSpan(h, 'ag-pm-doc-lock-quote', doc, String(item.quote))
        ))
      ),
      classDiv(
        h,
        'ag-pm-doc-locks-foot',
        doc,
        classSpan(h, 'ag-pm-doc-muted', doc, L('只读展示，不会自动修改锁文件。', 'Read-only; lock files are never edited automatically.')),
        locks.locksFile && actionButton(h, {
          doc, className: UI_SM_BTN, 'data-ag-pd-reveal': locks.locksFile,
          onclick: () => revealFile(st, locks.locksFile),
        }, L('查看 locks.json', 'Reveal locks.json'))
      )
    );
  }

  function renderEditorBody(st, doc) {
    const showMemoryBar = st.mode === 'doc' && isMemoryRelPath(st.relPath);
    const topic = st.mode === 'doc' ? topicFromRelPath(st.relPath) : '';
    const topicNotes = topic
      ? asList(st.guidelines?.memoryNotes).filter((n) => lowerText(n?.topic) === lowerText(topic) && trimText(n?.noteId || n?.id))
      : [];
    const lines = st.content ? st.content.split('\n').length : 0;
    return classDiv(
      h,
      'ag-pm-doc-editor-wrap',
      doc,
      showMemoryBar ? renderMemoryMountBar(st, doc) : null,
      h('textarea', {
        doc,
        id: 'ag-pm-doc-textarea',
        className: 'ag-pm-doc-textarea',
        spellcheck: false,
        value: st.content,
        placeholder: st.mode === 'agents'
          ? L('在这里编写本项目专用的 AGENTS.md 规范…', 'Write project-specific AGENTS.md instructions…')
          : L('在这里编辑 Markdown 文档内容…', 'Edit Markdown document…'),
        disabled: Boolean(st.loading || st.saving),
      }),
      classDiv(
        h,
        'ag-pm-doc-meta',
        doc,
        classSpan(h, 'ag-pm-doc-muted', doc, `${st.relPath} · ${L(`${lines} 行`, `${lines} lines`)}`),
        st.content !== st.initialContent && classSpan(h, 'ag-pm-doc-dirty', doc, L('未保存改动', 'Unsaved changes'))
      ),
      topicNotes.length > 0 && h(
        'details',
        { doc, className: 'ag-pm-doc-notes-disc' },
        h('summary', { doc }, L(`快速移除单条记忆（${topicNotes.length} 条）`, `Quick remove memory notes (${topicNotes.length})`)),
        classDiv(
          h,
          'ag-pm-doc-list',
          doc,
          ...topicNotes.map((note) => {
            const nid = trimText(note.noteId || note.id);
            return classDiv(
              h,
              'ag-pm-doc-note-row',
              doc,
              classSpan(h, 'ag-pm-doc-note-txt', doc, asText(note.text)),
              actionButton(h, {
                doc, className: UI_SM_BTN, 'data-ag-pd-undo-note': nid, disabled: st.busy,
                onclick: () => handleUndoNote(st, nid, trimText(note.cid)),
              }, L('移除', 'Remove'))
            );
          })
        )
      )
    );
  }

  function render() {
    const st = rtState.projectsModalState;
    if (!isCurrent(st)) return;
    const modalHost = ensureModalHost(rtState, closeProjectsModal);
    const doc = modalHost.ownerDocument || document;
    const isEditor = st.mode === 'agents' || st.mode === 'doc' || st.mode === 'anchorDoc';
    const dirty = isEditor && st.content !== st.initialContent;
    const title = st.mode === 'locks'
      ? L('确定性锁（只读）', 'Deterministic locks (read-only)')
      : st.title || st.relPath || 'AGENTS.md';
    const revealPath = st.mode === 'locks' ? st.guidelines?.deterministicLocks?.locksFile : st.absPath;

    setChildren(
      modalHost,
      h(
        'div',
        { doc, className: 'ag-pm-dialog ag-pm-doc-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, 'data-ag-pd-modal': st.mode },
        classDiv(
          h,
          'ag-pm-hdr',
          doc,
          classDiv(
            h,
            'ag-pm-title-wrap',
            doc,
            h('h2', { doc, className: 'ag-pm-title' }, title),
            st.projectName && classSpan(h, 'ag-pm-doc-chip', doc, st.projectName)
          ),
          classDiv(
            h,
            'ag-pm-doc-hdr-actions',
            doc,
            revealPath && st.exists !== false && actionButton(h, {
              doc, className: UI_SM_BTN, 'data-ag-pd-reveal': revealPath,
              onclick: () => revealFile(st, revealPath),
            }, L('定位文件', 'Reveal')),
            actionButton(h, {
              doc, className: 'ag-pm-close', 'aria-label': L('关闭', 'Close'), 'data-ag-pm-close': 'true',
              onclick: () => closeProjectsModal(),
            }, '×')
          )
        ),
        st.loading
          ? classDiv(h, 'ag-pm-doc-empty', doc, L('正在读取…', 'Loading…'))
          : st.mode === 'locks'
            ? renderLocksBody(st, doc)
            : renderEditorBody(st, doc),
        st.error && classDiv(
          h,
          'ag-pm-error ag-pm-doc-error',
          doc,
          classSpan(h, '', doc, st.error),
          st.conflict && actionButton(h, {
            doc, className: UI_SM_BTN, 'data-ag-pd-reload': '1',
            onclick: () => loadTarget(st),
          }, L('重新加载最新内容', 'Reload latest'))
        ),
        classDiv(
          h,
          'ag-pm-footer',
          doc,
          actionButton(h, {
            doc, className: UI_SECONDARY_BTN, 'data-ag-pm-close': 'true',
            onclick: () => closeProjectsModal(),
          }, isEditor ? L('取消', 'Cancel') : L('关闭', 'Close')),
          isEditor && actionButton(h, {
            doc, className: UI_PRIMARY_BTN, 'data-ag-pd-save': '1',
            disabled: Boolean(st.loading || st.saving || !dirty),
            onclick: () => saveCurrent(st),
          }, st.saving ? L('保存中…', 'Saving…') : L('保存', 'Save'))
        )
      )
    );

    const ta = findOne(modalHost, '#ag-pm-doc-textarea');
    if (ta) {
      bindEvent(ta, 'input', () => {
        st.content = ta.value;
        const saveBtn = findOne(modalHost, '[data-ag-pd-save]');
        if (saveBtn) saveBtn.disabled = Boolean(st.loading || st.saving || st.content === st.initialContent);
      });
      bindEvent(ta, 'keydown', (ev) => {
        if ((ev.metaKey || ev.ctrlKey) && lowerText(ev.key) === 's') {
          ev.preventDefault();
          if (st.content !== st.initialContent && !st.saving) saveCurrent(st);
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          closeProjectsModal();
        }
      });
    }
  }

  function open(project, target = null, onUpdated = null) {
    const mode = target?.kind || 'agents';
    if (!['agents', 'doc', 'locks', 'anchorDoc'].includes(mode)) return;
    if (mode !== 'anchorDoc' && !project?.dirPath) return;
    const scope = target?.scope === 'global' ? 'global' : 'session';
    const cascadeId = trimText(target?.cascadeId || '');
    const relPath = mode === 'agents'
      ? 'AGENTS.md'
      : mode === 'anchorDoc'
        ? (scope === 'global' ? 'global-boundaries.md' : 'session-anchors.md')
        : trimText(target?.relPath);
    const st = {
      kind: 'projectDoc',
      mode,
      scope,
      cascadeId,
      project: project || null,
      dirPath: project?.dirPath || '',
      projectName: mode === 'anchorDoc' && scope === 'global'
        ? L('全局', 'Global')
        : (project?.name || project?.id || ''),
      relPath,
      title: trimText(target?.title || target?.name) || relPath || 'AGENTS.md',
      absPath: '',
      exists: true,
      content: '',
      initialContent: '',
      baseHash: '',
      contextSnap: null,
      guidelines: null,
      loading: true,
      saving: false,
      busy: false,
      conflict: false,
      error: '',
      onUpdated,
    };
    rtState.projectsModalState = st;
    loadTarget(st);
  }

  return { open, render };
}
