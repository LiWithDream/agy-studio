/**
 * AGY Studio Remote PWA — Studio Status Strip, Projects Drawer, Resume/Opus Banners,
 * Settings Sheet, and Conversation Action Sheet (strict Pure-DOM, zero innerHTML).
 */
import { DEFAULT_MAX_ATTACHMENTS, appendNodes, btn, btnSm, clearNode, copyPlainText, createSvgIcon, div, el, normalizeMaxAttachments, pill, setHidden, span } from './ui-helpers.mjs';
import {
  GLASS_LEVELS, buildAppBrightnessBlocks, buildAppearanceTuningBlocks, buildCustomThemeBlock,
  buildMaxAttachmentsBlock, buildThemePackStrip, buildWallpaperPickerGroups, getWallpaperSummaryLabel,
  getWallpaperToneLabel, matchCustomTheme, matchVisualThemePack, normalizeBrightnessMode, normalizeGlassLevel,
} from './wallpaper.mjs';

const RESUME_REASONS = {
  aborted: '上次任务在运行中意外中断',
  mid_tool: '上次工具执行后未继续完成',
  canceled: '上次执行被暂停或取消',
  interrupted: '上次执行被中断',
  error: '上次执行遇到错误而停止',
  max_steps: '上次任务达到步数或预算上限',
  unanswered: '上一条指令尚未得到回复',
};
const OPUS_KINDS = { debug: '连续报错排障', risk: '高风险变更', stop: '收尾终审', plan: '方案定型' };
const OPUS_ACT = { merge: '合并', push: '推送', deploy: '部署' };
const OPUS_REASON_RULES = [
  [/^Pre-(merge|push|deploy) high-risk changes \((.+)\)$/i, (m) => `${OPUS_ACT[m[1].toLowerCase()] || m[1]}前涉及高风险文件：${m[2]}`],
  [/^Pre-(merge|push|deploy) review \((\d+) files?, (\d+) lines?\)$/i, (m) => `${OPUS_ACT[m[1].toLowerCase()] || m[1]}前待审 · ${m[2]} 个文件，约 ${m[3]} 行`],
  [/^Plan artifact pending review before coding \((.+)\)$/i, (m) => `方案文档待确认：${m[1]}`],
  [/^Substantial workspace diff \((\d+) files?, (\d+) lines?\)$/i, (m) => `工作区较大改动 · ${m[1]} 个文件，约 ${m[2]} 行`],
  [/^High-risk file changes \((.+)\)$/i, (m) => `涉及高风险文件：${m[1]}`],
  [/^Consecutive command failures \((\d+)\)$/i, (m) => `命令连续失败 ${m[1]} 次`],
  [/^Plan finalized via exit_plan_mode$/i, () => '执行计划已定型'],
  [/^Plan artifact updated \((.+)\)$/i, (m) => `方案文档已更新：${m[1]}`],
  [/^Plan artifact ready for review$/i, () => '方案已就绪'],
];
const SPLIT_OPUS_KINDS = new Set(['plan', 'brainstorm', 'architect', 'ui-review']);
const SPLIT_CODEX_KINDS = new Set(['risk', 'debug', 'diff', 'release', 'code_audit']);
const SPLIT_CODEX_SUBTYPES = new Set(['diff', 'release', 'code_audit', 'risk']);
const CODEX_SETUP_MSGS = {
  offline: '尚未连接 Codex 桌面端。可让 AGY 帮你开启电脑上的 CDP 调试连接。',
  disabled: '当前网关未启用 Codex 引擎。可让 AGY 检查网关设置和桌面端连接。',
  disconnected: '请先连接 AGY Studio 网关，再检测 Codex。',
  checking: '正在检测 Codex 桌面端…',
  error: '暂时无法检测 Codex，请稍后重试。',
};
const SIG_STR_KEYS = [
  'section', 'activeEngine', 'codexAvailability', 'codexDefaultPermMode', 'codexBusySendMode', 'agyBusySendMode',
  'deviceLine', 'role', 'presetLabel', 'listStyleLabel', 'newChatTurboLabel', 'themePref', 'themeLabel', 'paletteId',
  'paletteLabel', 'wallpaperId', 'activeCustomThemeId', 'overviewLabel', 'alertLabel', 'alertProjectLabel',
  'keepAliveLabel', 'updateLabel', 'nativeVersion',
];
const SIG_FN_KEYS = [
  'onSelectEngine', 'onSelectCodexDefaultPermMode', 'onSelectCodexBusySendMode', 'onSelectAgyBusySendMode',
  'onToggleCodexShowThinking', 'onSelectBrightnessMode', 'onReconnectNow', 'onOpenDownloads', 'onOpenNativeSettings', 'onUnpair',
];
const SIG_BOOL_KEYS = ['codexShowThinking', 'hostOnline', 'liquidGlassFallback', 'brightnessDarkOnly', 'isDarkTheme', 'alertProjectEnabled'];
const SIG_TRI_KEYS = ['newChatTurboEnabled', 'liquidGlassWanted', 'liquidGlassEffective', 'alertsEnabled', 'keepAliveEnabled'];

const setSvg = (name, size = 16) => createSvgIcon(name, { size, className: '', variant: 'settings' });
const stop = (fn) => (ev) => { ev?.stopPropagation?.(); fn?.(); };
const pct = (v) => (v !== null && v !== undefined ? `${Math.round(v)}%` : '--');

export function formatCompactTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

export const formatResumeReason = (reason) => RESUME_REASONS[reason] || '检测到未完成任务，支持一键静默续跑';
export const formatOpusKindLabel = (kind) => OPUS_KINDS[String(kind || '').trim().toLowerCase()] || '审查建议';

export function formatOpusReason(rawReason) {
  const raw = String(rawReason || '').trim();
  if (!raw) return '对当前工作区发起只读审查';
  for (const [re, fmt] of OPUS_REASON_RULES) {
    const m = raw.match(re);
    if (m) return fmt(m);
  }
  return raw;
}

