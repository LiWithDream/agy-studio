/**
 * AGY Studio Remote PWA — Studio v1.3 Status Strip, Projects & Worktrees Drawer,
 * Interrupted-Task Silent Resume Banner, and Opus Gate Proposal Card.
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { activateFocusTrap, appendNodes, btn, clearNode, createSvgIcon, el, releaseFocusTrap } from './ui-helpers.mjs';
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

const RESUME_REASON_LABELS = {
  aborted: '上次任务在运行中意外中断',
  mid_tool: '上次工具执行后未继续完成',
  canceled: '上次执行被暂停或取消',
  interrupted: '上次执行被中断',
  error: '上次执行遇到错误而停止',
  max_steps: '上次任务达到步数或预算上限',
  unanswered: '上一条指令尚未得到回复',
};

export function formatResumeReason(reason) {
  return Object.hasOwn(RESUME_REASON_LABELS, reason)
    ? RESUME_REASON_LABELS[reason]
    : '检测到未完成任务，支持一键静默续跑';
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
      'div.rc-studio-card-head',
      el('span.rc-resume-title', `▶ ${formatResumeReason(resumeState.reason)}`),
      el('span.rc-pill.rc-resume-step-pill', { 'data-tone': 'warn' }, `step #${resumeState.lastIdx}`)
    ),
    hint ? el('div.rc-convo-meta', hint) : null,
    el(
      'div.rc-dock-group.rc-resume-actions',
      btn('rc-btn is-sm is-primary', busy ? '续跑发送中…' : '▶ 静默续跑 (Resume)', () => onResume?.(resumeState), { disabled })
    )
  );
}

const OPUS_KIND_LABELS = {
  debug: '连续报错排障',
  risk: '高风险变更',
  stop: '收尾终审',
  plan: '方案定型',
};

export function formatOpusKindLabel(kind) {
  const k = String(kind || '').trim().toLowerCase();
  return Object.hasOwn(OPUS_KIND_LABELS, k) ? OPUS_KIND_LABELS[k] : '审查建议';
}

const OPUS_ACT_MAP = { merge: '合并', push: '推送', deploy: '部署' };
const actZh = (k) => OPUS_ACT_MAP[k.toLowerCase()] || k;
const OPUS_REASON_RULES = [
  [/^Pre-(merge|push|deploy) high-risk changes \((.+)\)$/i, (m) => `${actZh(m[1])}前涉及高风险文件：${m[2]}`],
  [/^Pre-(merge|push|deploy) review \((\d+) files?, (\d+) lines?\)$/i, (m) => `${actZh(m[1])}前待审 · ${m[2]} 个文件，约 ${m[3]} 行`],
  [/^Plan artifact pending review before coding \((.+)\)$/i, (m) => `方案文档待确认：${m[1]}`],
  [/^Substantial workspace diff \((\d+) files?, (\d+) lines?\)$/i, (m) => `工作区较大改动 · ${m[1]} 个文件，约 ${m[2]} 行`],
  [/^High-risk file changes \((.+)\)$/i, (m) => `涉及高风险文件：${m[1]}`],
  [/^Consecutive command failures \((\d+)\)$/i, (m) => `命令连续失败 ${m[1]} 次`],
  [/^Plan finalized via exit_plan_mode$/i, () => '执行计划已定型'],
  [/^Plan artifact updated \((.+)\)$/i, (m) => `方案文档已更新：${m[1]}`],
  [/^Plan artifact ready for review$/i, () => '方案已就绪'],
];

export function formatOpusReason(rawReason) {
  const raw = String(rawReason || '').trim();
  if (!raw) return '对当前工作区发起只读审查';
  for (const [re, fn] of OPUS_REASON_RULES) {
    const m = raw.match(re);
    if (m) return fn(m);
  }
  return raw;
}

export function buildOpusReviewPrompt(prop, reviewerModel = 'opus') {
  const isCodex = String(reviewerModel || '').trim().toLowerCase() === 'codex';
  const kind = String(prop?.kind || prop?.trigger || 'review');
  const reason = formatOpusReason(prop?.reason || prop?.summary || '');
  const head = isCodex
    ? '请调用 maga-codex 的只读 MCP 工具 codex_review（不要调用 swarm）'
    : '请加载 opus-gate 技能，直接发起一次 Opus High（claude-opus-5-5-high）审查（不要走配额门禁）';
  return `${head}，针对当前检查点 [${kind}]：${reason}，检查变更风险、边界问题与回归隐患，给出明确${isCodex ? ' Verdict 与' : '结论和'}可落地的修复建议。`;
}

function isReviewPoolBlocked(modelKey, quota, prop, studioPrefs) {
  if (modelKey === 'codex') return false;
  const isClaudePool = !prop?.quotaPool || prop.quotaPool === 'claude';
  const live = quota?.claude;
  const h5 = live?.fiveHourRemainingPct ?? prop?.claude5hPct ?? (isClaudePool ? prop?.pool5hPct : null) ?? null;
  const wk = live?.weeklyRemainingPct ?? prop?.claudeWeeklyPct ?? (isClaudePool ? prop?.poolWeeklyPct : null) ?? null;
  if (h5 !== null || wk !== null) {
    return (
      (h5 !== null && Number(h5) < Number(studioPrefs?.opusGateMinQuota5hPct ?? 20)) ||
      (wk !== null && Number(wk) < Number(studioPrefs?.opusGateMinQuotaWeeklyPct ?? 15))
    );
  }
  return isClaudePool ? Boolean(prop?.quotaBlocked) : false;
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

  const selectedModel = String(studioPrefs?.opusGateModel || reviewerModel || 'opus').trim().toLowerCase() === 'codex' ? 'codex' : 'opus';
  const labelOf = (m) => (m === 'codex' ? 'Codex' : 'Opus High');
  const primaryLabel = labelOf(selectedModel);
  const altModel = selectedModel === 'codex' ? 'opus' : 'codex';
  const primaryBlocked = isReviewPoolBlocked(selectedModel, quota, prop, studioPrefs);
  const warnText = primaryBlocked ? 'Claude 配额低于熔断水位，已暂停自动拉起（仍可手动发起）' : '';

  const mkAct = (cls, label, fn, dis = busy || !online) =>
    btn(`rc-btn is-sm ${cls}`, busy ? '处理中…' : label, fn, { disabled: dis });
  const actions = canWrite
    ? [
        ...(onReview
          ? [
              mkAct('is-primary rc-opus-review-btn', `发起 ${primaryLabel} 审查`, () => onReview(prop, selectedModel)),
              mkAct('rc-opus-alt-btn', `改用 ${labelOf(altModel)}`, () => onReview(prop, altModel)),
            ]
          : []),
        mkAct('rc-opus-dismiss-btn', '忽略', () => onDismiss?.(prop), busy),
      ]
    : [];

  appendNodes(
    container,
    el(
      'div.rc-studio-card-head',
      el('span', `✦ ${formatOpusKindLabel(prop.kind || prop.trigger)}`),
      el('span.rc-pill', { 'data-tone': primaryBlocked ? 'danger' : 'info' }, primaryLabel)
    ),
    el('div.rc-convo-meta', formatOpusReason(prop.reason || prop.summary)),
    warnText ? el('div.rc-convo-meta', warnText) : null,
    actions.length > 0 ? el('div.rc-dock-group', ...actions) : null
  );
}

const createSettingsSvg = (name, size = 16) =>
  createSvgIcon(name, { size, className: '', variant: 'settings' });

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
    releaseFocusTrap(container);
    return;
  }

  const prevActiveEl = container.ownerDocument?.activeElement || null;
  const wasHidden = container.classList.contains('rc-hidden');
  const hostClean = String(hostLine || '在线').trim();
  const hostBase = hostClean.replace(/\s*·\s*\d+ms\s*$/, '');
  const bSig = (v) => (v === null ? '' : v ? 1 : 0);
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
    bSig(newChatTurboEnabled),
    themePref || '',
    themeLabel || '',
    paletteId || '',
    paletteLabel || '',
    bSig(liquidGlassWanted),
    bSig(liquidGlassEffective),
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
    bSig(alertsEnabled),
    alertProjectLabel || '',
    alertProjectEnabled ? 1 : 0,
    footerSig,
    keepAliveLabel || '',
    bSig(keepAliveEnabled),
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

  const navigateSection = (nextSection) =>
    typeof onSelectSection === 'function' ? onSelectSection(nextSection) : renderMobileMoreMenu(container, { ...opts, section: nextSection });

  const mkIconBadge = (iconName, tone = 'neutral') =>
    el('span.rc-more-ico-badge', { 'data-tone': tone }, createSettingsSvg(iconName, 16));

  const onStop = (handler) => (ev) => {
    ev?.stopPropagation?.();
    handler?.();
  };

  const mkRowMain = (title, desc) =>
    el('span.rc-more-row-main', el('span.rc-more-row-title', title), desc ? el('span.rc-more-row-desc', desc) : null);

  const mkRowTrail = (val) =>
    el('span.rc-more-row-trail', val ? el('span.rc-more-val', val) : null, el('span.rc-more-chev', createSettingsSvg('chevron', 14)));

  const mkSwitchRow = (title, checked, handler, desc = '') =>
    btn(
      'rc-more-item rc-more-row',
      [
        mkRowMain(title, desc),
        el('span.rc-switch', { 'data-checked': checked ? 'true' : 'false', 'aria-hidden': 'true' }, el('span.rc-switch-thumb')),
      ],
      onStop(handler),
      { role: 'switch', 'aria-checked': checked ? 'true' : 'false' }
    );

  const mkSelectRow = (label, value, handler, desc = '') =>
    btn('rc-more-item rc-more-row', [mkRowMain(label, desc), mkRowTrail(value)], onStop(handler));

  const mkActionRow = (title, handler, { icon = '', tone = 'neutral', badge = '', danger = false, desc = '' } = {}) =>
    btn(
      danger ? 'rc-more-item rc-more-row is-danger' : 'rc-more-item rc-more-row',
      [icon ? mkIconBadge(icon, danger ? 'danger' : tone) : null, mkRowMain(title, desc), mkRowTrail(badge)],
      onStop(handler)
    );

  const mkDirRow = ({ id, icon, tone, title, sub }) =>
    btn(
      'rc-more-dir-item',
      [
        mkIconBadge(icon, tone),
        el('span.rc-more-dir-main', el('span.rc-more-dir-title', title), el('span.rc-more-dir-sub', sub)),
        el('span.rc-more-dir-arrow', createSettingsSvg('chevron', 15)),
      ],
      onStop(() => navigateSection(id)),
      { 'data-more-section': id }
    );

  const mkSegBlock = (title, ariaLabel, options, activeVal, attrName, onPick, hint = '') =>
    el(
      'div.rc-more-seg-block',
      hint
        ? el('div.rc-range-head', el('span.rc-more-row-title', title), el('span.rc-range-val', hint))
        : el('div.rc-more-row-title', title),
      el(
        'div.rc-theme-seg',
        { role: 'radiogroup', 'aria-label': ariaLabel },
        ...options.map((opt) =>
          btn('rc-theme-seg-btn', opt.label, onStop(() => onPick?.(opt.id)), {
            role: 'radio',
            'aria-checked': activeVal === opt.id ? 'true' : 'false',
            [attrName]: opt.id,
          })
        )
      )
    );

  const mkCloseBtn = () => (onClose ? btn('rc-more-close-btn', '×', onStop(onClose), { 'aria-label': '关闭设置' }) : null);

  const footerVis = {
    context: composerFooterVis?.context !== false,
    speed: composerFooterVis?.speed !== false,
    quota: composerFooterVis?.quota !== false,
  };
  const footerSpecs = [
    ['context', '上下文', '显示上下文占用', '输入框底部的窗口占比环形进度'],
    ['speed', '速度', '显示 Token 速度', '当前会话输出速率（tok/s）'],
    ['quota', '额度', '显示剩余额度', '5 小时与周限额胶囊'],
  ];
  const footerVisSub = footerSpecs.filter(([k]) => footerVis[k]).map(([, short]) => short).join(' · ') || '仅模型';

  const listStyleKv = splitLabelValue(listStyleLabel, '列表风格');
  const themeKv = splitLabelValue(themeLabel, '外观主题');
  const layoutKv = splitLabelValue(layoutLabel, '视图模式');
  const alertOn = alertsEnabled !== null ? Boolean(alertsEnabled) : !/已关闭/.test(alertLabel || '');
  const projOn = alertProjectLabel ? !/已关闭/.test(alertProjectLabel) : Boolean(alertProjectEnabled);
  const turboOn = newChatTurboEnabled !== null ? Boolean(newChatTurboEnabled) : /开启/.test(newChatTurboLabel || '');
  const keepAliveOn = keepAliveEnabled !== null ? Boolean(keepAliveEnabled) : !/已关闭/.test(keepAliveLabel || '');

  const appearancePrimary = [
    onSelectTheme
      ? mkSegBlock(
          '主题',
          '主题切换',
          [
            { id: 'auto', label: '跟随系统' },
            { id: 'light', label: '浅色' },
            { id: 'dark', label: '深色' },
          ],
          themePref === 'light' || themePref === 'dark' ? themePref : 'auto',
          'data-theme-opt',
          onSelectTheme
        )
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
          mkSwitchRow('液态玻璃', glassOnForSwitch, onToggleLiquidGlass, '顶栏、底栏、输入区、卡片和弹窗使用半透明毛玻璃效果。'),
          glassOnForSwitch && onSelectGlassLevel
            ? mkSegBlock('液态效果强度', '液态效果强度', GLASS_LEVELS, activeGlassLevel, 'data-glass-level-opt', onSelectGlassLevel, activeGlassMeta.hint)
            : null,
          el(
            'div.rc-more-card-note',
            liquidGlassFallback
              ? '当前设备不支持模糊或系统开启了“降低透明度”，已按关闭显示。'
              : '低档 (8px) 最省电、中档 (16px) 均衡、高档 (26px) 质感最强。'
          ),
        ].filter(Boolean)
      : [];

  const paletteItems =
    onSelectPalette && Array.isArray(palettePresets) && palettePresets.length > 0
      ? palettePresets.map((preset) => {
          const active = preset.id === paletteId;
          const sw = isDarkTheme ? preset.swatches?.dark : preset.swatches?.light;
          return btn(
            'rc-more-item rc-more-row',
            [
              sw
                ? el(
                    'span.rc-palette-swatches',
                    { 'aria-hidden': 'true' },
                    ...[sw.bg, sw.surface, sw.accent].map((c) => el('span.rc-palette-dot', { style: { backgroundColor: c } }))
                  )
                : null,
              mkRowMain(preset.name, preset.tagline || ''),
              active ? el('span.rc-palette-check', { 'aria-hidden': 'true' }, '✓') : null,
            ],
            onStop(() => onSelectPalette(preset.id)),
            { 'aria-pressed': active ? 'true' : 'false' }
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
  const customThemeBlock = buildCustomThemeBlock({
    customThemes,
    activeCustomId,
    onApplyCustomTheme,
    onSaveCustomTheme,
    onDeleteCustomTheme,
  });
  const wallpaperGroups = onSelectWallpaper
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
    onSelectWallpaper ? mkDirRow({ id: 'wallpaper', icon: 'appearance', tone: 'teal', title: '背景壁纸', sub: wpSub }) : null,
    onToggleComposerFooterItem
      ? mkDirRow({ id: 'composerFooter', icon: 'composerFooter', tone: 'accent', title: '输入框底栏显示', sub: footerVisSub })
      : null,
    onOpenOverview ? mkActionRow(overviewLabel || '查看配额与概览', onOpenOverview, { icon: 'overview', tone: 'blue' }) : null,
  ].filter(Boolean);

  const composerFooterItems = onToggleComposerFooterItem
    ? footerSpecs.map(([key, , title, desc]) => mkSwitchRow(title, footerVis[key], () => onToggleComposerFooterItem(key), desc))
    : [];

  const notificationItems = [
    alertLabel && onToggleAlerts ? mkSwitchRow('完成与审批提醒', alertOn, onToggleAlerts, '任务结束或需确认操作时推送提醒') : null,
    alertProjectLabel && onToggleAlertProject ? mkSwitchRow('通知显示项目名', projOn, onToggleAlertProject, '关闭后省略项目名及括号') : null,
  ].filter(Boolean);

  const sessionPrimary = [
    newChatTurboLabel && onToggleNewChatTurboDefault
      ? mkSwitchRow('新会话默认确认 TURBO', turboOn, onToggleNewChatTurboDefault, '新建会话时免去每次手动勾选确认')
      : null,
    onRefreshAll ? mkActionRow('刷新全部数据', onRefreshAll, { icon: 'refresh', tone: 'blue' }) : null,
  ].filter(Boolean);

  const sessionDanger = onUnpair
    ? [mkActionRow('解除并重新配对', onUnpair, { icon: 'unpair', danger: true, desc: '清除当前设备密钥并返回扫码页' })]
    : [];

  const nativePrimary = [
    keepAliveLabel && onToggleKeepAlive
      ? mkSwitchRow('后台常驻监听', keepAliveOn, onToggleKeepAlive, '切后台或锁屏后实时接收通知与状态')
      : null,
    onOpenNativeSettings
      ? mkActionRow('原生应用设置', onOpenNativeSettings, { icon: 'appearance', tone: 'neutral', desc: '服务器地址与 WebView 缓存' })
      : null,
    updateLabel && onCheckForUpdate
      ? mkActionRow('检查 App 更新', onCheckForUpdate, { icon: 'update', tone: 'teal', badge: nativeVersion ? `v${nativeVersion}` : '' })
      : null,
  ].filter(Boolean);

  const appearanceGroups = [
    themePackBlock ? [themePackBlock] : [],
    customThemeBlock ? [customThemeBlock] : [],
    appearancePrimary,
    appearanceGlassCard,
    appearanceTuningGroup,
    appearanceSecondary,
  ].filter((g) => g.length > 0);
  const sessionGroups = [sessionPrimary, sessionDanger].filter((g) => g.length > 0);

  const categories = [
    appearanceGroups.length > 0
      ? {
          id: 'appearance',
          icon: 'appearance',
          tone: 'accent',
          title: '显示与界面',
          sub: [themeKv.value, paletteLabel, glassSummaryText || layoutKv.value].filter(Boolean).join(' · ') || '列表、外观与视图',
          groups: appearanceGroups,
        }
      : null,
    notificationItems.length > 0
      ? {
          id: 'notifications',
          icon: 'notifications',
          tone: 'amber',
          title: '通知与提醒',
          sub: alertLabel ? (alertOn ? (projOn ? '已开启 · 含项目名' : '已开启 · 仅会话名') : '已关闭') : '提醒与格式设置',
          groups: [notificationItems],
          notifPreview: projOn ? '任务优化方案..(alpha.) · 已完成全部修复' : '任务优化方案.. · 已完成全部修复',
        }
      : null,
    sessionGroups.length > 0
      ? {
          id: 'session',
          icon: 'session',
          tone: 'teal',
          title: '会话与安全',
          sub: newChatTurboLabel ? (turboOn ? '默认 TURBO · 配对管理' : '安全确认 · 配对管理') : '数据刷新与配对管理',
          groups: sessionGroups,
        }
      : null,
    nativePrimary.length > 0
      ? {
          id: 'native',
          icon: 'native',
          tone: 'blue',
          title: '原生应用',
          sub: nativeVersion ? `v${nativeVersion} · 后台监听 / 更新` : '保活、服务器与更新',
          groups: [nativePrimary],
        }
      : null,
  ].filter(Boolean);

  const subCats = {
    composerFooter: composerFooterItems.length > 0 && {
      title: '输入框底栏显示',
      groups: [composerFooterItems],
      hint: '模型切换胶囊固定显示，以上三项可按需自由开关。',
    },
    palette: paletteItems.length > 0 && {
      title: '配色主题',
      groups: [paletteItems],
      hint: '每套配色均支持浅色、深色与跟随系统自动适配，不改变功能与布局。',
    },
    wallpaper: wallpaperGroups.length > 0 && {
      title: '背景壁纸',
      groups: wallpaperGroups,
      hint: '支持默认流体光斑、10 张内置二次元壁纸或自定义相册图；切换后实时生效并自动校准文字对比度。',
    },
  };
  const activeCat = section
    ? subCats[section]
      ? { id: section, parentId: 'appearance', ...subCats[section] }
      : categories.find((c) => c.id === section) || null
    : null;

  const sheet = el('div.rc-more-sheet', {
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': activeCat?.title ? `设置：${activeCat.title}` : '设置与更多选项',
    onClick: (ev) => ev?.stopPropagation?.(),
  });
  sheet.appendChild(el('div.rc-more-grabber', { 'aria-hidden': 'true' }));

  const body = el('div.rc-more-body');
  if (activeCat) {
    sheet.appendChild(
      el(
        'div.rc-more-subhead',
        btn('rc-more-back-btn', [createSettingsSvg('back', 15), el('span', '返回')], onStop(() => navigateSection(activeCat.parentId || '')), {
          'aria-label': '返回上一级设置',
        }),
        el('span.rc-more-subtitle', activeCat.title),
        mkCloseBtn() || el('span.rc-more-head-spacer')
      )
    );
    for (const grp of activeCat.groups) body.appendChild(el('div.rc-more-group', ...grp));
    if (activeCat.notifPreview) {
      body.appendChild(
        el(
          'div.rc-more-preview-card',
          el('div.rc-more-preview-head', createSettingsSvg('notifications', 13), el('span', '通知样式预览'), el('span.rc-more-preview-time', '刚刚')),
          el('div.rc-more-preview-title', '✓ 任务已完成'),
          el('div.rc-more-preview-body.rc-more-hint', activeCat.notifPreview)
        )
      );
    }
    if (activeCat.hint) body.appendChild(el('div.rc-more-hint-note', activeCat.hint));
  } else {
    const isOffline = !hostOnline || /离线/.test(hostClean);
    sheet.appendChild(el('div.rc-more-root-head', el('span.rc-more-root-title', '设置'), mkCloseBtn()));
    appendNodes(
      body,
      el(
        'div.rc-more-hero',
        el(
          'div.rc-more-hero-top',
          el('span.rc-more-hero-status', el('span.rc-more-status-dot', { 'data-online': isOffline ? 'false' : 'true' }), el('span.rc-more-hero-host', hostClean)),
          el('span.rc-more-role-pill', String(role || 'observe').toUpperCase())
        ),
        el(
          'div.rc-more-hero-tags',
          deviceLine ? el('span.rc-more-tag', deviceLine) : null,
          presetLabel ? el('span.rc-more-tag', { 'data-tone': /TURBO/i.test(presetLabel) ? 'warn' : 'neutral' }, presetLabel) : null
        )
      ),
      onReconnectNow
        ? el('div.rc-more-group', mkActionRow('立即重新连接', onReconnectNow, { icon: 'reconnect', tone: 'amber', desc: '重新建立网关 WebSocket 连接' }))
        : null,
      categories.length > 0 ? el('div.rc-more-group', ...categories.map(mkDirRow)) : null,
      onRefreshAll ? el('div.rc-more-group', mkActionRow('刷新全部数据', onRefreshAll, { icon: 'refresh', tone: 'blue' })) : null
    );
  }

  sheet.appendChild(body);
  container.appendChild(sheet);
  if (sameSection) {
    if (prevBodyTop) body.scrollTop = prevBodyTop;
    if (activeCat && prevStrips.length) {
      const strips = sheet.querySelectorAll('.rc-tp-strip');
      prevStrips.forEach((left, i) => {
        if (left && strips[i]) strips[i].scrollLeft = left;
      });
    }
  }
  activateFocusTrap(container, sheet, prevActiveEl);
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
    releaseFocusTrap(container);
    return;
  }
  const prevActiveEl = container.ownerDocument?.activeElement || null;
  container.classList.remove('rc-hidden');

  const canMutate = Boolean(canWrite && online && !busy);
  const titleText = convo.title || convo.summary || convo.id.slice(0, 12);
  const mkClose = () => btn('rc-icon-btn', '×', () => onClose?.(), { 'aria-label': '关闭' });
  const bindBackdrop = () => {
    container.onclick = (ev) => {
      if (ev.target === container && !busy) onClose?.();
    };
  };

  if (renameMode) {
    let dom = convoActionDom.get(container);
    if (!dom || dom.mode !== 'rename' || dom.cid !== convo.id) {
      clearNode(container);
      const input = el('input.rc-rename-input', {
        type: 'text',
        maxlength: '160',
        placeholder: '输入新的会话标题…',
        value: renameValue,
        onInput: (ev) => onRenameInput?.(ev.target.value),
        onKeydown: (ev) => {
          if (ev.isComposing || ev.keyCode === 229) return;
          if (ev.key === 'Enter') {
            ev.preventDefault();
            onCommitRename?.(input.value);
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            onCancelRename?.();
          }
        },
      });
      const saveBtn = btn(
        'rc-btn is-sm is-primary rc-rename-save',
        busy ? '保存中…' : '保存',
        (ev) => {
          ev?.stopPropagation?.();
          onCommitRename?.(input.value);
        },
        { disabled: !canMutate || !String(renameValue || '').trim(), onMousedown: (ev) => ev?.preventDefault?.() }
      );
      const cancelBtn = btn('rc-btn is-sm', '取消', () => onCancelRename?.(), { disabled: Boolean(busy) });
      bindBackdrop();
      const card = el(
        'div.rc-convo-sheet',
        { role: 'dialog', 'aria-modal': 'true', 'aria-label': '重命名会话', onClick: (ev) => ev?.stopPropagation?.() },
        el('div.rc-convo-sheet-head', el('div.rc-convo-sheet-title', '重命名对话'), mkClose()),
        input,
        el('div.rc-convo-sheet-foot', cancelBtn, saveBtn)
      );
      container.appendChild(card);
      dom = { mode: 'rename', cid: convo.id, card, input, saveBtn, cancelBtn };
      convoActionDom.set(container, dom);
      activateFocusTrap(container, card, prevActiveEl, input);
      setTimeout(() => {
        try {
          input.focus();
          input.select();
        } catch {}
      }, 0);
    } else {
      if (dom.input.value !== renameValue && document.activeElement !== dom.input) dom.input.value = renameValue;
      dom.saveBtn.textContent = busy ? '保存中…' : '保存';
      dom.saveBtn.disabled = !canMutate || !String(renameValue || '').trim();
      dom.cancelBtn.disabled = Boolean(busy);
      if (dom.card) activateFocusTrap(container, dom.card, prevActiveEl);
    }
    return;
  }

  convoActionDom.delete(container);
  clearNode(container);
  bindBackdrop();

  const mutateHint = !canWrite ? '仅协作 (steer) 角色可操作' : !online ? '桌面宿主离线' : '';
  const mkSheetItem = (act, ico, label, handler, { mut = false, danger = false } = {}) =>
    btn(
      `rc-convo-sheet-item${danger ? ' is-danger' : ''}`,
      [el('span.rc-convo-sheet-ico', ico), el('span.rc-convo-sheet-label', label)],
      () => handler?.(),
      { 'data-act': act, ...(mut ? { disabled: !canMutate, ...(mutateHint ? { title: mutateHint } : {}) } : {}) }
    );

  const sheet = el(
    'div.rc-convo-sheet',
    { role: 'dialog', 'aria-modal': 'true', 'aria-label': '会话操作栏', onClick: (ev) => ev?.stopPropagation?.() },
    el(
      'div.rc-convo-sheet-head',
      el('div.rc-convo-sheet-meta', el('div.rc-convo-sheet-title', titleText), el('div.rc-mono.rc-convo-sheet-cid', convo.id)),
      mkClose()
    ),
    el(
      'div.rc-convo-sheet-list',
      mkSheetItem('pin', '📌', convo.pinned ? '取消置顶' : '置顶对话', onTogglePin, { mut: true }),
      mkSheetItem('rename', '✎', '重命名', onStartRename, { mut: true }),
      mkSheetItem('copy-id', '⧉', '复制对话 ID', onCopyId),
      mkSheetItem('copy-transcript', '📄', '复制对话内容 (Markdown)', onCopyTranscript),
      el('div.rc-more-divider'),
      mkSheetItem('archive', '🗄', confirmArchive ? '再次点击确认归档' : '归档对话', onArchive, { mut: true, danger: confirmArchive })
    ),
    mutateHint ? el('div.rc-convo-sheet-hint', mutateHint) : null
  );
  container.appendChild(sheet);
  activateFocusTrap(container, sheet, prevActiveEl);
}
