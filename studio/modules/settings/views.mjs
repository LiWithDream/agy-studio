/**
 * Pure-DOM View Entrypoints & Orchestration Helpers for MAGA Settings (L1 Overview -> L2/L3 Drill-down Pages).
 */
import { fragmentWithDoc, h } from '../../shared/dom-kit.mjs';
import {
  TIER_NAMES,
  TIER_ORDER,
  createBackIcon,
  createCategoryIcon,
  createChevRightIcon,
  createCloseIcon,
} from './constants.mjs';
import { getRemoteL1Summary, renderL2Remote } from './remote-view.mjs';
import {
  OPT_SEMI_AUTO,
  REVIEW_MODELS,
  SHARED_3D_TAIL,
  mapLocalizedOptions,
  percentOptions,
  renderActionBtn,
  renderCard,
  renderDescRow,
  renderDrillRow,
  renderOptGroup,
  renderSectionL,
  renderSegRow,
  renderSegRowL,
  renderStackRow,
  renderSwitchList,
  renderSwitchRow,
  renderToolbar,
  renderTools,
} from './ui-primitives.mjs';
import { renderUpdateCard } from './update-view.mjs';
import {
  renderAutonomyProfileSection,
  renderCodexStatusRow,
  renderL3AutoCompact,
  renderL3Codex,
  renderL3OpusGate,
} from './views-autonomy.mjs';
import { renderL2Workspace, renderL3AiSuggestions, renderL3GitWorkflow } from './views-workspace.mjs';
import { getAppearanceEntrySummary, renderL3AppearanceStudio } from './views-appearance.mjs';

export {
  renderAutonomyProfileSection,
  renderCodexStatusRow,
  renderDrillRow,
  renderL2Workspace,
  renderL3AiSuggestions,
  renderL3AppearanceStudio,
  renderL3AutoCompact,
  renderL3Codex,
  renderL3GitWorkflow,
  renderL3OpusGate,
  renderOptGroup,
  renderSegRow,
  renderSwitchRow,
};

const PARENT_AGY = ['AGY Studio 设置', 'AGY Studio'];
const PARENT_MODELS = ['模型与协同', 'Models & Agents'];
const PARENT_STREAM = ['对话与过程流', 'Conversation & Stream'];
const PARENT_WORKSPACE = ['工作区与面板', 'Workspace & Panels'];
const PARENT_APPEARANCE = ['语言与外观', 'Language & Appearance'];

const VIEW_META = {
  l1: ['AGY Studio 设置', 'AGY Studio Settings'],
  models: ['模型与协同', 'Models & Agents', ...PARENT_AGY],
  'models-opus-gate': ['审查节点与配额熔断', 'Review Checkpoints & Floors', ...PARENT_MODELS],
  'models-codex': ['GPT / Codex 渠道与凭据', 'GPT / Codex Channel & Auth', ...PARENT_MODELS],
  'models-tiers': ['按家族默认思考档位', 'Default Tier by Family', ...PARENT_MODELS],
  'models-hidden': ['隐藏不常用模型', 'Hidden Models', ...PARENT_MODELS],
  'models-theme': ['胶囊与思考条样式', 'Capsule & Effort Bar UI', ...PARENT_MODELS],
  stream: ['对话与过程流', 'Conversation & Stream', ...PARENT_AGY],
  'stream-auto-compact': ['智能压缩上下文', 'Auto-Compact', ...PARENT_STREAM],
  workspace: ['工作区与面板', 'Workspace & Panels', ...PARENT_AGY],
  'workspace-ai-suggestions': ['AI 对话建议', 'AI Chat Suggestions', ...PARENT_WORKSPACE],
  'workspace-git-workflow': ['Git 并行工作流', 'Git Workflow', ...PARENT_WORKSPACE],
  remote: ['远程控制', 'Remote Control', ...PARENT_AGY],
  appearance: ['语言与外观', 'Language & Appearance', ...PARENT_AGY],
  'appearance-studio': ['桌面外观定制', 'Desktop Appearance Studio', ...PARENT_APPEARANCE],
};

export function getHostExecutorSummary(catalog, val, L) {
  if (val && val !== 0) {
    const hit = catalog.executors.find((e) => e.value === val);
    if (hit) return hit.label.replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, '');
  }
  return L('默认执行器', 'Default exec');
}

export function getViewMeta(view, L) {
  const m = VIEW_META[view] || VIEW_META.l1;
  return { title: L(m[0], m[1]), parent: m[2] ? L(m[2], m[3]) : '' };
}