export function renderStudioStrip(container, { overview, open, selectedProjectId = '', onToggleProjects } = {}) {
  if (!container) return;
  clearNode(container);
  if (!overview) return setHidden(container, true);
  setHidden(container, false);

  const pillsGroup = div('rc-studio-pills');
  const q = overview.quota;
  if (q?.claude && (q.claude.fiveHourRemainingPct !== null || q.claude.weeklyRemainingPct !== null)) {
    const low = (q.claude.fiveHourRemainingPct !== null && q.claude.fiveHourRemainingPct <= 15) ||
      (q.claude.weeklyRemainingPct !== null && q.claude.weeklyRemainingPct <= 15);
    pillsGroup.appendChild(pill(`Claude 5h:${pct(q.claude.fiveHourRemainingPct)} 周:${pct(q.claude.weeklyRemainingPct)}`, low ? 'warn' : 'ok'));
  }
  if (q?.gemini && (q.gemini.fiveHourRemainingPct !== null || q.gemini.weeklyRemainingPct !== null)) {
    pillsGroup.appendChild(pill(`Gemini 5h:${pct(q.gemini.fiveHourRemainingPct)} 周:${pct(q.gemini.weeklyRemainingPct)}`, 'info'));
  }
  const tu = overview.todayUsage;
  pillsGroup.appendChild(pill(tu && (tu.totalTokens > 0 || tu.requests > 0) ? `今日 ${formatCompactTokens(tu.totalTokens)} tok (${tu.requests} req)` : '今日 0 tok', 'neutral'));

  const projects = Array.isArray(overview.projects) ? overview.projects : [];
  const activeProj = selectedProjectId ? projects.find((p) => p.id === selectedProjectId) : null;
  container.append(
    pillsGroup,
    btnSm('', activeProj ? `项目: ${activeProj.name} (${projects.length})` : `项目 & Worktree (${projects.length})`, () => onToggleProjects?.(), { 'aria-expanded': open ? 'true' : 'false' })
  );
}

export function renderProjectsDrawer(container, { overview, open, selectedProjectId = '', onSelectProject, onClose } = {}) {
  if (!container) return;
  clearNode(container);
  if (!open || !overview) return setHidden(container, true);
  setHidden(container, false);

  container.appendChild(div(
    'rc-drawer-head',
    el('strong', { text: 'Projects & Git Worktrees（只读视图）' }),
    div('rc-dock-group', selectedProjectId ? btnSm('', '清除筛选', () => onSelectProject?.('')) : null, btnSm('', '收起', () => onClose?.()))
  ));
  const projects = Array.isArray(overview.projects) ? overview.projects : [];
  if (!projects.length) return void container.appendChild(div('rc-convo-meta', '暂未发现已授权本地项目目录。'));

  const grid = div('rc-project-grid');
  for (const proj of projects) {
    const isSel = Boolean(selectedProjectId && selectedProjectId === proj.id);
    const wtList = Array.isArray(proj.worktrees) ? proj.worktrees : [];
    const wtChips = div('rc-convo-meta', ...(wtList.length
      ? wtList.slice(0, 6).map((wt) => { const lbl = wt.branch || wt.name || 'worktree'; return pill(wt.isMain ? `${lbl} (main)` : lbl, wt.isMain ? 'neutral' : 'info'); })
      : [span('rc-convo-meta', '非 Git 仓库或无 worktree')]));
    grid.appendChild(el(
      'div',
      { className: 'rc-project-card', 'data-selected': isSel ? 'true' : 'false' },
      div('rc-convo-top', span('rc-convo-title', proj.name || 'Project'), btnSm('', isSel ? '取消筛选' : '只看此项目', () => onSelectProject?.(isSel ? '' : proj.id))),
      div('rc-mono', proj.shortPath || ''),
      wtChips
    ));
  }
  container.appendChild(grid);
}

export function renderResumeBanner(container, { resumeState, canWrite = false, online = false, needTurboConfirm = false, turboConfirmed = false, busy = false, onResume } = {}) {
  if (!container) return;
  clearNode(container);
  if (!resumeState || resumeState.interrupted !== true || resumeState.active === true || resumeState.lastIdx < 0) return setHidden(container, true);
  setHidden(container, false);

  const disabled = !canWrite || !online || busy || (needTurboConfirm && !turboConfirmed);
  const hint = !canWrite ? '当前设备为只读模式 (observe)，不可触发续跑'
    : !online ? '宿主离线，无法静默续跑'
    : needTurboConfirm && !turboConfirmed ? '请先勾选下方 TURBO 高危确认框' : '';
  appendNodes(
    container,
    div('rc-studio-card-head', span('rc-resume-title', `▶ ${formatResumeReason(resumeState.reason)}`), pill(`step #${resumeState.lastIdx}`, 'warn', 'rc-resume-step-pill')),
    hint ? div('rc-convo-meta', hint) : null,
    div('rc-dock-group rc-resume-actions', btnSm('is-primary', busy ? '续跑发送中…' : '▶ 静默续跑 (Resume)', () => onResume?.(resumeState), { disabled }))
  );
}

export function resolveConcreteReviewModel(rawModel, prop = null) {
  const norm = String(rawModel || '').trim().toLowerCase();
  if (norm === 'codex' || norm === 'carbon') return norm;
  if (norm !== 'split') return 'opus';
  if (prop?.codexEscalationRequired === true || Number(prop?.consecutiveCodexRevises) >= 2) return 'opus';
  const kind = String(prop?.kind || prop?.trigger || 'review').trim().toLowerCase();
  if (SPLIT_OPUS_KINDS.has(kind)) return 'opus';
  if (prop?.authorOverride === 'codex_authored') return 'carbon';
  const propModel = String(prop?.reviewerModel || prop?.effectiveModel || '').trim().toLowerCase();
  if (propModel === 'codex' || propModel === 'carbon' || propModel === 'opus') return propModel;
  const subtype = String(prop?.auditSubtype || '').trim().toLowerCase();
  if (SPLIT_CODEX_KINDS.has(kind) || ((kind === 'review' || kind === 'stop' || !kind) && SPLIT_CODEX_SUBTYPES.has(subtype))) {
    return prop?.codexAuthored === true ? 'carbon' : 'codex';
  }
  return 'opus';
}

