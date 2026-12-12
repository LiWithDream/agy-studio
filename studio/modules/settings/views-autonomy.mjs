/**
 * Pure-DOM Views for AGY Studio Settings -> Autonomy Profile, Review Gate & Auto-Compact Pages.
 */
import { resolveActiveWorkspacePath } from '../../core/env.mjs';
import { createAutonomyIconSvg } from '../../shared/autonomy-icons.mjs';
import { fragmentWithDoc, h } from '../../shared/dom-kit.mjs';
import {
  isSameRepoAllowlistPath,
  normalizeRepoAllowlistPath,
  resolveAutonomyProfileState,
} from '../../shared/prefs-schema.mjs';
import {
  OPT_AUTO_FULL,
  OPT_OFF,
  OPT_SEMI,
  OPT_SEMI_AUTO,
  REVIEW_MODELS,
  percentOptions,
  renderActionBtn,
  renderCard,
  renderDescRow,
  renderDrillRow,
  renderRow,
  renderRowText,
  renderSectionL,
  renderSegBtn,
  renderSegGroup,
  renderSegRowL,
  renderStackRow,
  renderSwitchList,
  renderSwitchRow,
  renderTools,
  valueOptions,
} from './ui-primitives.mjs';

export function renderAutonomyProfileSection(p, { state, L, doc } = {}) {
  const profileState = resolveAutonomyProfileState(p);
  const activeProfile = profileState.baseProfile;
  const isCustom = profileState.isCustom;
  const advOpen = state?.autonomyAdvancedOpen === true;
  const profiles = [
    ['solo', L('Solo · 专注', 'Solo'), '', L('最小打扰，保留异常续跑与 G 换窗', 'Minimal noise · Resume & G handoff'), L('审查关 · 温和压缩', 'Review off · Semi compact')],
    ['guarded', L('Guarded · 护航', 'Guarded'), L('默认', 'Default'), L('低摩擦安全流，非阻断底栏提示', 'Low-friction guardrails · Non-blocking'), L('半自动审查 · 半自动压缩', 'Semi review · Semi compact')],
    ['fleet', L('Fleet · 舰队', 'Fleet'), '', L('多仓重度并行，非阻断复核建议与热瘦身', 'Multi-repo parallel · Review suggestions & hot compact'), L('非阻断审查 · 80% 热压缩', 'Non-blocking review · 80% compact')],
  ];
  const modeLbl = (m) => (m === 'auto' ? L('自动', 'Auto') : m === 'off' ? L('关', 'Off') : L('半自动', 'Semi'));
  const modelLbl = p.opusGateModel === 'codex' ? 'Codex' : 'Opus High';
  const acMin = Math.max(1, Math.round((p.autoCompactMinWaitSec ?? 300) / 60));
  const acTokenCap =
    Number(p.autoCompactHighWaterTokens) > 0
      ? ` · ≤${Math.round(Number(p.autoCompactHighWaterTokens) / 1000)}k`
      : '';
  const advSummary = `${L('审查', 'Review')}: ${modeLbl(p.opusGateMode)} · ${L('压缩', 'Compact')}: ${modeLbl(p.autoCompactMode)} · ${L('锁与换窗', 'Locks')}: ${p.anchorsMode === 'off' ? L('关', 'Off') : L('开', 'On')} · ${L('子代理', 'Fleet')}: ${p.fleetDelegationEnabled === false ? L('关', 'Off') : L('开', 'On')}`;

  const advBodyEl = advOpen
    ? h(
        'div',
        { className: 'agy-ms-adv-body', 'data-ms-adv-body': '1', doc },
        renderSegRowL(
          L, 'opusGateMode', '审查关卡模式', 'Review Gate Mode',
          '关闭停用；半自动仅底栏轻提示；受控自动在配额健康时通过 /swarm 复核',
          'Off disables; Semi shows calm dock cues; Auto triggers quota-guarded /swarm reviews',
          [OPT_OFF, OPT_SEMI, ['auto', '自动', 'Auto']], p.opusGateMode || 'semi', 'studio', false, doc
        ),
        renderSegRowL(
          L, 'opusGateModel', '审查模型 (High)', 'Review Model (High)',
          '跨模型把关默认模型，切换档位时保留你的选择',
          'Preferred reviewer model; preserved across profile switches',
          REVIEW_MODELS, p.opusGateModel === 'codex' ? 'codex' : 'opus', 'studio', false, doc
        ),
        renderDrillRow(
          'models-opus-gate',
          L('审查配额熔断与触发节点', 'Review Quota Floors & Checkpoints'),
          L('配置 5h/周配额熔断水位、单会话上限与 plan/risk/debug/stop 节点', 'Fine-tune 5h/weekly quota floors, session cap & checkpoint triggers'),
          p.opusGateModel === 'codex' ? 'Codex · External CLI' : `${modelLbl} · 5h≥${p.opusGateMinQuota5hPct ?? 20}%`,
          doc
        ),
        renderSegRowL(
          L, 'autoCompactMode', '智能压缩模式', 'Auto-Compact Mode',
          '半自动在底栏建议；全自动在回合落定且无草稿时趁热执行 /compact',
          'Semi suggests in dock; Auto runs /compact silently when idle & draft-free',
          [OPT_OFF, OPT_SEMI, OPT_AUTO_FULL], p.autoCompactMode || 'semi', 'studio', false, doc
        ),
        renderDrillRow(
          'stream-auto-compact',
          L('压缩阈值与触发条件', 'Compaction Thresholds & Triggers'),
          L('配置长等待阈值、定时器时长、高水位保护与原生插件同步', 'Fine-tune context %, timer wait, high-water guard & plugin sync'),
          `≥${p.autoCompactThresholdPct ?? 50}% / ${acMin}m${acTokenCap}`,
          doc
        ),
        renderSegRowL(
          L, 'anchorsMode', '压缩代数换窗与确定性锁 (Handoff & Locks)', 'Compaction Handoff & Locks',
          '追踪 G 压缩代数、提供 G≥3 一键无损换窗，并守护仓库内 .agents/locks.json 与动作死循环升级',
          'Tracks compaction G, 1-click milestone handoff at G>=3, .agents/locks.json guards & loop escalation',
          [OPT_OFF, OPT_SEMI_AUTO], p.anchorsMode || 'semi', 'studio', false, doc
        ),
        renderSwitchRow(
          'fleetDelegationEnabled', 'studio',
          L('自动派发子 Agent (Fleet)', 'Auto Subagent Delegation (Fleet)'),
          L(
            '默认开启；启用 maga-fleet 规则/角色与探索、排障自动派发提醒。关闭后立即停用派发提醒并卸载插件（重启后清空静态规则）',
            'Enabled by default; manages maga-fleet rules/roles & runtime delegation nudges. Turning off stops nudges immediately and removes the plugin (restart clears static rules)'
          ),
          p.fleetDelegationEnabled !== false, doc
        ),
        renderSegRowL(
          L, 'fleetVerifyMode', '工作树验收与合入提醒 (Verify & Land)', 'Worktree Verify & Land Signal',
          '半自动在可安全合入或发现跨工作树冲突时于胶囊提示；全自动额外检查已提交未测试分支',
          'Semi surfaces Ready-to-Land & Collision signals when settled; Auto also flags unverified committed branches',
          [OPT_OFF, OPT_SEMI, OPT_AUTO_FULL], p.fleetVerifyMode || 'semi', 'studio', false, doc
        ),
        renderSwitchRow(
          'resumeBannerEnabled', 'studio',
          L('中断恢复提示 (Resume)', 'Interrupted Task Resume'),
          L('检测到对话因崩溃、超时或网络意外中断时在底栏胶囊高亮一键续跑', 'Highlights Resume in the unified dock capsule when a run terminates mid-task'),
          p.resumeBannerEnabled !== false, doc
        )
      )
    : null;

  const profileCards = profiles.map(([id, name, tag, desc, summary]) => {
    const active = activeProfile === id;
    const iconEl = createAutonomyIconSvg(id, { size: 13.5, className: 'agy-ms-profile-svg', doc });
    return h(
      'button',
      {
        doc, type: 'button', className: `agy-ms-profile-card${active ? ' is-active' : ''}`, role: 'radio',
        'data-ms-profile': id, 'aria-checked': active ? 'true' : 'false', 'data-custom': active && isCustom ? '1' : '0',
      },
      h(
        'span', { className: 'agy-ms-profile-top', doc },
        h(
          'span', { className: 'agy-ms-profile-name-wrap', doc },
          h('span', { className: 'agy-ms-profile-ico', 'aria-hidden': 'true', doc }, iconEl),
          h('span', { className: 'agy-ms-profile-name', doc }, name)
        ),
        tag ? h('span', { className: 'agy-ms-profile-tag', doc }, tag) : null
      ),
      h('span', { className: 'agy-ms-profile-desc', doc }, desc),
      h('span', { className: 'agy-ms-profile-summary', doc }, summary)
    );
  });

  const customHdr = isCustom
    ? h(
        'span', { className: 'agy-ms-prof-custom-wrap', doc },
        h('span', { className: 'agy-ms-prof-custom-badge', 'data-ms-profile-custom': '1', doc }, L('自定义覆盖', 'Custom')),
        h('button', { type: 'button', className: 'agy-ms-link-btn', 'data-ms-action': 'reset-autonomy-profile', doc }, L('还原预设', 'Reset'))
      )
    : null;

  return fragmentWithDoc(
    doc,
    h('div', { className: 'agy-ms-sec-hdr agy-ms-sec-hdr-row', doc }, h('span', { doc }, L('自治档位', 'Autonomy Profile')), customHdr),
    renderCard(
      [
        h('div', { className: 'agy-ms-profile-grid', role: 'radiogroup', 'aria-label': L('自治档位预设', 'Autonomy Profile Presets'), doc }, profileCards),
        h(
          'div', { className: 'agy-ms-adv-wrap', 'data-open': advOpen ? '1' : '0', doc },
          h(
            'button', { doc, type: 'button', className: 'agy-ms-adv-toggle', 'data-ms-action': 'toggle-autonomy-advanced', 'aria-expanded': advOpen ? 'true' : 'false' },
            h(
              'span', { className: 'agy-ms-adv-left', doc },
              h('span', { className: 'agy-ms-adv-chev', 'aria-hidden': 'true', doc }, advOpen ? '▾' : '▸'),
              h('span', { className: 'agy-ms-adv-title', doc }, L('高级自治覆盖', 'Advanced Overrides')),
              isCustom ? h('span', { className: 'agy-ms-adv-dot', title: L('已修改档位默认值', 'Customized from preset'), doc }) : null
            ),
            h('span', { className: 'agy-ms-adv-sum', doc }, advSummary)
          ),
          advBodyEl
        ),
      ],
      'agy-ms-profile-shell',
      doc
    )
  );
}

