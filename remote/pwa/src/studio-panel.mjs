/**
 * AGY Studio Remote PWA — Studio v1.3 Status Strip, Projects & Worktrees Drawer,
 * Interrupted-Task Silent Resume Banner, and Opus Gate Proposal Card.
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { appendNodes, clearNode, el } from './ui-helpers.mjs';
import {
  GLASS_LEVELS,
  buildAppearanceTuningBlocks,
  buildCustomThemeBlock,
  buildThemePackStrip,
  buildWallpaperPickerGroups,
  getWallpaperSummaryLabel,
  getWallpaperToneLabel,
  matchCustomTheme,
  matchVisualThemePack,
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
    el(
      'div',
      { className: 'rc-studio-card-head' },
      el('span', { className: 'rc-resume-title', text: `▶ ${formatResumeReason(resumeState.reason)}` }),
      el('span', { className: 'rc-pill rc-resume-step-pill', 'data-tone': 'warn', text: `step #${resumeState.lastIdx}` })
    ),
    hint ? el('div', { className: 'rc-convo-meta', text: hint }) : null,
    el(
      'div',
      { className: 'rc-dock-group rc-resume-actions' },
      el('button', {
        type: 'button',
        className: 'rc-btn is-sm is-primary',
        disabled,
        text: busy ? '续跑发送中…' : '▶ 静默续跑 (Resume)',
        onClick: () => onResume?.(resumeState),
      })
    )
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
  if (!prop || !prop.id || studioPrefs?.opusGateMode === 'off') {
    container.classList.add('rc-hidden');
    return;
  }
  container.classList.remove('rc-hidden');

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
        el('button', {
          type: 'button',
          className: 'rc-btn is-sm is-primary rc-opus-review-btn',
          disabled: busy || !online,
          text: busy ? '处理中…' : `发起 ${primaryLabel} 审查`,
          onClick: () => onReview?.(prop, selectedModel),
        }),
        el('button', {
          type: 'button',
          className: 'rc-btn is-sm rc-opus-alt-btn',
          disabled: busy || !online,
          text: busy ? '处理中…' : `改用 ${altLabel}`,
          onClick: () => onReview?.(prop, altModel),
        })
      );
    }
    actions.push(
      el('button', {
        type: 'button',
        className: 'rc-btn is-sm rc-opus-dismiss-btn',
        disabled: busy,
        text: busy ? '处理中…' : '忽略',
        onClick: () => onDismiss?.(prop),
      })
    );
  }

  appendNodes(
    container,
    el(
      'div',
      { className: 'rc-studio-card-head' },
      el('span', { text: `✦ ${formatOpusKindLabel(prop.kind || prop.trigger)}` }),
      el('span', { className: 'rc-pill', 'data-tone': primaryBlocked ? 'danger' : 'info', text: primaryLabel })
    ),
    el('div', { className: 'rc-convo-meta', text: formatOpusReason(prop.reason || prop.summary) }),
    warnText ? el('div', { className: 'rc-convo-meta', text: warnText }) : null,
    actions.length > 0 ? el('div', { className: 'rc-dock-group' }, ...actions) : null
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
      : `${wallpaperTone || 'balanced'}:${wallpaperOpacity}:${wallpaperBlurPx}:${cardRadiusPx}:${surfaceAlpha}:${projectGapPx}`;
  const renderSig = [
    section || '',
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

  const mkIconBadge = (iconName, tone = 'neutral') =>
    el('span', { className: 'rc-more-ico-badge', 'data-tone': tone }, createSettingsSvg(iconName, 16));

  const mkSwitchRow = (title, checked, handler, { desc = '' } = {}) =>
    el(
      'button',
      {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        className: 'rc-more-item rc-more-row',
        onClick: (ev) => {
          ev?.stopPropagation?.();
          handler?.();
        },
      },
      el(
        'span',
        { className: 'rc-more-row-main' },
        el('span', { className: 'rc-more-row-title', text: title }),
        desc ? el('span', { className: 'rc-more-row-desc', text: desc }) : null
      ),
      el(
        'span',
        { className: 'rc-switch', 'data-checked': checked ? 'true' : 'false', 'aria-hidden': 'true' },
        el('span', { className: 'rc-switch-thumb' })
      )
    );

  const mkSelectRow = (label, value, handler, { desc = '' } = {}) =>
    el(
      'button',
      {
        type: 'button',
        className: 'rc-more-item rc-more-row',
        onClick: (ev) => {
          ev?.stopPropagation?.();
          handler?.();
        },
      },
      el(
        'span',
        { className: 'rc-more-row-main' },
        el('span', { className: 'rc-more-row-title', text: label }),
        desc ? el('span', { className: 'rc-more-row-desc', text: desc }) : null
      ),
      el(
        'span',
        { className: 'rc-more-row-trail' },
        value ? el('span', { className: 'rc-more-val', text: value }) : null,
        el('span', { className: 'rc-more-chev' }, createSettingsSvg('chevron', 14))
      )
    );

  const mkActionRow = (title, handler, { icon = '', tone = 'neutral', badge = '', danger = false, desc = '' } = {}) =>
    el(
      'button',
      {
        type: 'button',
        className: danger ? 'rc-more-item rc-more-row is-danger' : 'rc-more-item rc-more-row',
        onClick: (ev) => {
          ev?.stopPropagation?.();
          handler?.();
        },
      },
      icon ? mkIconBadge(icon, danger ? 'danger' : tone) : null,
      el(
        'span',
        { className: 'rc-more-row-main' },
        el('span', { className: 'rc-more-row-title', text: title }),
        desc ? el('span', { className: 'rc-more-row-desc', text: desc }) : null
      ),
      el(
        'span',
        { className: 'rc-more-row-trail' },
        badge ? el('span', { className: 'rc-more-val', text: badge }) : null,
        el('span', { className: 'rc-more-chev' }, createSettingsSvg('chevron', 14))
      )
    );

  const mkDirRow = ({ id, icon, tone, title, sub }) =>
    el(
      'button',
      {
        type: 'button',
        className: 'rc-more-dir-item',
        'data-more-section': id,
        onClick: (ev) => {
          ev?.stopPropagation?.();
          navigateSection(id);
        },
      },
      mkIconBadge(icon, tone),
      el(
        'span',
        { className: 'rc-more-dir-main' },
        el('span', { className: 'rc-more-dir-title', text: title }),
        el('span', { className: 'rc-more-dir-sub', text: sub })
      ),
      el('span', { className: 'rc-more-dir-arrow' }, createSettingsSvg('chevron', 15))
    );

  const footerVis = {
    context: composerFooterVis?.context !== false,
    speed: composerFooterVis?.speed !== false,
    quota: composerFooterVis?.quota !== false,
  };
  const footerVisParts = [
    footerVis.context ? '上下文' : '',
    footerVis.speed ? '速度' : '',
    footerVis.quota ? '额度' : '',
  ].filter(Boolean);
  const footerVisSub = footerVisParts.length > 0 ? footerVisParts.join(' · ') : '仅模型';

  const listStyleKv = splitLabelValue(listStyleLabel, '列表风格');
  const themeKv = splitLabelValue(themeLabel, '外观主题');
  const layoutKv = splitLabelValue(layoutLabel, '视图模式');
  const alertOn = alertsEnabled !== null ? Boolean(alertsEnabled) : !/已关闭/.test(alertLabel || '');
  const projOn = alertProjectLabel ? !/已关闭/.test(alertProjectLabel) : Boolean(alertProjectEnabled);
  const turboOn = newChatTurboEnabled !== null ? Boolean(newChatTurboEnabled) : /开启/.test(newChatTurboLabel || '');
  const keepAliveOn = keepAliveEnabled !== null ? Boolean(keepAliveEnabled) : !/已关闭/.test(keepAliveLabel || '');

  const mkThemeSegmentRow = () => {
    const curMode = themePref === 'light' || themePref === 'dark' ? themePref : 'auto';
    const options = [
      { id: 'auto', label: '跟随系统' },
      { id: 'light', label: '浅色' },
      { id: 'dark', label: '深色' },
    ];
    return el(
      'div',
      { className: 'rc-more-seg-block' },
      el('div', { className: 'rc-more-row-title', text: '主题' }),
      el(
        'div',
        { className: 'rc-theme-seg', role: 'radiogroup', 'aria-label': '主题切换' },
        ...options.map((opt) =>
          el('button', {
            type: 'button',
            role: 'radio',
            className: 'rc-theme-seg-btn',
            'aria-checked': curMode === opt.id ? 'true' : 'false',
            'data-theme-opt': opt.id,
            text: opt.label,
            onClick: (ev) => {
              ev?.stopPropagation?.();
              onSelectTheme?.(opt.id);
            },
          })
        )
      )
    );
  };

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
            ? el(
                'div',
                { className: 'rc-more-seg-block' },
                el(
                  'div',
                  { className: 'rc-range-head' },
                  el('span', { className: 'rc-more-row-title', text: '液态效果强度' }),
                  el('span', { className: 'rc-range-val', text: activeGlassMeta.hint })
                ),
                el(
                  'div',
                  { className: 'rc-theme-seg', role: 'radiogroup', 'aria-label': '液态效果强度' },
                  ...GLASS_LEVELS.map((opt) =>
                    el('button', {
                      type: 'button',
                      className: 'rc-theme-seg-btn',
                      role: 'radio',
                      'aria-checked': activeGlassLevel === opt.id ? 'true' : 'false',
                      'data-glass-level-opt': opt.id,
                      text: opt.label,
                      onClick: (ev) => {
                        ev?.stopPropagation?.();
                        onSelectGlassLevel(opt.id);
                      },
                    })
                  )
                )
              )
            : null,
          el('div', {
            className: 'rc-more-card-note',
            text: liquidGlassFallback
              ? '当前设备不支持模糊或系统开启了“降低透明度”，已按关闭显示。'
              : '低档 (8px) 最省电、中档 (16px) 均衡、高档 (26px) 质感最强。',
          }),
        ].filter(Boolean)
      : [];

  const paletteItems =
    onSelectPalette && Array.isArray(palettePresets) && palettePresets.length > 0
      ? palettePresets.map((preset) => {
          const active = preset.id === paletteId;
          const sw = isDarkTheme ? preset.swatches?.dark : preset.swatches?.light;
          return el(
            'button',
            {
              type: 'button',
              className: 'rc-more-item rc-more-row',
              'aria-pressed': active ? 'true' : 'false',
              onClick: (ev) => {
                ev?.stopPropagation?.();
                onSelectPalette(preset.id);
              },
            },
            sw
              ? el(
                  'span',
                  { className: 'rc-palette-swatches', 'aria-hidden': 'true' },
                  el('span', { className: 'rc-palette-dot', style: { backgroundColor: sw.bg } }),
                  el('span', { className: 'rc-palette-dot', style: { backgroundColor: sw.surface } }),
                  el('span', { className: 'rc-palette-dot', style: { backgroundColor: sw.accent } })
                )
              : null,
            el(
              'span',
              { className: 'rc-more-row-main' },
              el('span', { className: 'rc-more-row-title', text: preset.name }),
              preset.tagline ? el('span', { className: 'rc-more-row-desc', text: preset.tagline }) : null
            ),
            active ? el('span', { className: 'rc-palette-check', text: '✓', 'aria-hidden': 'true' }) : null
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
    onToggleComposerFooterItem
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
        mkSwitchRow('显示上下文占用', footerVis.context, () => onToggleComposerFooterItem('context'), {
          desc: '输入框底部的窗口占比环形进度',
        }),
        mkSwitchRow('显示 Token 速度', footerVis.speed, () => onToggleComposerFooterItem('speed'), {
          desc: '当前会话输出速率（tok/s）',
        }),
        mkSwitchRow('显示剩余额度', footerVis.quota, () => onToggleComposerFooterItem('quota'), {
          desc: '5 小时与周限额胶囊',
        }),
      ]
    : [];

  const notificationItems = [
    alertLabel && onToggleAlerts
      ? mkSwitchRow('完成与审批提醒', alertOn, onToggleAlerts, { desc: '任务结束或需确认操作时推送提醒' })
      : null,
    alertProjectLabel && onToggleAlertProject
      ? mkSwitchRow('通知显示项目名', projOn, onToggleAlertProject, { desc: '关闭后省略项目名及括号' })
      : null,
  ].filter(Boolean);

  const sessionPrimary = [
    newChatTurboLabel && onToggleNewChatTurboDefault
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
  const sessionSub = newChatTurboLabel ? (turboOn ? '默认 TURBO · 配对管理' : '安全确认 · 配对管理') : '数据刷新与配对管理';
  const nativeSub = nativeVersion ? `v${nativeVersion} · 后台监听 / 更新` : '保活、服务器与更新';

  const categories = [
    appearanceThemePackGroup.length > 0 || appearanceCustomThemeGroup.length > 0 || appearancePrimary.length > 0 || appearanceGlassCard.length > 0 || appearanceTuningGroup.length > 0 || appearanceSecondary.length > 0
      ? {
          id: 'appearance',
          icon: 'appearance',
          tone: 'accent',
          title: '显示与界面',
          sub: appearanceSub,
          groups: [appearanceThemePackGroup, appearanceCustomThemeGroup, appearancePrimary, appearanceGlassCard, appearanceTuningGroup, appearanceSecondary].filter((g) => g.length > 0),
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
    section === 'composerFooter' && composerFooterItems.length > 0
      ? {
          id: 'composerFooter',
          parentId: 'appearance',
          title: '输入框底栏显示',
          groups: [composerFooterItems],
          hint: '模型切换胶囊固定显示，以上三项可按需自由开关。',
        }
      : section === 'palette' && paletteItems.length > 0
        ? {
            id: 'palette',
            parentId: 'appearance',
            title: '配色主题',
            groups: [paletteItems],
            hint: '每套配色均支持浅色、深色与跟随系统自动适配，不改变功能与布局。',
          }
        : section === 'wallpaper' && wallpaperGroups.length > 0
          ? {
              id: 'wallpaper',
              parentId: 'appearance',
              title: '背景壁纸',
              groups: wallpaperGroups,
              hint: '支持默认流体光斑、10 张内置二次元壁纸或自定义相册图；切换后实时生效并自动校准文字对比度。',
            }
          : section
            ? categories.find((c) => c.id === section) || null
            : null;

  const sheet = el('div', {
    className: 'rc-more-sheet',
    onClick: (ev) => ev?.stopPropagation?.(),
  });
  sheet.appendChild(el('div', { className: 'rc-more-grabber', 'aria-hidden': 'true' }));

  if (activeCat) {
    sheet.appendChild(
      el(
        'div',
        { className: 'rc-more-subhead' },
        el(
          'button',
          {
            type: 'button',
            className: 'rc-more-back-btn',
            'aria-label': '返回上一级设置',
            onClick: (ev) => {
              ev?.stopPropagation?.();
              navigateSection(activeCat.parentId || '');
            },
          },
          createSettingsSvg('back', 15),
          el('span', { text: '返回' })
        ),
        el('span', { className: 'rc-more-subtitle', text: activeCat.title }),
        onClose
          ? el('button', {
              type: 'button',
              className: 'rc-more-close-btn',
              'aria-label': '关闭设置',
              text: '×',
              onClick: (ev) => {
                ev?.stopPropagation?.();
                onClose();
              },
            })
          : el('span', { className: 'rc-more-head-spacer' })
      )
    );
    const body = el('div', { className: 'rc-more-body' });
    for (const grp of activeCat.groups) {
      body.appendChild(el('div', { className: 'rc-more-group' }, ...grp));
    }
    if (activeCat.notifPreview) {
      body.appendChild(
        el(
          'div',
          { className: 'rc-more-preview-card' },
          el(
            'div',
            { className: 'rc-more-preview-head' },
            createSettingsSvg('notifications', 13),
            el('span', { text: '通知样式预览' }),
            el('span', { className: 'rc-more-preview-time', text: '刚刚' })
          ),
          el('div', { className: 'rc-more-preview-title', text: '✓ 任务已完成' }),
          el('div', { className: 'rc-more-preview-body rc-more-hint', text: activeCat.notifPreview })
        )
      );
    }
    if (activeCat.hint) {
      body.appendChild(el('div', { className: 'rc-more-hint-note', text: activeCat.hint }));
    }
    sheet.appendChild(body);
    container.appendChild(sheet);
    if (sameSection) {
      if (prevBodyTop) body.scrollTop = prevBodyTop;
      if (prevStrips.length) {
        const strips = sheet.querySelectorAll('.rc-tp-strip');
        prevStrips.forEach((left, i) => {
          if (left && strips[i]) strips[i].scrollLeft = left;
        });
      }
    }
    return;
  }

  // Root settings view: sleek header + status hero card + grouped directory
  const isOffline = !hostOnline || /离线/.test(hostClean);
  sheet.appendChild(
    el(
      'div',
      { className: 'rc-more-root-head' },
      el('span', { className: 'rc-more-root-title', text: '设置' }),
      onClose
        ? el('button', {
            type: 'button',
            className: 'rc-more-close-btn',
            'aria-label': '关闭设置',
            text: '×',
            onClick: (ev) => {
              ev?.stopPropagation?.();
              onClose();
            },
          })
        : null
    )
  );

  const body = el('div', { className: 'rc-more-body' });
  body.appendChild(
    el(
      'div',
      { className: 'rc-more-hero' },
      el(
        'div',
        { className: 'rc-more-hero-top' },
        el(
          'span',
          { className: 'rc-more-hero-status' },
          el('span', { className: 'rc-more-status-dot', 'data-online': isOffline ? 'false' : 'true' }),
          el('span', { className: 'rc-more-hero-host', text: hostClean })
        ),
        el('span', { className: 'rc-more-role-pill', text: String(role || 'observe').toUpperCase() })
      ),
      el(
        'div',
        { className: 'rc-more-hero-tags' },
        deviceLine ? el('span', { className: 'rc-more-tag', text: deviceLine }) : null,
        presetLabel
          ? el('span', {
              className: 'rc-more-tag',
              'data-tone': /TURBO/i.test(presetLabel) ? 'warn' : 'neutral',
              text: presetLabel,
            })
          : null
      )
    )
  );

  if (onReconnectNow) {
    body.appendChild(
      el(
        'div',
        { className: 'rc-more-group' },
        mkActionRow('立即重新连接', onReconnectNow, { icon: 'reconnect', tone: 'amber', desc: '重新建立网关 WebSocket 连接' })
      )
    );
  }

  if (categories.length > 0) {
    body.appendChild(el('div', { className: 'rc-more-group' }, ...categories.map((cat) => mkDirRow(cat))));
  }

  if (onRefreshAll) {
    body.appendChild(
      el('div', { className: 'rc-more-group' }, mkActionRow('刷新全部数据', onRefreshAll, { icon: 'refresh', tone: 'blue' }))
    );
  }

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
    canWrite = false,
    online = false,
    busy = false,
    confirmArchive = false,
    renameMode = false,
    renameValue = '',
    onTogglePin = null,
    onStartRename = null,
    onRenameInput = null,
    onCommitRename = null,
    onCancelRename = null,
    onCopyId = null,
    onCopyTranscript = null,
    onArchive = null,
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

  if (renameMode) {
    let dom = convoActionDom.get(container);
    if (!dom || dom.mode !== 'rename' || dom.cid !== convo.id) {
      clearNode(container);
      const input = el('input', {
        type: 'text',
        className: 'rc-rename-input',
        maxlength: '160',
        placeholder: '输入新的会话标题…',
        value: renameValue,
        onInput: (ev) => onRenameInput?.(ev.target.value),
      });
      input.addEventListener('keydown', (ev) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === 'Enter') {
          ev.preventDefault();
          onCommitRename?.(input.value);
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          onCancelRename?.();
        }
      });
      const saveBtn = el('button', {
        type: 'button',
        className: 'rc-btn is-sm is-primary rc-rename-save',
        text: busy ? '保存中…' : '保存',
        disabled: !canMutate || !String(renameValue || '').trim(),
        onMousedown: (ev) => ev?.preventDefault?.(),
        onClick: (ev) => {
          ev?.stopPropagation?.();
          onCommitRename?.(input.value);
        },
      });
      const cancelBtn = el('button', {
        type: 'button',
        className: 'rc-btn is-sm',
        text: '取消',
        disabled: Boolean(busy),
        onClick: () => onCancelRename?.(),
      });
      const card = el(
        'div',
        {
          className: 'rc-convo-sheet',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': '重命名会话',
          onClick: (ev) => ev?.stopPropagation?.(),
        },
        el(
          'div',
          { className: 'rc-convo-sheet-head' },
          el('div', { className: 'rc-convo-sheet-title', text: '重命名对话' }),
          el('button', {
            type: 'button',
            className: 'rc-icon-btn',
            'aria-label': '关闭',
            text: '×',
            onClick: () => onClose?.(),
          })
        ),
        input,
        el('div', { className: 'rc-convo-sheet-foot' }, cancelBtn, saveBtn)
      );
      container.onclick = (ev) => {
        if (ev.target === container && !busy) onClose?.();
      };
      container.appendChild(card);
      dom = { mode: 'rename', cid: convo.id, input, saveBtn, cancelBtn };
      convoActionDom.set(container, dom);
      setTimeout(() => {
        try {
          input.focus();
          input.select();
        } catch {}
      }, 0);
    } else {
      if (dom.input.value !== renameValue && document.activeElement !== dom.input) {
        dom.input.value = renameValue;
      }
      dom.saveBtn.textContent = busy ? '保存中…' : '保存';
      dom.saveBtn.disabled = !canMutate || !String(renameValue || '').trim();
      dom.cancelBtn.disabled = Boolean(busy);
    }
    return;
  }

  convoActionDom.delete(container);
  clearNode(container);
  container.onclick = (ev) => {
    if (ev.target === container && !busy) onClose?.();
  };

  const mutateHint = !canWrite ? '仅协作 (steer) 角色可操作' : !online ? '桌面宿主离线' : '';
  const sheet = el(
    'div',
    {
      className: 'rc-convo-sheet',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '会话操作栏',
      onClick: (ev) => ev?.stopPropagation?.(),
    },
    el(
      'div',
      { className: 'rc-convo-sheet-head' },
      el(
        'div',
        { className: 'rc-convo-sheet-meta' },
        el('div', { className: 'rc-convo-sheet-title', text: titleText }),
        el('div', { className: 'rc-mono rc-convo-sheet-cid', text: convo.id })
      ),
      el('button', {
        type: 'button',
        className: 'rc-icon-btn',
        'aria-label': '关闭',
        text: '×',
        onClick: () => onClose?.(),
      })
    ),
    el(
      'div',
      { className: 'rc-convo-sheet-list' },
      el(
        'button',
        {
          type: 'button',
          className: 'rc-convo-sheet-item',
          'data-act': 'pin',
          disabled: !canMutate,
          ...(mutateHint ? { title: mutateHint } : {}),
          onClick: () => onTogglePin?.(),
        },
        el('span', { className: 'rc-convo-sheet-ico', text: '📌' }),
        el('span', { className: 'rc-convo-sheet-label', text: convo.pinned ? '取消置顶' : '置顶对话' })
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'rc-convo-sheet-item',
          'data-act': 'rename',
          disabled: !canMutate,
          ...(mutateHint ? { title: mutateHint } : {}),
          onClick: () => onStartRename?.(),
        },
        el('span', { className: 'rc-convo-sheet-ico', text: '✎' }),
        el('span', { className: 'rc-convo-sheet-label', text: '重命名' })
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'rc-convo-sheet-item',
          'data-act': 'copy-id',
          onClick: () => onCopyId?.(),
        },
        el('span', { className: 'rc-convo-sheet-ico', text: '⧉' }),
        el('span', { className: 'rc-convo-sheet-label', text: '复制对话 ID' })
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'rc-convo-sheet-item',
          'data-act': 'copy-transcript',
          onClick: () => onCopyTranscript?.(),
        },
        el('span', { className: 'rc-convo-sheet-ico', text: '📄' }),
        el('span', { className: 'rc-convo-sheet-label', text: '复制对话内容 (Markdown)' })
      ),
      el('div', { className: 'rc-more-divider' }),
      el(
        'button',
        {
          type: 'button',
          className: `rc-convo-sheet-item${confirmArchive ? ' is-danger' : ''}`,
          'data-act': 'archive',
          disabled: !canMutate,
          ...(mutateHint ? { title: mutateHint } : {}),
          onClick: () => onArchive?.(),
        },
        el('span', { className: 'rc-convo-sheet-ico', text: '🗄' }),
        el('span', { className: 'rc-convo-sheet-label', text: confirmArchive ? '再次点击确认归档' : '归档对话' })
      )
    ),
    mutateHint ? el('div', { className: 'rc-convo-sheet-hint', text: mutateHint }) : null
  );
  container.appendChild(sheet);
}
