/**
 * AGY Studio Remote PWA — Sandboxed Read-Only Artifact & Git Diff Viewer Drawer
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { appendNodes, btn, clearNode, copyTextWithFeedback, el, formatBytes, formatRelativeTime } from './ui-helpers.mjs';
import { formatWriteError } from './mobile-enhancements.mjs';
import { renderSafeMarkdown } from './timeline-view.mjs';

const ARTIFACT_KIND_BADGES = {
  plan: ['计划', 'info'],
  walkthrough: ['总结', 'ok'],
  task: ['清单', 'warn'],
};
const DIFF_META_RE = /^(?:\+\+\+|---|index |\\|(?:new|deleted) file mode |(?:old|new) mode |rename (?:from|to) |similarity index |Binary files )/;
const mkPill = (text, tone, attrs) => el('span.rc-pill', { ...(tone ? { 'data-tone': tone } : {}), ...(attrs || {}) }, text);

function artifactKindBadge(kind) {
  const [label, tone] = Object.hasOwn(ARTIFACT_KIND_BADGES, kind) ? ARTIFACT_KIND_BADGES[kind] : ['文档', 'neutral'];
  return { label, tone };
}

function statusBadgeTone(status) {
  return status === 'A' || status === '?' ? 'ok' : status === 'D' ? 'danger' : status === 'R' ? 'info' : 'warn';
}

export function renderUnifiedDiffDom(diffText, { wrap = false } = {}) {
  const wrapEl = el('div.rc-diff-code', { 'data-wrap': wrap ? 'true' : 'false' });
  const text = String(diffText || '');
  if (!text.trim()) {
    wrapEl.appendChild(el('div.rc-empty', '无文本差异（可能是空变更或二进制文件）。'));
    return wrapEl;
  }
  const lines = text.split('\n');
  let oldLn = 0;
  let newLn = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    let kind = 'ctx';
    let lnText = '';
    const hunkMatch = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line);
    if (hunkMatch) {
      kind = 'hunk';
      oldLn = Number(hunkMatch[1]);
      newLn = Number(hunkMatch[2]);
      lnText = '··';
    } else if (line.startsWith('diff --git')) {
      kind = 'meta';
      oldLn = 0;
      newLn = 0;
    } else if (DIFF_META_RE.test(line)) {
      kind = 'meta';
    } else if (line.startsWith('+')) {
      kind = 'add';
      lnText = newLn > 0 ? String(newLn++) : '';
    } else if (line.startsWith('-')) {
      kind = 'del';
      lnText = oldLn > 0 ? String(oldLn++) : '';
    } else {
      if (oldLn > 0) oldLn++;
      if (newLn > 0) lnText = String(newLn++);
    }
    wrapEl.appendChild(el(`div.rc-diff-line.is-${kind}`, el('span.rc-diff-ln', lnText), el('span.rc-diff-text', line || ' ')));
  }
  return wrapEl;
}

function renderArtifactsTab(viewer, { canWrite, online, onSelectArtifact, onRefreshArtifacts, onDownloadArtifact, onQuickReply }) {
  const body = el('div.rc-viewer-body');
  if (viewer.artifactsLoading) return appendNodes(body, el('div.rc-empty', '正在加载会话文档列表…'));
  if (viewer.artifactsError) return appendNodes(body, el('div.rc-error-banner', viewer.artifactsError));
  const list = Array.isArray(viewer.artifacts) ? viewer.artifacts : [];
  if (list.length === 0) {
    return appendNodes(
      body,
      el(
        'div.rc-empty',
        el('div', '当前会话暂无 Markdown 文档（如 implementation_plan.md / walkthrough.md）。'),
        btn('rc-btn is-sm', '重新扫描', () => onRefreshArtifacts?.())
      )
    );
  }

  body.appendChild(
    el(
      'div.rc-viewer-chips',
      ...list.map((item) => {
        const badge = artifactKindBadge(item.kind);
        return btn(
          'rc-chip',
          [mkPill(badge.label, badge.tone), el('span', item.name)],
          () => onSelectArtifact?.(item.name),
          { 'aria-pressed': viewer.activeArtifactName === item.name ? 'true' : 'false' }
        );
      })
    )
  );

  if (viewer.artifactReadLoading) return appendNodes(body, el('div.rc-empty', '正在读取文档内容…'));
  if (viewer.artifactReadError) return appendNodes(body, el('div.rc-error-banner', viewer.artifactReadError));
  const doc = viewer.activeArtifactDoc;
  if (!doc) return appendNodes(body, el('div.rc-empty', '请选择上方文档查看内容。'));

  const copyBtn = btn('rc-btn is-sm', '复制全文', () =>
    copyTextWithFeedback(copyBtn, doc.content || '', { idleText: '复制全文', doneText: '已复制' })
  );
  const actionButtons = [
    copyBtn,
    onDownloadArtifact && doc.name ? btn('rc-btn is-sm', '⬇ 下载', () => onDownloadArtifact(viewer.cascadeId, doc.name)) : null,
    canWrite && online && doc.kind === 'plan'
      ? btn('rc-btn is-sm is-primary', '填入「批准按计划执行」', () => onQuickReply?.('批准该计划，请开始按方案实施。'))
      : null,
  ];

  return appendNodes(
    body,
    el(
      'div.rc-viewer-meta-row',
      el('span.rc-convo-meta', `${doc.name} · ${formatBytes(doc.sizeBytes)}${doc.updatedAt ? ` · ${formatRelativeTime(doc.updatedAt)}` : ''}`),
      el('div.rc-dock-group', ...actionButtons)
    ),
    doc.truncated ? el('div.rc-viewer-warn', '文档超过 128 KB 上限，已截断显示前段内容。') : null,
    el('div.rc-viewer-md', renderSafeMarkdown(doc.content || ''))
  );
}

function renderGitTab(
  viewer,
  { projects = [], onRefreshGit, onSelectProjectGit, onSelectDirtyFile, onSelectCommit, onSelectCommitFile, onBackToGitList, onToggleDiffWrap }
) {
  const body = el('div.rc-viewer-body');
  if (viewer.gitLoading) return appendNodes(body, el('div.rc-empty', '正在读取仓库 Git 状态…'));
  const buildProjectPicker = () =>
    Array.isArray(projects) && projects.length > 0 && onSelectProjectGit
      ? el(
          'div.rc-viewer-file-list',
          ...projects.map((p) =>
            btn(
              'rc-viewer-file-row',
              [mkPill('Git', 'info'), el('span.rc-viewer-file-path', p.name || p.shortPath || p.id), p.shortPath ? el('span.rc-viewer-file-stat', p.shortPath) : null],
              () => onSelectProjectGit(p.id)
            )
          )
        )
      : null;

  if (viewer.gitError) {
    const fallbackPicker = buildProjectPicker();
    return appendNodes(
      body,
      el('div.rc-error-banner', viewer.gitError),
      fallbackPicker ? el('div.rc-convo-meta', '可选择其他已授权仓库查看 Git 变更：') : null,
      fallbackPicker
    );
  }

  const status = viewer.gitStatus;
  if (!status) {
    const pickerList = buildProjectPicker();
    return appendNodes(
      body,
      el(
        'div.rc-empty',
        el(
          'div',
          pickerList
            ? '当前会话未绑定特定 Git 分支，可直接选择下方项目查看变更：'
            : '当前会话未绑定本地 Git 仓库，可在概览页选择任意项目查看 Git 变更。'
        ),
        pickerList ? null : btn('rc-btn is-sm', '重试读取', () => onRefreshGit?.())
      ),
      pickerList
    );
  }

  const repoPills = [
    mkPill(`⎇ ${status.branch || 'HEAD'}`, 'info'),
    mkPill(status.dirtyCount > 0 ? `${status.dirtyCount} 个修改` : '工作区干净', status.dirtyCount > 0 ? 'warn' : 'ok'),
    status.added > 0 || status.deleted > 0 ? mkPill(`+${status.added} / -${status.deleted}`) : null,
    status.ahead > 0 ? mkPill(`↑${status.ahead}`, 'info') : null,
    status.behind > 0 ? mkPill(`↓${status.behind}`, 'warn') : null,
  ];

  const activeProjId = viewer.projectId || status.projectId || '';
  const switcherSelect =
    Array.isArray(projects) && projects.length > 1 && onSelectProjectGit
      ? el(
          'select.rc-select.rc-viewer-proj-select',
          {
            'aria-label': '切换仓库',
            title: '切换查看其他项目仓库',
            value: activeProjId,
            onChange: (ev) => {
              const nextPid = String(ev.target?.value || '');
              if (nextPid) onSelectProjectGit(nextPid);
            },
          },
          ...projects.map((p) =>
            el('option', { value: p.id, ...(p.id === activeProjId ? { selected: 'selected' } : {}) }, p.name || p.shortPath || p.id)
          )
        )
      : null;

  appendNodes(
    body,
    el(
      'div.rc-viewer-meta-row',
      el('div.rc-viewer-repo-head', switcherSelect ? null : el('strong', status.repoName || 'Git 仓库'), status.shortPath ? el('span.rc-mono.rc-ov-muted', status.shortPath) : null),
      el('div.rc-dock-group', switcherSelect, btn('rc-btn is-sm', '刷新', () => onRefreshGit?.()))
    ),
    el('div.rc-studio-pills', ...repoPills)
  );

  if (viewer.diffTarget) {
    body.appendChild(
      el(
        'div.rc-viewer-subhead',
        btn('rc-btn is-sm', '‹ 返回列表', () => onBackToGitList?.()),
        el(
          'span.rc-mono.rc-viewer-filepath',
          viewer.diffTarget.commitHash ? `${viewer.diffTarget.commitHash.slice(0, 7)} · ${viewer.diffTarget.filePath}` : viewer.diffTarget.filePath
        ),
        onToggleDiffWrap
          ? btn('rc-btn is-sm rc-diff-wrap-btn', '自动换行', () => onToggleDiffWrap(), { 'aria-pressed': viewer.diffWrap ? 'true' : 'false' })
          : null
      )
    );
    if (viewer.diffLoading) return appendNodes(body, el('div.rc-empty', '正在加载单文件 Diff…'));
    if (viewer.diffError) return appendNodes(body, el('div.rc-error-banner', viewer.diffError));
    return appendNodes(
      body,
      viewer.diffResult?.truncated ? el('div.rc-viewer-warn', 'Diff 超过 64 KB 上限，已截断显示。') : null,
      renderUnifiedDiffDom(viewer.diffResult?.diff || '', { wrap: Boolean(viewer.diffWrap) })
    );
  }

  const buildGitFileList = (files, onSelect) =>
    el(
      'div.rc-viewer-file-list',
      ...files.map((f) =>
        btn(
          'rc-viewer-file-row',
          [
            mkPill(f.status || 'M', f.sensitive ? 'danger' : statusBadgeTone(f.status)),
            el('span.rc-mono.rc-viewer-file-path', f.path),
            f.sensitive ? mkPill('敏感已隐藏', 'danger') : el('span.rc-viewer-file-stat', `+${f.added || 0} -${f.deleted || 0}`),
          ],
          () => !f.sensitive && onSelect?.(f.path),
          { disabled: Boolean(f.sensitive) }
        )
      )
    );

  if (viewer.selectedCommit) {
    body.appendChild(
      el(
        'div.rc-viewer-subhead',
        btn('rc-btn is-sm', '‹ 返回仓库', () => onBackToGitList?.(true)),
        el('span.rc-mono', `${viewer.selectedCommit.shortHash} ${viewer.selectedCommit.subject || ''}`)
      )
    );
    if (viewer.commitFilesLoading) return appendNodes(body, el('div.rc-empty', '正在加载提交文件列表…'));
    if (viewer.commitFilesError) return appendNodes(body, el('div.rc-error-banner', viewer.commitFilesError));
    return appendNodes(
      body,
      buildGitFileList(Array.isArray(viewer.commitFiles) ? viewer.commitFiles : [], (fp) => onSelectCommitFile?.(viewer.selectedCommit.hash, fp))
    );
  }

  const dirty = Array.isArray(status.dirtyFiles) ? status.dirtyFiles : [];
  appendNodes(
    body,
    el('div.rc-sec-label', `工作区变更 (${dirty.length})`),
    dirty.length === 0 ? el('div.rc-convo-meta', '当前工作区没有未提交的变更。') : buildGitFileList(dirty, onSelectDirtyFile)
  );

  const commits = Array.isArray(status.commits) ? status.commits : [];
  if (commits.length > 0) {
    appendNodes(
      body,
      el('div.rc-sec-label', `最近提交 (${commits.length})`),
      el(
        'div.rc-viewer-file-list',
        ...commits.map((c) =>
          btn(
            'rc-viewer-commit-row',
            [
              el('div.rc-convo-top', mkPill(c.shortHash, 'neutral'), el('span.rc-viewer-commit-subj', c.subject || '(无提交说明)')),
              el('div.rc-convo-meta', `${c.author || ''}${c.date ? ` · ${formatRelativeTime(c.date)}` : ''}`),
            ],
            () => onSelectCommit?.(c)
          )
        )
      )
    );
  }

  return body;
}

function fmtReceiptTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

const RECEIPT_VERIFY_BADGES = {
  passed: ['✓ 测试已通过', 'ok'],
  failed: ['✕ 测试失败', 'danger'],
  unverified_after_edit: ['⚠ 改后未复测', 'warn'],
};
const RECEIPT_REVIEW_BADGES = {
  approved: ['审查通过', 'ok'],
  audited: ['已审查', 'ok'],
  pending: ['待审查', 'warn'],
  revised: ['需修订', 'warn'],
  hold: ['已拦截', 'danger'],
};

function receiptVerificationBadge(stateStr) {
  const [label, tone] = Object.hasOwn(RECEIPT_VERIFY_BADGES, stateStr) ? RECEIPT_VERIFY_BADGES[stateStr] : ['○ 未运行测试', 'neutral'];
  return { label, tone };
}

function receiptReviewBadge(status) {
  const [label, tone] = Object.hasOwn(RECEIPT_REVIEW_BADGES, status) ? RECEIPT_REVIEW_BADGES[status] : ['无印章', 'neutral'];
  return { label, tone };
}

function buildFallbackReceiptMarkdown(r) {
  if (!r || typeof r !== 'object') return '';
  const lines = [
    '## Evidence Receipt',
    '',
    `- **Verification**: \`${r.verificationState || 'no_tests'}\``,
    `- **Branch / HEAD**: \`${r.branch || 'none'}\`${r.baseBranch ? ` -> \`${r.baseBranch}\`` : ''}${r.headShortSha ? ` @ \`${r.headShortSha}\`` : ''}`,
    `- **Diff**: \`+${r.diffStat?.added || 0} / -${r.diffStat?.deleted || 0}\` (${r.diffStat?.filesChanged || 0} files, ${r.dirtyCount || 0} dirty)`,
    `- **Review / Compaction**: \`${r.reviewVerdict?.status || 'none'}\` · G${Number(r.compactionGen || 0)}`,
  ];
  return `${lines.join('\n')}\n`;
}

function renderReceiptTab(viewer, { onRefreshReceipt }) {
  const body = el('div.rc-viewer-body');
  if (viewer.receiptLoading) return appendNodes(body, el('div.rc-empty', '正在采集确定性交付回执…'));
  if (viewer.receiptError) {
    return appendNodes(body, el('div.rc-error-banner', viewer.receiptError), btn('rc-btn is-sm', '重试读取', () => onRefreshReceipt?.()));
  }
  const r = viewer.receipt;
  if (!r) {
    return appendNodes(
      body,
      el('div.rc-empty', el('div', '请先选择一个会话以查看交付回执。'), btn('rc-btn is-sm', '刷新回执', () => onRefreshReceipt?.()))
    );
  }

  const vBadge = receiptVerificationBadge(r.verificationState);
  const rvBadge = receiptReviewBadge(r.reviewVerdict?.status);
  const mdText = typeof r.markdown === 'string' && r.markdown.trim() ? r.markdown : buildFallbackReceiptMarkdown(r);

  const copyBtn = btn(
    'rc-btn is-sm is-primary',
    '复制 PR 回执',
    () => copyTextWithFeedback(copyBtn, mdText, { idleText: '复制 PR 回执', doneText: '已复制 Markdown' }),
    { 'data-rc-receipt-copy': '1' }
  );

  const heroPills = [
    mkPill(vBadge.label, vBadge.tone, { 'data-rc-receipt-state': r.verificationState }),
    mkPill(`G${Number(r.compactionGen || 0)}`, 'neutral'),
    r.branch ? mkPill(`⎇ ${r.branch}${r.baseBranch ? ` → ${r.baseBranch}` : ''}`, 'info') : null,
    r.headShortSha ? mkPill(r.headShortSha, 'neutral') : null,
  ];

  const heroSub =
    r.verificationState === 'unverified_after_edit' && r.commandStats?.lastEditPath
      ? `最近编辑：${r.commandStats.lastEditPath}`
      : r.commandStats?.lastTestCommand
        ? `最近测试：${r.commandStats.lastTestCommand}`
        : '所有字段均取自本地命令退出码、Git 与只读 SQLite（零 CoT 传输）';

  const costText = r.cost?.available ? `${fmtReceiptTokens(r.cost.self?.totalTokens)} (${r.cost.self?.sessionCacheRate || 0}% cache)` : '—';
  const mkKpi = (lbl, valNode) => el('div.rc-receipt-kpi', el('span.rc-receipt-kpi-lbl', lbl), valNode);
  const cmds = Array.isArray(r.commands) ? r.commands : [];
  const diffFiles = Array.isArray(r.diffStat?.files) ? r.diffStat.files : [];

  return appendNodes(
    body,
    el(
      'div.rc-viewer-meta-row',
      el('div.rc-viewer-repo-head', el('strong', r.repoName || '当前会话回执'), r.worktreePath ? el('span.rc-mono.rc-ov-muted', r.worktreePath) : null),
      el('div.rc-dock-group', copyBtn, btn('rc-btn is-sm', '刷新', () => onRefreshReceipt?.()))
    ),
    el('div.rc-receipt-hero', { 'data-tone': vBadge.tone }, el('div.rc-receipt-pills', ...heroPills), el('div.rc-receipt-sub', heroSub)),
    Array.isArray(r.warnings) && r.warnings.length > 0 ? el('div.rc-viewer-warn', `提示：${r.warnings.join(' · ')}`) : null,
    el(
      'div.rc-receipt-kpis',
      mkKpi('代码差异', el('strong.rc-receipt-kpi-val', `+${r.diffStat?.added || 0} / -${r.diffStat?.deleted || 0} (${r.diffStat?.filesChanged || 0})`)),
      mkKpi('工作区', el('strong.rc-receipt-kpi-val', r.dirtyCount > 0 ? `${r.dirtyCount} 未提交 · ↑${r.ahead || 0}` : `干净 · ↑${r.ahead || 0} / ↓${r.behind || 0}`)),
      mkKpi('审查印章', mkPill(rvBadge.label, rvBadge.tone)),
      mkKpi('Token 开销', el('strong.rc-receipt-kpi-val', costText))
    ),
    el('div.rc-sec-label', `实跑命令 (${r.commandStats?.testRuns || 0} 测试 / ${r.commandStats?.total || 0} 总计)`),
    cmds.length === 0
      ? el('div.rc-convo-meta', '未检测到本地命令执行记录。')
      : el(
          'div.rc-viewer-file-list',
          ...cmds
            .slice(-10)
            .reverse()
            .map((c) => {
              const tone = c.status === 'passed' ? 'ok' : c.status === 'failed' ? 'danger' : c.status === 'unverified' ? 'warn' : 'neutral';
              return el(
                'div.rc-receipt-cmd-row',
                mkPill(c.exitCode === null || c.exitCode === undefined ? c.status : `rc=${c.exitCode}`, tone),
                c.isTestCommand ? mkPill('TEST', 'info') : null,
                el('span.rc-receipt-cmd-code', c.command || '')
              );
            })
        ),
    diffFiles.length > 0 ? el('div.rc-sec-label', `变更文件 (${r.diffStat.filesChanged})`) : null,
    diffFiles.length > 0
      ? el(
          'div.rc-viewer-file-list',
          ...diffFiles
            .slice(0, 15)
            .map((f) => el('div.rc-viewer-file-row', el('span.rc-mono.rc-viewer-file-path', f.path), el('span.rc-viewer-file-stat', `+${f.added || 0} -${f.deleted || 0}`)))
        )
      : null,
    el('div.rc-receipt-ro-note', '只读回执视图（Remote 严格遵循只读权限边界，Worktree 合入操作仅限桌面端执行）。')
  );
}

export function renderViewerDrawer(container, opts = {}) {
  const { viewer, onSwitchTab = null, onClose = null } = opts;
  if (!container) return;
  clearNode(container);
  if (!viewer || !viewer.open) {
    container.classList.add('rc-hidden');
    return;
  }
  container.classList.remove('rc-hidden');

  const tab = viewer.tab === 'git' ? 'git' : viewer.tab === 'receipt' ? 'receipt' : 'artifacts';
  const tabs = [
    ['artifacts', '文档 (Artifacts)'],
    ['git', 'Git 变更'],
    ['receipt', '交付回执', { 'data-rc-viewer-tab': 'receipt' }],
  ];
  const sheet = el(
    'div.rc-viewer-sheet',
    {
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '文档、代码变更与交付回执阅读器',
      onClick: (ev) => ev?.stopPropagation?.(),
    },
    el(
      'div.rc-viewer-head',
      el(
        'div.rc-viewer-tabs',
        ...tabs.map(([id, label, extra]) =>
          btn('rc-chip', label, () => onSwitchTab?.(id), { ...(extra || {}), 'aria-pressed': tab === id ? 'true' : 'false' })
        )
      ),
      btn('rc-icon-btn', '✕', () => onClose?.(), { 'aria-label': '关闭阅读器' })
    ),
    tab === 'git' ? renderGitTab(viewer, opts) : tab === 'receipt' ? renderReceiptTab(viewer, opts) : renderArtifactsTab(viewer, opts)
  );

  appendNodes(container, el('div.rc-viewer-backdrop', { onClick: () => onClose?.() }, sheet));
}

export function createInitialViewerState() {
  return {
    open: false,
    tab: 'artifacts',
    cascadeId: '',
    projectId: '',
    artifacts: [],
    artifactsLoading: false,
    artifactsError: '',
    activeArtifactName: '',
    activeArtifactDoc: null,
    artifactReadLoading: false,
    artifactReadError: '',
    gitStatus: null,
    gitLoading: false,
    gitError: '',
    selectedCommit: null,
    commitFiles: [],
    commitFilesLoading: false,
    commitFilesError: '',
    diffTarget: null,
    diffResult: null,
    diffLoading: false,
    diffError: '',
    diffWrap: false,
    receipt: null,
    receiptLoading: false,
    receiptError: '',
  };
}

export function resolveGitScopeFromState(state, opts = {}) {
  const hasExplicitCid = Boolean(opts && Object.prototype.hasOwnProperty.call(opts, 'cascadeId'));
  const explicitPid = String(opts?.projectId || '');
  const viewerCid = String(state?.viewer?.cascadeId || '');
  const fallbackCid =
    state?.viewer?.open && state?.viewer?.projectId ? viewerCid : viewerCid || state?.selectedId || '';
  const cid = hasExplicitCid ? String(opts.cascadeId || '') : explicitPid ? '' : fallbackCid;
  const wtMeta = cid ? state?.studioOverview?.worktreeByCid?.[cid] : null;
  const projects = Array.isArray(state?.studioOverview?.projects) ? state.studioOverview.projects : [];
  let matchedUnique = '';
  if (!wtMeta?.projectId && wtMeta?.repoName) {
    const byName = projects.filter((p) => p && p.name === wtMeta.repoName);
    if (byName.length === 1) {
      matchedUnique = byName[0].id || '';
    }
  }
  const pid =
    explicitPid || state?.viewer?.projectId || wtMeta?.projectId || matchedUnique || state?.selectedProjectId || '';
  // When bound worktree was cleaned (branch cleared by studio-bridge) and repo projectId is known,
  // query by projectId directly so stale deleted worktree paths never block repo Git inspection.
  const effectiveCid = wtMeta && !wtMeta.branch && pid ? '' : cid;
  return { projectId: pid, cascadeId: effectiveCid, hasWorktreeMeta: Boolean(wtMeta) };
}

export function createViewerController({
  state,
  getHostEl,
  getWsClient,
  canSteer,
  onEnterModal,
  onLeaveModal,
  onInsertQuickReply,
  onDownloadFile = null,
}) {
  let reqSeq = 0;

  const curCid = () => state.viewer.cascadeId || state.selectedId || '';
  const gitScopeArgs = () => ({
    cascadeId: state.viewer.cascadeId || (state.viewer.projectId ? '' : state.selectedId || ''),
    projectId: state.viewer.projectId || state.selectedProjectId || '',
  });
  const resetArtifacts = () => Object.assign(state.viewer, { artifacts: [], activeArtifactName: '', activeArtifactDoc: null, artifactReadError: '' });

  function render() {
    const host = getHostEl?.();
    if (!host) return;
    renderViewerDrawer(host, {
      viewer: state.viewer,
      projects: Array.isArray(state.studioOverview?.projects) ? state.studioOverview.projects : [],
      canWrite: Boolean(canSteer?.()),
      online: Boolean(state.hostAttached && state.wsStatus === 'connected'),
      onSwitchTab: (nextTab) => {
        state.viewer.tab = nextTab;
        if (nextTab === 'artifacts') loadArtifacts(curCid());
        else if (nextTab === 'receipt') loadReceipt(curCid());
        else loadGitStatus(gitScopeArgs());
        render();
      },
      onRefreshReceipt: () => loadReceipt(curCid()),
      onClose: close,
      onSelectArtifact: (fileName) => loadArtifactDoc(curCid(), fileName),
      onRefreshArtifacts: () => loadArtifacts(curCid()),
      onDownloadArtifact: onDownloadFile ? (cid, fileName) => onDownloadFile(cid || curCid(), fileName) : null,
      onQuickReply: (text) => {
        close();
        onInsertQuickReply?.(text);
      },
      onRefreshGit: () => loadGitStatus(gitScopeArgs()),
      onSelectProjectGit: (projectId) => loadGitStatus({ projectId, cascadeId: '' }),
      onSelectDirtyFile: (filePath) => loadGitDiff({ filePath }),
      onSelectCommit: loadCommitFiles,
      onSelectCommitFile: (commitHash, filePath) => loadGitDiff({ commitHash, filePath }),
      onBackToGitList: (clearCommit = false) => {
        if (state.viewer.diffTarget) {
          reqSeq += 1;
          Object.assign(state.viewer, { diffTarget: null, diffResult: null, diffError: '', diffLoading: false });
        } else if (clearCommit) {
          reqSeq += 1;
          Object.assign(state.viewer, { selectedCommit: null, commitFiles: [], commitFilesError: '', commitFilesLoading: false });
        }
        render();
      },
      onToggleDiffWrap: () => {
        state.viewer.diffWrap = !state.viewer.diffWrap;
        render();
      },
    });
  }

  const clearAllLoadingFlags = () =>
    Object.assign(state.viewer, {
      artifactsLoading: false,
      artifactReadLoading: false,
      gitLoading: false,
      commitFilesLoading: false,
      diffLoading: false,
      receiptLoading: false,
    });

  function close() {
    if (!state.viewer.open) return;
    reqSeq += 1;
    state.viewer.open = false;
    clearAllLoadingFlags();
    render();
    onLeaveModal?.();
  }

  async function runViewerLoad(loadKey, errKey, fetcher, onSuccess, onError = null) {
    const seq = ++reqSeq;
    clearAllLoadingFlags();
    state.viewer[loadKey] = true;
    state.viewer[errKey] = '';
    render();
    try {
      const res = await fetcher();
      if (seq !== reqSeq || !state.viewer.open) return;
      onSuccess(res);
    } catch (err) {
      if (seq !== reqSeq || !state.viewer.open) return;
      onError?.();
      state.viewer[errKey] = formatWriteError(err);
    } finally {
      if (seq === reqSeq) {
        state.viewer[loadKey] = false;
        render();
      }
    }
  }

  async function loadArtifactDoc(cascadeId, fileName) {
    const wsClient = getWsClient?.();
    if (!wsClient || !cascadeId || !fileName) return;
    Object.assign(state.viewer, { activeArtifactName: fileName, activeArtifactDoc: null });
    await runViewerLoad('artifactReadLoading', 'artifactReadError', () => wsClient.readArtifact(cascadeId, fileName), (doc) => {
      state.viewer.activeArtifactDoc = doc;
    });
  }

  async function loadArtifacts(cascadeId, targetFileName = '') {
    const wsClient = getWsClient?.();
    const prevCid = state.viewer.cascadeId;
    const switchedCid = Boolean(cascadeId && prevCid && cascadeId !== prevCid);
    if (!wsClient || !cascadeId) {
      reqSeq += 1;
      clearAllLoadingFlags();
      resetArtifacts();
      state.viewer.artifactsError = cascadeId ? '网关未连接' : '请先选择一个会话';
      render();
      return;
    }
    const seq = ++reqSeq;
    clearAllLoadingFlags();
    state.viewer.cascadeId = cascadeId;
    if (switchedCid) resetArtifacts();
    state.viewer.artifactsLoading = true;
    state.viewer.artifactsError = '';
    render();
    let pick = '';
    try {
      const res = await wsClient.fetchArtifacts(cascadeId);
      if (seq !== reqSeq || !state.viewer.open) return;
      const list = Array.isArray(res?.artifacts) ? res.artifacts : [];
      state.viewer.artifacts = list;
      pick = (targetFileName && list.find((a) => a.name === targetFileName)?.name) || targetFileName || list[0]?.name || '';
      if (!pick) Object.assign(state.viewer, { activeArtifactName: '', activeArtifactDoc: null, artifactReadError: '' });
    } catch (err) {
      if (seq !== reqSeq || !state.viewer.open) return;
      resetArtifacts();
      state.viewer.artifactsError = formatWriteError(err);
    } finally {
      if (seq === reqSeq) {
        state.viewer.artifactsLoading = false;
        render();
      }
    }
    if (pick && seq === reqSeq && state.viewer.open) await loadArtifactDoc(cascadeId, pick);
  }

  const resolveGitScope = (opts = {}) => resolveGitScopeFromState(state, opts);

  async function loadGitStatus({ projectId = '', cascadeId = '' } = {}) {
    const wsClient = getWsClient?.();
    const scope = resolveGitScope({ projectId, cascadeId });
    Object.assign(state.viewer, {
      projectId: scope.projectId,
      cascadeId: scope.cascadeId,
      selectedCommit: null,
      commitFiles: [],
      commitFilesError: '',
      diffTarget: null,
      diffResult: null,
      diffError: '',
    });
    const hasOverviewProjects = Array.isArray(state.studioOverview?.projects) && state.studioOverview.projects.length > 0;
    if (!wsClient || (!scope.projectId && !scope.cascadeId) || (!scope.projectId && !scope.hasWorktreeMeta && hasOverviewProjects)) {
      reqSeq += 1;
      clearAllLoadingFlags();
      state.viewer.gitStatus = null;
      state.viewer.gitError = '';
      render();
      return;
    }
    await runViewerLoad(
      'gitLoading',
      'gitError',
      () => wsClient.fetchProjectGitStatus(scope),
      (res) => {
        state.viewer.gitStatus = res;
        if (res?.projectId) state.viewer.projectId = res.projectId;
      },
      () => {
        state.viewer.gitStatus = null;
      }
    );
  }

  async function loadCommitFiles(commit) {
    const wsClient = getWsClient?.();
    if (!wsClient || !commit?.hash) return;
    const scope = resolveGitScope();
    state.viewer.selectedCommit = commit;
    state.viewer.commitFiles = [];
    await runViewerLoad(
      'commitFilesLoading',
      'commitFilesError',
      () => wsClient.fetchProjectGitDiff({ ...scope, commitHash: commit.hash }),
      (res) => {
        state.viewer.commitFiles = Array.isArray(res?.files) ? res.files : [];
      }
    );
  }

  async function loadGitDiff({ filePath = '', commitHash = '' } = {}) {
    const wsClient = getWsClient?.();
    if (!wsClient || !filePath) return;
    const scope = resolveGitScope();
    state.viewer.diffTarget = { filePath, commitHash };
    state.viewer.diffResult = null;
    await runViewerLoad(
      'diffLoading',
      'diffError',
      () => wsClient.fetchProjectGitDiff({ ...scope, filePath, commitHash }),
      (res) => {
        state.viewer.diffResult = res;
      }
    );
  }

  async function loadReceipt(cascadeId = '') {
    const wsClient = getWsClient?.();
    const prevCid = state.viewer.cascadeId;
    const cid = cascadeId || state.viewer.cascadeId || state.selectedId || '';
    if (!wsClient || !cid) {
      reqSeq += 1;
      clearAllLoadingFlags();
      state.viewer.receipt = null;
      state.viewer.receiptError = cid ? '网关未连接' : '请先选择一个会话';
      render();
      return;
    }
    if (prevCid && cid !== prevCid) {
      state.viewer.receipt = null;
    }
    state.viewer.cascadeId = cid;
    await runViewerLoad(
      'receiptLoading',
      'receiptError',
      () => {
        const scope = resolveGitScope({ cascadeId: cid });
        return wsClient.fetchReceipt(cid, { projectId: scope.projectId || '', lang: 'zh' });
      },
      (res) => {
        state.viewer.receipt = res;
      },
      () => {
        state.viewer.receipt = null;
      }
    );
  }

  function openViewerTab(tab, patch) {
    const wasOpen = state.viewer.open;
    Object.assign(state.viewer, { open: true, tab }, patch);
    if (!wasOpen) onEnterModal?.();
  }

  function openArtifacts(cascadeId = '', fileName = '') {
    const cid = cascadeId || state.selectedId || '';
    const switchedCid = cid !== state.viewer.cascadeId;
    openViewerTab('artifacts', {
      cascadeId: cid,
      ...(switchedCid
        ? {
            projectId: '',
            artifacts: [],
            activeArtifactName: '',
            activeArtifactDoc: null,
            artifactReadError: '',
          }
        : {}),
    });
    loadArtifacts(cid, fileName);
  }

  function openGit({ projectId = '', cascadeId = '' } = {}) {
    const pid = projectId || '';
    const cid = cascadeId || (projectId ? '' : state.selectedId || '');
    openViewerTab('git', { projectId: pid, cascadeId: cid });
    loadGitStatus({ projectId: pid, cascadeId: cid });
  }

  function openReceipt(cascadeId = '') {
    const cid = cascadeId || state.selectedId || '';
    const switchedCid = cid !== state.viewer.cascadeId;
    openViewerTab('receipt', {
      cascadeId: cid,
      ...(switchedCid ? { projectId: '', receipt: null, receiptError: '' } : {}),
    });
    loadReceipt(cid);
  }

  return { render, close, openArtifacts, openGit, openReceipt };
}