export function renderCodexStatusRow(state, L, doc) {
  const cs = state?.codexStatus || null;
  const loading = Boolean(state?.codexLoading);
  let badgeTone = 'muted';
  let badgeText = loading ? L('检测中…', 'Probing…') : L('待检测', 'Not probed');
  let summaryLine = loading
    ? L('正在检测 Codex CLI、传输通道与配额…', 'Probing Codex CLI, transport & quota…')
    : L('点击刷新查看 CLI 版本、传输模式与近 7 天统计', 'Click Refresh to inspect CLI version, transport & 7d stats');
  if (cs) {
    badgeTone = cs.codexAvailable ? (cs.isThirdPartyRelay ? 'warn' : 'ok') : 'err';
    const prov = cs.provider || cs.transport?.providerId || '';
    const modeLbl = cs.isThirdPartyRelay ? 'Relay' : 'Direct';
    badgeText = prov ? `${prov} · ${modeLbl}` : modeLbl;
    const cliPart = cs.codexAvailable ? (cs.codexVersion || 'codex') : L('未检测到 codex CLI', 'codex CLI unavailable');
    const oq = cs.officialQuota;
    const tel = cs.telemetry || {};
    if (oq?.available) {
      const pct = (b) => (b && Number.isFinite(b.remainingPct) ? `${Math.round(b.remainingPct)}%` : '—');
      const plan = oq.planType ? ` (${oq.planType})` : '';
      summaryLine = `${cliPart} · ${L(`官方配额${plan}: 5h 剩 ${pct(oq.primary)} · 7d 剩 ${pct(oq.secondary)}`, `Official${plan}: 5h ${pct(oq.primary)} · 7d ${pct(oq.secondary)} left`)}`;
    } else {
      const runs7d = Number(tel.last7dRuns ?? tel.totalRuns ?? 0);
      const usd7d = Number(tel.last7dEstimatedUsd || 0).toFixed(2);
      summaryLine = `${cliPart} · ${L(`7d: ${runs7d} 次 · ~$${usd7d}`, `7d: ${runs7d} runs · ~$${usd7d}`)}`;
    }
  }
  return renderRow(
    [
      renderRowText(L('Codex CLI 状态与配额', 'Codex CLI Status & Quota'), summaryLine, doc),
      h(
        'span', { className: 'agy-ms-remote-dev-actions', doc },
        h('span', { className: 'agy-ms-remote-pill', 'data-tone': badgeTone, doc }, h('span', { className: 'agy-ms-remote-dot', doc }), badgeText),
        h('button', { doc, type: 'button', className: 'agy-ms-btn', 'data-ms-codex-refresh': '1', disabled: loading }, loading ? L('刷新中', 'Checking') : L('刷新', 'Refresh'))
      ),
    ],
    '',
    { 'data-ms-codex-status': '1' },
    doc
  );
}

