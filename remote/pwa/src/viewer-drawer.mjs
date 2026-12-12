/**
 * AGY Studio Remote PWA — Sandboxed Read-Only Artifact & Git Diff Viewer Drawer
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { appendNodes, btn, btnSm, clearNode, copyTextWithFeedback, createSvgIcon, div, el, formatRelativeTime, pill, setHidden, span } from './ui-helpers.mjs';
import { classifyPreviewKind, downloadRemoteFile, fetchPreviewFileText, formatAttachmentSize as formatBytes, getCachedInlineImageUrl, normalizePreviewTarget, resolveCachedInlineImageUrl } from './file-transfer.mjs';
import { bindImageZoomGestures } from './image-zoom.mjs';
import { formatWriteError } from './mobile-enhancements.mjs';
import { renderSafeMarkdown } from './timeline-view.mjs';

const strong = (text, cls) => el('strong', { ...(cls ? { className: cls } : {}), text });
const diffWrapBtn = (viewer, onToggle) => (onToggle ? btnSm('rc-diff-wrap-btn', '自动换行', () => onToggle(), { 'aria-pressed': viewer.diffWrap ? 'true' : 'false' }) : null);
const copyBtn = (cls, idleText, doneText, getText, extra) => {
  const b = btnSm(cls, idleText, () => copyTextWithFeedback(b, getText(), { idleText, doneText }), extra);
  return b;
};

const FILE_KIND_BADGES = { image: ['IMG', 'info'], markdown: ['MD', 'ok'], text: ['CODE', 'info'], binary: ['FILE', 'neutral'] };

function previewFileBaseName(rawPath) {
  const { cleanPath, isDataImg } = normalizePreviewTarget(rawPath);
  if (isDataImg) return 'image.png';
  const parts = cleanPath.split(/[?#]/)[0].replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || 'file';
}

function compactPreviewPath(rawPath, isDataImg = false) {
  if (isDataImg) return '内联图片';
  const s = String(rawPath || '').trim();
  if (!s || /^https?:\/\//i.test(s)) return s.replace(/^https?:\/\//i, '');
  const parts = s.split(/[\\/]+/).filter(Boolean);
  return parts.length <= 3 ? s : `…/${parts.slice(-3).join('/')}`;
}

function bindSheetSwipeClose(sheet, { grabber, head, body, onClose }) {
  if (!sheet || typeof onClose !== 'function') return;
  let trk = 0, drg = 0, sx = 0, sy = 0, ly = 0, ts = 0, minDy = 8, startedInHead = false;
  const seen = new WeakSet();
  const ptOf = (ev) => { const t = ev?.touches?.[0] || ev?.changedTouches?.[0] || ev, y = Number(t?.clientY ?? t?.pageY); return Number.isFinite(y) ? { x: Number(t?.clientX ?? t?.pageX) || 0, y } : null; };
  const scrolled = (t) => { if (body?.scrollTop > 0) return 1; for (let c = t; c && c !== sheet; c = c.parentNode) if (c.scrollTop > 0) return 1; return 0; };
  const inLockedPreview = (t) => Boolean(t?.closest?.('.rc-viewer-preview-box.is-zoomed, .rc-viewer-preview-box.is-pinching'));
  const abortDrag = () => { trk = 0; if (drg) { drg = 0; sheet.style.transition = sheet.style.transform = ''; } };
  const onStart = (ev) => {
    if (seen.has(ev)) return;
    seen.add(ev);
    if (ev?.touches?.length > 1) { abortDrag(); return; }
    const p = ptOf(ev), t = ev?.target;
    if (!p) return;
    const inH = Boolean(grabber?.contains?.(t) || head?.contains?.(t));
    if (!inH && (scrolled(t) || inLockedPreview(t))) { abortDrag(); return; }
    startedInHead = inH;
    minDy = grabber?.contains?.(t) ? 4 : 8;
    trk = 1; drg = 0; sx = p.x; sy = ly = p.y; ts = Date.now();
  };
  const onMove = (ev) => {
    if (seen.has(ev) || !trk) return;
    seen.add(ev);
    if (ev?.touches?.length > 1 || (!startedInHead && inLockedPreview(ev?.target))) { abortDrag(); return; }
    const p = ptOf(ev); if (!p) return;
    const dy = p.y - sy, dx = Math.abs(p.x - sx);
    if (!drg) {
      if (dy < -6 || (dx > 10 && dx > Math.abs(dy))) { trk = 0; return; }
      if (dy < minDy) return;
      drg = 1;
    }
    ly = p.y;
    if (ev?.cancelable) ev.preventDefault?.();
    sheet.style.transition = 'none';
    sheet.style.transform = `translateY(${Math.round(Math.max(0, dy))}px)`;
  };
  const onEnd = (ev) => {
    if (seen.has(ev) || !trk) return;
    seen.add(ev); trk = 0;
    if (!drg) return;
    drg = 0;
    const p = ptOf(ev), dy = Math.max(0, (p ? p.y : ly) - sy), dt = Math.max(1, Date.now() - ts);
    if (ev?.type !== 'touchcancel' && (dy >= 68 || (dy >= 48 && dt >= 40 && dy / dt >= 0.55))) { sheet.style.transition = sheet.style.transform = ''; onClose(); }
    else { sheet.style.transition = 'transform .18s cubic-bezier(.22,1,.36,1)'; sheet.style.transform = ''; setTimeout(() => { if (!sheet.style.transform) sheet.style.transition = ''; }, 200); }
  };
  for (const node of [grabber, head, body, sheet]) if (node?.addEventListener) {
    node.addEventListener('touchstart', onStart, { passive: true });
    node.addEventListener('touchmove', onMove, { passive: false });
    node.addEventListener('touchend', onEnd, { passive: true });
    node.addEventListener('touchcancel', onEnd, { passive: true });
  }
}

const ARTIFACT_BADGES = { plan: ['计划', 'info'], diff: ['Diff', 'info'], walkthrough: ['总结', 'ok'], task: ['清单', 'warn'] };
const STATUS_TONES = { A: 'ok', '?': 'ok', D: 'danger', R: 'info' };
const VERIF_BADGES = { passed: ['✓ 测试已通过', 'ok'], failed: ['✕ 测试失败', 'danger'], unverified_after_edit: ['⚠ 改后未复测', 'warn'] };
const REVIEW_BADGES = { approved: ['审查通过', 'ok'], audited: ['已审查', 'ok'], pending: ['待审查', 'warn'], revised: ['需修订', 'warn'], hold: ['已拦截', 'danger'] };

export function renderUnifiedDiffDom(diffText, { wrap = false } = {}) {
  const wrapEl = el('div', { className: 'rc-diff-code', 'data-wrap': wrap ? 'true' : 'false' }), text = String(diffText || '');
  if (!text.trim()) return wrapEl.appendChild(div('rc-empty', '无文本差异（可能是空变更或二进制文件）。')), wrapEl;
  let oldLn = 0, newLn = 0;
  for (const line of text.split('\n')) {
    let kind = 'ctx', lnText = '';
    const hunk = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line);
    if (hunk) { kind = 'hunk'; oldLn = Number(hunk[1]); newLn = Number(hunk[2]); lnText = '··'; }
    else if (/^(?:\+\+\+|---|diff --git|index |\\|(?:new|deleted) file mode |(?:old|new) mode |rename (?:from|to) |similarity diff --git|index |Binary files )/.test(line)) kind = 'meta';
    else if (line.startsWith('+')) { kind = 'add'; lnText = newLn > 0 ? String(newLn++) : ''; }
    else if (line.startsWith('-')) { kind = 'del'; lnText = oldLn > 0 ? String(oldLn++) : ''; }
    else { if (oldLn > 0) oldLn++; if (newLn > 0) lnText = String(newLn++); }
    wrapEl.appendChild(div(`rc-diff-line is-${kind}`, span('rc-diff-ln', lnText), span('rc-diff-text', line || ' ')));
  }
  return wrapEl;
}

function renderArtifactsTab(viewer, { isCodex = false, onSelectArtifact, onRefreshArtifacts, mdOpts = null }) {
  const body = div('rc-viewer-body');
  if (viewer.artifactsLoading) return body.appendChild(div('rc-empty', '正在加载会话文档列表…')), body;
  if (viewer.artifactsError) return body.appendChild(div('rc-error-banner', viewer.artifactsError)), body;
  const list = Array.isArray(viewer.artifacts) ? viewer.artifacts : [];
  if (!list.length) {
    return body.appendChild(div('rc-empty', div('', isCodex ? '当前 Codex 会话暂无 Plan 文档或本轮 Diff（可切换「Git 变更」查看工作区改动）。' : '当前会话暂无 Markdown 文档（如 implementation_plan.md / walkthrough.md）。'), btnSm('', '重新扫描', () => onRefreshArtifacts?.()))), body;
  }

  if (list.length > 1) {
    body.appendChild(div('rc-viewer-chips', ...list.map((item) => {
      const [label] = ARTIFACT_BADGES[item.kind] || ['文档'];
      return btn('rc-chip rc-viewer-doc-chip', null, () => onSelectArtifact?.(item.name), { 'aria-pressed': viewer.activeArtifactName === item.name ? 'true' : 'false' }, span('rc-viewer-doc-kind', label, { 'data-kind': item.kind || 'doc' }), span('rc-viewer-doc-name', item.name));
    })));
  }

  if (viewer.artifactReadLoading) return body.appendChild(div('rc-empty', '正在读取文档内容…')), body;
  if (viewer.artifactReadError) return body.appendChild(div('rc-error-banner', viewer.artifactReadError)), body;
  const doc = viewer.activeArtifactDoc;
  if (!doc) return body.appendChild(div('rc-empty', '请选择上方文档查看内容。')), body;

  const isDiffDoc = doc.kind === 'diff' || String(doc.name || '').endsWith('.diff');
  const [badgeLabel] = ARTIFACT_BADGES[doc.kind] || ['文档'];
  const statText = `${formatBytes(doc.sizeBytes)}${doc.updatedAt ? ` · ${formatRelativeTime(doc.updatedAt)}` : ''}`;
  body.appendChild(div(
    'rc-viewer-doc-bar',
    div('rc-viewer-doc-bar-l', span('rc-viewer-doc-ico', null, { 'aria-hidden': 'true' }, createSvgIcon(isDiffDoc ? 'git' : 'doc', { size: 12 })), span('rc-viewer-doc-title', doc.name), span('rc-viewer-doc-tag', badgeLabel, { 'data-kind': doc.kind || 'doc' })),
    span('rc-viewer-doc-stat', statText)
  ));
  if (doc.truncated) body.appendChild(div('rc-viewer-warn', '文档超过 128 KB 上限，已截断显示前段内容。'));
  body.appendChild(isDiffDoc ? renderUnifiedDiffDom(doc.content || '', { wrap: Boolean(viewer.diffWrap) }) : div('rc-viewer-md', renderSafeMarkdown(doc.content || '', mdOpts)));
  return body;
}

function renderArtifactsFooter(viewer, { isCodex, canWrite, online, onDownloadArtifact, onQuickReply, onToggleDiffWrap, onClose } = {}) {
  const doc = !viewer.artifactsLoading && !viewer.artifactReadLoading && !viewer.artifactsError && !viewer.artifactReadError ? viewer.activeArtifactDoc : null;
  if (!doc) {
    return div('rc-viewer-foot is-compact-foot', btn('rc-btn is-primary rc-viewer-close-foot', '关闭', () => onClose?.(), { 'aria-label': '关闭阅读器' }));
  }
  const isDiffDoc = doc.kind === 'diff' || String(doc.name || '').endsWith('.diff');
  const canApprove = Boolean(canWrite && online && doc.kind === 'plan' && typeof onQuickReply === 'function');
  const acts = [
    copyBtn('', '复制全文', '已复制', () => doc.content || ''),
    isDiffDoc ? diffWrapBtn(viewer, onToggleDiffWrap) : null,
    onDownloadArtifact && doc.name && doc.downloadable !== false ? btnSm('', '下载', () => onDownloadArtifact(viewer.cascadeId, doc.name)) : null,
  ].filter(Boolean);
  return div(
    'rc-viewer-foot is-doc-foot',
    div('rc-vf-acts', ...acts),
    div(
      'rc-viewer-foot-r',
      canApprove ? btn('rc-btn is-primary rc-viewer-approve-btn', isCodex ? '批准执行' : '批准按计划执行', () => onQuickReply?.('批准该计划，请开始按方案实施。'), { title: '填入「批准按计划执行」', 'aria-label': '填入批准按计划执行' }) : null,
      btn(canApprove ? 'rc-btn rc-viewer-close-foot' : 'rc-btn is-primary rc-viewer-close-foot', '关闭', () => onClose?.(), { 'aria-label': '关闭阅读器' })
    )
  );
}

function renderGitTab(viewer, { projects = [], onRefreshGit, onSelectProjectGit, onSelectDirtyFile, onSelectCommit, onSelectCommitFile, onBackToGitList, onToggleDiffWrap }) {
  const body = div('rc-viewer-body');
  if (viewer.gitLoading) return body.appendChild(div('rc-empty', '正在读取仓库 Git 状态…')), body;
  const buildProjectPicker = () => Array.isArray(projects) && projects.length > 0 && onSelectProjectGit
    ? div('rc-viewer-file-list', ...projects.map((p) => btn('rc-viewer-file-row', null, () => onSelectProjectGit(p.id), null, pill('Git', 'info'), span('rc-viewer-file-path', p.name || p.shortPath || p.id), p.shortPath ? span('rc-viewer-file-stat', p.shortPath) : null)))
    : null;

  if (viewer.gitError) {
    body.appendChild(div('rc-error-banner', viewer.gitError));
    const fallbackPicker = buildProjectPicker();
    if (fallbackPicker) body.append(div('rc-convo-meta', '可选择其他已授权仓库查看 Git 变更：'), fallbackPicker);
    return body;
  }

  const status = viewer.gitStatus;
  if (!status) {
    const pickerList = buildProjectPicker();
    body.appendChild(div('rc-empty', div('', pickerList ? '当前会话未绑定特定 Git 分支，可直接选择下方项目查看变更：' : '当前会话未绑定本地 Git 仓库，可在概览页选择任意项目查看 Git 变更。'), pickerList ? null : btnSm('', '重试读取', () => onRefreshGit?.())));
    if (pickerList) body.appendChild(pickerList);
    return body;
  }

  const activeProjId = viewer.projectId || status.projectId || '';
  const switcherSelect = Array.isArray(projects) && projects.length > 1 && onSelectProjectGit
    ? el('select', { className: 'rc-select rc-viewer-proj-select', 'aria-label': '切换仓库', title: '切换查看其他项目仓库', value: activeProjId, onChange: (ev) => { const n = String(ev.target?.value || ''); if (n) onSelectProjectGit(n); } }, ...projects.map((p) => el('option', { value: p.id, text: p.name || p.shortPath || p.id, ...(p.id === activeProjId ? { selected: 'selected' } : {}) })))
    : null;

  body.appendChild(div('rc-viewer-meta-row', div('rc-viewer-repo-head', switcherSelect ? null : strong(status.repoName || 'Git 仓库'), status.shortPath ? span('rc-mono rc-ov-muted', status.shortPath) : null), div('rc-dock-group', switcherSelect, btnSm('', '刷新', () => onRefreshGit?.()))));
  body.appendChild(div('rc-studio-pills',
    pill(`⎇ ${status.branch || 'HEAD'}`, 'info'),
    pill(status.dirtyCount > 0 ? `${status.dirtyCount} 个修改` : '工作区干净', status.dirtyCount > 0 ? 'warn' : 'ok'),
    status.added > 0 || status.deleted > 0 ? pill(`+${status.added} / -${status.deleted}`) : null,
    status.ahead > 0 ? pill(`↑${status.ahead}`, 'info') : null,
    status.behind > 0 ? pill(`↓${status.behind}`, 'warn') : null
  ));

  if (viewer.diffTarget) {
    const dt = viewer.diffTarget;
    body.appendChild(div('rc-viewer-subhead', btnSm('', '‹ 返回列表', () => onBackToGitList?.()), span('rc-mono rc-viewer-filepath', dt.commitHash ? `${dt.commitHash.slice(0, 7)} · ${dt.filePath}` : dt.filePath), diffWrapBtn(viewer, onToggleDiffWrap)));
    if (viewer.diffLoading) return body.appendChild(div('rc-empty', '正在加载单文件 Diff…')), body;
    if (viewer.diffError) return body.appendChild(div('rc-error-banner', viewer.diffError)), body;
    if (viewer.diffResult?.truncated) body.appendChild(div('rc-viewer-warn', 'Diff 超过 64 KB 上限，已截断显示。'));
    return body.appendChild(renderUnifiedDiffDom(viewer.diffResult?.diff || '', { wrap: Boolean(viewer.diffWrap) })), body;
  }

  const buildFileRows = (files, onPick) => div('rc-viewer-file-list', ...files.map((f) => btn('rc-viewer-file-row', null, () => { if (!f.sensitive) onPick?.(f.path); }, { disabled: Boolean(f.sensitive) }, pill(f.status || 'M', f.sensitive ? 'danger' : (STATUS_TONES[f.status] || 'warn')), span('rc-mono rc-viewer-file-path', f.path), f.sensitive ? pill('敏感已隐藏', 'danger') : span('rc-viewer-file-stat', `+${f.added || 0} -${f.deleted || 0}`))));

  if (viewer.selectedCommit) {
    body.appendChild(div('rc-viewer-subhead', btnSm('', '‹ 返回仓库', () => onBackToGitList?.(true)), span('rc-mono', `${viewer.selectedCommit.shortHash} ${viewer.selectedCommit.subject || ''}`)));
    if (viewer.commitFilesLoading) return body.appendChild(div('rc-empty', '正在加载提交文件列表…')), body;
    if (viewer.commitFilesError) return body.appendChild(div('rc-error-banner', viewer.commitFilesError)), body;
    return body.appendChild(buildFileRows(Array.isArray(viewer.commitFiles) ? viewer.commitFiles : [], (p) => onSelectCommitFile?.(viewer.selectedCommit.hash, p))), body;
  }

  const dirty = Array.isArray(status.dirtyFiles) ? status.dirtyFiles : [];
  body.appendChild(div('rc-sec-label', `工作区变更 (${dirty.length})`));
  body.appendChild(dirty.length ? buildFileRows(dirty, onSelectDirtyFile) : div('rc-convo-meta', '当前工作区没有未提交的变更。'));

  const commits = Array.isArray(status.commits) ? status.commits : [];
  if (commits.length) {
    body.appendChild(div('rc-sec-label', `最近提交 (${commits.length})`));
    body.appendChild(div('rc-viewer-file-list', ...commits.map((c) => btn('rc-viewer-commit-row', null, () => onSelectCommit?.(c), null, div('rc-convo-top', pill(c.shortHash, 'neutral'), span('rc-viewer-commit-subj', c.subject || '(无提交说明)')), div('rc-convo-meta', `${c.author || ''}${c.date ? ` · ${formatRelativeTime(c.date)}` : ''}`)))));
  }
  return body;
}

function fmtReceiptTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  return v >= 1_000_000 ? `${(v / 1_000_000).toFixed(2)}M` : v >= 1_000 ? `${(v / 1_000).toFixed(1)}k` : String(Math.round(v));
}

function buildFallbackReceiptMarkdown(r) {
  if (!r || typeof r !== 'object') return '';
  return [
    '## Evidence Receipt', '',
    `- **Verification**: \`${r.verificationState || 'no_tests'}\``,
    `- **Branch / HEAD**: \`${r.branch || 'none'}\`${r.baseBranch ? ` -> \`${r.baseBranch}\`` : ''}${r.headShortSha ? ` @ \`${r.headShortSha}\`` : ''}`,
    `- **Diff**: \`+${r.diffStat?.added || 0} / -${r.diffStat?.deleted || 0}\` (${r.diffStat?.filesChanged || 0} files, ${r.dirtyCount || 0} dirty)`,
    `- **Review / Compaction**: \`${r.reviewVerdict?.status || 'none'}\` · G${Number(r.compactionGen || 0)}`,
  ].join('\n') + '\n';
}

function renderReceiptTab(viewer, { onRefreshReceipt }) {
  const body = div('rc-viewer-body'), r = viewer.receipt;
  if (viewer.receiptLoading) return body.appendChild(div('rc-empty', '正在采集确定性交付回执…')), body;
  if (viewer.receiptError) return body.append(div('rc-error-banner', viewer.receiptError), btnSm('', '重试读取', () => onRefreshReceipt?.())), body;
  if (!r) return body.appendChild(div('rc-empty', div('', '请先选择一个会话以查看交付回执。'), btnSm('', '刷新回执', () => onRefreshReceipt?.()))), body;

  const [vLabel, vTone] = VERIF_BADGES[r.verificationState] || ['○ 未运行测试', 'neutral'];
  const [rvLabel, rvTone] = REVIEW_BADGES[r.reviewVerdict?.status] || ['无印章', 'neutral'];
  const mdText = typeof r.markdown === 'string' && r.markdown.trim() ? r.markdown : buildFallbackReceiptMarkdown(r);
  body.appendChild(div('rc-viewer-meta-row', div('rc-viewer-repo-head', strong(r.repoName || '当前会话回执'), r.worktreePath ? span('rc-mono rc-ov-muted', r.worktreePath) : null), div('rc-dock-group', copyBtn('is-primary', '复制 PR 回执', '已复制 Markdown', () => mdText, { 'data-rc-receipt-copy': '1' }), btnSm('', '刷新', () => onRefreshReceipt?.()))));

  const heroSub = r.verificationState === 'unverified_after_edit' && r.commandStats?.lastEditPath ? `最近编辑：${r.commandStats.lastEditPath}` : r.commandStats?.lastTestCommand ? `最近测试：${r.commandStats.lastTestCommand}` : '所有字段均取自本地命令退出码、Git 与只读 SQLite（零 CoT 传输）';
  body.appendChild(el('div', { className: 'rc-receipt-hero', 'data-tone': vTone }, div('rc-receipt-pills', el('span', { className: 'rc-pill', 'data-tone': vTone, 'data-rc-receipt-state': r.verificationState, text: vLabel }), pill(`G${Number(r.compactionGen || 0)}`, 'neutral'), r.branch ? pill(`⎇ ${r.branch}${r.baseBranch ? ` → ${r.baseBranch}` : ''}`, 'info') : null, r.headShortSha ? pill(r.headShortSha, 'neutral') : null), div('rc-receipt-sub', heroSub)));
  if (Array.isArray(r.warnings) && r.warnings.length) body.appendChild(div('rc-viewer-warn', `提示：${r.warnings.join(' · ')}`));

  const costText = r.cost?.available ? `${fmtReceiptTokens(r.cost.self?.totalTokens)} (${r.cost.self?.sessionCacheRate || 0}% cache)` : '—';
  const kpi = (lbl, valNode) => div('rc-receipt-kpi', span('rc-receipt-kpi-lbl', lbl), valNode);
  const kpiVal = (t) => strong(t, 'rc-receipt-kpi-val');
  body.appendChild(div('rc-receipt-kpis', kpi('代码差异', kpiVal(`+${r.diffStat?.added || 0} / -${r.diffStat?.deleted || 0} (${r.diffStat?.filesChanged || 0})`)), kpi('工作区', kpiVal(r.dirtyCount > 0 ? `${r.dirtyCount} 未提交 · ↑${r.ahead || 0}` : `干净 · ↑${r.ahead || 0} / ↓${r.behind || 0}`)), kpi('审查印章', pill(rvLabel, rvTone)), kpi('Token 开销', kpiVal(costText))));

  const cmds = Array.isArray(r.commands) ? r.commands : [];
  body.appendChild(div('rc-sec-label', `实跑命令 (${r.commandStats?.testRuns || 0} 测试 / ${r.commandStats?.total || 0} 总计)`));
  body.appendChild(cmds.length ? div('rc-viewer-file-list', ...cmds.slice(-10).reverse().map((c) => div('rc-receipt-cmd-row', pill(c.exitCode == null ? c.status : `rc=${c.exitCode}`, c.status === 'passed' ? 'ok' : c.status === 'failed' ? 'danger' : c.status === 'unverified' ? 'warn' : 'neutral'), c.isTestCommand ? pill('TEST', 'info') : null, span('rc-receipt-cmd-code', c.command || '')))) : div('rc-convo-meta', '未检测到本地命令执行记录。'));

  const diffFiles = Array.isArray(r.diffStat?.files) ? r.diffStat.files : [];
  if (diffFiles.length) {
    body.appendChild(div('rc-sec-label', `变更文件 (${r.diffStat.filesChanged})`));
    body.appendChild(div('rc-viewer-file-list', ...diffFiles.slice(0, 15).map((f) => div('rc-viewer-file-row', span('rc-mono rc-viewer-file-path', f.path), span('rc-viewer-file-stat', `+${f.added || 0} -${f.deleted || 0}`)))));
  }
  body.appendChild(div('rc-receipt-ro-note', '只读回执视图（Remote 严格遵循只读权限边界，Worktree 合入操作仅限桌面端执行）。'));
  return body;
}

function renderFilePreviewHeader(viewer, onClose, onBackToDoc = null) {
  const fp = viewer.filePreview, [badgeLabel, badgeTone] = FILE_KIND_BADGES[fp?.kind] || FILE_KIND_BADGES.binary;
  const fileName = fp ? (fp.fileName || previewFileBaseName(fp.filePath)) : '文件预览';
  const backBtn = viewer.filePreviewReturn && onBackToDoc
    ? btnSm('rc-vf-back', '‹ 返回文档', () => onBackToDoc(), { 'aria-label': '返回文档', title: '返回文档' })
    : null;
  const titleEl = fp?.filePath && !fp.isDataImg
    ? btn('rc-vf-t', fileName, (ev) => copyTextWithFeedback(ev?.currentTarget, fp.filePath, { idleText: fileName, doneText: '已复制路径 ✓' }), { title: `点击复制路径：${fp.filePath}` })
    : span('rc-vf-t', fileName);
  const subParts = [viewer.filePreviewLoading ? '正在加载…' : fp?.bytes > 0 ? formatBytes(fp.bytes) : '', fp?.filePath ? compactPreviewPath(fp.filePath, fp.isDataImg) : ''].filter(Boolean);
  return div('rc-viewer-head', div('rc-vf-h', div('rc-vf-top', backBtn, pill(badgeLabel, badgeTone, 'rc-vf-tag'), titleEl), subParts.length ? el('div', { className: 'rc-ov-muted rc-vf-sub', text: subParts.join(' · '), ...(fp?.filePath ? { title: fp.filePath } : {}) }) : null), btn('rc-icon-btn rc-vf-x', '✕', () => onClose?.(), { 'aria-label': '关闭阅读器' }));
}

function renderFilePreviewFooter(viewer, { onDownloadFile, onRetryFilePreview, onBackToDoc = null, onClose } = {}) {
  const fp = viewer.filePreview, canDl = Boolean(fp?.filePath && !fp.isRemoteUrl && !fp.isDataImg && onDownloadFile), canPath = Boolean(fp?.filePath && !fp.isDataImg), acts = [];
  if (viewer.filePreviewReturn && onBackToDoc) acts.push(btnSm('', '‹ 返回文档', () => onBackToDoc()));
  if (!viewer.filePreviewLoading) {
    if (viewer.filePreviewError && onRetryFilePreview) acts.push(btnSm('', '重试', () => onRetryFilePreview()));
    else if (fp && (fp.kind === 'markdown' || fp.kind === 'text') && fp.text) acts.push(copyBtn('', '复制内容', '已复制', () => fp.text));
    if (canPath) acts.push(copyBtn('', '复制路径', '已复制', () => fp.filePath));
    if (canDl) acts.push(btnSm('', '下载', () => onDownloadFile(fp)));
  }
  return div('rc-viewer-foot', div('rc-vf-acts', ...acts), btn('rc-btn is-primary rc-viewer-close-foot', '关闭', () => onClose?.(), { 'aria-label': '关闭文件预览' }));
}

function renderFilePreviewTab(viewer, { onDownloadFile, onRetryFilePreview, onRegisterCleanup = null, mdOpts = null } = {}) {
  const fp = viewer.filePreview;
  const isGalleryImg = Boolean(!viewer.filePreviewLoading && !viewer.filePreviewError && fp?.kind === 'image');
  const body = div(isGalleryImg ? 'rc-viewer-body is-image-preview' : 'rc-viewer-body');
  if (viewer.filePreviewLoading) return body.appendChild(div('rc-empty', '正在加载文件预览…')), body;
  if (viewer.filePreviewError) {
    const errText = viewer.filePreviewError === 'file_path_forbidden'
      ? '该文件属于系统保护目录或敏感凭据文件，禁止远程预览'
      : viewer.filePreviewError === 'file_access_denied'
        ? '系统权限不足，无法读取该文件'
      : viewer.filePreviewError === 'file_not_found'
        ? '电脑上未找到该文件（可能已被移动或清理）'
        : viewer.filePreviewError === 'forbidden_role_observe'
          ? '当前为只读观察设备，仅协作 (steer) 角色可预览项目或本机文件'
          : viewer.filePreviewError;
    const errPath = fp?.filePath && !fp.isDataImg ? div('rc-mono rc-viewer-filepath', fp.filePath) : null;
    return appendNodes(body, div('rc-error-banner', errText), errPath), body;
  }
  if (!fp) return body.appendChild(div('rc-empty', '暂无预览文件。')), body;

  if (fp.truncated && (fp.kind === 'markdown' || fp.kind === 'text')) body.appendChild(div('rc-viewer-warn', '文件超过 256 KB 预览上限，已截断显示；请点击下方按钮下载完整版。'));
  if (fp.kind === 'image') {
    const note = div('rc-empty rc-hidden', '图片加载失败（文件可能已被清理或票据已过期）。');
    const retryBtn = onRetryFilePreview ? btnSm('rc-hidden', '重新加载', () => onRetryFilePreview()) : null;
    const box = div('rc-viewer-preview-box is-gallery');
    const stage = div('rc-viewer-preview-stage');
    const imgEl = el('img', { className: 'rc-viewer-preview-img', alt: fp.fileName || '预览图片', src: fp.url || '', draggable: 'false' });
    const zoomOutBtn = btnSm('rc-vf-z-step', '−', null, { 'aria-label': '缩小图片', title: '缩小' });
    const hintBtn = btnSm('rc-vf-z', '100%', null, { 'aria-label': '切换图片缩放', title: '点击放大或还原' });
    const zoomInBtn = btnSm('rc-vf-z-step', '+', null, { 'aria-label': '放大图片', title: '放大' });
    const zoomBar = div('rc-vf-z-bar', zoomOutBtn, hintBtn, zoomInBtn);
    stage.appendChild(imgEl);
    const zoomCtrl = bindImageZoomGestures({ box, stage, imgEl, zoomLabelBtn: hintBtn, zoomOutBtn, zoomInBtn });
    onRegisterCleanup?.(() => zoomCtrl.destroy());
    imgEl.addEventListener('error', () => {
      zoomCtrl.reset({ animate: false });
      setHidden(stage, true);
      setHidden(zoomBar, true);
      box.classList.remove('is-gallery');
      setHidden(note, false);
      if (retryBtn) setHidden(retryBtn, false);
    });
    appendNodes(box, stage, zoomBar, note, retryBtn);
    body.appendChild(box);
  } else if (fp.kind === 'markdown') {
    const baseDir = fp.filePath && /[\\/]/.test(String(fp.filePath)) ? String(fp.filePath).replace(/[\\/][^\\/]+$/, '') : '';
    const fileMdOpts = mdOpts ? { ...mdOpts, ...(baseDir ? { baseDir } : {}) } : null;
    body.appendChild(div('rc-viewer-md', renderSafeMarkdown(fp.text || '', fileMdOpts)));
  }
  else if (fp.kind === 'text') body.appendChild(el('pre', { className: 'rc-pre rc-viewer-code-pre', text: fp.text || '' }));
  else {
    const canDl = Boolean(fp.filePath && !fp.isRemoteUrl && !fp.isDataImg && onDownloadFile);
    body.appendChild(div('rc-viewer-bin-card', div('', `文件类型暂不支持直接正文预览（${fp.fileName || '二进制文件'}）。`), canDl ? btnSm('is-primary', '⬇ 立即下载', () => onDownloadFile(fp)) : null));
  }
  return body;
}

export function renderViewerDrawer(container, { viewer, projects = [], canWrite = false, online = false, isCodex = false, onSwitchTab = null, onClose = null, onSelectArtifact = null, onRefreshArtifacts = null, onDownloadArtifact = null, onQuickReply = null, onRefreshGit = null, onSelectProjectGit = null, onSelectDirtyFile = null, onSelectCommit = null, onSelectCommitFile = null, onBackToGitList = null, onToggleDiffWrap = null, onRefreshReceipt = null, onDownloadPreviewFile = null, onRetryFilePreview = null, onBackFromFilePreview = null, mdOpts = null } = {}) {
  if (!container) return;
  if (typeof container._rcViewerCleanup === 'function') {
    container._rcViewerCleanup();
    container._rcViewerCleanup = null;
  }
  clearNode(container);
  setHidden(container, !viewer?.open);
  if (!viewer?.open) return;

  const tab = viewer.tab === 'file' ? 'file' : viewer.tab === 'git' ? 'git' : !isCodex && viewer.tab === 'receipt' ? 'receipt' : 'artifacts';
  const isFile = tab === 'file';
  const isImagePreview = Boolean(isFile && !viewer.filePreviewLoading && !viewer.filePreviewError && viewer.filePreview?.kind === 'image');
  const allowSwipe = isFile || Boolean(container.closest?.('[data-layout-mode="mobile"]') || (typeof window !== 'undefined' && Number(window.innerWidth || 0) > 0 && window.innerWidth < 960));
  const grabber = allowSwipe ? div('rc-viewer-grabber') : null;
  const head = isFile
    ? renderFilePreviewHeader(viewer, onClose, onBackFromFilePreview)
    : div(
        'rc-viewer-head',
        div(
          'rc-viewer-tabs',
          btn('rc-chip', isCodex ? 'Plan / Diff' : '文档 (Artifacts)', () => onSwitchTab?.('artifacts'), { 'aria-pressed': tab === 'artifacts' ? 'true' : 'false' }),
          btn('rc-chip', 'Git 变更', () => onSwitchTab?.('git'), { 'aria-pressed': tab === 'git' ? 'true' : 'false' }),
          !isCodex ? btn('rc-chip', '交付回执', () => onSwitchTab?.('receipt'), { 'data-rc-viewer-tab': 'receipt', 'aria-pressed': tab === 'receipt' ? 'true' : 'false' }) : null
        ),
        btn('rc-icon-btn rc-vf-x', '✕', () => onClose?.(), { 'aria-label': '关闭阅读器' })
      );
  const body = isFile
    ? renderFilePreviewTab(viewer, { onDownloadFile: onDownloadPreviewFile, onRetryFilePreview, onRegisterCleanup: (fn) => { container._rcViewerCleanup = fn; }, mdOpts })
    : tab === 'git'
      ? renderGitTab(viewer, { projects, onRefreshGit, onSelectProjectGit, onSelectDirtyFile, onSelectCommit, onSelectCommitFile, onBackToGitList, onToggleDiffWrap })
      : tab === 'receipt'
        ? renderReceiptTab(viewer, { onRefreshReceipt })
        : renderArtifactsTab(viewer, { isCodex, onSelectArtifact, onRefreshArtifacts, mdOpts });
  const foot = isFile
    ? renderFilePreviewFooter(viewer, { onDownloadFile: onDownloadPreviewFile, onRetryFilePreview, onBackToDoc: onBackFromFilePreview, onClose })
    : tab === 'artifacts'
      ? renderArtifactsFooter(viewer, { isCodex, canWrite, online, onDownloadArtifact, onQuickReply, onToggleDiffWrap, onClose })
      : div('rc-viewer-foot is-compact-foot', btn('rc-btn is-primary rc-viewer-close-foot', '关闭', () => onClose?.(), { 'aria-label': '关闭阅读器' }));
  const sheetCls = isImagePreview ? 'rc-viewer-sheet is-file-preview is-image-preview' : isFile ? 'rc-viewer-sheet is-file-preview' : 'rc-viewer-sheet';
  const sheet = el('div', { className: sheetCls, role: 'dialog', 'aria-modal': 'true', 'aria-label': isFile ? '文件预览' : isCodex ? 'Codex Plan、Diff、文件与 Git 变更阅读器' : '文档、文件、代码变更与交付回执阅读器', onClick: (ev) => ev?.stopPropagation?.() }, grabber, head, body, foot);
  let downOnBackdrop;
  const backdrop = el('div', { className: isFile ? 'rc-viewer-backdrop is-file-preview' : 'rc-viewer-backdrop', onPointerdown: (ev) => { downOnBackdrop = ev.target === backdrop; }, onClick: (ev) => { const ok = downOnBackdrop; downOnBackdrop = undefined; if (ev.target === backdrop && ok !== false) onClose?.(); } }, sheet);
  if (allowSwipe) bindSheetSwipeClose(sheet, { grabber, head, body, onClose });
  appendNodes(container, backdrop);
}

export function createInitialViewerState() {
  return { open: false, tab: 'artifacts', cascadeId: '', projectId: '', artifacts: [], artifactsLoading: false, artifactsError: '', activeArtifactName: '', activeArtifactDoc: null, artifactReadLoading: false, artifactReadError: '', gitStatus: null, gitLoading: false, gitError: '', selectedCommit: null, commitFiles: [], commitFilesLoading: false, commitFilesError: '', diffTarget: null, diffResult: null, diffLoading: false, diffError: '', diffWrap: false, receipt: null, receiptLoading: false, receiptError: '', filePreview: null, filePreviewLoading: false, filePreviewError: '', filePreviewReturn: null };
}

export function resolveGitScopeFromState(state, opts = {}) {
  const hasExplicitCid = Boolean(opts && Object.prototype.hasOwnProperty.call(opts, 'cascadeId'));
  const explicitPid = String(opts?.projectId || ''), viewerCid = String(state?.viewer?.cascadeId || '');
  const fallbackCid = state?.viewer?.open && state?.viewer?.projectId ? viewerCid : viewerCid || state?.selectedId || '';
  const cid = hasExplicitCid ? String(opts.cascadeId || '') : explicitPid ? '' : fallbackCid;
  const wtMeta = cid ? state?.studioOverview?.worktreeByCid?.[cid] : null;
  const projects = Array.isArray(state?.studioOverview?.projects) ? state.studioOverview.projects : [];
  let matchedUnique = '';
  if (!wtMeta?.projectId && wtMeta?.repoName) {
    const byName = projects.filter((p) => p && p.name === wtMeta.repoName);
    if (byName.length === 1) matchedUnique = byName[0].id || '';
  }
  const pid = explicitPid || state?.viewer?.projectId || wtMeta?.projectId || matchedUnique || state?.selectedProjectId || '';
  return { projectId: pid, cascadeId: wtMeta && !wtMeta.branch && pid ? '' : cid, hasWorktreeMeta: Boolean(wtMeta) };
}

export function createViewerController({ state, getHostEl, getWsClient, canSteer, onEnterModal, onLeaveModal, onInsertQuickReply, onDownloadFile = null, getActiveEngine = null, getCodexProjects = null, getCodexDocs = null, isCodexOnline = null }) {
  let reqSeq = 0;
  const isCodex = () => getActiveEngine?.() === 'codex';
  const activeSelectedId = () => (isCodex() ? state.codex?.selectedThreadId || '' : state.selectedId || '');

  function render() {
    const host = getHostEl?.();
    if (!host) return;
    const codexMode = isCodex(), v = state.viewer, defCid = () => v.cascadeId || activeSelectedId();
    const curGitScope = () => ({ cascadeId: v.cascadeId || (v.projectId ? '' : activeSelectedId()), projectId: v.projectId || (codexMode ? state.codex?.selectedProjectId : state.selectedProjectId) || '' });
    renderViewerDrawer(host, {
      viewer: v,
      projects: codexMode ? (getCodexProjects?.() || state.codex?.projects || []) : (Array.isArray(state.studioOverview?.projects) ? state.studioOverview.projects : []),
      canWrite: Boolean(canSteer?.()),
      online: Boolean(codexMode ? (typeof isCodexOnline === 'function' ? isCodexOnline() : state.wsStatus === 'connected') : (state.hostAttached && state.wsStatus === 'connected')),
      isCodex: codexMode,
      onSwitchTab: (t) => { v.tab = t; if (t === 'artifacts') loadArtifacts(defCid()); else if (t === 'receipt' && !codexMode) loadReceipt(defCid()); else loadGitStatus(curGitScope()); render(); },
      onRefreshReceipt: () => { if (!codexMode) loadReceipt(defCid()); },
      onClose: close,
      onSelectArtifact: (f) => loadArtifactDoc(defCid(), f),
      onRefreshArtifacts: () => loadArtifacts(defCid()),
      onDownloadArtifact: !codexMode && onDownloadFile ? (cid, f) => onDownloadFile(cid || defCid(), f) : null,
      onQuickReply: (txt) => { close(); onInsertQuickReply?.(txt); },
      onRefreshGit: () => loadGitStatus(curGitScope()),
      onSelectProjectGit: (pid) => loadGitStatus({ projectId: pid, cascadeId: '' }),
      onSelectDirtyFile: (filePath) => loadGitDiff({ filePath }),
      onSelectCommit: loadCommitFiles,
      onSelectCommitFile: (commitHash, filePath) => loadGitDiff({ commitHash, filePath }),
      onBackToGitList: (clearCommit = false) => {
        invalidateViewerRequests();
        if (v.diffTarget) { v.diffTarget = v.diffResult = null; v.diffError = ''; v.diffLoading = false; }
        else if (clearCommit) { v.selectedCommit = null; v.commitFiles = []; v.commitFilesError = ''; }
        render();
      },
      onToggleDiffWrap: () => { v.diffWrap = !v.diffWrap; render(); },
      onDownloadPreviewFile: (fp) => {
        if (!fp?.filePath) return;
        const cid = fp.cascadeId || defCid(), prov = fp.provider || (codexMode ? 'codex' : '');
        if (onDownloadFile) onDownloadFile(cid, fp.filePath, prov);
        else downloadRemoteFile({ wsClient: getWsClient?.(), cascadeId: cid, filePath: fp.filePath, provider: prov });
      },
      onRetryFilePreview: () => { const fp = v.filePreview; if (fp?.filePath) openFilePreview({ cascadeId: fp.cascadeId || v.cascadeId, filePath: fp.filePath, provider: fp.provider || '', title: fp.title || '', preserveReturn: true }); },
      onBackFromFilePreview: () => {
        const ret = v.filePreviewReturn;
        if (!ret) return close();
        v.filePreviewReturn = null;
        if (ret.tab === 'file' && ret.filePreview) {
          v.tab = 'file';
          v.filePreview = ret.filePreview;
          v.filePreviewError = '';
          v.filePreviewLoading = false;
        } else {
          v.tab = 'artifacts';
        }
        render();
      },
      mdOpts: (() => {
        const ws = getWsClient?.(), cid = defCid(), prov = codexMode ? 'codex' : '';
        return {
          getCachedImageUrl: (filePath) => getCachedInlineImageUrl({ cascadeId: cid, filePath, provider: prov }),
          resolveImageUrl: ws ? (filePath) => resolveCachedInlineImageUrl({ wsClient: ws, cascadeId: cid, filePath, provider: prov }) : null,
          onPreviewFile: (filePath, label) => openFilePreview({ cascadeId: cid, filePath, provider: prov, title: label || '', fromCurrentTab: true }),
          onDownloadFile: (filePath) => {
            if (onDownloadFile) onDownloadFile(cid, filePath, prov);
            else if (ws) downloadRemoteFile({ wsClient: ws, cascadeId: cid, filePath, provider: prov });
          },
          onOpenArtifact: !codexMode ? (_c, fName) => { const target = fName || _c; if (target) loadArtifactDoc(cid, target); } : null,
        };
      })(),
    });
  }

  function invalidateViewerRequests() {
    reqSeq++;
    const viewer = state.viewer;
    for (const key of Object.keys(viewer)) if (key.endsWith('Loading')) viewer[key] = false;
  }
  function close() {
    if (!state.viewer.open) return;
    invalidateViewerRequests();
    state.viewer.open = false;
    state.viewer.filePreviewReturn = null;
    render();
    onLeaveModal?.();
  }

  async function runViewerReq(loadKey, errKey, fn, onOk, onErr = null) {
    invalidateViewerRequests();
    const seq = reqSeq, v = state.viewer;
    v[loadKey] = true; v[errKey] = ''; render();
    try { const res = await fn(); if (seq === reqSeq && v.open) onOk?.(res); }
    catch (err) { if (seq === reqSeq && v.open) { onErr?.(); v[errKey] = formatWriteError(err); } }
    finally { if (seq === reqSeq) { v[loadKey] = false; render(); } }
  }

  async function loadArtifactDoc(cascadeId, fileName) {
    const v = state.viewer;
    if (isCodex()) {
      const hit = (v.artifacts || []).find((d) => d && d.name === fileName) || null;
      v.activeArtifactName = fileName; v.activeArtifactDoc = hit; v.artifactReadLoading = false;
      v.artifactReadError = hit ? '' : '未找到该 Codex 文档或 Diff';
      return render();
    }
    const ws = getWsClient?.();
    if (!ws || !cascadeId || !fileName) return;
    v.activeArtifactName = fileName; v.activeArtifactDoc = null;
    await runViewerReq('artifactReadLoading', 'artifactReadError', () => ws.readArtifact(cascadeId, fileName), (doc) => { v.activeArtifactDoc = doc; });
  }

  async function loadArtifacts(cascadeId, targetFileName = '', opts = {}) {
    const v = state.viewer;
    Object.assign(v, { artifacts: [], activeArtifactName: '', activeArtifactDoc: null, artifactReadError: '', artifactReadLoading: false });
    if (isCodex()) {
      v.cascadeId = cascadeId || activeSelectedId();
      const list = Array.isArray(typeof getCodexDocs === 'function' ? getCodexDocs(v.cascadeId) : []) ? getCodexDocs(v.cascadeId).slice() : [];
      if (opts?.overrideDoc?.name && !list.some((d) => d.name === opts.overrideDoc.name)) list.unshift(opts.overrideDoc);
      v.artifacts = list; v.artifactsLoading = false; v.artifactsError = '';
      const pick = (targetFileName && list.find((a) => a.name === targetFileName)?.name) || list[0]?.name || '';
      v.activeArtifactName = pick; v.activeArtifactDoc = pick ? list.find((a) => a.name === pick) || null : null;
      v.artifactReadLoading = false; v.artifactReadError = '';
      return render();
    }
    const ws = getWsClient?.();
    if (!ws || !cascadeId) { v.artifacts = []; v.artifactsLoading = false; v.artifactsError = cascadeId ? '网关未连接' : '请先选择一个会话'; return render(); }
    v.cascadeId = cascadeId;
    await runViewerReq('artifactsLoading', 'artifactsError', () => ws.fetchArtifacts(cascadeId), (res) => {
      const list = Array.isArray(res?.artifacts) ? res.artifacts : [];
      v.artifacts = list; v.artifactsLoading = false;
      const pick = (targetFileName && list.find((a) => a.name === targetFileName)?.name) || targetFileName || list[0]?.name || '';
      if (pick) loadArtifactDoc(cascadeId, pick);
    });
  }

  const resolveGitScope = (opts = {}) => resolveGitScopeFromState(state, opts);

  async function loadGitStatus({ projectId = '', cascadeId = '' } = {}) {
    const ws = getWsClient?.(), v = state.viewer, codex = isCodex();
    v.selectedCommit = v.diffTarget = v.diffResult = null; v.commitFiles = []; v.commitFilesError = v.diffError = '';
    const scope = codex ? { projectId: String(projectId || v.projectId || state.codex?.selectedProjectId || ''), cascadeId: String(cascadeId || ((projectId || v.projectId || state.codex?.selectedProjectId) ? '' : state.codex?.selectedThreadId || '')) } : resolveGitScope({ projectId, cascadeId });
    v.projectId = scope.projectId; v.cascadeId = scope.cascadeId;
    const hasOvProj = Array.isArray(state.studioOverview?.projects) && state.studioOverview.projects.length > 0;
    if (!ws || (!scope.projectId && !scope.cascadeId) || (!codex && !scope.projectId && !scope.hasWorktreeMeta && hasOvProj)) { v.gitStatus = null; v.gitLoading = false; v.gitError = ''; return render(); }
    await runViewerReq('gitLoading', 'gitError', () => (codex ? ws.codexFetchGitStatus({ projectId: scope.projectId, threadId: scope.cascadeId }) : ws.fetchProjectGitStatus(scope)), (res) => { v.gitStatus = res; if (res?.projectId) v.projectId = res.projectId; }, () => { v.gitStatus = null; });
  }

  async function loadCommitFiles(commit) {
    const v = state.viewer;
    if (isCodex()) { v.selectedCommit = commit || null; v.commitFiles = []; v.commitFilesLoading = false; v.commitFilesError = 'Codex 模式请直接点击上方「工作区变更」查看文件 Diff'; return render(); }
    const ws = getWsClient?.();
    if (!ws || !commit?.hash) return;
    v.selectedCommit = commit; v.commitFiles = [];
    await runViewerReq('commitFilesLoading', 'commitFilesError', () => ws.fetchProjectGitDiff({ ...resolveGitScope(), commitHash: commit.hash }), (res) => { v.commitFiles = Array.isArray(res?.files) ? res.files : []; });
  }

  async function loadGitDiff({ filePath = '', commitHash = '' } = {}) {
    const ws = getWsClient?.(), v = state.viewer;
    if (!ws || !filePath) return;
    const scope = resolveGitScope();
    v.diffTarget = { filePath, commitHash }; v.diffResult = null;
    await runViewerReq('diffLoading', 'diffError', () => (isCodex() ? ws.codexFetchGitDiff({ projectId: v.projectId || '', threadId: v.cascadeId || state.codex?.selectedThreadId || '', filePath, commitHash }) : ws.fetchProjectGitDiff({ ...scope, filePath, commitHash })), (res) => { v.diffResult = res; });
  }

  async function loadReceipt(cascadeId = '') {
    const ws = getWsClient?.(), v = state.viewer, cid = cascadeId || v.cascadeId || state.selectedId || '';
    if (!ws || !cid) { v.receipt = null; v.receiptLoading = false; v.receiptError = cid ? '网关未连接' : '请先选择一个会话'; return render(); }
    v.cascadeId = cid;
    await runViewerReq('receiptLoading', 'receiptError', () => ws.fetchReceipt(cid, { projectId: resolveGitScope({ cascadeId: cid }).projectId || '', lang: 'zh' }), (res) => { v.receipt = res; }, () => { v.receipt = null; });
  }

  const openTab = (tab, cid, pid = '') => {
    const v = state.viewer, wasOpen = v.open;
    invalidateViewerRequests();
    if (cid !== v.cascadeId) v.projectId = '';
    v.open = true; v.tab = tab; if (pid !== null) v.projectId = pid; v.cascadeId = cid;
    if (!wasOpen) onEnterModal?.();
  };
  const openArtifacts = (cascadeId = '', fileName = '', opts = {}) => { const cid = cascadeId || activeSelectedId(); openTab('artifacts', cid, null); return loadArtifacts(cid, fileName, opts); };
  const openGit = ({ projectId = '', cascadeId = '', threadId = '' } = {}) => { const pid = projectId || '', cid = threadId || cascadeId || (pid ? '' : activeSelectedId()); openTab('git', cid, pid); return loadGitStatus({ projectId: pid, cascadeId: cid }); };
  const openReceipt = (cascadeId = '') => { if (isCodex()) return openArtifacts(cascadeId); const cid = cascadeId || activeSelectedId(); openTab('receipt', cid, null); return loadReceipt(cid); };

  async function openFilePreview({ cascadeId = '', filePath = '', provider = '', title = '', url = '', bytes = 0, fromCurrentTab = false, preserveReturn = false } = {}) {
    const raw = String(filePath || url || '').trim();
    if (!raw) return;
    const v = state.viewer;
    if (!preserveReturn) {
      if (fromCurrentTab && v.open && v.tab === 'artifacts') {
        v.filePreviewReturn = { tab: 'artifacts', cascadeId: v.cascadeId, activeArtifactName: v.activeArtifactName };
      } else if (fromCurrentTab && v.open && v.tab === 'file' && v.filePreview?.kind === 'markdown') {
        v.filePreviewReturn = { tab: 'file', filePreview: v.filePreview };
      } else {
        v.filePreviewReturn = null;
      }
    }
    const cid = cascadeId || activeSelectedId(), prov = provider || (isCodex() ? 'codex' : '');
    const tInfo = normalizePreviewTarget(raw), kind = classifyPreviewKind(raw, url && !tInfo.cleanPath ? 'image' : ''), fileName = String(title || previewFileBaseName(raw));
    openTab('file', cid, null);
    const base = { cascadeId: cid, filePath: tInfo.displayPath || raw, provider: prov, title: fileName, fileName, kind, isRemoteUrl: tInfo.isRemoteUrl, isDataImg: tInfo.isDataImg, url: '', text: '', truncated: false, bytes: Number(bytes) > 0 ? Number(bytes) : 0 };
    v.filePreview = base; v.filePreviewError = ''; v.filePreviewLoading = false;
    if (kind === 'image' && (tInfo.isDataImg || tInfo.isRemoteUrl || (!tInfo.cleanPath && url))) { v.filePreview = { ...base, url: url || raw }; return render(); }
    if (kind === 'image') {
      const cachedUrl = getCachedInlineImageUrl({ cascadeId: cid, filePath: raw, provider: prov });
      if (cachedUrl) { v.filePreview = { ...base, url: cachedUrl }; return render(); }
    }
    if (kind === 'binary') return render();
    const ws = getWsClient?.();
    if (!ws) { if (kind === 'image' && url) v.filePreview = { ...base, url }; else v.filePreviewError = '当前离线，无法加载文件预览'; return render(); }
    if (kind === 'image') await runViewerReq('filePreviewLoading', 'filePreviewError', () => resolveCachedInlineImageUrl({ wsClient: ws, cascadeId: cid, filePath: raw, provider: prov }), (u) => { v.filePreview = { ...base, url: u }; });
    else await runViewerReq('filePreviewLoading', 'filePreviewError', () => fetchPreviewFileText({ wsClient: ws, cascadeId: cid, filePath: raw, provider: prov }), (r) => { v.filePreview = { ...base, fileName: r.fileName || fileName, text: r.text || '', truncated: Boolean(r.truncated), bytes: Number(r.bytes || 0) }; });
  }

  return { render, close, openArtifacts, openGit, openReceipt, openFilePreview };
}
