/**
 * Pure-DOM Views for AGY Studio Settings -> Workflow & Automation (L2).
 */
import { actionButton } from '../../core/dom.mjs';
import { fragmentWithDoc, h } from '../../../studio/shared/dom-kit.mjs';
import {
  settingsElement, percentOptions, pickReviewModel, renderSectionL, renderSegRowL,
  renderSwitchList, renderSwitchRow, valueOptions,
} from './ui-primitives.mjs';

const MODE_OFF_ON = [['off', '关闭', 'Off'], ['on', '开启', 'On']];
const MODE_OFF_SUGGEST_AUTO = [['off', '关闭', 'Off'], ['semi', '提示', 'Suggest'], ['auto', '自动', 'Automatic']];
const REVIEWER_OPTIONS = [['opus', 'Opus High'], ['codex', 'Codex'], ['split', '自动分配', 'Route automatically']];
const formatPct = (v) => `${v}%`;

function withCustomOption(options, curVal, formatVal = (v) => v) {
  if (options.some((opt) => opt[0] === curVal)) return options;
  const lbl = formatVal(curVal);
  return [...options, [curVal, `自定义 (${lbl})`, `Custom (${lbl})`]];
}

const customPercentOptions = (vals, cur, prefix = []) => withCustomOption([...prefix, ...percentOptions(vals)], cur, formatPct);

const normReviewMode = (mode) => (mode === 'off' ? 'off' : 'on');
const formatModeLabel = (mode, L) => (
  mode === 'on' ? L('开启', 'On')
    : mode === 'auto' ? L('自动', 'Automatic')
      : mode === 'off' ? L('关闭', 'Off')
        : L('提示', 'Suggest')
);
export const formatReviewerLabel = (model, L) => (model === 'codex' ? 'Codex' : model === 'split' ? L('自动分配', 'Route automatically') : 'Opus High');
export const formatReviewSummary = (p, L) => `${formatModeLabel(normReviewMode(p?.opusGateMode), L)} · ${formatReviewerLabel(pickReviewModel(p), L)}`;

export function formatCompactionSummary(p, L) {
  const mode = p?.autoCompactMode || 'semi';
  const modeLbl = formatModeLabel(mode, L);
  if (mode === 'off') return modeLbl;
  const tr = p?.autoCompactTriggers || { longTimer: true, highWater: true };
  const pct = Number(p?.autoCompactHighWaterPct) || 80;
  const active = [];
  if (tr.longTimer !== false) active.push(L('长等待', 'Long wait'));
  if (tr.highWater === true) active.push(L('汇报后', 'After reply'));
  return `${modeLbl} · ≥${pct}%${active.length ? ` · ${active.join(' / ')}` : ''}`;
}

export function formatAutomationSummary(p, L) {
  return `${L('审查', 'Review')} ${formatModeLabel(normReviewMode(p?.opusGateMode), L)} · ${L('压缩', 'Compact')} ${formatModeLabel(p?.autoCompactMode || 'semi', L)}`;
}

