/**
 * Pure-DOM Views for AGY Studio Settings -> Workspace, AI Suggestions & Git Workflow Pages.
 */
import { fragmentWithDoc, h } from '../../shared/dom-kit.mjs';
import {
  renderActionBtn,
  renderCard,
  renderDescRow,
  renderDrillRow,
  renderField,
  renderNote,
  renderRowText,
  renderSection,
  renderSectionL,
  renderSegBtn,
  renderSegGroup,
  renderSegRowL,
  renderSwitchList,
  renderSwitchRow,
  renderTools,
  valueOptions,
} from './ui-primitives.mjs';

export function renderL2Workspace(p, base, { state, L, doc }) {
  const aiCfg = state?.aiSuggestionsCfg;
  const aiSum = !aiCfg
    ? L('Gemini 3.8 Flash', 'Gemini 3.8 Flash')
    : !aiCfg.hasApiKey
      ? L('未配置 Key', 'No API key')
      : !aiCfg.enabled
        ? `${aiCfg.model || 'gemini-3.8-flash'} · ${L('已关闭', 'Off')}`
        : `${aiCfg.model || 'gemini-3.8-flash'} · ${L('已就绪', 'Ready')}`;
  const wfSt = state?.gitWorkflowStatus;
  const wfProtectedCnt = Array.isArray(wfSt?.projectsSummary) ? wfSt.projectsSummary.filter((it) => it && it.mode !== 'observe').length : 0;
  const wfDefMode = wfSt?.policy?.defaultMode || 'observe';
  const wfModeLbl = wfDefMode === 'worktree-only' ? L('默认工作树', 'Worktree-Only') : wfDefMode === 'protect-main' ? L('默认护主干', 'Protect Main') : L('默认观察', 'Observe');
  const wfSum = !wfSt ? L('默认观察 · 分级护栏', 'Observe · Tiered guard') : !wfSt.guardActive ? L('护栏未生效', 'Guard inactive') : wfProtectedCnt > 0 ? `${wfModeLbl} · ${L(`${wfProtectedCnt} 项目受保护`, `${wfProtectedCnt} protected`)}` : wfModeLbl;

  const capNodes =
    base.modules?.claudeUxHideSidebarProjects !== true
      ? [
          renderSwitchRow(
            'sidebarProjectCapEnabled', 'studio',
            L('侧栏项目区对话上限', 'Cap Sidebar Project Chats'),
            L('按活跃（运行/子代理/待确认）、未读与近期活跃权重动态分配展示名额，项目合上再展开时自动恢复精简视图', 'Dynamically weights sidebar slots toward active (running/subagent/pending), unread & recent projects, and resets expanded projects to compact view on collapse'),
            p.sidebarProjectCapEnabled !== false, doc
          ),
          ...(p.sidebarProjectCapEnabled !== false
            ? [
                renderSegRowL(L, 'sidebarProjectMaxPerProject', '单项目最多显示对话', 'Max Chats per Project', '', '', [...valueOptions(['3', '4', '5', '8']), ['0', '不限', 'All']], String(p.sidebarProjectMaxPerProject ?? 4), 'studio-num', false, doc),
                renderSegRowL(L, 'sidebarProjectMaxTotal', '项目区总计最多显示', 'Total Project Chats Cap', '', '', [...valueOptions(['6', '8', '10', '12']), ['0', '不限', 'All']], String(p.sidebarProjectMaxTotal ?? 8), 'studio-num', false, doc),
                renderSegRowL(L, 'sidebarProjectSortMode', '侧栏项目排序方式', 'Sidebar Project Order', '控制左侧栏项目列表排序，避免后台任务刷新导致项目乱跳', 'Controls sidebar project ordering to prevent jumping during background activity', [['recent', '最近活跃', 'Recent'], ['fixed', '固定顺序', 'Fixed'], ['name', '按名称', 'Name'], ['usage', '按用量', 'Usage']], p.sidebarProjectSortMode || 'recent', 'studio', true, doc),
                (p.sidebarProjectSortMode || 'recent') === 'recent'
                  ? renderSegRowL(L, 'sidebarProjectSortCooldownSec', '最近活跃重排冷却', 'Recent Reorder Cooldown', '冷却期内锁定项目顺序，仅在超时、增删项目或点击手动刷新时重排', 'Locks project order during cooldown; reorders on expiry, project add/remove, or manual refresh', [['60', '1m'], ['300', '5m'], ['0', '仅手动刷新', 'Manual only']], String(p.sidebarProjectSortCooldownSec ?? 300), 'studio-num', false, doc)
                  : null,
              ]
            : []),
        ]
      : [];

  return fragmentWithDoc(
    doc,
    renderSectionL(
      L, 'Overview 与底栏胶囊', 'Overview & Footer Capsules',
      [
        renderSwitchRow('overviewUsageEnabled', 'studio', L('Overview 用量统计卡片', 'Overview Usage Card'), L('在右侧概览中展示日 / 周 / 月 Token 与分模型用量柱状图', 'Displays daily / weekly / monthly token & model charts in Overview'), p.overviewUsageEnabled, doc),
        p.overviewUsageEnabled
          ? renderSegRowL(L, 'overviewUsageDefaultPeriod', '默认统计周期', 'Default Period', '', '', [['day', '日', 'Day'], ['week', '周', 'Week'], ['month', '月', 'Month']], p.overviewUsageDefaultPeriod, 'studio', false, doc)
          : null,
        renderSwitchRow('maintenanceDigestEnabled', 'studio', L('Overview 工作区整理', 'Overview Workspace Hygiene'), L('仅在当前工作区存在规范过期路径、已合并干净工作树或可归档完结对话时于概览展示整理卡片', 'Shows a quiet active-workspace card in Overview only when stale rule paths, clean merged worktrees, or finished chats exist'), p.maintenanceDigestEnabled !== false, doc),
        renderSwitchRow('subagentFooterEnabled', 'studio', L('子代理底栏胶囊与分屏联动', 'Subagent Footer & Split-Pane'), L('在主底栏按需展示活跃子代理胶囊（完成后自动退出），并在子代理分屏底栏显示模型、上下文、速度与后台计时', 'Shows an auto-retiring subagent capsule in the main footer plus model, context, speed & task timer pills in the subagent split pane'), p.subagentFooterEnabled, doc),
        renderSwitchRow('claudeUxContextRing', 'base', L('上下文圆环与限额浮层', 'Context Ring & Quota Popover'), L('在模型胶囊旁显示实时上下文占用与账号 5h/周限额、一键压缩', 'Shows context ring beside model picker with quotas & Compact'), base.modules?.claudeUxContextRing !== false, doc),
        renderSegRowL(L, 'quotaDisplayMode', '额度显示方式', 'Quota Display Mode', '控制概览面板与限额浮层中的额度百分比及进度条按「已用」还是「可用」显示', 'Show plan quota percentages and progress bars as Used (default) or Available', [['used', '已用（默认）', 'Used'], ['remaining', '可用（剩余）', 'Available']], p.quotaDisplayMode || 'used', 'studio', false, doc),
      ],
      '', doc
    ),
    renderSectionL(
      L, '侧边栏与工作区页面', 'Sidebar & Pages',
      [
        renderSwitchRow('claudeUxHideSidebarProjects', 'base', L('侧栏统一「最近对话」', 'Unified Sidebar Recents'), L('合并原生项目与普通对话分组，统一按最近时间混排显示', 'Replaces split Projects/Chats with a single chronological Recents list'), base.modules?.claudeUxHideSidebarProjects === true, doc),
        ...capNodes,
        renderSwitchRow('claudeUxProjects', 'base', L('项目工作区 (Projects)', 'Projects Workspace'), L('启用 Claude 风格项目卡片墙、本地 AGENTS 指令与上下文文件管理', 'Enables Claude-style Projects workspace, AGENTS.md & context files'), base.modules?.claudeUxProjects !== false, doc),
        renderDrillRow('workspace-ai-suggestions', L('AI 历史对话建议', 'AI Conversation Suggestions'), L('使用 Gemini 3.8 Flash 基于最近对话推荐新会话起点并自动切换 Worktree', 'Suggests follow-up chats from recent history with cold-start context handoff'), aiSum, doc),
        renderDrillRow('workspace-git-workflow', L('Git 并行工作流 (Git Workflow)', 'Git Parallel Workflow'), L('全项目分级分支护栏、Worktree 隔离策略与拦截记录', 'Tiered branch protection, parallel worktree isolation & guard logs'), wfSum, doc),
        renderSwitchRow('claudeUxCustomizations', 'base', L('技能与自定义页优化', 'Customizations Layout & Import'), L('增强「技能与自定义」页分类标签与本地技能快捷导入', 'Adds category tabs and quick local skill import'), base.modules?.claudeUxCustomizations !== false, doc),
      ],
      '', doc
    )
  );
}

