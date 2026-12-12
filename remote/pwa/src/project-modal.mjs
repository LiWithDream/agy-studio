/**
 * AGY Studio Remote PWA — Remote New Project Modal with Host Directory Browser
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { activateFocusTrap, clearNode, createSvgIcon, el, releaseFocusTrap } from './ui-helpers.mjs';

function inferFolderBaseName(dirPath) {
  const clean = String(dirPath || '').replace(/[\\/]+$/, '');
  if (!clean) return '';
  const parts = clean.split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1] || '';
  return /^[A-Za-z]:$/.test(last) ? '' : last;
}

export function openNewProjectModal({
  wsClient,
  canWrite = false,
  onEnterModal = null,
  onLeaveModal = null,
  engine = 'agy',
  onCreated = null,
  onError = null,
}) {
  const isCodex = engine === 'codex';
  if (typeof document === 'undefined' || !document.body) return null;
  if (!wsClient || !canWrite) return null;

  const prevActiveEl = document.activeElement || null;
  const existing = document.getElementById('project-modal') || document.querySelector('.rc-project-modal-overlay');
  if (existing) {
    if (typeof existing.__rcClose === 'function') existing.__rcClose({ fromHistory: true, restoreFocus: false });
    else {
      releaseFocusTrap(existing, false);
      existing.remove();
    }
  }

  const local = {
    currentPath: '',
    parentPath: '',
    canCreateHere: false,
    roots: [],
    entries: [],
    loading: true,
    creating: false,
    error: '',
    projectName: '',
    nameManuallyEdited: false,
    createSubdir: '',
  };

  const overlay = el('div', { id: 'project-modal', className: 'rc-modal-backdrop rc-project-modal-overlay' });
  const card = el('div', {
    className: 'rc-modal-card rc-project-modal',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '新建项目',
  });
  overlay.appendChild(card);

  let closed = false;
  const close = ({ fromHistory = false, restoreFocus = true } = {}) => {
    if (closed) return;
    closed = true;
    overlay.remove();
    document.removeEventListener('keydown', onKeydown);
    releaseFocusTrap(overlay, restoreFocus !== false);
    if (!fromHistory) onLeaveModal?.();
  };
  overlay.__rcClose = close;
  const onKeydown = (ev) => {
    if (ev.key === 'Escape' && !local.creating) close();
  };
  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay && !local.creating) close();
  });
  document.addEventListener('keydown', onKeydown);

  const rootsRow = el('div', { className: 'rc-proj-roots-row' });
  const upBtn = el('button', {
    type: 'button',
    className: 'rc-btn is-sm',
    text: '↑ 上级',
    onClick: () => {
      if (local.parentPath && !local.loading) loadDir(local.parentPath);
    },
  });
  const pathText = el('div', { className: 'rc-proj-path-text', text: '正在读取电脑目录…' });
  const pathBar = el('div', { className: 'rc-proj-path-bar' }, upBtn, pathText);
  const dirList = el('div', { className: 'rc-proj-dir-list' });

  const subdirInput = el('input', {
    type: 'text',
    className: 'rc-select rc-proj-input',
    placeholder: '可选：在当前目录下新建子文件夹名（如 my-app）',
    onInput: (ev) => {
      local.createSubdir = String(ev.target.value || '').trim();
      if (!local.nameManuallyEdited) {
        const autoName = local.createSubdir || inferFolderBaseName(local.currentPath);
        local.projectName = autoName;
        nameInput.value = autoName;
      }
      syncActionState();
    },
  });

  const nameInput = el('input', {
    type: 'text',
    className: 'rc-select rc-proj-input',
    placeholder: '输入项目名称（默认使用目录名）',
    onInput: (ev) => {
      local.projectName = String(ev.target.value || '');
      local.nameManuallyEdited = Boolean(local.projectName.trim());
      syncActionState();
    },
  });

  const consentBanner = el('div', {
    className: 'rc-proj-consent-hint rc-hidden',
    text: '正在同步至 Codex 桌面… 如电脑端弹出「信任此文件夹吗？」，请点击「信任文件夹」完成创建。',
  });
  const errorBanner = el('div', { className: 'rc-error-banner rc-hidden' });
  const cancelBtn = el('button', {
    type: 'button',
    className: 'rc-btn',
    text: '取消',
    onClick: () => {
      if (!local.creating) close();
    },
  });
  const submitBtn = el('button', {
    type: 'button',
    className: 'rc-btn is-primary',
    text: '创建项目',
    onClick: () => handleSubmit(),
  });

  card.append(
    el(
      'div',
      { className: 'rc-proj-modal-head' },
      el('div', { className: 'rc-proj-modal-title', text: isCodex ? '新建 Codex 项目（选择电脑目录）' : '新建项目（选择电脑目录）' }),
      el('button', {
        type: 'button',
        className: 'rc-icon-btn',
        'aria-label': '关闭',
        text: '×',
        onClick: () => {
          if (!local.creating) close();
        },
      })
    ),
    el('div', { className: 'rc-proj-modal-hint', text: '先在下方选择电脑上的项目目录，或输入新建子文件夹名，再确认项目名称。' }),
    rootsRow,
    pathBar,
    dirList,
    el(
      'div',
      { className: 'rc-proj-form-field' },
      el('label', { className: 'rc-field-label', text: '新建子文件夹（可选）' }),
      subdirInput
    ),
    el(
      'div',
      { className: 'rc-proj-form-field' },
      el('label', { className: 'rc-field-label', text: '项目名称' }),
      nameInput
    ),
    consentBanner,
    errorBanner,
    el('div', { className: 'rc-modal-actions' }, cancelBtn, submitBtn)
  );

  function syncActionState() {
    overlay.dataset.busy = local.creating ? '1' : '0';
    upBtn.disabled = local.loading || !local.parentPath || local.creating;
    const canTarget = local.canCreateHere || Boolean(local.createSubdir);
    const hasName = Boolean(local.projectName.trim());
    submitBtn.disabled = local.loading || local.creating || !local.currentPath || !canTarget || !hasName;
    submitBtn.textContent = local.creating ? (isCodex ? '等待桌面确认…' : '创建中…') : '创建项目';
    consentBanner.classList.toggle('rc-hidden', !(isCodex && local.creating));
    if (local.error) {
      errorBanner.textContent = local.error;
      errorBanner.classList.remove('rc-hidden');
    } else {
      errorBanner.textContent = '';
      errorBanner.classList.add('rc-hidden');
    }
  }

  function renderBody() {
    clearNode(rootsRow);
    for (const r of local.roots) {
      const active = local.currentPath && r.path && local.currentPath.toLowerCase() === r.path.toLowerCase();
      rootsRow.appendChild(
        el('button', {
          type: 'button',
          className: `rc-chip${active ? ' is-active' : ''}`,
          text: r.label,
          title: r.path,
          onClick: () => {
            if (!local.loading && !local.creating) loadDir(r.path);
          },
        })
      );
    }

    pathText.textContent = local.currentPath || (local.loading ? '正在读取电脑目录…' : '未选择目录');
    pathText.title = local.currentPath || '';

    clearNode(dirList);
    if (local.loading) {
      dirList.appendChild(el('div', { className: 'rc-empty', text: '正在加载目录列表…' }));
    } else if (local.entries.length === 0) {
      dirList.appendChild(el('div', { className: 'rc-empty', text: '当前目录下没有子文件夹，可直接使用当前目录或新建子文件夹。' }));
    } else {
      for (const ent of local.entries) {
        dirList.appendChild(
          el(
            'button',
            {
              type: 'button',
              className: 'rc-proj-dir-item',
              onClick: () => {
                if (!local.loading && !local.creating) loadDir(ent.path);
              },
            },
            createSvgIcon('folder', { size: 15, className: 'rc-svg-icon rc-proj-dir-icon' }),
            el('span', { className: 'rc-proj-dir-name', text: ent.name }),
            ent.isGitRepo ? el('span', { className: 'rc-pill', 'data-tone': 'info', text: 'Git' }) : null
          )
        );
      }
    }
    syncActionState();
  }

  async function loadDir(dirPath = '') {
    local.loading = true;
    local.error = '';
    renderBody();
    try {
      const res = isCodex ? await wsClient.codexListHostDirs(dirPath) : await wsClient.listHostDirs(dirPath);
      local.currentPath = String(res?.currentPath || '');
      local.parentPath = String(res?.parentPath || '');
      local.canCreateHere = Boolean(res?.canCreateHere);
      local.roots = Array.isArray(res?.roots) ? res.roots : local.roots;
      local.entries = Array.isArray(res?.entries) ? res.entries : [];
      if (!local.nameManuallyEdited) {
        const autoName = local.createSubdir || inferFolderBaseName(local.currentPath);
        local.projectName = autoName;
        nameInput.value = autoName;
      }
    } catch (err) {
      const code = String(err?.code || err?.message || 'dir_load_failed');
      local.error =
        code === 'dir_path_forbidden'
          ? '该系统目录受安全策略保护，禁止浏览'
          : code === 'forbidden_role_observe'
            ? '只读模式无法浏览电脑目录'
            : `读取目录失败 (${code})`;
    } finally {
      local.loading = false;
      renderBody();
    }
  }

  async function handleSubmit() {
    const name = local.projectName.trim();
    if (!name || !local.currentPath || local.creating) return;
    local.creating = true;
    local.error = '';
    syncActionState();
    try {
      const createFn = isCodex ? wsClient.codexCreateProject : wsClient.createProject;
      const res = await createFn({
        name,
        folderPath: local.currentPath,
        createSubdir: local.createSubdir,
      });
      close();
      onCreated?.(res?.project || null, res || null);
    } catch (err) {
      const code = String(err?.code || err?.message || 'create_project_failed');
      const errMap = {
        folder_path_forbidden: '不能直接选择磁盘根目录、用户主目录或系统保护目录作为项目根目录（请进入子文件夹或在下方填写新建子文件夹名）',
        invalid_subdir_name: '子文件夹名称包含非法字符',
        subdir_conflict: '同名文件已存在，请换一个子文件夹名',
        forbidden_role_observe: '只读模式无法创建项目',
        project_creation_canceled: '已在电脑端 Codex 取消创建项目',
        project_consent_timeout: '等待电脑端 Codex「信任文件夹」确认超时，请在电脑端确认后重试',
        codex_desktop_offline: 'Codex 桌面未连接，暂时无法新建项目',
      };
      local.error = errMap[code] || `创建项目失败 (${code})`;
      onError?.(local.error);
    } finally {
      local.creating = false;
      syncActionState();
    }
  }

  document.body.appendChild(overlay);
  activateFocusTrap(overlay, card, prevActiveEl);
  onEnterModal?.();
  loadDir('');
  return { close, isBusy: () => local.creating };
}
