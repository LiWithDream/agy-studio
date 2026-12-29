/**
 * Pure-DOM Views for AGY Studio Settings -> Chat & Interface (L2).
 */
import { fragmentWithDoc, h } from '../../../studio/shared/dom-kit.mjs';
import {
  UI_AGY_MS_INPUT, UI_AGY_MS_INPUT_ROW, UI_AGY_MS_LINK_BTN, UI_AGY_MS_ROW_DESC, UI_AGY_MS_ROW_TITLE,
  UI_AGY_MS_STATUS_LINE,
} from '../../core/dom.mjs';
import {
  settingsElement, renderSectionL, renderSegRowL, renderSwitchList, renderSwitchRow,
} from './ui-primitives.mjs';

const STEP_MODE_OPTIONS = [
  ['compact', '紧凑折叠', 'Compact'],
  ['inline', '保留简报', 'Inline briefs'],
  ['verbose', '全量详细', 'Verbose'],
];

const optionLabel = (opts, val, L) => {
  const hit = opts.find((opt) => opt[0] === val) || opts[0];
  return L(hit[1], hit[2]);
};

export function formatChatSummary(p, { studioPrefs, L } = {}) {
  const stepMode = studioPrefs?.getStepStreamMode?.() || 'inline';
  const normMode = stepMode === 'expanded' ? 'inline' : stepMode;
  const thinkLbl = p?.hideThinkingProse !== false ? L('隐藏思考', 'Thinking hidden') : L('显示思考', 'Thinking shown');
  return `${thinkLbl} · ${optionLabel(STEP_MODE_OPTIONS, normMode, L)}`;
}

export function renderStepStreamPreview(mode, hideThinking, L, doc) {
  const div = settingsElement(doc, 'div');
  const span = settingsElement(doc, 'span', true);
  const normMode = mode === 'compact' || mode === 'verbose' ? mode : 'inline';
  const modeSub = optionLabel(STEP_MODE_OPTIONS, normMode, L);
  const thinkEl = !hideThinking && normMode !== 'compact'
    ? div('agy-ms-sp-think', L('思考中 · 检查登录态刷新逻辑…', 'Thinking · Checking session refresh…'))
    : null;
  const briefEl = div('agy-ms-sp-prose', L('已定位过期原因并修复，开始运行测试。', 'Patched session refresh; running tests next.'));
  const finalEl = div('agy-ms-sp-prose is-final', L('问题已修复，18 项测试通过。', 'Fixed; all 18 tests pass.'));
  const detailItem = (fn, arg) => div('agy-ms-sp-detail-item', span('', fn), h('code', { doc }, arg));
  const workedTxt = L('已工作 28s', 'Worked 28s');
  const actionSum = L('探索、编辑并运行命令', 'Explored, edited, ran command');
  const canvasNodes =
    normMode === 'compact'
      ? [div('agy-ms-sp-action', span('', `▸ ${workedTxt}`), span('agy-ms-sp-folded-tag', L('已收起 1 段说明 · 3 项操作', '1 note · 3 actions'))), finalEl]
      : normMode === 'verbose'
        ? [
            div('agy-ms-sp-action is-open', span('', `▾ ${workedTxt}`)),
            thinkEl,
            briefEl,
            div(
              'agy-ms-sp-detail-box',
              div('agy-ms-sp-detail-hdr', `▾ ${actionSum}`),
              detailItem('read_file', 'src/auth/session.ts'),
              detailItem('edit_file', 'src/auth/refresh.ts'),
              detailItem('run_command', 'npm test → 18 passed')
            ),
            finalEl,
          ]
        : [thinkEl, briefEl, div('agy-ms-sp-action is-summary', span('', `▸ ${actionSum} · 28s`)), finalEl];

  return div(
    { className: 'agy-ms-stream-preview', 'data-mode': normMode, 'data-hide-thinking': hideThinking ? '1' : '0' },
    div('agy-ms-preview-hdr', span('agy-ms-preview-cap', L('效果预览', 'Live preview')), span('agy-ms-preview-sub', modeSub)),
    div('agy-ms-sp-canvas', canvasNodes)
  );
}