export function renderL1(p, base, catalog, { studioPrefs, state, L, doc }) {
  const execVal = studioPrefs.getHostPref('orchestratorExecutorModel');
  const modelsSummary = `${p.opusGateModel === 'codex' ? 'Codex' : 'Opus'} · ${getHostExecutorSummary(catalog, execVal, L)}`;
  const stepMode = studioPrefs.getStepStreamMode();
  const stepLabels = {
    inline: L('保留简报', 'Inline Briefs'),
    expanded: L('保留简报', 'Inline Briefs'),
    compact: L('紧凑折叠', 'Compact'),
    verbose: L('全量详细', 'Verbose'),
  };
  const streamSummary = `${p.hideThinkingProse ? L('隐藏思考正文', 'Thought hidden') : L('显示思考正文', 'Thought shown')} · ${stepLabels[stepMode] || stepLabels.inline}`;
  const wsSummary = `${p.overviewUsageEnabled ? L('用量开', 'Usage on') : L('用量关', 'Usage off')} · ${
    base.modules?.claudeUxHideSidebarProjects === true
      ? L('最近对话', 'Recents')
      : p.sidebarProjectCapEnabled !== false
        ? L(`上限 ${p.sidebarProjectMaxPerProject || '∞'}/${p.sidebarProjectMaxTotal || '∞'}`, `Cap ${p.sidebarProjectMaxPerProject || '∞'}/${p.sidebarProjectMaxTotal || '∞'}`)
        : L('原生分组', 'Native')
  }`;
  const motionLabels = { full: L('完整', 'Full'), reduced: L('精简', 'Reduced'), off: L('关闭', 'Off') };
  const wpSummary = p.appearanceWallpaper && p.appearanceWallpaper !== 'none'
    ? L('壁纸开', 'Wallpaper')
    : motionLabels[p.motionLevel] || 'Full';
  const appSummary = `${base.modules?.i18n ? '中文' : 'EN'} · ${base.cjkFontScale || '95'}% · ${wpSummary}`;
  const cats = [
    ['models', L('模型与协同', 'Models & Agents'), L('跨模型审查、GPT/Codex 渠道、默认档位、执行器与胶囊样式', 'Cross-family review, GPT/Codex channel, tiers, executor & capsule UI'), modelsSummary],
    ['stream', L('对话与过程流', 'Conversation & Stream'), L('思考正文、工具细节收起、置顶步骤计划与代码折叠', 'Thinking prose, tool collapse, pinned step plan & code folding'), streamSummary],
    ['workspace', L('工作区与面板', 'Workspace & Panels'), L('用量统计、子代理胶囊、侧栏与项目增强', 'Usage card, subagents, sidebar & Projects'), wsSummary],
    ['remote', L('远程控制', 'Remote Control'), L('本机网关开关、Cloudflare 域通道、扫码配对与设备吊销', 'Gateway switch, Cloudflare tunnel, QR pairing & devices'), getRemoteL1Summary(state, L)],
    ['appearance', L('语言与外观', 'Language & Appearance'), L('桌面壁纸、圆角与强调色、界面语言、中文字高与动效', 'Desktop wallpaper, radius & accent, language, CJK scale & motion'), appSummary],
  ];

  const catButtons = cats.map(([id, title, desc, sum]) =>
    h(
      'button',
      { type: 'button', className: 'agy-ms-cat', 'data-ms-nav': id, doc },
      h(
        'span',
        { className: 'agy-ms-cat-main', doc },
        h('span', { className: 'agy-ms-cat-ico', doc }, createCategoryIcon(id, doc)),
        h(
          'span',
          { className: 'agy-ms-row-text', doc },
          h('span', { className: 'agy-ms-row-title', style: { display: 'block' }, doc }, title),
          h('span', { className: 'agy-ms-row-desc', style: { display: 'block' }, doc }, desc)
        )
      ),
      h(
        'span',
        { className: 'agy-ms-drill-end', doc },
        h('span', { className: 'agy-ms-summary', doc }, sum),
        createChevRightIcon(doc)
      )
    )
  );

  const resetConfirm = state.resetArmed
    ? h(
        'div',
        { className: 'agy-ms-reset-confirm', doc },
        h('span', { doc }, L('确认将 AGY Studio、外观与默认模型恢复为出厂推荐设置？', 'Reset all AGY Studio, layout & host model preferences to defaults?')),
        h(
          'span',
          { style: { display: 'inline-flex', gap: '6px', flexShrink: '0' }, doc },
          renderActionBtn('reset-cancel', L('取消', 'Cancel'), '', {}, doc),
          renderActionBtn('reset-confirm', L('确认重置', 'Confirm Reset'), 'is-danger-solid', {}, doc)
        )
      )
    : null;

  const ver = state?.updateVersionInfo?.local?.version;
  const verLabel = ver && ver !== '0.0.0' ? ` v${ver}` : ' · agy-studio';

  return fragmentWithDoc(
    doc,
    renderAutonomyProfileSection(p, { state, L, doc }),
    renderSectionL(L, '功能模块', 'Modules', catButtons, '', doc),
    renderSectionL(
      L,
      '配置管理',
      'Configuration',
      renderTools(
        [
          renderActionBtn('export', L('导出配置', 'Export JSON'), '', {}, doc),
          renderActionBtn('import', L('导入配置', 'Import JSON'), '', {}, doc),
          renderActionBtn('reset-arm', L('恢复默认', 'Reset Defaults'), 'is-danger', { style: { marginLeft: 'auto' } }, doc),
          h('input', { type: 'file', 'data-ms-file-input': true, accept: 'application/json,.json', hidden: true, doc }),
          resetConfirm,
        ],
        {},
        doc
      ),
      '',
      doc
    ),
    renderUpdateCard(state, L, doc),
    h(
      'div',
      { className: 'agy-ms-foot-meta', doc },
      h('span', { doc }, `AGY Studio${verLabel}`),
      h('span', { doc }, L('改动即时生效并自动保存', 'Instant & persistent'))
    )
  );
}