function resolveCodexFormState(state) {
  const cs = state?.codexStatus || null;
  const ch = cs?.channel || null;
  const form = state?.codexForm || null;
  const authMode = form?.authMode || ch?.authMode || (cs?.isThirdPartyRelay ? 'api_key' : 'oauth');
  const model = form?.model || ch?.model || 'gpt-6.2-sol';
  const reasoningEffort = form?.reasoningEffort || ch?.reasoningEffort || 'high';
  const defaultBaseUrl = ch ? (ch.baseUrl || '') : (cs?.transport?.baseUrl || '');
  const baseUrl = form?.baseUrl !== undefined ? form.baseUrl : defaultBaseUrl;
  const apiKey = form?.apiKey !== undefined ? form.apiKey : '';
  const providerId =
    form?.providerId ||
    (ch?.providerId && ch.providerId !== 'openai' ? ch.providerId : ch?.savedRelayProviderId || 'custom_relay');
  return {
    authMode,
    model,
    reasoningEffort,
    baseUrl,
    apiKey,
    providerId,
    savedRelayBaseUrl: String(ch?.savedRelayBaseUrl || '').trim(),
    hasOauthCredential: Boolean(ch?.hasOauthCredential),
    hasApiKeyCredential: Boolean(ch?.hasApiKeyCredential),
  };
}