function renderPlanDigestGeminiRow(state, L, doc) {
  const div = settingsElement(doc, 'div');
  const span = settingsElement(doc, 'span', true);
  const cfg = state?.geminiConfig || null;
  const draft = state?.geminiDraft || null;
  const busy = Boolean(state?.geminiBusy);
  const modelVal = draft?.planDigestModel ?? cfg?.planDigestModel ?? 'gemini-4-hydrogen';
  const baseVal = draft?.baseUrl ?? cfg?.baseUrl ?? 'https://generativelanguage.googleapis.com';
  const statusText = state?.geminiLoading && !cfg
    ? L('正在读取 Gemini API 配置…', 'Loading Gemini API config…')
    : cfg?.hasApiKey
      ? L(`已配置 · ${cfg.planDigestModel || 'gemini-4-hydrogen'} · Key ${cfg.apiKeyMask || '••••'}`, `Configured · ${cfg.planDigestModel || 'gemini-4-hydrogen'} · Key ${cfg.apiKeyMask || '••••'}`)
      : L('未配置 API Key（开启中文界面后可自动生成精简中文交接计划）', 'No API key set (enables auto concise Chinese plan digest)');

  const mkInput = (field, opts) =>
    h('input', { doc, className: UI_AGY_MS_INPUT, 'data-ms-gemini-input': field, disabled: busy, ...opts });
  const mkBtn = (act, label) =>
    h('button', { doc, type: 'button', className: UI_AGY_MS_LINK_BTN, 'data-ms-action': act, disabled: busy }, label);

  return div(
    'agy-ms-row agy-ms-row-col',
    div(
      { style: { width: '100%' } },
      div(UI_AGY_MS_ROW_TITLE, L('交接计划精简汉化（Gemini API）', 'Concise Chinese Plan Digest (Gemini API)')),
      div(UI_AGY_MS_ROW_DESC, statusText)
    ),
    div(
      UI_AGY_MS_INPUT_ROW,
      mkInput('apiKey', {
        type: 'password', autocomplete: 'off', 'data-ms-sensitive': '1',
        placeholder: cfg?.hasApiKey ? (cfg.apiKeyMask || '••••') : 'AIza... (Gemini API Key)',
      })
    ),
    div(
      UI_AGY_MS_INPUT_ROW,
      mkInput('planDigestModel', { type: 'text', value: modelVal, placeholder: 'gemini-4-hydrogen' }),
      mkInput('baseUrl', { type: 'text', value: baseVal, placeholder: 'https://generativelanguage.googleapis.com' })
    ),
    div(
      UI_AGY_MS_INPUT_ROW,
      mkBtn('gemini-save', busy ? L('处理中…', 'Working…') : L('保存', 'Save')),
      mkBtn('gemini-test', L('测试连接', 'Test')),
      cfg?.hasApiKey && cfg?.apiKeySource === 'config' ? mkBtn('gemini-clear', L('清除 Key', 'Clear Key')) : null
    ),
    state?.geminiNotice
      ? span({ className: UI_AGY_MS_STATUS_LINE, 'data-tone': state.geminiNoticeTone || 'ok' }, state.geminiNotice)
      : null
  );
}