function getCodexChannelSummary(state, L) {
  const ch = state?.codexStatus?.channel;
  if (!ch) return L('点击配置', 'Configure');
  const modelTag = ch.model || 'gpt-6.2-sol';
  if (ch.authMode === 'api_key') {
    const isRelay = Boolean(ch.baseUrl) || Boolean(state?.codexStatus?.isThirdPartyRelay);
    return isRelay ? 'API Key · Relay' : `API Key · ${modelTag}`;
  }
  return `OAuth · ${modelTag}`;
}

export function renderL2Models(p, catalog, { studioPrefs, state, L, doc }) {
  const hostStoreReady = Boolean(studioPrefs.discoverHostPrefStore());
  const execVal = studioPrefs.getHostPref('orchestratorExecutorModel') ?? 0;
  const execOpts = [{ value: 0, label: L('跟随系统默认', 'System Default') }, ...catalog.executors];
  if (execVal && !execOpts.some((o) => o.value === execVal)) {
    execOpts.push({ value: execVal, label: `${L('模型', 'Model')} #${execVal}` });
  }

  const tierCount = Object.keys(p.defaultTierByFamily || {}).length;
  const hiddenSum = p.customizeModelList
    ? L(`隐藏 ${p.hiddenModels.length} 项`, `${p.hiddenModels.length} hidden`)
    : L('全部显示', 'All shown');
  const selectedReviewModel = p.opusGateModel === 'codex' ? 'codex' : 'opus';
  const gateSummary = selectedReviewModel === 'codex' ? 'Codex CLI' : `Opus · 5h≥${p.opusGateMinQuota5hPct ?? 20}%`;
  const themeSummary = `${p.showEffortBar ? L('思考条开', 'Effort bar on') : L('思考条关', 'Effort bar off')} · ${p.effortTheme || 'auto'}`;

  const execSelect = h(
    'select',
    { className: 'agy-ms-select', 'data-ms-host': 'orchestratorExecutorModel', disabled: !hostStoreReady, doc },
    execOpts.map((o) =>
      h('option', { value: String(o.value), selected: Number(execVal) === Number(o.value), doc }, o.label)
    )
  );

  return fragmentWithDoc(
    doc,
    renderSectionL(
      L,
      '跨模型审查',
      'Cross-Family Review Gate',
      [
        renderSegRowL(
          L,
          'opusGateMode',
          '工作模式',
          'Gate Mode',
          '关闭停用；半自动仅在底栏亮起按需审查胶囊；受控自动在配额健康时对复杂方案及收尾节点自动审查',
          'Off disables; Semi-auto shows a dock pill; Auto runs quota-guarded reviews on complex plans & checkpoints',
          [['off', '关', 'Off'], OPT_SEMI_AUTO, ['auto', '受控自动', 'Auto']],
          p.opusGateMode || 'semi',
          'studio',
          false,
          doc
        ),
        renderSegRowL(
          L,
          'opusGateModel',
          '审查模型 (High)',
          'Review Model (High)',
          '选择关键节点把关模型（Opus 固定 High；Codex 调用外部 Codex CLI 只读审查）',
          'Choose cross-family reviewer (Opus uses High; Codex dispatches read-only external Codex CLI)',
          REVIEW_MODELS,
          selectedReviewModel,
          'studio',
          false,
          doc
        ),
        renderDrillRow(
          'models-opus-gate',
          L('审查节点与配额熔断', 'Review Checkpoints & Floors'),
          L('配置 plan/risk/debug/stop 节点、5h/周配额熔断水位与单会话上限', 'Fine-tune plan/risk/debug/stop triggers, 5h/weekly floors & session cap'),
          gateSummary,
          doc
        ),
      ],
      '',
      doc
    ),
    renderSectionL(
      L,
      'GPT / Codex 外部代理',
      'GPT / Codex Agent',
      [
        ...renderSwitchList(
          L,
          'studio',
          [
            ['codexPluginEnabled', '启用 maga-codex 插件', 'Enable maga-codex Plugin', '默认关闭（Opt-in）。启用后注册只读 MCP 工具 codex_review，复用本机 ~/.codex/ 登录态，绝不复制 auth.json', 'Off by default (opt-in). Syncs read-only codex_review MCP tool reusing local ~/.codex/ auth without copying secrets', Boolean(p.codexPluginEnabled)],
            ['codexExecEnabled', '启用 codex_exec 工作树隔离执行', 'Enable codex_exec Worktree Execution', '默认关闭。需同时开启上方插件；仅在独立 Git worktree 非受保护分支内以 --sandbox workspace-write 执行并自动做范围审计', 'Off by default. Requires plugin enabled; runs only inside linked non-protected Git worktrees under --sandbox workspace-write with diff scope audit', Boolean(p.codexExecEnabled)],
          ],
          doc
        ),
        renderCodexStatusRow(state, L, doc),
        renderDrillRow(
          'models-codex',
          L('GPT / Codex 渠道与凭据配置', 'GPT / Codex Channel & Credentials'),
          L('切换官方 ChatGPT OAuth 与 API Key / 中转站（0600 双槽位），配置模型、推理强度与仓库白名单', 'Switch between Official OAuth & API Key / Relay (0600 dual slots), model, effort & repo allowlist'),
          getCodexChannelSummary(state, L),
          doc
        ),
      ],
      '',
      doc
    ),
    renderSectionL(
      L,
      '原生模型目录与执行器',
      'Model Catalog & Executor',
      [
        renderDrillRow(
          'models-tiers',
          L('按模型家族默认思考档位', 'Default Tier by Model Family'),
          L('在模型菜单切换不同家族时默认选中的思考强度', 'Initial effort tier when picking a model family'),
          L(`已设 ${tierCount} 项`, `${tierCount} set`),
          doc
        ),
        renderDrillRow(
          'models-hidden',
          L('隐藏不常用模型', 'Hide Unused Models'),
          L('动态勾选账号模型即可在底部选择器中隐藏', 'Hide rarely used models from the bottom picker'),
          hiddenSum,
          doc
        ),
        renderStackRow(
          L('Orchestrator 执行器模型', 'Orchestrator Executor Model'),
          L('开启 Orchestrator 开关后，负责执行搜索、编辑、构建与验证步骤的轻量模型', 'Faster model handling routine execution steps when Orchestrator is enabled'),
          execSelect,
          doc
        ),
      ],
      '',
      doc
    ),
    renderSectionL(
      L,
      '选择器外观',
      'Picker Appearance',
      renderDrillRow(
        'models-theme',
        L('胶囊与思考条样式', 'Capsule & Effort Bar UI'),
        L('实时交互预览、思考条滑块样式、动效主题与 Orchestrator 图标', 'Live interactive preview, effort bar themes, slider ticks & Orchestrator icon'),
        themeSummary,
        doc
      ),
      '',
      doc
    )
  );
}