function renderCodexChannelConfigRows(state, L, doc) {
  const cfg = resolveCodexFormState(state);
  const msg = state?.codexConfigMsg || null;
  const msgText = typeof msg === 'string' ? msg : msg?.text || '';
  const msgTone = typeof msg === 'object' && msg?.tone ? msg.tone : 'muted';
  const msgEl = msgText
    ? h('div', { className: 'agy-ms-status-line', 'data-tone': msgTone, 'data-ms-codex-msg': '1', doc }, msgText)
    : null;

  const authButtons = [
    ['oauth', L('官方 OAuth (Plus/Pro)', 'Official OAuth (Plus/Pro)')],
    ['api_key', L('API Key / 中转站', 'API Key / Relay')],
  ].map(([val, lbl]) =>
    renderSegBtn({ role: 'radio', 'data-ms-codex-mode': val }, lbl, cfg.authMode === val, doc)
  );
  const authModeRow = renderRow(
    [
      renderRowText(
        L('Codex / GPT 认证通道', 'Codex / GPT Auth Channel'),
        L('在官方 OAuth 与 API Key / 中转站间切换时自动保留双槽位凭据 (0600)', 'Switch between Official OAuth and API Key / Relay while keeping dual 0600 credential slots'),
        doc
      ),
      renderSegGroup(L('Codex / GPT 认证通道', 'Codex / GPT Auth Channel'), authButtons, true, 'radiogroup', doc),
    ],
    'is-stack',
    { 'data-ms-codex-channel': '1' },
    doc
  );

  const modelButtons = [
    ['gpt-6.2-sol', 'gpt-6.2-sol'],
    ['gpt-6.2-astra', 'gpt-6.2-astra'],
  ].map(([val, lbl]) =>
    renderSegBtn({ role: 'radio', 'data-ms-codex-model': val }, lbl, cfg.model === val, doc)
  );
  const modelRow = renderRow(
    [
      renderRowText(L('默认模型 (model)', 'Default Model'), '', doc),
      renderSegGroup(L('默认模型', 'Default Model'), modelButtons, false, 'radiogroup', doc),
    ],
    '',
    {},
    doc
  );

  const effortButtons = [
    ['low', 'Low'],
    ['medium', 'Med'],
    ['high', 'High'],
    ['xhigh', 'XHigh'],
  ].map(([val, lbl]) =>
    renderSegBtn({ role: 'radio', 'data-ms-codex-effort': val }, lbl, cfg.reasoningEffort === val, doc)
  );
  const effortRow = renderRow(
    [
      renderRowText(L('推理强度 (reasoning_effort)', 'Reasoning Effort'), '', doc),
      renderSegGroup(L('推理强度', 'Reasoning Effort'), effortButtons, false, 'radiogroup', doc),
    ],
    '',
    {},
    doc
  );

  let modeDetailRow;
  if (cfg.authMode === 'oauth') {
    const oauthReady = cfg.hasOauthCredential;
    const oauthStatusEl = h(
      'div',
      {
        className: 'agy-ms-status-line',
        'data-tone': oauthReady ? 'ok' : 'muted',
        'data-ms-codex-oauth-status': oauthReady ? 'ready' : 'pending',
        doc,
      },
      oauthReady ? L('官方 OAuth 凭据：已就绪', 'Official OAuth credential: Ready') : L('官方 OAuth 凭据：需点击登录完成授权', 'Official OAuth credential: Click login to authorize')
    );
    const loginUrl = state?.codexLoginUrl && /^https:\/\//i.test(state.codexLoginUrl) ? state.codexLoginUrl : '';
    const loginUrlEl = loginUrl
      ? h(
          'div',
          { className: 'agy-ms-remote-tunnel-hint', doc },
          h('span', { doc }, L('授权链接', 'Auth URL'), ': ', h('code', { doc }, loginUrl)),
          renderActionBtn('codex-open-login-url', L('打开链接', 'Open URL'), '', {}, doc)
        )
      : null;
    modeDetailRow = renderStackRow(
      L('官方 ChatGPT OAuth 授权', 'Official ChatGPT OAuth'),
      L('仅切换配置与 OAuth 凭据槽位，已保存的 API Key 槽位不会丢失', 'Preserves your saved API Key slot safely when switching to OAuth'),
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, doc },
        oauthStatusEl,
        loginUrlEl,
        renderTools(
          [
            renderActionBtn('codex-oauth-login', L('官方 OAuth 登录', 'Official OAuth Login'), '', { disabled: Boolean(state?.codexLoginBusy) }, doc),
            renderActionBtn('codex-save-config', L('保存渠道配置', 'Save Channel Config'), '', { disabled: Boolean(state?.codexConfigSaving) }, doc),
          ],
          { style: { padding: '2px 0 0' } },
          doc
        ),
        msgEl
      ),
      doc
    );
  } else {
    const savedRelayHint =
      !String(cfg.baseUrl || '').trim() && cfg.savedRelayBaseUrl
        ? h(
            'div',
            { className: 'agy-ms-remote-tunnel-hint', doc },
            h('span', { doc }, L('已检测到历史中转地址：', 'Saved relay URL: '), h('code', { doc }, cfg.savedRelayBaseUrl)),
            renderActionBtn('codex-fill-saved-relay', L('填入已存中转地址', 'Use saved relay'), '', {}, doc)
          )
        : null;
    modeDetailRow = renderStackRow(
      L('API Key / 中转站配置', 'API Key / Relay Config'),
      L('密钥以 0600 权限保存在 ~/.codex/ 凭据槽位，绝不写入 studio-prefs.json', 'Secrets stay in 0600 ~/.codex/ slots and never enter studio-prefs.json'),
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, doc },
        h(
          'div',
          { className: 'agy-ms-input-row', doc },
          h('input', {
            doc,
            type: 'text',
            className: 'agy-ms-input',
            'data-ms-codex-input': 'baseUrl',
            value: cfg.baseUrl,
            autocomplete: 'off',
            spellcheck: 'false',
            placeholder: L('留空走官方 API，或填中转地址 https://.../v1', 'Leave blank for official API, or enter https://.../v1'),
          })
        ),
        savedRelayHint,
        h(
          'div',
          { className: 'agy-ms-input-row', doc },
          h('input', {
            doc,
            type: 'password',
            className: 'agy-ms-input',
            'data-ms-codex-input': 'apiKey',
            value: cfg.apiKey,
            autocomplete: 'off',
            spellcheck: 'false',
            placeholder: cfg.hasApiKeyCredential
              ? L('已保存安全凭据（留空保留原 Key）', 'Credential saved securely (leave blank to keep)')
              : L('输入 sk-... 密钥', 'Enter sk-... key'),
          })
        ),
        renderTools(
          [
            renderActionBtn('codex-save-config', L('保存渠道配置', 'Save Channel Config'), '', { disabled: Boolean(state?.codexConfigSaving) }, doc),
          ],
          { style: { padding: '2px 0 0' } },
          doc
        ),
        msgEl
      ),
      doc
    );
  }

  return [authModeRow, modelRow, effortRow, modeDetailRow];
}