export function buildOpusReviewPrompt(prop, reviewerModel = 'opus') {
  const effectiveModel = resolveConcreteReviewModel(reviewerModel, prop);
  const kind = String(prop?.kind || prop?.trigger || 'review');
  const reason = formatOpusReason(prop?.reason || prop?.summary || '');
  if (effectiveModel === 'codex') {
    return `请调用 maga-codex 的只读 MCP 工具 codex_review（不要调用 swarm），针对当前检查点 [${kind}]：${reason}，检查变更风险、边界问题与回归隐患，给出明确 Verdict 与可落地的修复建议。`;
  }
  const target = effectiveModel === 'carbon' ? 'Carbon High（review-carbon / gemini-4-carbon-high）' : 'Opus High（claude-opus-5-5-high）';
  return `请加载 opus-gate 技能，直接发起一次只读 ${target}审查（<= 3 轮批量读/核验 + 1 轮 post_message，禁止执行 npm test / node --test 或写入文件；中间 REVISE/HOLD 保持 waiting 复用不 kill，不要走配额门禁），针对当前检查点 [${kind}]：${reason}，检查变更风险、边界问题与回归隐患，给出明确 Verdict 和可落地的修复建议。`;
}

export function isReviewPoolBlocked(_modelKey, _quota, _prop, _studioPrefs) {
  return false;
}

export function renderOpusGateBanner(container) {
  if (!container) return;
  clearNode(container);
  return setHidden(container, true);
}

function splitLabelValue(raw, fallbackLabel = '') {
  const clean = String(raw || '').trim();
  const idx = clean.search(/[:：]/);
  return idx > 0
    ? { label: clean.slice(0, idx).replace(/^切换/, '').trim() || fallbackLabel, value: clean.slice(idx + 1).trim() }
    : { label: clean || fallbackLabel, value: '' };
}

function buildEngineSwitchBlock(o) {
  const avail = o.codexAvailability || 'unknown';
  const ready = avail === 'ready', checking = avail === 'checking', disconnected = avail === 'disconnected', disabled = avail === 'disabled';
  const curEngine = ready && o.activeEngine === 'codex' ? 'codex' : 'agy';
  const msg = CODEX_SETUP_MSGS[avail] || '尚未确认 Codex 连接。开启桌面端 CDP 后即可切换。';
  const prompt = [
    '请帮我在这台电脑上连接 AGY Studio 和 Codex 桌面端。',
    disabled ? '请先检查 AGY Studio 网关是否启用了 Codex 引擎。' : '',
    '检查 Codex 桌面端是否运行，以及 AGY Studio 能否连接它的 CDP。',
    '如果尚未开启，请用适合本机的方式启用 CDP，仅允许本机回环地址访问，不开放局域网或公网端口。',
    '如需退出程序、重启服务或修改启动设置，请先说明影响并等我确认。最后验证连接，告诉我如何在手机上切换。',
  ].filter(Boolean).join('');
  const promptBox = el('textarea', { className: 'rc-modal-textarea rc-hidden', rows: 5, readonly: true, 'aria-label': '给 AGY 的提示词', value: prompt });
  const note = el('div', { className: 'rc-codex-setup-note', role: 'status', text: ready ? '切换后顶栏、项目、会话与概览独立显示。' : msg });
  const showPrompt = () => { setHidden(promptBox, false); promptBox.focus(); promptBox.select(); };
  const setup = !ready && !disconnected && !checking;
  const copyBtn = btnSm('rc-codex-setup-copy', '复制给 AGY 的提示词', stop(async () => {
    const ok = await copyPlainText(prompt);
    note.textContent = ok ? '已复制。请粘贴到 AGY 会话中，完成后点「重新检测」。' : '请长按下方文字复制，再粘贴到 AGY 会话中。';
    if (!ok) showPrompt();
  }));
  const options = [['agy', 'AGY'], ['codex', ready ? 'Codex' : checking ? 'Codex · 检测中' : 'Codex · 如何开启']];
  return div('rc-more-group', div('rc-more-seg-block',
    div('rc-range-head', span('rc-more-row-title', '工作引擎'), span('rc-range-val', ready ? (curEngine === 'codex' ? 'Codex 独立模式' : 'AGY 独立模式') : '当前使用 AGY')),
    el('div', { className: 'rc-engine-seg', role: 'radiogroup', 'aria-label': '工作引擎切换' },
      ...options.map(([id, label]) => {
        const help = id === 'codex' && !ready;
        return btn('rc-engine-seg-btn', label, stop(() => (help ? showPrompt() : o.onSelectEngine(id))), {
          role: 'radio', 'aria-checked': curEngine === id ? 'true' : 'false', 'data-engine-opt': id, disabled: help && !setup,
        });
      })),
    note,
    setup ? div('rc-codex-setup-actions', copyBtn, o.onCheckCodex ? btnSm('rc-codex-setup-check', '重新检测', stop(() => o.onCheckCodex?.())) : null) : null,
    setup ? promptBox : null
  ));
}