export function renderL3ModelsTheme(p, { state = {}, L, renderCapsulePreview, doc } = {}) {
  const activeStudioTab = state?.fxStudioTab || 'capsule';
  const capsuleTabNodes = renderSwitchList(
    L,
    'studio',
    [
      ['modelEffortPicker', '优化模型胶囊', 'Enhanced Model Capsule', '用分家族模型胶囊与思考强度条替代原生底部选择器', 'Replaces the native bottom model picker with the grouped capsule and effort bar', p.modelEffortPicker !== false],
      ['showEffortBar', '显示思考强度条 (Effort Bar)', 'Show Effort Slider Bar', '打开模型菜单时显示顶部连续思考强度滑块与 Orchestrator 开关', 'Displays the interactive effort slider & Orchestrator toggle', p.showEffortBar],
      ['showModelDots', '显示模型品牌色点', 'Show Model Accent Dots', '在底栏胶囊与菜单行前显示模型品牌识别圆点', 'Shows brand-colored accent dot beside model names', p.showModelDots],
      ['hideModelTags', '隐藏角标标签 (New / Leaving Soon)', 'Hide Model Badges', '精简模型菜单中的辅助营销/下线角标', 'Hides New / Leaving Soon tag pills in model menu', p.hideModelTags],
      ['hideDefaultEffort', '精简默认档位辅助文字', 'Hide Default Effort Sub-labels', '保持菜单行干净，仅在需要时展示次级档位文本', 'Keeps menu rows clean without extra effort tag pills', p.hideDefaultEffort],
    ],
    doc
  );

  const showGemini = p.effortTheme === 'auto' || p.effortTheme === 'gemini';
  const showClaude = p.effortTheme === 'auto' || p.effortTheme === 'claude';
  const sliderTabNodes = [
    renderOptGroup('effortTheme', L('样式模式', 'Theme Mode'), mapLocalizedOptions(L, [['auto', '跟随模型', 'Follow'], ['gemini', 'Gemini'], ['claude', 'Claude'], ['codex', 'Codex']]), p.effortTheme, 4, false, doc),
    showGemini ? renderOptGroup('geminiTheme', L('Gemini 主题', 'Gemini Theme'), mapLocalizedOptions(L, [['physical', '物理本征', 'Physical'], ['ribbon', '丝滑光带', 'Ribbon'], ['nebula', '星云粒子', 'Nebula']]), p.geminiTheme, 3, false, doc) : null,
    showClaude ? renderOptGroup('claudeTheme', L('Claude 主题', 'Claude Theme'), mapLocalizedOptions(L, [['matrix', '像素矩阵', 'Matrix'], ['bars', '诗行织纹', 'Verse weave'], ['spark', '星芒散落', 'Starburst']]), p.claudeTheme, 3, false, doc) : null,
    p.effortTheme === 'codex' ? renderOptGroup('codexTheme', L('Codex 主题', 'Codex Theme'), mapLocalizedOptions(L, SHARED_3D_TAIL), p.codexTheme, 3, false, doc) : null,
    renderOptGroup('effortTicks', L('已到达档位刻度点', 'Reached Tier Marks'), mapLocalizedOptions(L, [['highlight', '亮白显示', 'Bright'], ['dim', '全部同色', 'Dim'], ['hidden', '隐藏', 'Hidden']]), p.effortTicks, 3, false, doc),
  ];

  const orch3dStyle =
    p.orchestrator3dStyle === 'chamber' || p.orchestrator3dStyle === 'orbital'
      ? p.orchestrator3dStyle
      : 'helix';
  const orchTabNodes = [
    renderOptGroup('orchestratorMode', L('动效模式', 'Effect Mode'), mapLocalizedOptions(L, [['follow', '跟随主题', 'Follow theme'], ['dock', '指挥舱', 'Command dock'], ['custom3d', '指定样式', 'Custom']]), p.orchestratorMode, 3, false, doc),
    p.orchestratorMode === 'custom3d'
      ? renderOptGroup('orchestrator3dStyle', L('指定样式', 'Custom Style'), mapLocalizedOptions(L, [['chamber', '磁约束腔', 'Chamber'], ['helix', '螺旋星流', 'Helix'], ['orbital', '双核星轨', 'Orbital']]), orch3dStyle, 3, false, doc)
      : null,
    renderOptGroup('orchestratorIcon', L('Orchestrator 图标', 'Orchestrator Icon'), mapLocalizedOptions(L, [['prism', '棱镜分流', 'Prism'], ['gravity', '引力核心', 'Gravity'], ['semicircle', '扇形声部', 'Fan'], ['none', '无', 'None']]), p.orchestratorIcon, 2, true, doc),
  ];

  const activeTabNodes = activeStudioTab === 'slider' ? sliderTabNodes : activeStudioTab === 'orch' ? orchTabNodes : capsuleTabNodes;
  const tabBtn = (id, label) =>
    h(
      'button',
      {
        doc,
        type: 'button',
        className: 'agy-ms-tab',
        role: 'tab',
        'data-ms-studio-tab': id,
        'aria-selected': activeStudioTab === id ? 'true' : 'false',
      },
      label
    );

  const previewNode = typeof renderCapsulePreview === 'function' ? renderCapsulePreview(p, doc) : null;

  return renderSectionL(
    L,
    '胶囊与视觉主题',
    'Capsule & Visual Themes',
    [
      previewNode,
      h(
        'div',
        { className: 'agy-ms-card-tabs', doc },
        h(
          'div',
          { className: 'agy-ms-tabs is-3', role: 'tablist', 'aria-label': L('胶囊与主题配置分页', 'Capsule & theme tabs'), doc },
          tabBtn('capsule', L('胶囊显示', 'Capsule')),
          tabBtn('slider', L('滑条样式', 'Slider')),
          tabBtn('orch', 'Orchestrator')
        )
      ),
      activeTabNodes,
    ],
    '',
    doc
  );
}