export function renderL3Codex(p, { state, L, activeRepoPath, doc } = {}) {
  const relayRepos = Array.isArray(p?.codexRelayAllowedRepos) ? p.codexRelayAllowedRepos : [];
  const currentRepo = normalizeRepoAllowlistPath(typeof activeRepoPath === 'string' ? activeRepoPath : resolveActiveWorkspacePath());
  const isCurrentAllowed = Boolean(currentRepo && relayRepos.some((repo) => isSameRepoAllowlistPath(repo, currentRepo)));

  let relaySummary;
  if (relayRepos.length) {
    relaySummary = [];
    relayRepos.forEach((repo, idx) => {
      if (idx > 0) relaySummary.push(' · ');
      relaySummary.push(
        h('code', { doc }, repo),
        ' ',
        h('button', { doc, type: 'button', className: 'agy-ms-link-btn', 'data-ms-codex-remove-repo': repo, 'aria-label': L(`移除 ${repo}`, `Remove ${repo}`) }, '×')
      );
    });
  } else {
    relaySummary = L('未配置（使用官方 OpenAI 时无需配置）', 'None configured (not required for official OpenAI endpoints)');
  }

  const relayControlEl = h(
    'div', { className: 'agy-ms-input-row', doc },
    currentRepo
      ? [
          renderActionBtn('codex-toggle-current-repo', isCurrentAllowed ? L('移除当前仓库', 'Remove Current Repo') : L('授权当前仓库', 'Allow Current Repo'), isCurrentAllowed ? 'is-danger' : '', { 'data-ms-repo': currentRepo }, doc),
          h('span', { className: 'agy-ms-row-desc', doc }, currentRepo),
        ]
      : [
          h('input', { doc, type: 'text', className: 'agy-ms-input', 'data-ms-codex-repo-input': '1', spellcheck: 'false', placeholder: L('输入仓库绝对路径，如 /path/to/repo', 'Absolute repo path, e.g. /path/to/repo') }),
          renderActionBtn('codex-add-repo', L('添加', 'Add'), '', {}, doc),
        ]
  );

  return fragmentWithDoc(
    doc,
    renderSectionL(
      L, '渠道与认证配置', 'Channel & Auth',
      [
        renderCodexStatusRow(state, L, doc),
        ...renderCodexChannelConfigRows(state, L, doc),
      ],
      '', doc
    ),
    renderSectionL(
      L, '中转站仓库白名单', 'Relay Repo Allowlist',
      renderStackRow(L('第三方中转站授权仓库白名单 (codexRelayAllowedRepos)', 'Third-Party Relay Repo Allowlist (codexRelayAllowedRepos)'), relaySummary, relayControlEl, doc),
      '', doc
    )
  );
}