export function renderL2Automation(p = {}, { state = {}, L, doc } = {}) {
  const span = settingsElement(doc, 'span', true);
  const segRow = (key, zh, en, dz, de, opts, val, kind = 'studio-num', wrap = false) =>
    renderSegRowL(L, key, zh, en, dz, de, opts, val, kind, wrap, doc);

  const cp = p?.opusGateCheckpoints || { plan: true, risk: true, stop: true };
  const cpCount = ['plan', 'risk', 'stop'].filter((k) => cp[k] !== false).length;
  const selectedModel = pickReviewModel(p);
  const maxAuto = String(p?.opusGateMaxAutoPerSession ?? 2);
  const guardrailsOpen = state?.reviewGuardrailsOpen === true;

  const guardrailsSummary = `${L(`${cpCount}/3 触发`, `${cpCount}/3 triggers`)} · ${L(`${maxAuto}次/对话`, `${maxAuto}/chat`)}`;

  const guardrailsBody = guardrailsOpen
    ? h(
        'div',
        { className: 'agy-ms-adv-body', 'data-ms-guardrails-body': '1', doc },
        ...renderSwitchList(
          L,
          'opus-cp',
          [
            ['plan', '方案', 'Plans', '较大改造前评审方案与边界', 'Review plan & scope before large edits', cp.plan !== false],
            ['risk', '风险改动', 'Risky changes', '修改核心、守护进程、构建或安全路径时触发', 'Trigger on core, daemon, build, or security edits', cp.risk !== false],
            ['stop', '任务结束', 'Task completion', '较大改动收尾前做只读最终审查', 'Read-only final review on substantial diffs', cp.stop !== false],
          ],
          doc
        ),
        segRow('opusGateMaxAutoPerSession', '每次会话最多自动审查', 'Automatic reviews per chat', '限制单对话内自动审查次数', 'Caps automatic reviews per chat', withCustomOption(valueOptions(['1', '2', '3']), maxAuto), maxAuto)
      )
    : null;

  const acMode = p?.autoCompactMode || 'semi';
  const acTriggers = p?.autoCompactTriggers || { longTimer: true, highWater: true };
  const hwPct = String(p?.autoCompactHighWaterPct ?? 80);

  return fragmentWithDoc(
    doc,
    renderSectionL(
      L,
      '任务与子代理',
      'Tasks & subagents',
      [
        ...renderSwitchList(
          L,
          'studio',
          [
            ['fleetDelegationEnabled', '自动委派子任务', 'Automatic task delegation', '默认开启；关闭后停用并移除子任务插件', 'Enabled by default; disabling removes the delegation plugin', p?.fleetDelegationEnabled !== false],
            ['resumeBannerEnabled', '中断任务恢复', 'Resume interrupted tasks', '对话意外中断时在底栏提示继续', 'Prompts in the dock to continue after unexpected stops', p?.resumeBannerEnabled !== false],
          ],
          doc
        ),
        segRow('fleetVerifyMode', '工作树检查与合并提醒', 'Worktree checks and merge reminders', '提示合并与冲突；自动额外检查未验证分支', 'Suggests merge/conflict cues; Automatic also checks unverified branches', MODE_OFF_SUGGEST_AUTO, p?.fleetVerifyMode || 'semi', 'studio'),
      ],
      '',
      doc
    ),
    renderSectionL(
      L,
      '交叉审查',
      'Cross-review',
      [
        segRow('opusGateMode', '审查模式', 'Review mode', '关闭停用；开启在高危改动收尾或合入前自动后台审查', 'Off disables; On runs background cross-review before landing risky changes', MODE_OFF_ON, normReviewMode(p?.opusGateMode), 'studio'),
        segRow('opusGateModel', '审查模型', 'Reviewer', 'Opus 固定 High；Codex 本地只读；自动分配按方案与代码路由', 'Opus High; Codex local read-only; Route automatically splits plans & code', REVIEWER_OPTIONS, selectedModel, 'studio', true),
        h(
          'div',
          { className: 'agy-ms-adv-wrap', 'data-open': guardrailsOpen ? '1' : '0', doc },
          actionButton(
            h,
            { doc, className: 'agy-ms-adv-toggle', 'data-ms-action': 'toggle-review-guardrails', 'aria-expanded': guardrailsOpen ? 'true' : 'false' },
            span(
              'agy-ms-adv-left',
              span({ className: 'agy-ms-adv-chev', 'aria-hidden': 'true' }, guardrailsOpen ? '▾' : '▸'),
              span('agy-ms-adv-title', L('触发条件与次数限制', 'Triggers & session cap'))
            ),
            span('agy-ms-adv-sum', guardrailsSummary)
          ),
          guardrailsBody
        ),
      ],
      '',
      doc
    ),
    renderSectionL(
      L,
      '上下文压缩',
      'Context compaction',
      [
        segRow('autoCompactMode', '压缩模式', 'Compaction mode', '关闭停用；提示在底栏建议；自动在空闲无草稿时执行 /compact', 'Off disables; Suggest prompts in dock; Automatic runs /compact when idle', MODE_OFF_SUGGEST_AUTO, acMode, 'studio'),
        ...(acMode !== 'off'
          ? [
              segRow(
                'autoCompactHighWaterPct',
                '触发阈值',
                'Context threshold',
                '长等待与汇报后压缩共用同一阈值（默认 80%）',
                'Shared context threshold for both triggers (80% default)',
                customPercentOptions(['65', '70', '75', '80', '85'], hwPct),
                hwPct,
                'studio-num',
                true
              ),
              renderSwitchRow(
                'longTimer',
                'ac-trigger',
                L('长等待前压缩', 'Compact before long waits'),
                L('定时等待剩余 ≥ 6 分钟且达到上方阈值时，趁缓存有效提前压缩', 'Compacts before waits of ≥ 6 min at the threshold while cache is warm'),
                acTriggers.longTimer !== false,
                doc
              ),
              renderSwitchRow(
                'highWater',
                'ac-trigger',
                L('向用户汇报后压缩', 'Compact after replying'),
                L('仅在回答完毕、无进行中定时器或任务且达到上方阈值时压缩，绝不打断执行过程', 'Compacts only after a clean reply with no active timer or task; never interrupts mid-task'),
                acTriggers.highWater === true,
                doc
              ),
            ]
          : []),
      ],
      '',
      doc
    )
  );
}