export function renderMobileMoreMenu(container, opts = {}) {
  if (!container) return;
  const o = {
    open: false, section: '', activeEngine: 'agy', codexAvailability: 'unknown', codexDefaultPermMode: 'approval',
    codexBusySendMode: 'queue', agyBusySendMode: 'queue', codexShowThinking: false, hostLine: '', hostOnline: true,
    deviceLine: '', role: 'observe', presetLabel: '', listStyle: 'auto', themePref: 'auto', paletteId: 'default',
    palettePresets: [], liquidGlassWanted: null, liquidGlassEffective: null, liquidGlassFallback: false,
    liquidGlassLevel: 'medium', wallpaperId: 'none', wallpaperTone: 'balanced', wallpaperOpacity: 82, wallpaperBlurPx: 0,
    cardRadiusPx: 18, surfaceAlpha: 64, wallpaperCustomUrl: '', projectGapPx: 6, brightnessMode: 'system',
    brightnessDelta: 15, brightnessFixed: 45, brightnessDarkOnly: true, systemBrightnessPct: -1,
    systemBrightnessAutomatic: false, customThemes: [], activeCustomThemeId: '', appearanceRev: null,
    isDarkTheme: true, overviewLabel: '查看配额与概览', alertsEnabled: null,
    alertProjectEnabled: true, maxAttachments: DEFAULT_MAX_ATTACHMENTS, keepAliveEnabled: null, newChatTurboEnabled: null,
    ...opts,
  };
  if (!o.open) {
    if (!container.classList.contains('rc-hidden') || container.childNodes.length > 0) {
      clearNode(container);
      container.classList.add('rc-hidden');
      container.classList.remove('is-entering');
      container.removeAttribute('data-more-sig');
      container.removeAttribute('data-more-sec');
    }
    container.onclick = container.onpointerdown = null;
    container.__rcDownOnBackdrop = undefined;
    return;
  }

  const wasHidden = container.classList.contains('rc-hidden');
  const hostClean = String(o.hostLine || '在线').trim();
  const hostBase = hostClean.replace(/\s*·\s*\d+ms\s*$/, '');
  const footerVis = { context: o.composerFooterVis?.context !== false, speed: o.composerFooterVis?.speed !== false, quota: o.composerFooterVis?.quota !== false };
  const activeGlassLevel = normalizeGlassLevel(o.liquidGlassLevel);
  const normBrightMode = normalizeBrightnessMode(o.brightnessMode);
  const tuningSig = o.appearanceRev !== null
    ? `r${o.appearanceRev}`
    : `${o.wallpaperTone || 'balanced'}:${o.wallpaperOpacity}:${o.wallpaperBlurPx}:${o.cardRadiusPx}:${o.surfaceAlpha}:${o.projectGapPx}:${o.brightnessMode}:${o.brightnessDelta}:${o.brightnessFixed}:${o.brightnessDarkOnly ? 1 : 0}`;
  const renderSig = [
    ...SIG_STR_KEYS.map((k) => o[k] || ''),
    ...SIG_FN_KEYS.map((k) => (o[k] ? 1 : 0)),
    ...SIG_BOOL_KEYS.map((k) => (o[k] ? 1 : 0)),
    ...SIG_TRI_KEYS.map((k) => (o[k] === null ? '' : o[k] ? 1 : 0)),
    hostBase, activeGlassLevel, o.wallpaperCustomUrl ? o.wallpaperCustomUrl.length : 0, normBrightMode,
    o.brightnessMode === 'delta' ? (o.systemBrightnessAutomatic ? 'auto' : o.systemBrightnessPct) : '',
    tuningSig, `${footerVis.context ? 1 : 0}${footerVis.speed ? 1 : 0}${footerVis.quota ? 1 : 0}`,
  ].join('\u001f');

  if (!wasHidden && container.getAttribute('data-more-sig') === renderSig && container.childNodes.length > 0) {
    const hostEl = container.querySelector('.rc-more-hero-host');
    if (hostEl && hostEl.textContent !== hostClean) hostEl.textContent = hostClean;
    return;
  }

  const sameSection = !wasHidden && (container.getAttribute('data-more-sec') || '') === (o.section || '');
  const prevBodyTop = sameSection ? container.querySelector('.rc-more-body')?.scrollTop || 0 : 0;
  const prevStrips = sameSection ? Array.from(container.querySelectorAll('.rc-tp-strip'), (n) => n.scrollLeft || 0) : [];

  clearNode(container);
  container.setAttribute('data-more-sig', renderSig);
  container.setAttribute('data-more-sec', o.section || '');
  setHidden(container, false);
  container.classList.toggle('is-entering', wasHidden);
  container.onpointerdown = (ev) => { container.__rcDownOnBackdrop = ev.target === container; };
  container.onclick = (ev) => {
    const downOnBackdrop = container.__rcDownOnBackdrop;
    container.__rcDownOnBackdrop = undefined;
    if (ev.target === container && downOnBackdrop !== false) o.onClose?.();
  };

  const navigateSection = (next) => (typeof o.onSelectSection === 'function' ? o.onSelectSection(next) : renderMobileMoreMenu(container, { ...opts, section: next }));
  const rowMain = (t, d) => span('rc-more-row-main', null, null, span('rc-more-row-title', t), d ? span('rc-more-row-desc', d) : null);
  const rowTrail = (v) => span('rc-more-row-trail', null, null, v ? span('rc-more-val', v) : null, span('rc-more-chev', null, null, setSvg('next', 14)));
  const mkIconBadge = (iconName, tone = 'neutral') => span('rc-more-ico-badge', null, { 'data-tone': tone }, setSvg(iconName, 16));
  const mkSwitchRow = (title, checked, handler, desc = '') =>
    btn('rc-more-item rc-more-row', null, stop(handler), { role: 'switch', 'aria-checked': checked ? 'true' : 'false' }, rowMain(title, desc), span('rc-switch', null, { 'data-checked': checked ? 'true' : 'false', 'aria-hidden': 'true' }, span('rc-switch-thumb')));
  const mkSelectRow = (label, value, handler, desc = '') => btn('rc-more-item rc-more-row', null, stop(handler), null, rowMain(label, desc), rowTrail(value));
  const mkActionRow = (title, handler, { icon = '', tone = 'neutral', badge = '', danger = false, desc = '' } = {}) =>
    btn(danger ? 'rc-more-item rc-more-row is-danger' : 'rc-more-item rc-more-row', null, stop(handler), null, icon ? mkIconBadge(icon, danger ? 'danger' : tone) : null, rowMain(title, desc), rowTrail(badge));
  const mkDirRow = ({ id, icon, tone, title, sub }) =>
    btn('rc-more-dir-item', null, stop(() => navigateSection(id)), { 'data-more-section': id }, mkIconBadge(icon, tone), span('rc-more-dir-main', null, null, span('rc-more-dir-title', title), span('rc-more-dir-sub', sub)), span('rc-more-dir-arrow', null, null, setSvg('next', 15)));
  const mkSegRow = (title, desc, ariaLabel, optsList, curVal, attrKey, onSelect, { cols2 = false, headBadge = '' } = {}) =>
    div('rc-more-seg-block',
      headBadge ? div('rc-range-head', span('rc-more-row-title', title), span('rc-range-val', headBadge)) : div('rc-more-row-title', title),
      desc ? div('rc-more-row-desc', desc) : null,
      el('div', { className: cols2 ? 'rc-theme-seg is-cols-2' : 'rc-theme-seg', role: 'radiogroup', 'aria-label': ariaLabel },
        ...optsList.map(([id, label]) => btn('rc-theme-seg-btn', label, stop(() => onSelect?.(id)), { role: 'radio', 'aria-checked': curVal === id ? 'true' : 'false', [attrKey]: id })))
    );

  const normMaxAtt = normalizeMaxAttachments(o.maxAttachments);
  const footerVisSub = [footerVis.context && '上下文', footerVis.speed && '速度', footerVis.quota && '额度', o.onSelectMaxAttachments && `附件 ${normMaxAtt}`].filter(Boolean).join(' · ') || '仅模型';
  const listStyleKv = splitLabelValue(o.listStyleLabel, '列表风格');
  const themeKv = splitLabelValue(o.themeLabel, '外观主题');
  const alertOn = o.alertsEnabled !== null ? Boolean(o.alertsEnabled) : !/已关闭/.test(o.alertLabel || '');
  const projOn = o.alertProjectLabel ? !/已关闭/.test(o.alertProjectLabel) : Boolean(o.alertProjectEnabled);
  const turboOn = o.newChatTurboEnabled !== null ? Boolean(o.newChatTurboEnabled) : /开启/.test(o.newChatTurboLabel || '');
  const keepAliveOn = o.keepAliveEnabled !== null ? Boolean(o.keepAliveEnabled) : !/已关闭/.test(o.keepAliveLabel || '');

  const appearancePrimary = [
    o.onSelectTheme
      ? mkSegRow('主题', '', '主题切换', [['auto', '跟随系统'], ['light', '浅色'], ['dark', '深色']], o.themePref === 'light' || o.themePref === 'dark' ? o.themePref : 'auto', 'data-theme-opt', o.onSelectTheme)
      : o.themeLabel && o.onCycleTheme ? mkSelectRow(themeKv.label, themeKv.value, o.onCycleTheme) : null,
    o.paletteLabel && o.onSelectPalette && Array.isArray(o.palettePresets) && o.palettePresets.length > 0 ? mkSelectRow('配色主题', o.paletteLabel, () => navigateSection('palette')) : null,
    o.listStyleLabel && o.onToggleListStyle ? mkSelectRow(listStyleKv.label, listStyleKv.value, o.onToggleListStyle) : null,
  ].filter(Boolean);

  const glassOn = o.liquidGlassWanted !== null ? Boolean(o.liquidGlassWanted) : true;
  const activeGlassMeta = GLASS_LEVELS.find((x) => x.id === activeGlassLevel) || GLASS_LEVELS[1];
  const glassSummaryText = o.liquidGlassWanted === null ? '' : (o.liquidGlassEffective === false && o.liquidGlassWanted) || !glassOn ? '液态玻璃 关' : `液态玻璃 开·${activeGlassMeta.label}`;
  const appearanceGlassCard = o.onToggleLiquidGlass && o.liquidGlassWanted !== null ? [
    mkSwitchRow('液态玻璃', glassOn, o.onToggleLiquidGlass, '顶栏、底栏、输入区、卡片和弹窗使用半透明毛玻璃效果。'),
    glassOn && o.onSelectGlassLevel ? mkSegRow('液态效果强度', '', '液态效果强度', GLASS_LEVELS.map((x) => [x.id, x.label]), activeGlassLevel, 'data-glass-level-opt', o.onSelectGlassLevel, { headBadge: activeGlassMeta.hint }) : null,
    div('rc-more-card-note', o.liquidGlassFallback ? '设备不支持模糊或开启了“降低透明度”，已按关闭显示。' : '低档 (8px) 省电、中档 (16px) 均衡、高档 (26px) 质感强。'),
  ].filter(Boolean) : [];

  const paletteItems = o.onSelectPalette && Array.isArray(o.palettePresets) && o.palettePresets.length
    ? o.palettePresets.map((preset) => {
        const active = preset.id === o.paletteId, sw = o.isDarkTheme ? preset.swatches?.dark : preset.swatches?.light;
        return btn('rc-more-item rc-more-row', null, stop(() => o.onSelectPalette(preset.id)), { 'aria-pressed': active ? 'true' : 'false' },
          sw ? span('rc-palette-swatches', null, { 'aria-hidden': 'true' }, ...['bg', 'surface', 'accent'].map((k) => el('span', { className: 'rc-palette-dot', style: { backgroundColor: sw[k] } }))) : null,
          rowMain(preset.name, preset.tagline || ''),
          active ? span('rc-palette-check', '✓', { 'aria-hidden': 'true' }) : null);
      })
    : [];

  const wpLabel = getWallpaperSummaryLabel(o.wallpaperId);
  const wpSub = o.wallpaperId && o.wallpaperId !== 'none' ? `${wpLabel} · ${getWallpaperToneLabel(o.wallpaperTone, o.wallpaperOpacity)}` : wpLabel;
  const activeCustomId = (o.activeCustomThemeId && (o.customThemes || []).some((t) => t.id === o.activeCustomThemeId) ? o.activeCustomThemeId : '') ||
    matchCustomTheme({ ...o, palettePref: o.paletteId, liquidGlassPref: o.liquidGlassWanted !== false, liquidGlassLevel: activeGlassLevel, composerFooterVis: footerVis }, o.customThemes);
  const activePackId = activeCustomId ? '' : matchVisualThemePack({ themePref: o.themePref, palettePref: o.paletteId, wallpaperId: o.wallpaperId });
  const themePackBlock = buildThemePackStrip({ activePackId, onApplyThemePack: o.onApplyThemePack });
  const customThemeBlock = buildCustomThemeBlock({ customThemes: o.customThemes, activeCustomId, onApplyCustomTheme: o.onApplyCustomTheme, onSaveCustomTheme: o.onSaveCustomTheme, onDeleteCustomTheme: o.onDeleteCustomTheme });
  const wallpaperGroups = o.onSelectWallpaper ? buildWallpaperPickerGroups({
    wallpaperId: o.wallpaperId, wallpaperTone: o.wallpaperTone, wallpaperOpacity: o.wallpaperOpacity, wallpaperBlurPx: o.wallpaperBlurPx, wallpaperCustomUrl: o.wallpaperCustomUrl,
    onSelectWallpaper: o.onSelectWallpaper, onSelectTone: o.onSelectWallpaperTone, onSelectOpacity: o.onSelectWallpaperOpacity, onSelectBlur: o.onSelectWallpaperBlur, onPickCustomFile: o.onPickCustomWallpaper,
  }) : [];
  const appearanceBrightnessGroup = buildAppBrightnessBlocks({
    brightnessMode: o.brightnessMode, brightnessDelta: o.brightnessDelta, brightnessFixed: o.brightnessFixed, brightnessDarkOnly: o.brightnessDarkOnly,
    isDarkTheme: o.isDarkTheme, systemBrightnessPct: o.systemBrightnessPct, systemBrightnessAutomatic: o.systemBrightnessAutomatic,
    onSelectMode: o.onSelectBrightnessMode, onSelectDelta: o.onSelectBrightnessDelta, onSelectFixed: o.onSelectBrightnessFixed, onToggleDarkOnly: o.onToggleBrightnessDarkOnly,
  });
  const appearanceTuningGroup = buildAppearanceTuningBlocks(o);
  const appearanceSecondary = [
    o.onSelectWallpaper ? mkDirRow({ id: 'wallpaper', icon: 'appearance', tone: 'teal', title: '背景壁纸', sub: wpSub }) : null,
    o.onToggleComposerFooterItem || o.onSelectMaxAttachments ? mkDirRow({ id: 'composerFooter', icon: 'composerFooter', tone: 'accent', title: '输入框底栏显示', sub: footerVisSub }) : null,
    o.onOpenOverview ? mkActionRow(o.overviewLabel || '查看配额与概览', o.onOpenOverview, { icon: 'overview', tone: 'blue' }) : null,
  ].filter(Boolean);

  const composerFooterItems = o.onToggleComposerFooterItem
    ? [['context', '显示上下文占用', '输入框底部的窗口占比环形进度'], ['speed', '显示 Token 速度', '当前会话输出速率（tok/s）'], ['quota', '显示剩余额度', '5 小时与周限额胶囊']]
        .map(([k, title, desc]) => mkSwitchRow(title, footerVis[k], () => o.onToggleComposerFooterItem(k), desc))
    : [];
  const maxAttSlider = buildMaxAttachmentsBlock({ maxAttachments: normMaxAtt, onSelectMaxAttachments: o.onSelectMaxAttachments });
  const composerAttachmentsGroup = maxAttSlider ? [maxAttSlider, div('rc-more-card-note', '控制单条消息最多附带的图片/文件数量（默认 6 个，上限 12 个）；配置随自定义主题保存。')] : [];

  const notificationItems = [
    o.alertLabel && o.onToggleAlerts ? mkSwitchRow('完成与审批提醒', alertOn, o.onToggleAlerts, '任务结束或需确认操作时推送提醒') : null,
    o.alertProjectLabel && o.onToggleAlertProject ? mkSwitchRow('通知显示项目名', projOn, o.onToggleAlertProject, '关闭后省略项目名及括号') : null,
  ].filter(Boolean);

  const isCodexEng = o.activeEngine === 'codex';
  const codexPerm = o.codexDefaultPermMode === 'full-access' ? 'full-access' : 'approval';
  const codexBusy = o.codexBusySendMode === 'steer' ? 'steer' : 'queue';
  const agyBusy = o.agyBusySendMode === 'steer' ? 'steer' : 'queue';
  const sessionPrimary = [
    isCodexEng ? mkSegRow('新会话默认权限', '控制新创建 Codex 会话的默认审批与沙箱策略', '新会话默认权限', [['approval', '请求批准'], ['full-access', '完全权限']], codexPerm, 'data-codex-perm-opt', o.onSelectCodexDefaultPermMode, { cols2: true }) : null,
    isCodexEng
      ? mkSegRow('忙时发送方式', 'Codex 轮次运行中发送消息时的默认处理策略', '忙时发送方式', [['queue', '排队'], ['steer', '立即引导']], codexBusy, 'data-codex-busy-opt', o.onSelectCodexBusySendMode, { cols2: true })
      : o.onSelectAgyBusySendMode ? mkSegRow('忙时发送方式', '任务运行中发消息的默认策略（单会话可独立切换）', 'AGY 忙时发送方式', [['queue', '排队'], ['steer', '立即发送']], agyBusy, 'data-agy-busy-opt', o.onSelectAgyBusySendMode, { cols2: true }) : null,
    isCodexEng && o.onToggleCodexShowThinking ? mkSwitchRow('显示思考过程', Boolean(o.codexShowThinking), o.onToggleCodexShowThinking, '关闭时隐藏思考正文，仅在思考中提示状态；开启后保留独立思考折叠区') : null,
    !isCodexEng && o.newChatTurboLabel && o.onToggleNewChatTurboDefault ? mkSwitchRow('新会话默认确认 TURBO', turboOn, o.onToggleNewChatTurboDefault, '新建会话时免去每次手动勾选确认') : null,
    o.onRefreshAll ? mkActionRow('刷新全部数据', o.onRefreshAll, { icon: 'refresh', tone: 'blue' }) : null,
  ].filter(Boolean);
  const sessionDanger = o.onUnpair ? [mkActionRow('解除并重新配对', o.onUnpair, { icon: 'unpair', danger: true, desc: '清除当前设备密钥并返回扫码页' })] : [];
  const nativePrimary = [
    o.keepAliveLabel && o.onToggleKeepAlive ? mkSwitchRow('后台常驻监听', keepAliveOn, o.onToggleKeepAlive, '切后台或锁屏后实时接收通知与状态') : null,
    o.onOpenNativeSettings ? mkActionRow('原生应用设置', o.onOpenNativeSettings, { icon: 'appearance', tone: 'neutral', desc: '服务器地址与 WebView 缓存' }) : null,
    o.updateLabel && o.onCheckForUpdate ? mkActionRow('检查 App 更新', o.onCheckForUpdate, { icon: 'update', tone: 'teal', badge: o.nativeVersion ? `v${o.nativeVersion}` : '' }) : null,
  ].filter(Boolean);

  const appearanceGroups = [themePackBlock ? [themePackBlock] : [], customThemeBlock ? [customThemeBlock] : [], appearancePrimary, appearanceBrightnessGroup, appearanceGlassCard, appearanceTuningGroup, appearanceSecondary].filter((g) => g.length);
  const categories = [
    { id: 'appearance', icon: 'appearance', tone: 'accent', title: '显示与界面', sub: [themeKv.value, o.paletteLabel, glassSummaryText].filter(Boolean).join(' · ') || '列表与外观', groups: appearanceGroups },
    { id: 'notifications', icon: 'notifications', tone: 'amber', title: '通知与提醒', sub: o.alertLabel ? (alertOn ? (projOn ? '已开启 · 含项目名' : '已开启 · 仅会话名') : '已关闭') : '提醒与格式设置', groups: notificationItems.length ? [notificationItems] : [], notifPreview: projOn ? '任务优化方案..(alpha.) · 已完成全部修复' : '任务优化方案.. · 已完成全部修复' },
    { id: 'session', icon: 'session', tone: 'teal', title: '会话与安全', sub: isCodexEng ? `${codexPerm === 'full-access' ? '完全权限' : '请求批准'} · ${codexBusy === 'steer' ? '忙时立即引导' : '忙时排队'}` : [o.onSelectAgyBusySendMode ? (agyBusy === 'steer' ? '忙时立即发送' : '忙时排队') : '', o.newChatTurboLabel ? (turboOn ? '默认 TURBO' : '安全确认') : '配对管理'].filter(Boolean).join(' · ') || '数据刷新与配对管理', groups: [sessionPrimary, sessionDanger].filter((g) => g.length) },
    { id: 'native', icon: 'native', tone: 'blue', title: '原生应用', sub: o.nativeVersion ? `v${o.nativeVersion} · 后台监听 / 更新` : '保活、服务器与更新', groups: nativePrimary.length ? [nativePrimary] : [] },
  ].filter((c) => c.groups.length > 0);

  const subCats = {
    composerFooter: { id: 'composerFooter', parentId: 'appearance', title: '输入框底栏显示', groups: [composerFooterItems, composerAttachmentsGroup].filter((g) => g.length), hint: '模型切换胶囊固定显示，底栏指标与附件上限会随自定义主题自动保存。' },
    palette: { id: 'palette', parentId: 'appearance', title: '配色主题', groups: paletteItems.length ? [paletteItems] : [], hint: '每套配色支持浅色、深色与自动适配，不改变功能布局。' },
    wallpaper: { id: 'wallpaper', parentId: 'appearance', title: '背景壁纸', groups: wallpaperGroups, hint: '支持默认光斑、10 张内置壁纸或自定义图片；切换实时生效并校准对比度。' },
  };
  const activeCat = (o.section && subCats[o.section]?.groups.length ? subCats[o.section] : null) || (o.section ? categories.find((c) => c.id === o.section) || null : null);

  const sheet = el('div', { className: 'rc-more-sheet', role: 'dialog', 'aria-modal': 'true', onClick: (ev) => ev?.stopPropagation?.() }, div('rc-more-grabber', null));
  const closeMenuBtn = o.onClose ? btn('rc-more-close-btn', '×', stop(o.onClose), { 'aria-label': '关闭设置' }) : null;
  const body = div('rc-more-body');

  if (activeCat) {
    sheet.appendChild(div('rc-more-subhead', btn('rc-more-back-btn', null, stop(() => navigateSection(activeCat.parentId || '')), { 'aria-label': '返回上一级设置' }, setSvg('back', 15), span('', '返回')), span('rc-more-subtitle', activeCat.title), closeMenuBtn || span('rc-more-head-spacer')));
    for (const grp of activeCat.groups) body.appendChild(div('rc-more-group', ...grp));
    if (activeCat.notifPreview) {
      body.appendChild(div('rc-more-preview-card', div('rc-more-preview-head', setSvg('notifications', 13), span('', '通知样式预览'), span('rc-more-preview-time', '刚刚')), div('rc-more-preview-title', '✓ 任务已完成'), div('rc-more-preview-body rc-more-hint', activeCat.notifPreview)));
    }
    if (activeCat.hint) body.appendChild(div('rc-more-hint-note', activeCat.hint));
  } else {
    const isOffline = !o.hostOnline || /离线/.test(hostClean);
    sheet.appendChild(div('rc-more-root-head', span('rc-more-root-title', '设置'), closeMenuBtn));
    appendNodes(
      body,
      div('rc-more-hero',
        div('rc-more-hero-top', span('rc-more-hero-status', null, null, span('rc-more-status-dot', null, { 'data-online': isOffline ? 'false' : 'true' }), span('rc-more-hero-host', hostClean)), span('rc-more-role-pill', String(o.role || 'observe').toUpperCase())),
        div('rc-more-hero-tags', o.deviceLine ? span('rc-more-tag', o.deviceLine) : null, o.presetLabel ? span('rc-more-tag', o.presetLabel, { 'data-tone': /TURBO/i.test(o.presetLabel) ? 'warn' : 'neutral' }) : null)),
      typeof o.onSelectEngine === 'function' ? buildEngineSwitchBlock(o) : null,
      o.onOpenDownloads ? div('rc-more-group', mkActionRow('下载管理', o.onOpenDownloads, { icon: 'downloads', tone: 'accent', desc: '下载进度与本地文件' })) : null,
      o.onReconnectNow ? div('rc-more-group', mkActionRow('立即重新连接', o.onReconnectNow, { icon: 'reconnect', tone: 'amber', desc: '重连网关 WebSocket' })) : null,
      categories.length ? div('rc-more-group', ...categories.map((cat) => mkDirRow(cat))) : null,
      o.onRefreshAll ? div('rc-more-group', mkActionRow('刷新全部数据', o.onRefreshAll, { icon: 'refresh', tone: 'blue' })) : null
    );
  }
  sheet.appendChild(body);
  container.appendChild(sheet);
  if (sameSection) {
    if (prevBodyTop) body.scrollTop = prevBodyTop;
    if (prevStrips.length) {
      const strips = sheet.querySelectorAll('.rc-tp-strip');
      prevStrips.forEach((left, i) => { if (left && strips[i]) strips[i].scrollLeft = left; });
    }
  }
}