export function renderL2Chat(p = {}, base = {}, { studioPrefs, state = null, L, doc } = {}) {
  const stepMode = studioPrefs?.getStepStreamMode?.() || 'inline';
  const hideThinking = p?.hideThinkingProse !== false;
  const normStep = stepMode === 'expanded' ? 'inline' : stepMode;
  const mods = base?.modules || {};

  return fragmentWithDoc(
    doc,
    renderSectionL(
      L,
      '对话阅读',
      'Conversation reading',
      [
        ...renderSwitchList(
          L,
          'studio',
          [
            ['hideThinkingProse', '隐藏思考内容', 'Hide thinking', '隐藏思考正文与展开箭头，可随时关闭查看', 'Hides thinking prose and arrows; toggle off anytime', hideThinking],
            ['collapseToolDetails', '收起工具详情', 'Collapse tool details', '工具调用默认收起为单行；点击可展开，审批提示不受影响', 'Keeps tool groups collapsed to one line; approvals stay open', p?.collapseToolDetails !== false],
            ['stepPlanDockEnabled', '固定任务计划', 'Pin task plan', '将任务计划固定在输入框上方单行进度条，点击展开', 'Pins the task plan above the composer; click to expand', p?.stepPlanDockEnabled !== false],
            ['showPlanModeMarkers', '显示规划/执行阶段标记', 'Show plan/execute phase markers', '在对话流与底栏标出 Orchestrator 的规划/执行切换，支持点击预览交接计划', 'Shows Orchestrator plan/execute phase switches in stream & footer with clickable plan preview', p?.showPlanModeMarkers !== false],
            ['phaseAutoFold', '阶段动态聚焦与自动折叠', 'Dynamic phase focus & auto-fold', '自动折叠已完成阶段的工具与中间过程，保留可展开的阶段条带与最终汇报', 'Auto-folds completed phase details while keeping stage strips & final report visible', p?.phaseAutoFold !== false],
            ['quarantineEosLeaks', '折叠异常系统消息', 'Collapse unexpected system messages', '自动折叠回复末尾异常系统消息，保留正常正文', 'Collapses unexpected trailing system messages in replies', p?.quarantineEosLeaks !== false],
            ['autoFoldEvidence', '自动折叠验证详情', 'Auto-collapse evidence details', '自动收起回复末尾的「凭据 / Evidence」区块，点击可展开', 'Collapses trailing "Evidence / 凭据" sections in replies; click to expand', p?.autoFoldEvidence !== false],
          ],
          doc
        ),
        p?.showPlanModeMarkers !== false ? renderPlanDigestGeminiRow(state, L, doc) : null,
        renderSegRowL(
          L,
          'stepStream',
          '步骤显示方式',
          'Step display mode',
          '控制每轮结束后过程说明与工具的展开方式',
          'Controls how notes and tool calls appear after each turn',
          STEP_MODE_OPTIONS,
          normStep,
          'step',
          false,
          doc
        ),
        renderStepStreamPreview(stepMode, hideThinking, L, doc),
        renderSwitchRow(
          'claudeUxCodeFold',
          'base',
          L('折叠长代码块（>40 行）', 'Collapse long code (>40 lines)'),
          L('自动折叠长代码块，保持语言与复制栏吸顶', 'Collapses long code blocks with sticky header'),
          mods.claudeUxCodeFold !== false,
          doc
        ),
      ],
      '',
      doc
    ),
    renderSectionL(
      L,
      '工作区面板',
      'Workspace panels',
      [
        renderSwitchRow(
          'overviewUsageEnabled',
          'studio',
          L('概览用量卡片', 'Overview usage card'),
          L('展示日 / 周 / 月 Token 与模型用量', 'Daily, weekly & monthly usage charts'),
          Boolean(p?.overviewUsageEnabled),
          doc
        ),
        p?.overviewUsageEnabled
          ? renderSegRowL(
              L,
              'overviewUsageDefaultPeriod',
              '默认统计周期',
              'Default period',
              '',
              '',
              [['day', '日', 'Day'], ['week', '周', 'Week'], ['month', '月', 'Month']],
              p?.overviewUsageDefaultPeriod || 'day',
              'studio',
              false,
              doc
            )
          : null,
        renderSegRowL(
          L,
          'quotaDisplayMode',
          '额度显示方式',
          'Quota display',
          '按「已用」或「可用」显示百分比',
          'Display quotas as Used or Available',
          [['used', '已用（默认）', 'Used'], ['remaining', '可用（剩余）', 'Available']],
          p?.quotaDisplayMode || 'used',
          'studio',
          false,
          doc
        ),
        renderSwitchRow(
          'subagentFooterEnabled',
          'studio',
          L('子代理底栏与分屏', 'Subagent footer & split pane'),
          L('按需展示活跃子代理胶囊与分屏状态栏', 'Shows active subagent pill and split-pane stats'),
          Boolean(p?.subagentFooterEnabled),
          doc
        ),
        renderSwitchRow(
          'claudeUxContextRing',
          'base',
          L('上下文圆环与限额', 'Context ring & quotas'),
          L('显示实时上下文占比、限额与快捷压缩', 'Live context usage, quotas & quick compact'),
          mods.claudeUxContextRing !== false,
          doc
        ),
        renderSwitchRow(
          'claudeUxRecentSection',
          'base',
          L('侧栏最近动态', 'Sidebar recent activity'),
          L('在终端筛选栏下方置顶当前终端的 Top 5 进度对话（待处理优先，其余按最新更新排序）', 'Pins top 5 active chats for the selected terminal below the terminal switcher (pending first, then most recently updated)'),
          mods.claudeUxRecentSection !== false,
          doc
        ),
        renderSwitchRow(
          'claudeUxProjects',
          'base',
          L('项目工作区', 'Projects workspace'),
          L('项目卡片视图、本地指令与上下文文件', 'Projects view, local rules & context files'),
          mods.claudeUxProjects !== false,
          doc
        ),
        renderSwitchRow(
          'claudeUxCustomizations',
          'base',
          L('技能与自定义页优化', 'Customizations layout'),
          L('分类标签与本地技能快捷导入', 'Category tabs & quick local skill import'),
          mods.claudeUxCustomizations !== false,
          doc
        ),
      ],
      '',
      doc
    )
  );
}