export function renderL3ModelTiers(p, catalog, { L, doc }) {
  const multiFamilies = catalog.families.filter((f) => f.isMultiTier);
  const tierMap = p.defaultTierByFamily || {};
  if (!multiFamilies.length) {
    return renderCard(
      renderDescRow(L('当前页面暂无模型列表信息，请先打开任意对话视图后再试。', 'No model catalog cached yet. Open any conversation view once to load your account models.'), doc),
      '',
      doc
    );
  }
  const rows = multiFamilies.map((fam) => {
    const seenTiers = new Set(fam.items.map((i) => i.tier).filter(Boolean));
    const tiers = TIER_ORDER.filter((t) => seenTiers.has(t));
    const curTier =
      (typeof tierMap[fam.name] === 'string' && seenTiers.has(tierMap[fam.name].toLowerCase()) ? tierMap[fam.name].toLowerCase() : '') ||
      (/\bneon\b/i.test(fam.name) && seenTiers.has('high') ? 'high' : seenTiers.has('medium') ? 'medium' : tiers[0]);
    return renderSegRow(fam.name, 'tier', fam.name, '', tiers.map((t) => [t, TIER_NAMES[t] || t]), curTier, true, doc);
  });
  return renderCard(
    [renderToolbar(L('点击模型家族行时的默认档位', 'Default tier when clicking a family row'), 'reset-tiers', L('恢复推荐', 'Reset'), doc), rows],
    '',
    doc
  );
}

