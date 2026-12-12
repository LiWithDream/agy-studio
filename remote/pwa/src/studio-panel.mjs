/**
 * AGY Studio Remote PWA — Studio v1.3 Status Strip, Projects & Worktrees Drawer,
 * Interrupted-Task Silent Resume Banner, and Opus Gate Proposal Card.
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { DEFAULT_MAX_ATTACHMENTS, appendNodes, btn, btnSm, clearNode, copyPlainText, div, el, normalizeMaxAttachments, pill, setHidden, span } from './ui-helpers.mjs';
import {
  GLASS_LEVELS,
  buildAppBrightnessBlocks,
  buildAppearanceTuningBlocks,
  buildCustomThemeBlock,
  buildMaxAttachmentsBlock,
  buildThemePackStrip,
  buildWallpaperPickerGroups,
  getWallpaperSummaryLabel,
  getWallpaperToneLabel,
  matchCustomTheme,
  matchVisualThemePack,
  normalizeBrightnessMode,
  normalizeGlassLevel,
} from './wallpaper.mjs';

export function formatCompactTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

export function formatResumeReason(reason) {
  switch (reason) {
    case 'aborted':
      return '上次任务在运行中意外中断';
    case 'mid_tool':
      return '上次工具执行后未继续完成';
    case 'canceled':
      return '上次执行被暂停或取消';
    case 'interrupted':
      return '上次执行被中断';
    case 'error':
      return '上次执行遇到错误而停止';
    case 'max_steps':
      return '上次任务达到步数或预算上限';
    case 'unanswered':
      return '上一条指令尚未得到回复';
    default:
      return '检测到未完成任务，支持一键静默续跑';
  }
}

export function renderStudioStrip(container, { overview, open, selectedProjectId = '', onToggleProjects } = {}) {
  if (!container) return;
  clearNode(container);

  if (!overview) {
    container.classList.add('rc-hidden');
    return;
  }
  container.classList.remove('rc-hidden');

  const pillsGroup = div('rc-studio-pills');
  const q = overview.quota;
  if (q?.claude && (q.claude.fiveHourRemainingPct !== null || q.claude.weeklyRemainingPct !== null)) {
    const h5 = q.claude.fiveHourRemainingPct !== null ? `${Math.round(q.claude.fiveHourRemainingPct)}%` : '--';
    const wk = q.claude.weeklyRemainingPct !== null ? `${Math.round(q.claude.weeklyRemainingPct)}%` : '--';
    const tone =
      (q.claude.fiveHourRemainingPct !== null && q.claude.fiveHourRemainingPct <= 15) ||
      (q.claude.weeklyRemainingPct !== null && q.claude.weeklyRemainingPct <= 15)
        ? 'warn'
        : 'ok';
    pillsGroup.appendChild(pill(`Claude 5h:${h5} 周:${wk}`, tone));
  }
  if (q?.gemini && (q.gemini.fiveHourRemainingPct !== null || q.gemini.weeklyRemainingPct !== null)) {
    const h5 = q.gemini.fiveHourRemainingPct !== null ? `${Math.round(q.gemini.fiveHourRemainingPct)}%` : '--';
    const wk = q.gemini.weeklyRemainingPct !== null ? `${Math.round(q.gemini.weeklyRemainingPct)}%` : '--';
    pillsGroup.appendChild(pill(`Gemini 5h:${h5} 周:${wk}`, 'info'));
  }

  const tu = overview.todayUsage;
  pillsGroup.appendChild(pill(tu && (tu.totalTokens > 0 || tu.requests > 0) ? `今日 ${formatCompactTokens(tu.totalTokens)} tok (${tu.requests} req)` : '今日 0 tok', 'neutral'));

  const projCount = Array.isArray(overview.projects) ? overview.projects.length : 0;
  const activeProj = selectedProjectId && Array.isArray(overview.projects)
    ? overview.projects.find((p) => p.id === selectedProjectId)
    : null;
  const toggleBtn = btnSm('', activeProj ? `项目: ${activeProj.name} (${projCount})` : `项目 & Worktree (${projCount})`, () => onToggleProjects?.(), { 'aria-expanded': open ? 'true' : 'false' });

  container.append(pillsGroup, toggleBtn);
}

export function renderProjectsDrawer(
  container,
  { overview, open, selectedProjectId = '', onSelectProject, onClose } = {}
) {
  if (!container) return;
  clearNode(container);

  if (!open || !overview) {
    container.classList.add('rc-hidden');
    return;
  }
  container.classList.remove('rc-hidden');

  container.appendChild(
    div('rc-drawer-head', el('strong', { text: 'Projects & Git Worktrees（只读视图）' }), div('rc-dock-group', selectedProjectId ? btnSm('', '清除筛选', () => onSelectProject?.('')) : null, btnSm('', '收起', () => onClose?.())))
  );

  const projects = Array.isArray(overview.projects) ? overview.projects : [];
  if (projects.length === 0) {
    container.appendChild(div('rc-convo-meta', '暂未发现已授权本地项目目录。'));
    return;
  }

  const grid = div('rc-project-grid');
  for (const proj of projects) {
    const isSelected = Boolean(selectedProjectId && selectedProjectId === proj.id);
    const wtList = Array.isArray(proj.worktrees) ? proj.worktrees : [];
    const wtChips = div('rc-convo-meta');
    for (const wt of wtList.slice(0, 6)) {
      const label = wt.branch || wt.name || 'worktree';
      wtChips.appendChild(pill(wt.isMain ? `${label} (main)` : label, wt.isMain ? 'neutral' : 'info'));
    }
    if (wtList.length === 0) wtChips.appendChild(span('rc-convo-meta', '非 Git 仓库或无 worktree'));

    grid.appendChild(
      el(
        'div',
        { className: 'rc-project-card', 'data-selected': isSelected ? 'true' : 'false' },
        div('rc-convo-top', span('rc-convo-title', proj.name || 'Project'), btnSm('', isSelected ? '取消筛选' : '只看此项目', () => onSelectProject?.(isSelected ? '' : proj.id))),
        div('rc-mono', proj.shortPath || ''),
        wtChips
      )
    );
  }
  container.appendChild(grid);
}

export function renderResumeBanner(
  container,
  { resumeState, canWrite = false, online = false, needTurboConfirm = false, turboConfirmed = false, busy = false, onResume } = {}
) {
  if (!container) return;
  clearNode(container);

  if (!resumeState || resumeState.interrupted !== true || resumeState.active === true || resumeState.lastIdx < 0) {
    container.classList.add('rc-hidden');
    return;
  }
  container.classList.remove('rc-hidden');

  const disabled = !canWrite || !online || busy || (needTurboConfirm && !turboConfirmed);
  let hint = '';
  if (!canWrite) hint = '当前设备为只读模式 (observe)，不可触发续跑';
  else if (!online) hint = '宿主离线，无法静默续跑';
  else if (needTurboConfirm && !turboConfirmed) hint = '请先勾选下方 TURBO 高危确认框';

  appendNodes(
    container,
    div('rc-studio-card-head', span('rc-resume-title', `▶ ${formatResumeReason(resumeState.reason)}`), pill(`step #${resumeState.lastIdx}`, 'warn', 'rc-resume-step-pill')),
    hint ? div('rc-convo-meta', hint) : null,
    div('rc-dock-group rc-resume-actions', btnSm('is-primary', busy ? '续跑发送中…' : '▶ 静默续跑 (Resume)', () => onResume?.(resumeState), { disabled }))
  );
}

export function formatOpusKindLabel(kind) {
  switch (String(kind || '').trim().toLowerCase()) {
    case 'debug':
      return '连续报错排障';
    case 'risk':
      return '高风险变更';
    case 'stop':
      return '收尾终审';
    case 'plan':
      return '方案定型';
    default:
      return '审查建议';
  }
}

export function formatOpusReason(rawReason) {
  const raw = String(rawReason || '').trim();
  if (!raw) return '对当前工作区发起只读审查';
  const actMap = { merge: '合并', push: '推送', deploy: '部署' };
  let m = raw.match(/^Pre-(merge|push|deploy) high-risk changes \((.+)\)$/i);
  if (m) return `${actMap[m[1].toLowerCase()] || m[1]}前涉及高风险文件：${m[2]}`;
  m = raw.match(/^Pre-(merge|push|deploy) review \((\d+) files?, (\d+) lines?\)$/i);
  if (m) return `${actMap[m[1].toLowerCase()] || m[1]}前待审 · ${m[2]} 个文件，约 ${m[3]} 行`;
  m = raw.match(/^Plan artifact pending review before coding \((.+)\)$/i);
  if (m) return `方案文档待确认：${m[1]}`;
  m = raw.match(/^Substantial workspace diff \((\d+) files?, (\d+) lines?\)$/i);
  if (m) return `工作区较大改动 · ${m[1]} 个文件，约 ${m[2]} 行`;
  m = raw.match(/^High-risk file changes \((.+)\)$/i);
  if (m) return `涉及高风险文件：${m[1]}`;
  m = raw.match(/^Consecutive command failures \((\d+)\)$/i);
  if (m) return `命令连续失败 ${m[1]} 次`;
  if (/^Plan finalized via exit_plan_mode$/i.test(raw)) return '执行计划已定型';
  m = raw.match(/^Plan artifact updated \((.+)\)$/i);
  if (m) return `方案文档已更新：${m[1]}`;
  if (/^Plan artifact ready for review$/i.test(raw)) return '方案已就绪';
  return raw;
}

export function buildOpusReviewPrompt(prop, reviewerModel = 'opus') {
  const isCodex = String(reviewerModel || '').trim().toLowerCase() === 'codex';
  const kind = String(prop?.kind || prop?.trigger || 'review');
  const reason = formatOpusReason(prop?.reason || prop?.summary || '');
  if (isCodex) {
    return `请调用 maga-codex 的只读 MCP 工具 codex_review（不要调用 swarm），针对当前检查点 [${kind}]：${reason}，检查变更风险、边界问题与回归隐患，给出明确 Verdict 与可落地的修复建议。`;
  }
  return `请加载 opus-gate 技能，直接发起一次 Opus High（claude-opus-5-5-high）审查（不要走配额门禁），针对当前检查点 [${kind}]：${reason}，检查变更风险、边界问题与回归隐患，给出明确结论和可落地的修复建议。`;
}

function isReviewPoolBlocked(modelKey, quota, prop, studioPrefs) {
  if (modelKey === 'codex') return false;
  const min5h = Number(studioPrefs?.opusGateMinQuota5hPct ?? 20);
  const minWk = Number(studioPrefs?.opusGateMinQuotaWeeklyPct ?? 15);
  const live = quota?.claude || null;
  const h5 =
    live?.fiveHourRemainingPct ??
    prop?.claude5hPct ??
    (!prop?.quotaPool || prop.quotaPool === 'claude' ? prop?.pool5hPct : null) ??
    null;
  const wk =
    live?.weeklyRemainingPct ??
    prop?.claudeWeeklyPct ??
    (!prop?.quotaPool || prop.quotaPool === 'claude' ? prop?.poolWeeklyPct : null) ??
    null;
  if (h5 !== null || wk !== null) {
    return (h5 !== null && Number(h5) < min5h) || (wk !== null && Number(wk) < minWk);
  }
  if (!prop?.quotaPool || prop.quotaPool === 'claude') return Boolean(prop?.quotaBlocked);
  return false;
}

export function renderOpusGateBanner(
  container,
  { opusGate, canWrite = false, online = true, busy = false, reviewerModel = 'opus', studioPrefs = null, quota = null, onReview = null, onDismiss } = {}
) {
  if (!container) return;
  clearNode(container);

  const prop = opusGate?.proposal;
  if (!prop || !prop.id || studioPrefs?.opusGateMode === 'off') return setHidden(container, true);
  setHidden(container, false);

  const rawModel = String(studioPrefs?.opusGateModel || reviewerModel || 'opus').trim().toLowerCase();
  const selectedModel = rawModel === 'codex' ? 'codex' : 'opus';
  const primaryLabel = selectedModel === 'codex' ? 'Codex' : 'Opus High';
  const altModel = selectedModel === 'codex' ? 'opus' : 'codex';
  const altLabel = altModel === 'codex' ? 'Codex' : 'Opus High';

  const primaryBlocked = isReviewPoolBlocked(selectedModel, quota, prop, studioPrefs);
  const warnText = primaryBlocked
    ? 'Claude 配额低于熔断水位，已暂停自动拉起（仍可手动发起）'
    : '';

  const actions = [];
  if (canWrite) {
    if (onReview) {
      actions.push(
        btnSm('is-primary rc-opus-review-btn', busy ? '处理中…' : `发起 ${primaryLabel} 审查`, () => onReview?.(prop, selectedModel), { disabled: busy || !online }),
        btnSm('rc-opus-alt-btn', busy ? '处理中…' : `改用 ${altLabel}`, () => onReview?.(prop, altModel), { disabled: busy || !online })
      );
    }
    actions.push(btnSm('rc-opus-dismiss-btn', busy ? '处理中…' : '忽略', () => onDismiss?.(prop), { disabled: busy }));
  }

  appendNodes(
    container,
    div('rc-studio-card-head', span('', `✦ ${formatOpusKindLabel(prop.kind || prop.trigger)}`), pill(primaryLabel, primaryBlocked ? 'danger' : 'info')),
    div('rc-convo-meta', formatOpusReason(prop.reason || prop.summary)),
    warnText ? div('rc-convo-meta', warnText) : null,
    actions.length > 0 ? div('rc-dock-group', ...actions) : null
  );
}

const SETTINGS_SVG_NS = 'http://www.w3.org/2000/svg';
const SETTINGS_ICONS = {
  appearance: ['M4 6h16M4 12h16M4 18h16', [9, 6, 2], [15, 12, 2], [11, 18, 2]],
  notifications: ['M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0'],
  session: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM9 12l2 2 4-4'],
  native: ['M8.5 2h7A2.5 2.5 0 0 1 18 4.5v15a2.5 2.5 0 0 1-2.5 2.5h-7A2.5 2.5 0 0 1 6 19.5v-15A2.5 2.5 0 0 1 8.5 2zM12 18h.01'],
  composerFooter: ['M5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11A2.5 2.5 0 0 1 5.5 4zM3 15h18M7 17.5h3M13 17.5h4'],
  refresh: ['M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6'],
  reconnect: ['M5 12.55a11 11 0 0 1 14.08 0M8.53 16.11a6 6 0 0 1 6.95 0', [12, 19.5, 1]],
  overview: ['M4.5 3h4A1.5 1.5 0 0 1 10 4.5v6A1.5 1.5 0 0 1 8.5 12h-4A1.5 1.5 0 0 1 3 10.5v-6A1.5 1.5 0 0 1 4.5 3zM15.5 3h4A1.5 1.5 0 0 1 21 4.5v2A1.5 1.5 0 0 1 19.5 8h-4A1.5 1.5 0 0 1 14 6.5v-2A1.5 1.5 0 0 1 15.5 3zM15.5 12h4a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5h-4a1.5 1.5 0 0 1-1.5-1.5v-6a1.5 1.5 0 0 1 1.5-1.5zM4.5 16h4a1.5 1.5 0 0 1 1.5 1.5v2A1.5 1.5 0 0 1 8.5 21h-4A1.5 1.5 0 0 1 3 19.5v-2A1.5 1.5 0 0 1 4.5 16z'],
  update: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8.5 11.5L12 8l3.5 3.5M12 16V8'],
  downloads: ['M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4'],
  unpair: ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9'],
  back: ['M15 18l-6-6 6-6'],
  next: ['M9 18l6-6-6-6'],
};

function createSettingsSvg(name, size = 16) {
  const mk = (t, a) => {
    const n = document.createElementNS(SETTINGS_SVG_NS, t);
    for (const [k, v] of Object.entries(a)) n.setAttribute(k, String(v));
    return n;
  };
  const svg = mk('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.85, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  const [d, ...dots] = SETTINGS_ICONS[name] || SETTINGS_ICONS.next;
  svg.appendChild(mk('path', { d }));
  for (const [cx, cy, r] of dots) svg.appendChild(mk('circle', { cx, cy, r, fill: 'currentColor' }));
  return svg;
}

function splitLabelValue(raw, fallbackLabel = '') {
  const clean = String(raw || '').trim();
  const idx = clean.search(/[:：]/);
  if (idx > 0) {
    return {
      label: clean.slice(0, idx).replace(/^切换/, '').trim() || fallbackLabel,
      value: clean.slice(idx + 1).trim(),
    };
  }
  return { label: clean || fallbackLabel, value: '' };
}

export function renderMobileMoreMenu(container, opts = {}) {
  const {
    open = false,
    section = '',
    onSelectSection = null,
    onClose = null,
    activeEngine = 'agy',
    onSelectEngine = null,
    codexAvailability = 'unknown',
    onCheckCodex = null,
    codexDefaultPermMode = 'approval',
    onSelectCodexDefaultPermMode = null,
    codexBusySendMode = 'queue',
    onSelectCodexBusySendMode = null,
    agyBusySendMode = 'queue',
    onSelectAgyBusySendMode = null,
    codexShowThinking = false,
    onToggleCodexShowThinking = null,
    hostLine = '',
    hostOnline = true,
    deviceLine = '',
    role = 'observe',
    presetLabel = '',
    listStyle = 'auto',
    listStyleLabel = '',
    newChatTurboLabel = '',
    newChatTurboEnabled = null,
    themePref = 'auto',
    themeLabel = '',
    paletteId = 'default',
    paletteLabel = '',
    palettePresets = [],
    liquidGlassWanted = null,
    liquidGlassEffective = null,
    liquidGlassFallback = false,
    liquidGlassLevel = 'medium',
    onSelectGlassLevel = null,
    wallpaperId = 'none',
    wallpaperTone = 'balanced',
    wallpaperOpacity = 82,
    wallpaperBlurPx = 0,
    cardRadiusPx = 18,
    surfaceAlpha = 64,
    wallpaperCustomUrl = '',
    projectGapPx = 6,
    brightnessMode = 'system',
    brightnessDelta = 15,
    brightnessFixed = 45,
    brightnessDarkOnly = true,
    systemBrightnessPct = -1,
    systemBrightnessAutomatic = false,
    onSelectBrightnessMode = null,
    onSelectBrightnessDelta = null,
    onSelectBrightnessFixed = null,
    onToggleBrightnessDarkOnly = null,
    customThemes = [],
    activeCustomThemeId = '',
    appearanceRev = null,
    onApplyThemePack = null,
    onApplyCustomTheme = null,
    onSaveCustomTheme = null,
    onDeleteCustomTheme = null,
    onSelectWallpaper = null,
    onSelectWallpaperTone = null,
    onSelectWallpaperOpacity = null,
    onSelectWallpaperBlur = null,
    onSelectCardRadius = null,
    onSelectSurfaceAlpha = null,
    onPickCustomWallpaper = null,
    onSelectProjectGap = null,
    isDarkTheme = true,
    layoutPref = 'auto',
    layoutLabel = '',
    overviewLabel = '查看配额与概览',
    alertLabel = '',
    alertsEnabled = null,
    alertProjectLabel = '',
    alertProjectEnabled = true,
    composerFooterVis = null,
    onToggleComposerFooterItem = null,
    maxAttachments = DEFAULT_MAX_ATTACHMENTS,
    onSelectMaxAttachments = null,
    keepAliveLabel = '',
    keepAliveEnabled = null,
    updateLabel = '',
    nativeVersion = '',
    onReconnectNow = null,
    onToggleKeepAlive = null,
    onCheckForUpdate = null,
    onToggleAlerts = null,
    onToggleAlertProject = null,
    onToggleListStyle = null,
    onToggleNewChatTurboDefault = null,
    onSelectTheme = null,
    onCycleTheme = null,
    onSelectPalette = null,
    onToggleLiquidGlass = null,
    onCycleLayout = null,
    onOpenOverview = null,
    onRefreshAll = null,
    onOpenDownloads = null,
    onOpenNativeSettings = null,
    onUnpair = null,
  } = opts;
  if (!container) return;
  if (!open) {
    if (!container.classList.contains('rc-hidden') || container.childNodes.length > 0) {
      clearNode(container);
      container.classList.add('rc-hidden');
      container.classList.remove('is-entering');
      container.removeAttribute('data-more-sig');
      container.removeAttribute('data-more-sec');
    }
    container.onclick = null;
    container.onpointerdown = null;
    container.__rcDownOnBackdrop = undefined;
    return;
  }

  const wasHidden = container.classList.contains('rc-hidden');
  const hostClean = String(hostLine || '在线').trim();
  const hostBase = hostClean.replace(/\s*·\s*\d+ms\s*$/, '');
  const footerSig = `${composerFooterVis?.context !== false ? 1 : 0}${composerFooterVis?.speed !== false ? 1 : 0}${composerFooterVis?.quota !== false ? 1 : 0}`;
  const tuningSig =
    appearanceRev !== null
      ? `r${appearanceRev}`
      : `${wallpaperTone || 'balanced'}:${wallpaperOpacity}:${wallpaperBlurPx}:${cardRadiusPx}:${surfaceAlpha}:${projectGapPx}:${brightnessMode}:${brightnessDelta}:${brightnessFixed}:${brightnessDarkOnly ? 1 : 0}`;
  const renderSig = [
    section || '',
    activeEngine || 'agy',
    onSelectEngine ? 1 : 0,
    codexAvailability,
    codexDefaultPermMode || 'approval',
    onSelectCodexDefaultPermMode ? 1 : 0,
    codexBusySendMode || 'queue',
    onSelectCodexBusySendMode ? 1 : 0,
    agyBusySendMode || 'queue',
    onSelectAgyBusySendMode ? 1 : 0,
    codexShowThinking ? 1 : 0,
    onToggleCodexShowThinking ? 1 : 0,
    hostBase,
    hostOnline ? 1 : 0,
    deviceLine || '',
    role || '',
    presetLabel || '',
    listStyleLabel || '',
    newChatTurboLabel || '',
    newChatTurboEnabled === null ? '' : newChatTurboEnabled ? 1 : 0,
    themePref || '',
    themeLabel || '',
    paletteId || '',
    paletteLabel || '',
    liquidGlassWanted === null ? '' : liquidGlassWanted ? 1 : 0,
    liquidGlassEffective === null ? '' : liquidGlassEffective ? 1 : 0,
    liquidGlassFallback ? 1 : 0,
    normalizeGlassLevel(liquidGlassLevel),
    wallpaperId || 'none',
    wallpaperCustomUrl ? wallpaperCustomUrl.length : 0,
    activeCustomThemeId || '',
    onSelectBrightnessMode ? 1 : 0,
    normalizeBrightnessMode(brightnessMode),
    brightnessMode === 'delta' ? (systemBrightnessAutomatic ? 'auto' : systemBrightnessPct) : '',
    brightnessDarkOnly ? 1 : 0,
    tuningSig,
    isDarkTheme ? 1 : 0,
    layoutLabel || '',
    overviewLabel || '',
    alertLabel || '',
    alertsEnabled === null ? '' : alertsEnabled ? 1 : 0,
    alertProjectLabel || '',
    alertProjectEnabled ? 1 : 0,
    footerSig,
    keepAliveLabel || '',
    keepAliveEnabled === null ? '' : keepAliveEnabled ? 1 : 0,
    updateLabel || '',
    nativeVersion || '',
    onReconnectNow ? 1 : 0,
    onOpenDownloads ? 1 : 0,
    onOpenNativeSettings ? 1 : 0,
    onUnpair ? 1 : 0,
  ].join('\u001f');

  if (!wasHidden && container.getAttribute('data-more-sig') === renderSig && container.childNodes.length > 0) {
    const hostEl = container.querySelector('.rc-more-hero-host');
    if (hostEl && hostEl.textContent !== hostClean) hostEl.textContent = hostClean;
    return;
  }

  const prevSection = container.getAttribute('data-more-sec') || '';
  const sameSection = !wasHidden && prevSection === (section || '');
  const prevBodyTop = sameSection ? container.querySelector('.rc-more-body')?.scrollTop || 0 : 0;
  const prevStrips = sameSection ? Array.from(container.querySelectorAll('.rc-tp-strip'), (n) => n.scrollLeft || 0) : [];

  clearNode(container);
  container.setAttribute('data-more-sig', renderSig);
  container.setAttribute('data-more-sec', section || '');
  container.classList.remove('rc-hidden');
  container.classList.toggle('is-entering', wasHidden);
  container.onpointerdown = (ev) => {
    container.__rcDownOnBackdrop = ev.target === container;
  };
  container.onclick = (ev) => {
    const downOnBackdrop = container.__rcDownOnBackdrop;
    container.__rcDownOnBackdrop = undefined;
    if (ev.target === container && downOnBackdrop !== false) onClose?.();
  };

  const navigateSection = (nextSection) => {
    if (typeof onSelectSection === 'function') {
      onSelectSection(nextSection);
    } else {
      renderMobileMoreMenu(container, { ...opts, section: nextSection });
    }
  };

  const stop = (fn) => (ev) => { ev?.stopPropagation?.(); fn?.(); };
  const rowMain = (t, d) => span('rc-more-row-main', null, null, span('rc-more-row-title', t), d ? span('rc-more-row-desc', d) : null);
    const rowTrail = (v) => span('rc-more-row-trail', null, null, v ? span('rc-more-val', v) : null, span('rc-more-chev', null, null, createSettingsSvg('next', 14)));
  const mkIconBadge = (iconName, tone = 'neutral') => span('rc-more-ico-badge', null, { 'data-tone': tone }, createSettingsSvg(iconName, 16));
  const mkSwitchRow = (title, checked, handler, { desc = '' } = {}) =>
    btn('rc-more-item rc-more-row', null, stop(handler), { role: 'switch', 'aria-checked': checked ? 'true' : 'false' }, rowMain(title, desc), span('rc-switch', null, { 'data-checked': checked ? 'true' : 'false', 'aria-hidden': 'true' }, span('rc-switch-thumb')));
  const mkSelectRow = (label, value, handler, { desc = '' } = {}) =>
    btn('rc-more-item rc-more-row', null, stop(handler), null, rowMain(label, desc), rowTrail(value));
  const mkActionRow = (title, handler, { icon = '', tone = 'neutral', badge = '', danger = false, desc = '' } = {}) =>
    btn(danger ? 'rc-more-item rc-more-row is-danger' : 'rc-more-item rc-more-row', null, stop(handler), null, icon ? mkIconBadge(icon, danger ? 'danger' : tone) : null, rowMain(title, desc), rowTrail(badge));
  const mkDirRow = ({ id, icon, tone, title, sub }) =>
    btn('rc-more-dir-item', null, stop(() => navigateSection(id)), { 'data-more-section': id }, mkIconBadge(icon, tone), span('rc-more-dir-main', null, null, span('rc-more-dir-title', title), span('rc-more-dir-sub', sub)), span('rc-more-dir-arrow', null, null, createSettingsSvg('next', 15)));

  const footerVis = {
    context: composerFooterVis?.context !== false,
    speed: composerFooterVis?.speed !== false,
    quota: composerFooterVis?.quota !== false,
  };
  const normMaxAtt = normalizeMaxAttachments(maxAttachments);
  const footerVisParts = [
    footerVis.context ? '上下文' : '',
    footerVis.speed ? '速度' : '',
    footerVis.quota ? '额度' : '',
    onSelectMaxAttachments ? `附件 ${normMaxAtt}` : '',
  ].filter(Boolean);
  const footerVisSub = footerVisParts.length > 0 ? footerVisParts.join(' · ') : '仅模型';

  const listStyleKv = splitLabelValue(listStyleLabel, '列表风格');
  const themeKv = splitLabelValue(themeLabel, '外观主题');
  const layoutKv = splitLabelValue(layoutLabel, '视图模式');
  const alertOn = alertsEnabled !== null ? Boolean(alertsEnabled) : !/已关闭/.test(alertLabel || '');
  const projOn = alertProjectLabel ? !/已关闭/.test(alertProjectLabel) : Boolean(alertProjectEnabled);
  const turboOn = newChatTurboEnabled !== null ? Boolean(newChatTurboEnabled) : /开启/.test(newChatTurboLabel || '');
  const keepAliveOn = keepAliveEnabled !== null ? Boolean(keepAliveEnabled) : !/已关闭/.test(keepAliveLabel || '');

  const mkSegRow = (title, desc, ariaLabel, optsList, curVal, attrKey, onSelect, cols2 = false) =>
    div(
      'rc-more-seg-block',
      div('rc-more-row-title', title),
      desc ? div('rc-more-row-desc', desc) : null,
      el(
        'div',
        { className: cols2 ? 'rc-theme-seg is-cols-2' : 'rc-theme-seg', role: 'radiogroup', 'aria-label': ariaLabel },
        ...optsList.map(([id, label]) =>
          btn('rc-theme-seg-btn', label, stop(() => onSelect?.(id)), { role: 'radio', 'aria-checked': curVal === id ? 'true' : 'false', [attrKey]: id })
        )
      )
    );
  const mkThemeSegmentRow = () =>
    mkSegRow('主题', '', '主题切换', [['auto', '跟随系统'], ['light', '浅色'], ['dark', '深色']], themePref === 'light' || themePref === 'dark' ? themePref : 'auto', 'data-theme-opt', onSelectTheme);

  const appearancePrimary = [
    onSelectTheme
      ? mkThemeSegmentRow()
      : themeLabel && onCycleTheme
        ? mkSelectRow(themeKv.label, themeKv.value, onCycleTheme)
        : null,
    paletteLabel && onSelectPalette && Array.isArray(palettePresets) && palettePresets.length > 0
      ? mkSelectRow('配色主题', paletteLabel, () => navigateSection('palette'))
      : null,
    listStyleLabel && onToggleListStyle ? mkSelectRow(listStyleKv.label, listStyleKv.value, onToggleListStyle) : null,
    layoutLabel && onCycleLayout ? mkSelectRow(layoutKv.label, layoutKv.value, onCycleLayout) : null,
  ].filter(Boolean);

  const glassOnForSwitch = liquidGlassWanted !== null ? Boolean(liquidGlassWanted) : true;
  const activeGlassLevel = normalizeGlassLevel(liquidGlassLevel);
  const activeGlassMeta = GLASS_LEVELS.find((x) => x.id === activeGlassLevel) || GLASS_LEVELS[1];
  const glassSummaryText =
    liquidGlassWanted !== null
      ? liquidGlassEffective === false && liquidGlassWanted
        ? '液态玻璃 关'
        : glassOnForSwitch
          ? `液态玻璃 开·${activeGlassMeta.label}`
          : '液态玻璃 关'
      : '';
  const appearanceGlassCard =
    onToggleLiquidGlass && liquidGlassWanted !== null
      ? [
          mkSwitchRow('液态玻璃', glassOnForSwitch, onToggleLiquidGlass, {
            desc: '顶栏、底栏、输入区、卡片和弹窗使用半透明毛玻璃效果。',
          }),
          glassOnForSwitch && onSelectGlassLevel
            ? div(
                'rc-more-seg-block',
                div('rc-range-head', span('rc-more-row-title', '液态效果强度'), span('rc-range-val', activeGlassMeta.hint)),
                el(
                  'div',
                  { className: 'rc-theme-seg', role: 'radiogroup', 'aria-label': '液态效果强度' },
                  ...GLASS_LEVELS.map((opt) =>
                    btn('rc-theme-seg-btn', opt.label, stop(() => onSelectGlassLevel(opt.id)), { role: 'radio', 'aria-checked': activeGlassLevel === opt.id ? 'true' : 'false', 'data-glass-level-opt': opt.id })
                  )
                )
              )
            : null,
          div('rc-more-card-note', liquidGlassFallback ? '设备不支持模糊或开启了“降低透明度”，已按关闭显示。' : '低档 (8px) 省电、中档 (16px) 均衡、高档 (26px) 质感强。'),
        ].filter(Boolean)
      : [];

  const paletteItems =
    onSelectPalette && Array.isArray(palettePresets) && palettePresets.length > 0
      ? palettePresets.map((preset) => {
          const active = preset.id === paletteId;
          const sw = isDarkTheme ? preset.swatches?.dark : preset.swatches?.light;
          return btn(
            'rc-more-item rc-more-row',
            null,
            stop(() => onSelectPalette(preset.id)),
            { 'aria-pressed': active ? 'true' : 'false' },
            sw
              ? span('rc-palette-swatches', null, { 'aria-hidden': 'true' }, ...['bg', 'surface', 'accent'].map((k) => el('span', { className: 'rc-palette-dot', style: { backgroundColor: sw[k] } })))
              : null,
            rowMain(preset.name, preset.tagline || ''),
            active ? span('rc-palette-check', '✓', { 'aria-hidden': 'true' }) : null
          );
        })
      : [];

  const wpLabel = getWallpaperSummaryLabel(wallpaperId);
  const wpSub = wallpaperId && wallpaperId !== 'none' ? `${wpLabel} · ${getWallpaperToneLabel(wallpaperTone, wallpaperOpacity)}` : wpLabel;
  const explicitCustomId =
    activeCustomThemeId && (customThemes || []).some((t) => t.id === activeCustomThemeId) ? activeCustomThemeId : '';
  const activeCustomId =
    explicitCustomId ||
    matchCustomTheme(
      {
        themePref,
        palettePref: paletteId,
        listStyle,
        layoutPref,
        liquidGlassPref: liquidGlassWanted !== false,
        liquidGlassLevel: activeGlassLevel,
        wallpaperId,
        wallpaperCustomUrl,
        wallpaperOpacity,
        wallpaperBlurPx,
        cardRadiusPx,
        surfaceAlpha,
        projectGapPx,
        brightnessMode,
        brightnessDelta,
        brightnessFixed,
        brightnessDarkOnly,
        composerFooterVis: footerVis,
      },
      customThemes
    );
  const activePackId = activeCustomId ? '' : matchVisualThemePack({ themePref, palettePref: paletteId, wallpaperId });
  const themePackBlock = buildThemePackStrip({ activePackId, onApplyThemePack });
  const appearanceThemePackGroup = themePackBlock ? [themePackBlock] : [];
  const customThemeBlock = buildCustomThemeBlock({
    customThemes,
    activeCustomId,
    onApplyCustomTheme,
    onSaveCustomTheme,
    onDeleteCustomTheme,
  });
  const appearanceCustomThemeGroup = customThemeBlock ? [customThemeBlock] : [];
  const wallpaperGroups =
    onSelectWallpaper
      ? buildWallpaperPickerGroups({
          wallpaperId,
          wallpaperTone,
          wallpaperOpacity,
          wallpaperBlurPx,
          wallpaperCustomUrl,
          onSelectWallpaper,
          onSelectTone: onSelectWallpaperTone,
          onSelectOpacity: onSelectWallpaperOpacity,
          onSelectBlur: onSelectWallpaperBlur,
          onPickCustomFile: onPickCustomWallpaper,
        })
      : [];

  const appearanceBrightnessGroup = buildAppBrightnessBlocks({
    brightnessMode,
    brightnessDelta,
    brightnessFixed,
    brightnessDarkOnly,
    isDarkTheme,
    systemBrightnessPct,
    systemBrightnessAutomatic,
    onSelectMode: onSelectBrightnessMode,
    onSelectDelta: onSelectBrightnessDelta,
    onSelectFixed: onSelectBrightnessFixed,
    onToggleDarkOnly: onToggleBrightnessDarkOnly,
  });

  const appearanceTuningGroup = buildAppearanceTuningBlocks({
    wallpaperId,
    wallpaperCustomUrl,
    cardRadiusPx,
    surfaceAlpha,
    projectGapPx,
    onSelectCardRadius,
    onSelectSurfaceAlpha,
    onSelectProjectGap,
  });

  const appearanceSecondary = [
    onSelectWallpaper
      ? mkDirRow({
          id: 'wallpaper',
          icon: 'appearance',
          tone: 'teal',
          title: '背景壁纸',
          sub: wpSub,
        })
      : null,
    onToggleComposerFooterItem || onSelectMaxAttachments
      ? mkDirRow({
          id: 'composerFooter',
          icon: 'composerFooter',
          tone: 'accent',
          title: '输入框底栏显示',
          sub: footerVisSub,
        })
      : null,
    onOpenOverview ? mkActionRow(overviewLabel || '查看配额与概览', onOpenOverview, { icon: 'overview', tone: 'blue' }) : null,
  ].filter(Boolean);

  const composerFooterItems = onToggleComposerFooterItem
    ? [
        ['context', '显示上下文占用', '输入框底部的窗口占比环形进度'],
        ['speed', '显示 Token 速度', '当前会话输出速率（tok/s）'],
        ['quota', '显示剩余额度', '5 小时与周限额胶囊'],
      ].map(([k, title, desc]) => mkSwitchRow(title, footerVis[k], () => onToggleComposerFooterItem(k), { desc }))
    : [];
  const maxAttSlider = buildMaxAttachmentsBlock({ maxAttachments: normMaxAtt, onSelectMaxAttachments });
  const composerAttachmentsGroup = maxAttSlider
    ? [maxAttSlider, div('rc-more-card-note', '控制单条消息最多附带的图片/文件数量（默认 6 个，上限 12 个）；配置随自定义主题保存。')]
    : [];

  const notificationItems = [
    alertLabel && onToggleAlerts
      ? mkSwitchRow('完成与审批提醒', alertOn, onToggleAlerts, { desc: '任务结束或需确认操作时推送提醒' })
      : null,
    alertProjectLabel && onToggleAlertProject
      ? mkSwitchRow('通知显示项目名', projOn, onToggleAlertProject, { desc: '关闭后省略项目名及括号' })
      : null,
  ].filter(Boolean);

  const isCodexEng = activeEngine === 'codex';
  const codexPerm = codexDefaultPermMode === 'full-access' ? 'full-access' : 'approval';
  const codexBusy = codexBusySendMode === 'steer' ? 'steer' : 'queue';
  const agyBusy = agyBusySendMode === 'steer' ? 'steer' : 'queue';
  const sessionPrimary = [
    isCodexEng
      ? mkSegRow('新会话默认权限', '控制新创建 Codex 会话的默认审批与沙箱策略', '新会话默认权限', [['approval', '请求批准'], ['full-access', '完全权限']], codexPerm, 'data-codex-perm-opt', onSelectCodexDefaultPermMode, true)
      : null,
    isCodexEng
      ? mkSegRow('忙时发送方式', 'Codex 轮次运行中发送消息时的默认处理策略', '忙时发送方式', [['queue', '排队'], ['steer', '立即引导']], codexBusy, 'data-codex-busy-opt', onSelectCodexBusySendMode, true)
      : onSelectAgyBusySendMode
        ? mkSegRow('忙时发送方式', '任务运行中发消息的默认策略（单会话可独立切换）', 'AGY 忙时发送方式', [['queue', '排队'], ['steer', '立即发送']], agyBusy, 'data-agy-busy-opt', onSelectAgyBusySendMode, true)
        : null,
    isCodexEng && onToggleCodexShowThinking
      ? mkSwitchRow('显示思考过程', Boolean(codexShowThinking), onToggleCodexShowThinking, {
          desc: '关闭时隐藏思考正文，仅在思考中提示状态；开启后保留独立思考折叠区',
        })
      : null,
    !isCodexEng && newChatTurboLabel && onToggleNewChatTurboDefault
      ? mkSwitchRow('新会话默认确认 TURBO', turboOn, onToggleNewChatTurboDefault, {
          desc: '新建会话时免去每次手动勾选确认',
        })
      : null,
    onRefreshAll ? mkActionRow('刷新全部数据', onRefreshAll, { icon: 'refresh', tone: 'blue' }) : null,
  ].filter(Boolean);

  const sessionDanger = onUnpair
    ? [mkActionRow('解除并重新配对', onUnpair, { icon: 'unpair', danger: true, desc: '清除当前设备密钥并返回扫码页' })]
    : [];

  const nativePrimary = [
    keepAliveLabel && onToggleKeepAlive
      ? mkSwitchRow('后台常驻监听', keepAliveOn, onToggleKeepAlive, { desc: '切后台或锁屏后实时接收通知与状态' })
      : null,
    onOpenNativeSettings
      ? mkActionRow('原生应用设置', onOpenNativeSettings, { icon: 'appearance', tone: 'neutral', desc: '服务器地址与 WebView 缓存' })
      : null,
    updateLabel && onCheckForUpdate
      ? mkActionRow('检查 App 更新', onCheckForUpdate, {
          icon: 'update',
          tone: 'teal',
          badge: nativeVersion ? `v${nativeVersion}` : '',
        })
      : null,
  ].filter(Boolean);

  const appearanceSub =
    [themeKv.value, paletteLabel, glassSummaryText || layoutKv.value].filter(Boolean).join(' · ') || '列表、外观与视图';
  const notificationSub = alertLabel
    ? alertOn
      ? projOn
        ? '已开启 · 含项目名'
        : '已开启 · 仅会话名'
      : '已关闭'
    : '提醒与格式设置';
  const sessionSub = isCodexEng
    ? `${codexPerm === 'full-access' ? '完全权限' : '请求批准'} · ${codexBusy === 'steer' ? '忙时立即引导' : '忙时排队'}`
    : [
        onSelectAgyBusySendMode ? (agyBusy === 'steer' ? '忙时立即发送' : '忙时排队') : '',
        newChatTurboLabel ? (turboOn ? '默认 TURBO' : '安全确认') : '配对管理',
      ]
        .filter(Boolean)
        .join(' · ') || '数据刷新与配对管理';
  const nativeSub = nativeVersion ? `v${nativeVersion} · 后台监听 / 更新` : '保活、服务器与更新';

  const categories = [
    appearanceThemePackGroup.length > 0 || appearanceCustomThemeGroup.length > 0 || appearancePrimary.length > 0 || appearanceBrightnessGroup.length > 0 || appearanceGlassCard.length > 0 || appearanceTuningGroup.length > 0 || appearanceSecondary.length > 0
      ? {
          id: 'appearance',
          icon: 'appearance',
          tone: 'accent',
          title: '显示与界面',
          sub: appearanceSub,
          groups: [appearanceThemePackGroup, appearanceCustomThemeGroup, appearancePrimary, appearanceBrightnessGroup, appearanceGlassCard, appearanceTuningGroup, appearanceSecondary].filter((g) => g.length > 0),
        }
      : null,
    notificationItems.length > 0
      ? {
          id: 'notifications',
          icon: 'notifications',
          tone: 'amber',
          title: '通知与提醒',
          sub: notificationSub,
          groups: [notificationItems],
          notifPreview: projOn ? '任务优化方案..(alpha.) · 已完成全部修复' : '任务优化方案.. · 已完成全部修复',
        }
      : null,
    sessionPrimary.length > 0 || sessionDanger.length > 0
      ? {
          id: 'session',
          icon: 'session',
          tone: 'teal',
          title: '会话与安全',
          sub: sessionSub,
          groups: [sessionPrimary, sessionDanger].filter((g) => g.length > 0),
        }
      : null,
    nativePrimary.length > 0
      ? {
          id: 'native',
          icon: 'native',
          tone: 'blue',
          title: '原生应用',
          sub: nativeSub,
          groups: [nativePrimary],
        }
      : null,
  ].filter(Boolean);

  const activeCat =
    section === 'composerFooter' && (composerFooterItems.length > 0 || composerAttachmentsGroup.length > 0)
      ? {
          id: 'composerFooter',
          parentId: 'appearance',
          title: '输入框底栏显示',
          groups: [composerFooterItems, composerAttachmentsGroup].filter((g) => g.length > 0),
          hint: '模型切换胶囊固定显示，底栏指标与附件上限会随自定义主题自动保存。',
        }
      : section === 'palette' && paletteItems.length > 0
        ? {
            id: 'palette',
            parentId: 'appearance',
            title: '配色主题',
            groups: [paletteItems],
            hint: '每套配色支持浅色、深色与自动适配，不改变功能布局。',
          }
        : section === 'wallpaper' && wallpaperGroups.length > 0
          ? {
              id: 'wallpaper',
              parentId: 'appearance',
              title: '背景壁纸',
              groups: wallpaperGroups,
              hint: '支持默认光斑、10 张内置壁纸或自定义图片；切换实时生效并校准对比度。',
            }
          : section
            ? categories.find((c) => c.id === section) || null
            : null;

  const sheet = el('div', { className: 'rc-more-sheet', onClick: (ev) => ev?.stopPropagation?.() }, div('rc-more-grabber', null));
  const closeMenuBtn = onClose ? btn('rc-more-close-btn', '×', stop(onClose), { 'aria-label': '关闭设置' }) : null;

  if (activeCat) {
    sheet.appendChild(
      div(
        'rc-more-subhead',
        btn('rc-more-back-btn', null, stop(() => navigateSection(activeCat.parentId || '')), { 'aria-label': '返回上一级设置' }, createSettingsSvg('back', 15), span('', '返回')),
        span('rc-more-subtitle', activeCat.title),
        closeMenuBtn || span('rc-more-head-spacer')
      )
    );
    const body = div('rc-more-body');
    for (const grp of activeCat.groups) body.appendChild(div('rc-more-group', ...grp));
    if (activeCat.notifPreview) {
      body.appendChild(
        div(
          'rc-more-preview-card',
          div('rc-more-preview-head', createSettingsSvg('notifications', 13), span('', '通知样式预览'), span('rc-more-preview-time', '刚刚')),
          div('rc-more-preview-title', '✓ 任务已完成'),
          div('rc-more-preview-body rc-more-hint', activeCat.notifPreview)
        )
      );
    }
    if (activeCat.hint) body.appendChild(div('rc-more-hint-note', activeCat.hint));
    sheet.appendChild(body);
    container.appendChild(sheet);
    if (sameSection) {
      if (prevBodyTop) body.scrollTop = prevBodyTop;
      if (prevStrips.length) {
        const strips = sheet.querySelectorAll('.rc-tp-strip');
        prevStrips.forEach((left, i) => { if (left && strips[i]) strips[i].scrollLeft = left; });
      }
    }
    return;
  }

  // Root settings view: sleek header + status hero card + grouped directory
  const isOffline = !hostOnline || /离线/.test(hostClean);
  sheet.appendChild(div('rc-more-root-head', span('rc-more-root-title', '设置'), closeMenuBtn));

  const body = div('rc-more-body');
  body.appendChild(
    div(
      'rc-more-hero',
      div('rc-more-hero-top', span('rc-more-hero-status', null, null, span('rc-more-status-dot', null, { 'data-online': isOffline ? 'false' : 'true' }), span('rc-more-hero-host', hostClean)), span('rc-more-role-pill', String(role || 'observe').toUpperCase())),
      div('rc-more-hero-tags', deviceLine ? span('rc-more-tag', deviceLine) : null, presetLabel ? span('rc-more-tag', presetLabel, { 'data-tone': /TURBO/i.test(presetLabel) ? 'warn' : 'neutral' }) : null)
    )
  );

  if (typeof onSelectEngine === 'function') {
    const ready = codexAvailability === 'ready';
    const checking = codexAvailability === 'checking';
    const disconnected = codexAvailability === 'disconnected';
    const disabled = codexAvailability === 'disabled';
    const curEngine = ready && activeEngine === 'codex' ? 'codex' : 'agy';
    const message = {
      offline: '尚未连接 Codex 桌面端。可让 AGY 帮你开启电脑上的 CDP 调试连接。',
      disabled: '当前网关未启用 Codex 引擎。可让 AGY 检查网关设置和桌面端连接。',
      disconnected: '请先连接 AGY Studio 网关，再检测 Codex。',
      checking: '正在检测 Codex 桌面端…',
      error: '暂时无法检测 Codex，请稍后重试。',
    }[codexAvailability] || '尚未确认 Codex 连接。开启桌面端 CDP 后即可切换。';
    const prompt = [
      '请帮我在这台电脑上连接 AGY Studio 和 Codex 桌面端。',
      disabled ? '请先检查 AGY Studio 网关是否启用了 Codex 引擎。' : '',
      '检查 Codex 桌面端是否运行，以及 AGY Studio 能否连接它的 CDP。',
      '如果尚未开启，请用适合本机的方式启用 CDP，仅允许本机回环地址访问，不开放局域网或公网端口。',
      '如需退出程序、重启服务或修改启动设置，请先说明影响并等我确认。最后验证连接，告诉我如何在手机上切换。',
    ].filter(Boolean).join('');
    const promptBox = el('textarea', {
      className: 'rc-modal-textarea rc-hidden', rows: 5, readonly: true,
      'aria-label': '给 AGY 的提示词', value: prompt,
    });
    const note = div('rc-codex-setup-note', ready ? '切换后顶栏、项目、会话与概览独立显示。' : message);
    note.setAttribute('role', 'status');
    const showPrompt = () => {
      setHidden(promptBox, false);
      promptBox.focus();
      promptBox.select();
    };
    const setup = !ready && !disconnected && !checking;
    const copy = btnSm('rc-codex-setup-copy', '复制给 AGY 的提示词', stop(async () => {
      const ok = await copyPlainText(prompt);
      note.textContent = ok ? '已复制。请粘贴到 AGY 会话中，完成后点「重新检测」。' : '请长按下方文字复制，再粘贴到 AGY 会话中。';
      if (!ok) showPrompt();
    }));
    const check = btnSm('rc-codex-setup-check', '重新检测', stop(() => onCheckCodex?.()));
    const options = [['agy', 'AGY'], ['codex', ready ? 'Codex' : checking ? 'Codex · 检测中' : 'Codex · 如何开启']];
    body.appendChild(div('rc-more-group', div('rc-more-seg-block',
      div('rc-range-head', span('rc-more-row-title', '工作引擎'), span('rc-range-val',
        ready ? (curEngine === 'codex' ? 'Codex 独立模式' : 'AGY 独立模式') : '当前使用 AGY')),
      el('div', { className: 'rc-engine-seg', role: 'radiogroup', 'aria-label': '工作引擎切换' },
        ...options.map(([id, label]) => {
          const help = id === 'codex' && !ready;
          return btn('rc-engine-seg-btn', label, stop(() => help ? showPrompt() : onSelectEngine(id)), {
            role: 'radio', 'aria-checked': curEngine === id ? 'true' : 'false', 'data-engine-opt': id, disabled: help && !setup,
          });
        })),
      note,
      setup ? div('rc-codex-setup-actions', copy, onCheckCodex ? check : null) : null,
      setup ? promptBox : null
    )));
  }

  if (onOpenDownloads) body.appendChild(div('rc-more-group', mkActionRow('下载管理', onOpenDownloads, { icon: 'downloads', tone: 'accent', desc: '下载进度与本地文件' })));
  if (onReconnectNow) body.appendChild(div('rc-more-group', mkActionRow('立即重新连接', onReconnectNow, { icon: 'reconnect', tone: 'amber', desc: '重连网关 WebSocket' })));
  if (categories.length > 0) body.appendChild(div('rc-more-group', ...categories.map((cat) => mkDirRow(cat))));
  if (onRefreshAll) body.appendChild(div('rc-more-group', mkActionRow('刷新全部数据', onRefreshAll, { icon: 'refresh', tone: 'blue' })));

  sheet.appendChild(body);
  container.appendChild(sheet);
  if (sameSection && prevBodyTop) body.scrollTop = prevBodyTop;
}

const convoActionDom = new WeakMap();

export function renderConvoActionSheet(
  container,
  {
    open = false,
    convo = null,
    engine = 'agy',
    projects = [],
    canWrite = false,
    online = false,
    busy = false,
    confirmArchive = false,
    confirmDelete = false,
    isUnread = false,
    renameMode = false,
    renameValue = '',
    moveProjectMode = false,
    onTogglePin = null,
    onToggleUnread = null,
    onStartRename = null,
    onRenameInput = null,
    onCommitRename = null,
    onCancelRename = null,
    onStartMoveProject = null,
    onCommitMoveProject = null,
    onCancelMoveProject = null,
    onFork = null,
    onCopyId = null,
    onCopyCwd = null,
    onCopyTranscript = null,
    onArchive = null,
    onDelete = null,
    onClose = null,
  } = {}
) {
  if (!container) return;
  if (!open || !convo || !convo.id) {
    if (convoActionDom.has(container) || container.childNodes.length > 0) {
      clearNode(container);
      convoActionDom.delete(container);
    }
    container.classList.add('rc-hidden');
    return;
  }
  container.classList.remove('rc-hidden');

  const canMutate = Boolean(canWrite && online && !busy);
  const titleText = convo.title || convo.summary || convo.id.slice(0, 12);
  const mutateHint = !canWrite ? '仅协作 (steer) 角色可操作' : !online ? '桌面宿主离线' : '';
  const closeSheet = (ev) => { if (ev.target === container && !busy) onClose?.(); };
  const mkCard = (ariaLabel, title, sub, ...body) =>
    el(
      'div',
      { className: 'rc-convo-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': ariaLabel, onClick: (ev) => ev?.stopPropagation?.() },
      div('rc-convo-sheet-head', sub ? div('rc-convo-sheet-meta', div('rc-convo-sheet-title', title), div('rc-mono rc-convo-sheet-cid', sub)) : div('rc-convo-sheet-title', title), btn('rc-icon-btn', '×', () => onClose?.(), { 'aria-label': '关闭' })),
      ...body
    );

  if (renameMode) {
    let dom = convoActionDom.get(container);
    if (!dom || dom.mode !== 'rename' || dom.cid !== convo.id) {
      clearNode(container);
      const input = el('input', { type: 'text', className: 'rc-rename-input', maxlength: '160', placeholder: '输入新的会话标题…', value: renameValue, onInput: (ev) => onRenameInput?.(ev.target.value) });
      input.addEventListener('keydown', (ev) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === 'Enter') { ev.preventDefault(); onCommitRename?.(input.value); }
        else if (ev.key === 'Escape') { ev.preventDefault(); onCancelRename?.(); }
      });
      const saveBtn = btnSm('is-primary rc-rename-save', busy ? '保存中…' : '保存', (ev) => { ev?.stopPropagation?.(); onCommitRename?.(input.value); }, { disabled: !canMutate || !String(renameValue || '').trim(), onMousedown: (ev) => ev?.preventDefault?.() });
      const cancelBtn = btnSm('', '取消', () => onCancelRename?.(), { disabled: Boolean(busy) });
      container.onclick = closeSheet;
      container.appendChild(mkCard('重命名会话', '重命名对话', '', input, div('rc-convo-sheet-foot', cancelBtn, saveBtn)));
      dom = { mode: 'rename', cid: convo.id, input, saveBtn, cancelBtn };
      convoActionDom.set(container, dom);
      setTimeout(() => { try { input.focus(); input.select(); } catch {} }, 0);
    } else {
      if (dom.input.value !== renameValue && document.activeElement !== dom.input) dom.input.value = renameValue;
      dom.saveBtn.textContent = busy ? '保存中…' : '保存';
      dom.saveBtn.disabled = !canMutate || !String(renameValue || '').trim();
      dom.cancelBtn.disabled = Boolean(busy);
    }
    return;
  }

  convoActionDom.delete(container);
  clearNode(container);
  container.onclick = closeSheet;

  const isCodexEngine = engine === 'codex';
  const mkItem = (act, ico, label, onClick, { danger = false, mut = false, trail = null, attrs = null } = {}) =>
    btn(`rc-convo-sheet-item${danger ? ' is-danger' : ''}`, null, onClick, { 'data-act': act, disabled: mut ? !canMutate : false, ...(mut && mutateHint ? { title: mutateHint } : {}), ...attrs }, span('rc-convo-sheet-ico', ico), span('rc-convo-sheet-label', label), trail);
  const hintNode = mutateHint ? div('rc-convo-sheet-hint', mutateHint) : null;

  if (isCodexEngine && moveProjectMode) {
    const curPid = String(convo.projectId || '').trim();
    const list = [{ id: '', ico: '⊘', label: '移出当前项目（无项目归属）' }, ...(Array.isArray(projects) ? projects : []).filter((p) => p?.id).map((p) => ({ id: p.id, ico: '📁', label: p.name || p.id }))];
    container.appendChild(
      mkCard(
        '移动到项目', '移动到项目', titleText,
        div('rc-convo-sheet-scroll', div('rc-convo-sheet-list', ...list.map((p) => mkItem('move-project-item', p.ico, p.label, () => onCommitMoveProject?.(p.id), { mut: true, attrs: { 'data-project-id': p.id, 'aria-current': curPid === p.id ? 'true' : 'false' }, trail: curPid === p.id ? span('rc-convo-sheet-check', '✓') : null })))),
        hintNode,
        div('rc-convo-sheet-foot', btnSm('', '返回', () => onCancelMoveProject?.(), { 'data-act': 'move-project-back', disabled: Boolean(busy) }))
      )
    );
    return;
  }

  const codexUnread = Boolean(isUnread ?? convo.unread);
  const bodyEl = isCodexEngine
    ? div(
        'rc-convo-sheet-scroll',
        ...[
          [['rename', '✎', '重命名', () => onStartRename?.(), { mut: true }], ['pin', '📌', convo.pinned ? '取消置顶' : '置顶对话', () => onTogglePin?.(), { mut: true }], ['unread', codexUnread ? '✓' : '●', codexUnread ? '标记为已读' : '标记为未读', () => onToggleUnread?.(!codexUnread), { mut: true }], ['move-project', '📁', '移动到项目', () => onStartMoveProject?.(), { mut: true, trail: span('rc-convo-sheet-chev', '›') }]],
          [['fork', '⎇', '分支对话', () => onFork?.(), { mut: true }]],
          [['copy-transcript', '📄', '复制对话内容 (Markdown)', () => onCopyTranscript?.()], ...(String(convo.cwd || '').trim() ? [['copy-cwd', '📂', '复制工作目录', () => onCopyCwd?.()]] : []), ['copy-id', '🔗', '复制深度链接', () => onCopyId?.()]],
          [['archive', '🗄', confirmArchive ? '确认归档？' : '归档对话', () => onArchive?.(), { mut: true, danger: confirmArchive }], ['delete', '🗑', confirmDelete ? '确认永久删除？（不可恢复）' : '永久删除', () => onDelete?.(), { mut: true, danger: true }]],
        ].map((grp) => div('rc-convo-sheet-list', ...grp.map((args) => mkItem(...args))))
      )
    : div(
        'rc-convo-sheet-list',
        mkItem('pin', '📌', convo.pinned ? '取消置顶' : '置顶对话', () => onTogglePin?.(), { mut: true }),
        mkItem('rename', '✎', '重命名', () => onStartRename?.(), { mut: true }),
        mkItem('copy-id', '⧉', '复制对话 ID', () => onCopyId?.()),
        mkItem('copy-transcript', '📄', '复制对话内容 (Markdown)', () => onCopyTranscript?.()),
        div('rc-more-divider'),
        mkItem('archive', '🗄', confirmArchive ? '再次点击确认归档' : '归档对话', () => onArchive?.(), { mut: true, danger: confirmArchive })
      );

  container.appendChild(mkCard('会话操作栏', titleText, convo.id, bodyEl, hintNode));
}