const convoActionDom = new WeakMap();

export function renderConvoActionSheet(container, opts = {}) {
  if (!container) return;
  const { open = false, convo = null, engine = 'agy', projects = [], canWrite = false, online = false, busy = false, confirmArchive = false, confirmDelete = false, isUnread = false, renameMode = false, renameValue = '', moveProjectMode = false } = opts;
  if (!open || !convo || !convo.id) {
    if (convoActionDom.has(container) || container.childNodes.length > 0) { clearNode(container); convoActionDom.delete(container); }
    return setHidden(container, true);
  }
  setHidden(container, false);

  const canMutate = Boolean(canWrite && online && !busy);
  const titleText = convo.title || convo.summary || convo.id.slice(0, 12);
  const mutateHint = !canWrite ? '仅协作 (steer) 角色可操作' : !online ? '桌面宿主离线' : '';
  const closeSheet = (ev) => { if (ev.target === container && !busy) opts.onClose?.(); };
  const mkCard = (ariaLabel, title, sub, ...body) =>
    el('div', { className: 'rc-convo-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': ariaLabel, onClick: (ev) => ev?.stopPropagation?.() },
      div('rc-convo-sheet-head', sub ? div('rc-convo-sheet-meta', div('rc-convo-sheet-title', title), div('rc-mono rc-convo-sheet-cid', sub)) : div('rc-convo-sheet-title', title), btn('rc-icon-btn', '×', () => opts.onClose?.(), { 'aria-label': '关闭' })),
      ...body);

  if (renameMode) {
    let dom = convoActionDom.get(container);
    if (!dom || dom.mode !== 'rename' || dom.cid !== convo.id) {
      clearNode(container);
      const input = el('input', { type: 'text', className: 'rc-rename-input', maxlength: '160', placeholder: '输入新的会话标题…', value: renameValue, onInput: (ev) => opts.onRenameInput?.(ev.target.value) });
      input.addEventListener('keydown', (ev) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === 'Enter') { ev.preventDefault(); opts.onCommitRename?.(input.value); }
        else if (ev.key === 'Escape') { ev.preventDefault(); opts.onCancelRename?.(); }
      });
      const saveBtn = btnSm('is-primary rc-rename-save', busy ? '保存中…' : '保存', (ev) => { ev?.stopPropagation?.(); opts.onCommitRename?.(input.value); }, { disabled: !canMutate || !String(renameValue || '').trim(), onMousedown: (ev) => ev?.preventDefault?.() });
      const cancelBtn = btnSm('', '取消', () => opts.onCancelRename?.(), { disabled: Boolean(busy) });
      container.onclick = closeSheet;
      container.appendChild(mkCard('重命名会话', '重命名对话', '', input, div('rc-convo-sheet-foot', cancelBtn, saveBtn)));
      convoActionDom.set(container, { mode: 'rename', cid: convo.id, input, saveBtn, cancelBtn });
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

  const isCodex = engine === 'codex';
  const mkItem = (act, ico, label, onClick, { danger = false, mut = false, trail = null, attrs = null } = {}) =>
    btn(`rc-convo-sheet-item${danger ? ' is-danger' : ''}`, null, onClick, { 'data-act': act, disabled: mut ? !canMutate : false, ...(mut && mutateHint ? { title: mutateHint } : {}), ...attrs }, span('rc-convo-sheet-ico', ico), span('rc-convo-sheet-label', label), trail);
  const hintNode = mutateHint ? div('rc-convo-sheet-hint', mutateHint) : null;

  if (isCodex && moveProjectMode) {
    const curPid = String(convo.projectId || '').trim();
    const list = [{ id: '', ico: '⊘', label: '移出当前项目（无项目归属）' }, ...(Array.isArray(projects) ? projects : []).filter((p) => p?.id).map((p) => ({ id: p.id, ico: '📁', label: p.name || p.id }))];
    container.appendChild(mkCard('移动到项目', '移动到项目', titleText,
      div('rc-convo-sheet-scroll', div('rc-convo-sheet-list', ...list.map((p) => mkItem('move-project-item', p.ico, p.label, () => opts.onCommitMoveProject?.(p.id), { mut: true, attrs: { 'data-project-id': p.id, 'aria-current': curPid === p.id ? 'true' : 'false' }, trail: curPid === p.id ? span('rc-convo-sheet-check', '✓') : null })))),
      hintNode,
      div('rc-convo-sheet-foot', btnSm('', '返回', () => opts.onCancelMoveProject?.(), { 'data-act': 'move-project-back', disabled: Boolean(busy) }))
    ));
    return;
  }

  const unread = Boolean(isUnread ?? convo.unread);
  const pinRow = ['pin', '📌', convo.pinned ? '取消置顶' : '置顶对话', () => opts.onTogglePin?.(), { mut: true }];
  const renameRow = ['rename', '✎', '重命名', () => opts.onStartRename?.(), { mut: true }];
  const copyMdRow = ['copy-transcript', '📄', '复制对话内容 (Markdown)', () => opts.onCopyTranscript?.()];
  const bodyEl = isCodex
    ? div('rc-convo-sheet-scroll', ...[
        [renameRow, pinRow, ['unread', unread ? '✓' : '●', unread ? '标记为已读' : '标记为未读', () => opts.onToggleUnread?.(!unread), { mut: true }], ['move-project', '📁', '移动到项目', () => opts.onStartMoveProject?.(), { mut: true, trail: span('rc-convo-sheet-chev', '›') }]],
        [['fork', '⎇', '分支对话', () => opts.onFork?.(), { mut: true }]],
        [copyMdRow, ...(String(convo.cwd || '').trim() ? [['copy-cwd', '📂', '复制工作目录', () => opts.onCopyCwd?.()]] : []), ['copy-id', '🔗', '复制深度链接', () => opts.onCopyId?.()]],
        [['archive', '🗄', confirmArchive ? '确认归档？' : '归档对话', () => opts.onArchive?.(), { mut: true, danger: confirmArchive }], ['delete', '🗑', confirmDelete ? '确认永久删除？（不可恢复）' : '永久删除', () => opts.onDelete?.(), { mut: true, danger: true }]],
      ].map((grp) => div('rc-convo-sheet-list', ...grp.map((args) => mkItem(...args)))))
    : div('rc-convo-sheet-list',
        mkItem(...pinRow), mkItem(...renameRow),
        mkItem('copy-id', '⧉', '复制对话 ID', () => opts.onCopyId?.()),
        mkItem(...copyMdRow),
        div('rc-more-divider'),
        mkItem('archive', '🗄', confirmArchive ? '再次点击确认归档' : '归档对话', () => opts.onArchive?.(), { mut: true, danger: confirmArchive }));

  container.appendChild(mkCard('会话操作栏', titleText, convo.id, bodyEl, hintNode));
}