export function renderL3AiSuggestions(state, { L, doc }) {
  const cfg = state?.aiSuggestionsCfg || {
    enabled: true, autoRefresh: true, model: 'gemini-3.8-flash',
    baseUrl: 'https://generativelanguage.googleapis.com', hasApiKey: false, apiKeySource: 'none', apiKeyMask: '',
  };
  const activeModel = cfg.model || 'gemini-3.8-flash';
  const activeBase = cfg.baseUrl || 'https://generativelanguage.googleapis.com';
  const testSt = state?.aiSuggestionsTestStatus || null;
  const presets = [['gemini-3.8-flash', '3.8 Flash'], ['gemini-2.5-flash', '2.5 Flash'], ['gemini-2.5-flash-lite', '2.5 Flash-Lite']];
  const keyStatusText = testSt
    ? testSt.message
    : cfg.hasApiKey
      ? `${L('当前 Key', 'Active key')}: ${cfg.apiKeyMask} (${cfg.apiKeySource === 'env' ? L('来自环境变量', 'from env') : L('本地已保存', 'saved locally')})`
      : L('未配置 API Key · 留空时项目页保持静态快捷按钮', 'No API Key configured · static quick pills stay active');
  const statusTone = testSt ? (testSt.busy ? 'muted' : testSt.ok ? 'ok' : 'err') : cfg.hasApiKey ? 'ok' : 'muted';

  const keyField = renderField(
    L('Gemini API Key', 'Gemini API Key'),
    L('可使用 Google AI Studio 领取的 Ultra 每月赠金对应的 API Key（也可使用环境变量 GEMINI_API_KEY）', 'Works with your Google AI Studio API Key (Ultra monthly credits) or GEMINI_API_KEY env var'),
    [
      h('div', { className: 'agy-ms-input-row', doc }, h('input', {
        doc, type: 'password', className: 'agy-ms-input', 'data-ms-ai-input': 'apiKey', autocomplete: 'off', spellcheck: 'false',
        placeholder: cfg.hasApiKey ? `${cfg.apiKeyMask} · ${L('留空保持不变，输入新 Key 将覆盖', 'Leave blank to keep current key')}` : 'AIza...',
      })),
      h('div', { className: 'agy-ms-status-line', 'data-tone': statusTone, doc }, keyStatusText),
    ],
    doc
  );

  const modelPresetBtns = presets.map(([val, lbl]) => renderSegBtn({ 'data-ms-ai-model-preset': val }, lbl, activeModel === val, doc));
  const modelField = renderField(
    L('模型 ID', 'Model ID'), '',
    [
      renderSegGroup(L('常用模型预设', 'Model presets'), modelPresetBtns, true, 'group', doc),
      h('div', { className: 'agy-ms-input-row', doc }, h('input', {
        doc, type: 'text', className: 'agy-ms-input', 'data-ms-ai-input': 'model', value: activeModel, spellcheck: 'false', placeholder: 'gemini-3.8-flash',
      })),
    ],
    doc
  );

  const baseField = renderField(
    L('API Base URL（可选代理地址）', 'API Base URL (Optional)'), '',
    h('div', { className: 'agy-ms-input-row', doc }, h('input', {
      doc, type: 'url', className: 'agy-ms-input', 'data-ms-ai-input': 'baseUrl', value: activeBase, spellcheck: 'false', placeholder: 'https://generativelanguage.googleapis.com',
    })),
    doc
  );

  const actionTools = renderTools([
    renderActionBtn('ai-sugg-save', L('保存配置', 'Save'), '', {}, doc),
    renderActionBtn('ai-sugg-test', L('测试连接', 'Test Connection'), '', {}, doc),
    cfg.hasApiKey && cfg.apiKeySource === 'config'
      ? renderActionBtn('ai-sugg-clear-key', L('清除 Key', 'Clear Key'), 'is-danger', { style: { marginLeft: 'auto' } }, doc)
      : null,
  ], {}, doc);

  return fragmentWithDoc(
    doc,
    renderCard(
      renderSwitchList(L, 'ai-sugg', [
        ['enabled', '启用 AI 历史对话建议', 'Enable AI Chat Suggestions', '在项目详情页输入框下方，基于最近 5 条对话与分支状态生成冷启动交接建议', 'Generates 3 follow-up chat pills with cold-start context handoff from recent history', cfg.enabled !== false],
        ['autoRefresh', '指纹变化时自动后台刷新', 'Auto-Refresh on History Change', '仅当近期对话或 Git 分支变化且超出冷却时间时后台刷新一次，并缓存结果', 'Refreshes in background only when recent chat/git fingerprint changes beyond cooldown', cfg.autoRefresh !== false],
      ], doc),
      '', doc
    ),
    renderSectionL(L, 'Gemini API 凭据与模型', 'Gemini API Key & Model', [keyField, modelField, baseField, actionTools], '', doc),
    renderNote(
      L('隐私与额度说明：API Key 仅保存在本地 ~/.gemini/antigravity/anti-claude/project-suggestions-config.json（0600 权限），不会出现在设置 JSON 导出中；每次建议仅发送最近 5 条对话的脱水摘要（约 800 tokens），不占用 Antigravity 桌面模型主额度。', 'Security & quota note: Your API key stays strictly in local project-suggestions-config.json (0600) and is excluded from Settings JSON exports. Each refresh sends only a compact summary (~800 tokens) and does not consume Antigravity quota.'),
      doc
    )
  );
}