export function renderL3OpusGate(p, { L, doc } = {}) {
  const cp = p.opusGateCheckpoints || { plan: true, risk: true, debug: true, stop: true };
  const selectedModel = p.opusGateModel === 'codex' ? 'codex' : 'opus';

  return fragmentWithDoc(
    doc,
    renderSectionL(
      L, '协同策略', 'Orchestration Policy',
      [
        renderSegRowL(
          L, 'opusGateMode', '工作模式', 'Gate Mode',
          '半自动零阻断，仅在底栏亮起按需审查胶囊；受控自动在配额健康时对复杂方案及收尾节点通过 /swarm 自动派发只读审查，并在活跃仓库生效（除非仓库治理显式设为关闭或由用户锁定）',
          'Semi-auto is non-blocking (dock pill only); Auto runs quota-guarded /swarm reviews on complex plans & checkpoints across active repos unless disabled or user-pinned in project governance',
          [OPT_OFF, OPT_SEMI_AUTO, ['auto', '受控自动', 'Auto']], p.opusGateMode || 'semi', 'studio', false, doc
        ),
        renderSegRowL(
          L, 'opusGateModel', '审查模型 (锁定 High)', 'Review Model (High)',
          '选择关键节点把关模型（Opus 固定 High 并受配额熔断；Codex 调用外部 Codex CLI 只读审查）',
          'Choose checkpoint reviewer (Opus uses High + quota breaker; Codex dispatches read-only external Codex CLI)',
          REVIEW_MODELS, selectedModel, 'studio', false, doc
        ),
      ],
      '', doc
    ),
    renderSectionL(
      L, '关键把关节点', 'Checkpoint Triggers',
      renderSwitchList(L, 'opus-cp', [
        ['plan', '方案定型门禁', 'Plan Gate', '复杂改造前由审查模型评审架构与边界', 'Review architecture & invariants before large edits', cp.plan !== false],
        ['risk', '高风险改动审计', 'Risk Diff Gate', '触及核心调度器、Daemon、构建或安全路径时审计', 'Audit edits touching kernel, daemon, build, or security paths', cp.risk !== false],
        ['debug', '连续报错升级排障', 'Debug Escalation', '命令连续失败 2 次以上时调度审查模型定位根因', 'Escalate to reviewer after >=2 consecutive command errors', cp.debug !== false],
        ['stop', '收尾 / 发布前终审', 'Pre-Stop Final Audit', '改动规模较大且准备结束前做只读 P0/P1/P2 终审', 'Read-only final audit on substantial diffs before stopping', cp.stop !== false],
      ], doc),
      '', doc
    ),
    renderSectionL(
      L, 'Claude Opus 配额熔断', 'Claude Opus Quota Circuit Breaker',
      [
        selectedModel === 'codex'
          ? renderDescRow(L('当前已选择 Codex：外部 Codex CLI 独立运行，不消耗 Claude 配额；以下 Claude 熔断水位仅在切回 Opus High 时生效。', 'Codex selected: external Codex CLI runs independently with 0 Claude quota cost; Claude floors below apply only when switching back to Opus High.'), doc)
          : null,
        renderSegRowL(L, 'opusGateMinQuota5hPct', 'Claude 5h 熔断水位', 'Claude 5h Floor', '当 Opus High 低于此 5h 剩余百分比时暂停自动拉起（不切换替代模型），仅保留手动触发入口', 'When Opus High hits this 5h remaining %, auto-triggers pause without substituting another model, preserving manual entry', percentOptions(['10', '20', '30', '40']), String(p.opusGateMinQuota5hPct ?? 20), 'studio-num', false, doc),
        renderSegRowL(L, 'opusGateMinQuotaWeeklyPct', 'Claude 周配额熔断水位', 'Claude Weekly Floor', '当 Opus High 低于此周剩余百分比时暂停自动拉起（不切换替代模型），仍可手动触发', 'Pause auto-triggers below this Claude weekly remaining % without model substitution; manual entry stays open', percentOptions(['10', '15', '25']), String(p.opusGateMinQuotaWeeklyPct ?? 15), 'studio-num', false, doc),
        renderSegRowL(L, 'opusGateMaxAutoPerSession', '单会话自动把关上限', 'Max Auto Calls / Session', '单次审查固定使用 High 档位，建议保持上限 ≤ 2 以防配额过快消耗', 'High-effort audits only; caps automatic checkpoints per conversation', valueOptions(['1', '2', '3']), String(p.opusGateMaxAutoPerSession ?? 2), 'studio-num', false, doc),
      ],
      '', doc
    ),
    renderSectionL(
      L, '原生插件与手动触发', 'Native Plugin & Manual Trigger',
      renderTools([renderActionBtn('sync-opus-plugin', L('同步审查插件', 'Sync Gate Plugin'), '', {}, doc), renderActionBtn('trigger-opus-gate', L('呼出审查菜单', 'Open Review Menu'), '', {}, doc)], {}, doc),
      '', doc
    )
  );
}