export function renderL3HiddenModels(p, catalog, { L, doc }) {
  const hiddenSet = new Set(p.hiddenModels || []);
  const allFamilies = catalog.families || [];
  const listNodes = allFamilies.length
    ? allFamilies.map((fam) => {
        const key = fam.displayName;
        const isHidden = hiddenSet.has(key);
        return h(
          'button',
          {
            doc,
            type: 'button',
            className: 'agy-ms-model-item',
            'data-ms-hide-model': key,
            'aria-pressed': isHidden ? 'true' : 'false',
          },
          h('span', { style: { minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, doc }, key),
          h('span', { className: 'agy-ms-model-badge', doc }, isHidden ? L('已隐藏', 'Hidden') : L('显示中', 'Visible'))
        );
      })
    : [renderDescRow(L('暂无模型目录缓存，请先打开任意对话视图。', 'No model list cached yet. Open any conversation view first.'), doc)];

  return fragmentWithDoc(
    doc,
    renderCard(
      renderSwitchRow(
        'customizeModelList',
        'studio',
        L('启用隐藏模型过滤', 'Enable Model Hiding'),
        L('关闭后暂时展示全部模型，保留以下勾选记录', 'Temporarily show all models while preserving selections'),
        p.customizeModelList,
        doc
      ),
      '',
      doc
    ),
    renderCard(
      [
        renderToolbar(L(`已隐藏 ${hiddenSet.size} / ${allFamilies.length}`, `Hidden ${hiddenSet.size} / ${allFamilies.length}`), 'show-all-models', L('全部显示', 'Show All'), doc),
        listNodes,
      ],
      '',
      doc
    )
  );
}

export function renderStepStreamPreview(mode, hideThinking, L, doc) {
  const normMode = mode === 'compact' || mode === 'verbose' ? mode : 'inline';
  const modeSub =
    normMode === 'compact'
      ? L('紧凑折叠 · 结束时收起全部过程', 'Compact · Collapses steps at turn end')
      : normMode === 'verbose'
        ? L('全量详细 · 展开全部工具明细', 'Verbose · Expands every tool detail')
        : L('保留简报 · 保留过程说明，工具单行', 'Inline Briefs · Keeps notes, 1-line tools');

  const thinkEl =
    !hideThinking && normMode !== 'compact'
      ? h('div', { className: 'agy-ms-sp-think', doc }, 'Thinking · Checking auth middleware & session expiry…')
      : null;
  const briefEl = h(
    'div',
    { className: 'agy-ms-sp-prose', doc },
    L('已定位登录态过期原因并修复刷新逻辑，下面运行测试确认。', 'Found the session expiry bug and patched refresh logic; running tests next.')
  );
  const finalEl = h(
    'div',
    { className: 'agy-ms-sp-prose is-final', doc },
    L('登录态刷新问题已修复，18 项相关测试全部通过。', 'Session refresh is fixed and all 18 related tests pass.')
  );
  const detailItem = (fn, arg) =>
    h('div', { className: 'agy-ms-sp-detail-item', doc }, h('span', { doc }, fn), h('code', { doc }, arg));
  const workedTxt = L('已工作 28s', 'Worked for 28s');

  const canvasNodes =
    normMode === 'compact'
      ? [
          h(
            'div',
            { className: 'agy-ms-sp-action', doc },
            h('span', { doc }, `▸ ${workedTxt}`),
            h('span', { className: 'agy-ms-sp-folded-tag', doc }, L('已收起 1 段过程说明 · 3 项操作', 'Collapsed 1 note · 3 actions'))
          ),
          finalEl,
        ]
      : normMode === 'verbose'
        ? [
            h('div', { className: 'agy-ms-sp-action is-open', doc }, h('span', { doc }, `▾ ${workedTxt}`)),
            thinkEl,
            briefEl,
            h(
              'div',
              { className: 'agy-ms-sp-detail-box', doc },
              h('div', { className: 'agy-ms-sp-detail-hdr', doc }, `▾ ${L('已探索文件、已编辑文件、已运行命令', 'Explored files, Edited file, Ran command')}`),
              detailItem('read_file', 'src/auth/session.ts'),
              detailItem('edit_file', 'src/auth/refresh.ts (+12 / -4)'),
              detailItem('run_command', 'npm test → 18 passed')
            ),
            finalEl,
          ]
        : [
            thinkEl,
            briefEl,
            h(
              'div',
              { className: 'agy-ms-sp-action is-summary', doc },
              h('span', { doc }, `▸ ${L('已探索文件、已编辑文件、已运行命令 · 28s', 'Explored files, Edited file, Ran command · 28s')}`)
            ),
            finalEl,
          ];

  return h(
    'div',
    {
      doc,
      className: 'agy-ms-stream-preview',
      'data-mode': normMode,
      'data-hide-thinking': hideThinking ? '1' : '0',
    },
    h(
      'div',
      { className: 'agy-ms-preview-hdr', doc },
      h('span', { className: 'agy-ms-preview-cap', doc }, L('效果样例预览', 'Live Sample Preview')),
      h('span', { className: 'agy-ms-preview-sub', doc }, modeSub)
    ),
    h('div', { className: 'agy-ms-sp-canvas', doc }, canvasNodes)
  );
}

export function renderL2Stream(p, base, { studioPrefs, L, doc }) {
  const stepMode = studioPrefs.getStepStreamMode();
  const hideThinking = p.hideThinkingProse !== false;
  const acMode = p.autoCompactMode === 'auto' ? L('全自动', 'Auto') : p.autoCompactMode === 'off' ? L('关闭', 'Off') : L('半自动', 'Semi');
  const acMin = Math.max(1, Math.round((p.autoCompactMinWaitSec ?? 300) / 60));
  const acTokenCap =
    Number(p.autoCompactHighWaterTokens) > 0
      ? ` · ≤${Math.round(Number(p.autoCompactHighWaterTokens) / 1000)}k`
      : '';
  const acSum = `${acMode} · ≥${p.autoCompactThresholdPct ?? 50}% / ${acMin}m${acTokenCap}`;
  return renderCard(
    [
      ...renderSwitchList(
        L,
        'studio',
        [
          ['hideThinkingProse', '隐藏思考过程正文', 'Hide Thinking Prose', '开启时隐藏英文 Thought 正文与展开箭头，需要查看推理细节时可随时关闭', 'Hides verbose Thought bodies & chevrons; turn off to inspect reasoning', hideThinking],
          ['collapseToolDetails', '自动收起工具细节框', 'Keep Tool Details Collapsed', '执行时保持工具调用组收起为单行，避免细节框自动展开遮挡对话；仍可随时点击查看，等待审批步骤不受影响', 'Prevents running tool groups from auto-expanding over the chat; click any row to inspect, while approval prompts stay open', p.collapseToolDetails !== false],
          ['stepPlanDockEnabled', '置顶步骤计划进度栏', 'Pin Step Plan Progress Bar', '将当前任务的步骤计划收拢为输入框顶檐单行进度条（自动隐藏流内重复卡片，点击可展开完整清单）', 'Consolidates the active step checklist into a compact single-line drawer docked onto the composer top (hiding the duplicate inline card; click to expand)', p.stepPlanDockEnabled !== false],
          ['quarantineEosLeaks', '自动折叠越界系统消息幻觉', 'Quarantine Hallucinated System Tails', '检测到助手回复末尾出现模型越界伪造的系统消息时自动就地折叠，保留正常正文并可随时点击展开', 'Automatically collapses hallucinated trailing system-message envelopes in assistant replies while keeping normal prose visible; click to expand anytime', p.quarantineEosLeaks !== false],
        ],
        doc
      ),
      renderSegRowL(
        L,
        'stepStream',
        '步骤流展示模式',
        'Step Stream Mode',
        '控制回合结束后过程说明与工具调用的展开方式',
        'Controls how progress notes and tool calls appear after a turn finishes',
        [['inline', '保留简报', 'Inline Briefs'], ['compact', '紧凑折叠', 'Compact'], ['verbose', '全量详细', 'Verbose']],
        stepMode === 'expanded' ? 'inline' : stepMode,
        'step',
        false,
        doc
      ),
      renderStepStreamPreview(stepMode, hideThinking, L, doc),
      renderSwitchRow(
        'claudeUxCodeFold',
        'base',
        L('长代码块折叠与吸顶', 'Long Code Folding (>40 lines)'),
        L('超过 40 行的代码块自动折叠为预览并保持语言与复制栏吸顶', 'Collapses long code blocks with sticky language & copy bar'),
        base.modules?.claudeUxCodeFold !== false,
        doc
      ),
      renderDrillRow(
        'stream-auto-compact',
        L('智能压缩上下文', 'Auto-Compact Context'),
        L('长等待前趁热执行 /compact、高水位自动保护与原生插件同步', 'Warm /compact before long waits, high-water guard & plugin sync'),
        acSum,
        doc
      ),
    ],
    '',
    doc
  );
}

export function renderL2Appearance(p, base, { L, doc }) {
  return fragmentWithDoc(
    doc,
    renderSectionL(
      L,
      '桌面外观定制',
      'Desktop Appearance Studio',
      renderDrillRow(
        'appearance-studio',
        L('壁纸、圆角与强调色', 'Wallpaper, Radius & Accent'),
        L('10 套精选壁纸与本地图片上传、透明/模糊/遮罩精细调节、圆角尺度与强调色', '10 curated wallpapers & local upload, opacity/blur/scrim tuning, corner radius & accent'),
        getAppearanceEntrySummary(p, L),
        doc
      ),
      '',
      doc
    ),
    renderSectionL(
      L,
      '语言、排版与动效',
      'Language, Typography & Motion',
      [
        renderSwitchRow(
          'i18n',
          'base',
          L('中文界面汉化', 'Chinese UI Localization'),
          L('将 Antigravity 原生界面与 AGY Studio 面板切换为简体中文', 'Translates Antigravity UI & AGY Studio settings into Simplified Chinese'),
          Boolean(base.modules?.i18n),
          doc
        ),
        renderSegRowL(
          L,
          'cjkFontScale',
          '中文字体字高校准',
          'CJK Optical Font Scale',
          '校准苹方汉字与西文的视觉高度比例（95% 为均衡默认）',
          'Calibrates CJK glyph height relative to Latin characters',
          percentOptions(['94.5', '95', '100']),
          base.cjkFontScale || '95',
          'cjk',
          false,
          doc
        ),
        renderSegRowL(
          L,
          'motionLevel',
          '交互动效强度',
          'Animation & Motion',
          '控制侧栏滑入、胶囊切换与 Effort Bar 动画节奏',
          'Controls panel transitions, capsules & Effort Bar animation pace',
          [['full', '完整', 'Full'], ['reduced', '精简', 'Reduced'], ['off', '关闭', 'Off']],
          p.motionLevel,
          'studio',
          false,
          doc
        ),
      ],
      '',
      doc
    )
  );
}

export function renderSettingsHeader(meta, { canBack, mode, toastText, toastTone, toastVisible, L, doc }) {
  return h(
    'div',
    { className: 'agy-ms-header', doc },
    h(
      'div',
      { className: 'agy-ms-header-left', doc },
      canBack
        ? h(
            'button',
            { type: 'button', className: 'agy-ms-back', 'data-ms-action': 'back', doc },
            createBackIcon(doc),
            h('span', { doc }, L('返回', 'Back'))
          )
        : null,
      h(
        'div',
        { style: { minWidth: '0' }, doc },
        canBack && meta.parent ? h('div', { className: 'agy-ms-crumb', doc }, meta.parent) : null,
        h('h2', { className: 'agy-ms-title', doc }, meta.title)
      )
    ),
    h(
      'div',
      { className: 'agy-ms-header-right', doc },
      h(
        'span',
        {
          doc,
          className: 'agy-ms-toast',
          'data-tone': toastTone,
          'data-visible': toastVisible ? '1' : '0',
        },
        toastText
      ),
      mode === 'drawer'
        ? h(
            'button',
            {
              doc,
              type: 'button',
              className: 'agy-ms-close',
              'data-ms-action': 'close-drawer',
              'aria-label': L('关闭设置', 'Close settings'),
            },
            createCloseIcon(doc)
          )
        : null
    )
  );
}

export function renderSettingsViewBody(viewName, { p, base, catalog, state, viewCtx }) {
  const renderers = {
    l1: () => renderL1(p, base, catalog, viewCtx),
    models: () => renderL2Models(p, catalog, viewCtx),
    'models-tiers': () => renderL3ModelTiers(p, catalog, viewCtx),
    'models-hidden': () => renderL3HiddenModels(p, catalog, viewCtx),
    'models-opus-gate': () => renderL3OpusGate(p, viewCtx),
    'models-codex': () => renderL3Codex(p, viewCtx),
    'models-theme': () => renderL3ModelsTheme(p, viewCtx),
    stream: () => renderL2Stream(p, base, viewCtx),
    'stream-auto-compact': () => renderL3AutoCompact(p, viewCtx),
    workspace: () => renderL2Workspace(p, base, viewCtx),
    'workspace-ai-suggestions': () => renderL3AiSuggestions(state, viewCtx),
    'workspace-git-workflow': () => renderL3GitWorkflow(state, viewCtx),
    remote: () => renderL2Remote(state, viewCtx),
    appearance: () => renderL2Appearance(p, base, viewCtx),
    'appearance-studio': () => renderL3AppearanceStudio(p, viewCtx),
  };
  return renderers[viewName] ? renderers[viewName]() : null;
}