export function renderL3GitWorkflow(state, { L, doc }) {
  const st = state?.gitWorkflowStatus || null;
  const policy = st?.policy || { defaultMode: 'observe', blockForcePushProtected: true, blockPushTags: false, projects: {} };
  const projects = Array.isArray(st?.projectsSummary) ? st.projectsSummary : [];
  const stale = Array.isArray(st?.staleProjects) ? st.staleProjects : [];
  const events = Array.isArray(st?.recentEvents) ? st.recentEvents.slice(0, 5) : [];

  const healthWarnEl =
    st && (!st.guardActive || st.hookNode?.pinned === false)
      ? h(
          'div', { className: 'agy-ms-wf-warn', 'data-ms-wf-warn': 'true', doc },
          h(
            'div', { className: 'agy-ms-wf-warn-txt', doc },
            h('strong', { doc }, L('护栏未生效', 'Guard inactive')), '：',
            !st.pluginInstalled
              ? L('原生插件 maga-git-workflow 尚未同步或文件缺失。', 'Native plugin maga-git-workflow is not synced or incomplete.')
              : !st.hookNode?.ok
                ? L(`Hook Node 路径不可用（${st.hookNode?.nodeBin || 'node'}），升级 Node 后请重新同步。`, `Hook Node binary is unavailable (${st.hookNode?.nodeBin || 'node'}). Re-sync plugin to refresh path.`)
                : L('hooks.json 未使用固定 Node 绝对路径，请重新同步插件。', 'hooks.json is using an unpinned node path. Re-sync plugin to pin binary.')
          ),
          renderActionBtn('sync-git-workflow-plugin', L('重新同步', 'Re-Sync'), '', {}, doc)
        )
      : null;

  const remoteKillTitle = L(
    '共享护栏：保护合租节点，拦截泛化 pkill、非临时目录 rsync --delete 及远端 git reset/clean；独占自主：仅在根目录/容器目录清空（/、~、/mnt/shared/<repo>、datasets/checkpoints、.git）、系统守护进程/广播 kill、调度器删任务与 DeleteConversation 时弹窗确认',
    'Shared Guard: protects co-tenants and gates broad pkill, non-disposable rsync --delete, and remote git reset/clean; Dedicated Autonomous: only prompts on catastrophic root/container wipes (/, ~, /mnt/shared/<repo>, datasets/checkpoints, .git), system daemon/broadcast kills, scheduler deletes, and DeleteConversation'
  );
  const rkLabel = L('远端安全守卫', 'Remote Safety Guard');
  const modeOpts = [['default', L('默认', 'Default')], ['observe', L('观察', 'Observe')], ['protect-main', L('护主干', 'Protect')], ['worktree-only', L('工作树', 'Worktree')]];
  const rkOpts = [['guarded', L('共享护栏', 'Shared Guard')], ['dedicated', L('独占自主', 'Dedicated Autonomous')]];

  const projectNodes = projects.length
    ? projects.map((proj) => {
        const dir = proj.dirPath;
        const ctrlEl = proj.localGuardrailActive
          ? h('span', { className: 'agy-ms-wf-lock', doc }, L('工作树 · 仓库护栏', 'Worktree · Repo Guard'))
          : renderSegGroup(
              proj.name,
              modeOpts.map(([val, lbl]) => renderSegBtn({ role: 'radio', 'data-ms-wf-proj-dir': dir, 'data-ms-wf-proj-mode': val }, lbl, val === 'default' ? !proj.overrideMode : proj.overrideMode === val, doc)),
              false, 'radiogroup', doc
            );
        const rkVal = proj.remoteKill === 'dedicated' ? 'dedicated' : 'guarded';
        const rkEl = h(
          'div', { className: 'agy-ms-wf-proj-sub', title: remoteKillTitle, doc },
          h('span', { className: 'agy-ms-wf-sub-lbl', doc }, rkLabel),
          renderSegGroup(
            `${proj.name} ${rkLabel}`,
            rkOpts.map(([val, lbl]) => renderSegBtn({ role: 'radio', 'data-ms-wf-proj-dir': dir, 'data-ms-wf-proj-remote-kill': val }, lbl, rkVal === val, doc)),
            false, 'radiogroup', doc
          )
        );
        return h('div', { className: 'agy-ms-wf-proj-row', doc }, renderRowText(proj.name, proj.dirPath, doc), ctrlEl, rkEl);
      })
    : [renderDescRow(state?.gitWorkflowLoading ? L('正在扫描已授权 Git 项目…', 'Scanning registered Git projects…') : L('暂未检测到本地 Git 项目；任何新打开的项目均可自动受控。', 'No local Git projects detected yet.'), doc)];

  const staleEl = stale.length
    ? renderTools(
        [
          h('span', { className: 'agy-ms-row-desc', style: { marginRight: 'auto' }, doc }, L(`检测到 ${stale.length} 条已移动/删除项目的策略残留`, `${stale.length} stale project entries detected`)),
          renderActionBtn('prune-git-workflow-stale', L('清理残留', 'Prune Stale'), '', {}, doc),
        ],
        { style: { borderTop: '1px solid var(--ms-border)' } },
        doc
      )
    : null;

  const eventNodes = events.length
    ? events.map((ev) => {
        const tsLabel = ev.ts ? new Date(ev.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        return h(
          'div', { className: 'agy-ms-wf-event-row', doc },
          h(
            'div', { className: 'agy-ms-wf-event-meta', doc },
            h('span', { className: 'agy-ms-wf-event-repo', doc }, ev.repoName || L('策略保护', 'Policy')),
            h('span', { className: 'agy-ms-wf-event-mode', doc }, ev.mode),
            tsLabel ? h('span', { className: 'agy-ms-wf-event-time', doc }, tsLabel) : null
          ),
          h('div', { className: 'agy-ms-wf-event-reason', doc }, ev.reason)
        );
      })
    : [renderDescRow(L('近期无护栏拦截记录。', 'No recent guard blocks recorded.'), doc)];

  return fragmentWithDoc(
    doc,
    healthWarnEl,
    renderSectionL(
      L, '全局默认策略与安全基线', 'Global Defaults & Safety',
      [
        renderSegRowL(L, 'defaultMode', '新项目默认级别', 'Default Project Tier', '观察零打扰（仅防强制推送主干并自动追踪 Worktree）；护主干禁止直改主干；工作树锁死主目录', 'Observe (zero friction + force-push guard + auto worktree tracking); Protect Main; or strict Worktree-Only', [['observe', '观察', 'Observe'], ['protect-main', '护主干', 'Protect Main'], ['worktree-only', '工作树', 'Worktree']], policy.defaultMode || 'observe', 'wf-global', true, doc),
        ...renderSwitchList(L, 'wf-global', [
          ['blockForcePushProtected', '禁止强制推送受保护主干', 'Block Force-Push to Protected Branches', '拦截对 main / master / origin/HEAD 的 --force 与 +refspec 推送', 'Blocks --force and +refspec pushes targeting main / master / origin/HEAD', policy.blockForcePushProtected !== false],
          ['blockPushTags', '全局禁止 git push --tags', 'Block Bulk git push --tags', '默认仅建议在历史 Tag 较杂的仓库开启；单 Tag 显式推送始终放行', 'Blocks bulk --tags pushes while allowing explicit single-tag pushes', policy.blockPushTags === true],
        ], doc),
      ],
      '', doc
    ),
    renderSectionL(L, '分项目隔离级别', 'Per-Project Tiers', [...projectNodes, staleEl], '', doc),
    renderSection(L(`最近拦截记录（24h：${st?.denyCount24h || 0} 次）`, `Recent Guard Blocks (24h: ${st?.denyCount24h || 0})`), eventNodes, '', doc),
    renderSectionL(L, '原生插件与工具', 'Native Plugin & CLI', renderTools(renderActionBtn('sync-git-workflow-plugin', L('同步原生插件', 'Sync Native Plugin'), '', {}, doc), {}, doc), '', doc),
    renderNote(
      L('零仓库污染：分级策略集中保存在 ~/.gemini/antigravity/anti-claude/git-workflow-policy.json，不会往项目写入配置文件；Node 仓库仅在存在 node_modules 时于未跟踪的 .git/info/exclude 中排重。本地 Hook 属于客户端防呆护栏，关键仓库仍建议同时开启远端分支保护。', 'Zero repo pollution: policies live centrally in git-workflow-policy.json (Node repos only touch untracked .git/info/exclude when node_modules exists). Client hooks complement server-side remote branch protection.'),
      doc
    )
  );
}