export function renderL3AutoCompact(p, { L, doc }) {
  const tr = p.autoCompactTriggers || { longTimer: true, modelRequest: true, highWater: false };
  return fragmentWithDoc(
    doc,
    renderSectionL(
      L, '自动压缩策略', 'Compaction Policy',
      [
        renderSegRowL(L, 'autoCompactMode', '工作模式', 'Execution Mode', '半自动在底栏展示一键建议胶囊；全自动在回合落定且输入框无草稿时直接静默执行 /compact', 'Semi-auto shows a one-click dock pill; Auto runs /compact silently when idle & draft-free', [OPT_OFF, OPT_SEMI_AUTO, OPT_AUTO_FULL], p.autoCompactMode || 'semi', 'studio', false, doc),
        renderSegRowL(L, 'autoCompactThresholdPct', '长等待触发上下文阈值', 'Long-Wait Context Threshold', '设了长定时器且上下文达到此百分比时触发压缩', 'Trigger compaction when context reaches this % before a long timer', percentOptions(['40', '50', '60', '70']), String(p.autoCompactThresholdPct ?? 50), 'studio-num', false, doc),
        renderSegRowL(L, 'autoCompactMinWaitSec', '长定时器判定阈值', 'Minimum Timer Wait', '定时器/Cron 间隔达到此时间（Prompt Cache 易过期区间）才介入', 'Minimum timer or cron interval before triggering compaction', [['180', '3m'], ['300', '5m'], ['600', '10m'], ['900', '15m']], String(p.autoCompactMinWaitSec ?? 300), 'studio-num', false, doc),
      ],
      '', doc
    ),
    renderSectionL(
      L, '触发条件', 'Triggers',
      [
        ...renderSwitchList(L, 'ac-trigger', [
          ['longTimer', '长定时等待前趁热压缩', 'Before Long Timers / Crons', '在长等待回合结束瞬间趁 Prompt Cache 未过期执行 /compact', 'Compacts right after setting a long wait while Prompt Cache is still warm', tr.longTimer !== false],
          ['modelRequest', '允许模型主动请求压缩', 'Agent-Requested Compaction', '允许模型在复杂阶段收尾时调用 auto-compact 技能排队压缩', 'Allows the agent to queue end-of-turn compaction via the auto-compact skill', tr.modelRequest !== false],
          ['highWater', '纯高水位线自动保护', 'Pure High-Water Guard', '无定时器时，只要上下文超过下方高水位阈值也在回合结束后触发', 'Also triggers after any turn exceeding the high-water % below', tr.highWater === true],
        ], doc),
        renderSegRowL(L, 'autoCompactHighWaterPct', '高水位保护阈值', 'High-Water Threshold', '仅在开启「纯高水位线自动保护」时生效', 'Active only when Pure High-Water Guard is enabled', [['0', '关闭', 'Off'], ...percentOptions(['65', '70', '75', '80', '85'])], String(p.autoCompactHighWaterPct ?? 0), 'studio-num', true, doc),
        renderSegRowL(
          L,
          'autoCompactHighWaterTokens',
          '高水位绝对 Token 上限',
          'High-Water Token Cap',
          '仅在开启「纯高水位线自动保护」时生效；超过此绝对 Token 数即触发压缩，避免 1M 长窗上下文无限膨胀',
          'Active only when Pure High-Water Guard is enabled; triggers compaction once context exceeds this token cap regardless of window size',
          [['0', '关闭', 'Off'], ['200000', '200k'], ['250000', '250k'], ['300000', '300k'], ['350000', '350k'], ['400000', '400k']],
          String(p.autoCompactHighWaterTokens ?? 0),
          'studio-num',
          true,
          doc
        ),
        renderSwitchRow(
          'autoCompactEosLeakGuard',
          'studio',
          L('越界续写熔断保护', 'EOS Leak Circuit Breaker'),
          L('检测到模型在回复末尾越界伪造系统消息时，自动触发或建议立即 /compact 清理退化上下文', 'Automatically triggers or suggests /compact when the model hallucinates trailing system-message envelopes'),
          p.autoCompactEosLeakGuard !== false,
          doc
        ),
      ],
      '', doc
    ),
    renderSectionL(
      L, '原生插件与手动触发', 'Native Plugin & Manual Action',
      renderTools([renderActionBtn('sync-auto-compact-plugin', L('同步原生插件', 'Sync Native Plugin'), '', {}, doc), renderActionBtn('trigger-compact-now', L('立即压缩当前会话', 'Compact Now'), '', {}, doc)], {}, doc),
      '', doc
    )
  );
}
