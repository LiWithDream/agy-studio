/**
 * AGY Studio Remote Control PWA — Ephemeral Real-Chrome E2E Harness Server
 * Builds the real PWA into an isolated temp dir, serves it on 127.0.0.1:0 with
 * production STRICT_CSP headers, and speaks HTTP pairing + RFC 6455 WebSocket
 * `maga-remote/1` with isolated per-session profiles (`empty` | `normal` | `stress`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { buildRemotePwa } from '../../studio/build.mjs';
import { STRICT_CSP, applySecurityHeaders, resolveStaticFile } from '../../remote/gateway/transport.mjs';
import { encodeClosePayload, encodeWsFrame, inflateWsPayload, writeHttpRejection } from '../../remote/gateway/ws-codec.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 2 * 1024 * 1024;
const GATEWAY_FINGERPRINT = 'fp-e2e-0123456789abcdef0123456789abcdef';
const LONG_BRANCH = 'feat/super-long-worktree-branch-name-overflow-check';

export const PWA_FIXTURE_IDS = Object.freeze({
  normalActive: '11111111-1111-4111-8111-111111111101',
  normalWaiting: '11111111-1111-4111-8111-111111111102',
  normalPinned: '11111111-1111-4111-8111-111111111103',
  normalDone: '11111111-1111-4111-8111-111111111104',
  stressPrimary: '22222222-2222-4222-8222-222222222201',
  stressResume: '22222222-2222-4222-8222-222222222202',
  stressPinnedUnread: '22222222-2222-4222-8222-222222222203',
});

const isoMinsAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();

function makeUsageDays(count = 14) {
  const days = [];
  const base = Date.now();
  for (let i = count - 1; i >= 0; i -= 1) {
    const date = new Date(base - i * 86_400_000).toISOString().slice(0, 10);
    const cacheRead = 140_000 + ((i * 37_000) % 190_000);
    const uncached = 26_000 + ((i * 11_000) % 48_000);
    const output = 18_000 + ((i * 9_500) % 34_000);
    days.push({ date, totalTokens: cacheRead + uncached + output, requests: 14 + ((i * 5) % 28), cacheRead, uncached, output });
  }
  return days;
}

function buildModelCatalog() {
  const v = (value, effort, displayEffort, extra = {}) => ({ value, effort, displayEffort, ...extra });
  return {
    ok: true,
    selected: { value: 'gemini-4-neon-xhigh', baseName: 'Gemini 4 Neon', effort: 'xhigh', displayEffort: 'Extra High', isOrchestrator: false },
    families: [
      { baseName: 'Gemini 4 Neon', group: 'primary', isOrchestrator: false, variants: [v('gemini-4-neon-low', 'low', 'Low'), v('gemini-4-neon-medium', 'medium', 'Medium'), v('gemini-4-neon-high', 'high', 'High'), v('gemini-4-neon-xhigh', 'xhigh', 'Extra High')] },
      { baseName: 'Claude Opus 5.5', group: 'primary', isOrchestrator: false, variants: [v('claude-opus-5-5-medium', 'medium', 'Medium'), v('claude-opus-5-5-high', 'high', 'High')] },
      { baseName: 'Gemini 4 Carbon', group: 'primary', isOrchestrator: false, variants: [v('gemini-4-carbon-medium', 'medium', 'Medium'), v('gemini-4-carbon-high', 'high', 'High')] },
      { baseName: 'Orchestrator · Gemini 4 Neon', group: 'orch', isOrchestrator: true, variants: [v('orch-neon-high', 'high', 'High', { plannerValue: 'gemini-4-neon-high' })] },
      { baseName: 'Gemini 3.8 Flash', group: 'other', isOrchestrator: false, variants: [v('gemini-3-8-flash', 'low', 'Low')] },
      { baseName: 'GPT-5 Codex', group: 'other', isOrchestrator: false, variants: [v('gpt-5-codex-high', 'high', 'High')] },
    ],
    studioPrefs: { showModelDots: true, showEffortBar: true, hiddenModels: ['Gemini 3.8 Flash'] },
    slashCommands: [
      { command: '/compact', description: '压缩当前会话上下文' },
      { command: '/review', description: '发起只读代码审查' },
      { command: '/test', description: '运行针对性单元测试' },
    ],
  };
}

function buildStressMarkdownBody() {
  return [
    '### 架构对比与多模态损失分析',
    '',
    '这里包含嵌套强调 **bold with *italic* inside**、单下划线 _underscores_、双下划线 __double_emphasis__，以及双反引号行内代码 ``const fmt = (x) => `val:${x}` `` 与平衡括号链接 [Wiki](https://en.wikipedia.org/wiki/Foo_(bar))。',
    '',
    '> 引用区块第一行：检查移动端与桌面端折叠与对比度表现。',
    '> 引用区块第二行：确认长链接和内联数学公式不会破坏布局边界。',
    '',
    '| Benchmark Architecture | Throughput (tok/s) | Context Window (k) | Memory Footprint (GiB) | Verification Status & Notes |',
    '| :--- | ---: | ---: | ---: | :--- |',
    '| Multimodal-Transformer-XL-v4-Sparse | 142.8 | 256k | 24.6 | Verified on 8xH100 NVLink cluster |',
    '| FlashAttention-3-Ring-Parallel-Kernel | 198.4 | 512k | 18.2 | Zero regression across long-context eval |',
    '| Speculative-Draft-Verifier-Hybrid | 231.0 | 128k | 14.9 | Needs mobile table horizontal scroll audit |',
    '',
    '宽行内公式检验：$\\mathcal{L}(\\theta) = \\sum_{i=1}^{N} \\frac{\\exp(f_\\theta(x_i, y_i))}{\\sum_{j=1}^{K} \\exp(f_\\theta(x_i, y_j))} + \\lambda \\|\\theta\\|_2^2$ 用于验证移动端横向溢出。',
    '',
    '$$',
    '\\begin{array}{lcc}',
    'a & b & c \\\\',
    '\\hline',
    '1 & 2 & 3',
    '\\end{array}',
    '$$',
    '',
    '$$\\text{Loss with } \\alpha + \\beta \\cdot \\gamma$$',
    '',
    '~~~python',
    'def compute_contrastive_loss(logits, targets, temperature=0.07):',
    '    return cross_entropy(logits / temperature, targets)',
    '~~~',
    '',
    '```txt',
    'TOKEN_SUPER_LONG_UNBREAKABLE_HEX_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    '```',
    '',
    '- 列表项 1：检查 `rc-md-table-wrap` 与代码块滚动行为',
    '- 列表项 2：检查 MathML Core 与 LaTeX 命令降级渲染',
  ].join('\n');
}

function buildNormalMarkdownBody() {
  return [
    '已完成核心模块重构与回归验证：',
    '',
    '- 统一了 `studio/shared/prefs-schema.mjs` 的默认值来源',
    '- 核对公式 $E = mc^2 + \\sum_{i=1}^{n} w_i x_i$ 渲染正常',
    '',
    '```js',
    'export const clampRatio = (v) => Math.max(0, Math.min(1, Number(v) || 0));',
    '```',
  ].join('\n');
}

const buildDefaultQuota = () => ({
  tierName: 'Pro',
  codexPlanType: 'pro',
  claude: { fiveHourRemainingPct: 68, fiveHourResetSec: 7400, weeklyRemainingPct: 54, weeklyResetSec: 216_000 },
  gemini: { fiveHourRemainingPct: 84, fiveHourResetSec: 5200, weeklyRemainingPct: 79, weeklyResetSec: 345_600 },
  codex: { fiveHourRemainingPct: 91, fiveHourResetSec: 10_800, weeklyRemainingPct: 86, weeklyResetSec: 410_000 },
});

function buildArtifactsMap(cid) {
  return {
    list: [
      { name: 'implementation_plan.md', kind: 'plan', sizeBytes: 2480, updatedAt: isoMinsAgo(6) },
      { name: 'walkthrough.md', kind: 'walkthrough', sizeBytes: 1840, updatedAt: isoMinsAgo(3) },
      { name: 'task_checklist.md', kind: 'task', sizeBytes: 960, updatedAt: isoMinsAgo(2) },
    ],
    docs: {
      'implementation_plan.md': {
        ok: true, name: 'implementation_plan.md', kind: 'plan', sizeBytes: 2480, updatedAt: isoMinsAgo(6), truncated: false,
        content: '# Remote PWA Responsive & Contrast Polish Plan\n\n1. Fix `.rc-attach-popover` stacking and `Escape` close.\n2. Clamp `.rc-model-popover` inside `--rc-app-h`.\n3. Allow `.rc-viewer-meta-row .rc-dock-group` to wrap cleanly on 360px viewports.\n',
      },
      'walkthrough.md': {
        ok: true, name: 'walkthrough.md', kind: 'walkthrough', sizeBytes: 1840, updatedAt: isoMinsAgo(3), truncated: false,
        content: `# Verification Walkthrough (${cid.slice(0, 8)})\n\nAll targeted unit suites and Chrome visual audits completed.`,
      },
      'task_checklist.md': {
        ok: true, name: 'task_checklist.md', kind: 'task', sizeBytes: 960, updatedAt: isoMinsAgo(2), truncated: false,
        content: '- [x] Pair via real WebCrypto ECDSA P-256\n- [x] Verify WS welcome & snapshot sync\n- [ ] Review contrast findings',
      },
    },
  };
}

function buildGitFixtures(projectId = 'proj-agy-studio', branch = 'feat/remote-polish') {
  const isVlm = projectId === 'proj-vlm-eval';
  return {
    status: {
      ok: true, projectId,
      repoName: isVlm ? 'VLM Benchmark' : 'AGY Studio',
      shortPath: isVlm ? '~/Research/vlm-benchmark' : '~/Developer/agy-studio',
      branch, dirtyCount: 3, added: 84, deleted: 19, ahead: 2, behind: 0,
      dirtyFiles: [
        { path: 'remote/pwa/src/styles/mobile-polish.css', status: 'M', added: 42, deleted: 9, sensitive: false },
        { path: 'remote/pwa/src/composer-bar.mjs', status: 'M', added: 31, deleted: 10, sensitive: false },
        { path: 'remote/pwa/src/styles/inbox-view.css', status: 'M', added: 11, deleted: 0, sensitive: false },
      ],
      commits: [
        { hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', shortHash: 'a1b2c3d', subject: 'feat(remote): harden composer popover bounds and viewer wrapping', author: 'AGY Dev', date: isoMinsAgo(25) },
        { hash: '9f8e7d6c5b4a392817263544536271809abcdef0', shortHash: '9f8e7d6', subject: 'fix(remote): improve dark mode contrast for inbox review pills', author: 'AGY Dev', date: isoMinsAgo(95) },
      ],
    },
    diff: {
      ok: true, truncated: false,
      diff: [
        'diff --git a/remote/pwa/src/styles/mobile-polish.css b/remote/pwa/src/styles/mobile-polish.css',
        '--- a/remote/pwa/src/styles/mobile-polish.css',
        '+++ b/remote/pwa/src/styles/mobile-polish.css',
        '@@ -122,4 +122,7 @@',
        ' .rc-composer-footer {',
        '-  max-height: 55dvh;',
        '+  max-height: min(55dvh, calc(var(--rc-app-h, 100dvh) - 140px)); /* Prevent top-edge overflow when soft keyboard shrinks visualViewport height significantly */',
        ' }',
        '+.rc-viewer-meta-row .rc-dock-group { flex-wrap: wrap; }',
      ].join('\n'),
    },
    commitFiles: {
      ok: true,
      files: [
        { path: 'remote/pwa/src/styles/mobile-polish.css', status: 'M', added: 42, deleted: 9, sensitive: false },
        { path: 'remote/pwa/src/composer-bar.mjs', status: 'M', added: 31, deleted: 10, sensitive: false },
      ],
    },
  };
}

function buildReceiptFixture(cid, branch = 'feat/remote-polish') {
  return {
    ok: true, cascadeId: cid, repoName: 'AGY Studio', worktreePath: '~/Developer/MAGA-wt/remote-polish',
    branch, baseBranch: 'main', headShortSha: 'a1b2c3d', ahead: 2, behind: 0, dirtyCount: 0, compactionGen: 1,
    verificationState: 'passed', reviewVerdict: { status: 'approved' }, warnings: [],
    diffStat: {
      added: 84, deleted: 19, filesChanged: 3,
      files: [
        { path: 'remote/pwa/src/styles/mobile-polish.css', added: 42, deleted: 9 },
        { path: 'remote/pwa/src/composer-bar.mjs', added: 31, deleted: 10 },
        { path: 'remote/pwa/src/styles/inbox-view.css', added: 11, deleted: 0 },
      ],
    },
    cost: { available: true, self: { totalTokens: 184_200, sessionCacheRate: 82 } },
    commandStats: { total: 4, testRuns: 2, lastTestCommand: 'node --test test/remote-pwa.test.mjs' },
    commands: [
      { command: 'npm run build:remote', exitCode: 0, status: 'passed', isTestCommand: false },
      { command: 'node --test test/remote-pwa.test.mjs', exitCode: 0, status: 'passed', isTestCommand: true },
    ],
    markdown: `## Evidence Receipt\n\n- **Verification**: \`passed\`\n- **Branch**: \`${branch}\` -> \`main\` @ \`a1b2c3d\`\n`,
  };
}

function buildNormalProfile(usageDays, todayUsage, models, quota) {
  const projects = [
    { id: 'proj-agy-studio', name: 'AGY Studio', shortPath: '~/Developer/agy-studio', isGitRepo: true, worktrees: [{ name: 'main', branch: 'main', isMain: true }, { name: 'remote-polish', branch: 'feat/remote-polish', isMain: false }, { name: 'timeline-wrap', branch: 'fix/timeline-wrap', isMain: false }] },
    { id: 'proj-vlm-eval', name: 'VLM Benchmark', shortPath: '~/Research/vlm-benchmark', isGitRepo: true, worktrees: [{ name: 'main', branch: 'main', isMain: true }, { name: 'flash-attn-v3', branch: 'exp/flash-attn-v3', isMain: false }] },
    { id: 'proj-docs-site', name: 'Docs Site', shortPath: '~/Developer/agy-docs', isGitRepo: false, worktrees: [] },
  ];
  const { normalActive: c1, normalWaiting: c2, normalPinned: c3, normalDone: c4 } = PWA_FIXTURE_IDS;
  const askWaiting = [{
    stepIndex: 5, waitingStepHash: 'hash-ask-normal-01', interactionCase: 'askQuestion',
    questions: [
      { question: '选择移动端输入框弹窗的最大高度策略？', isMultiSelect: false, options: [{ id: 'opt-1', text: '(Recommended) 基于 --rc-app-h 动态计算安全高度' }, { id: 'opt-2', text: '保持固定 55dvh 高度' }] },
      { question: '需要同步开启哪些辅助校验项？', isMultiSelect: true, options: [{ id: 'opt-a', text: 'WCAG AA 文字对比度检查' }, { id: 'opt-b', text: '44px 移动端触控热区校验' }] },
    ],
  }];
  const conversations = [
    { id: c1, title: '重构 Remote PWA 移动端弹出层与对比度适配', summary: '重构 Remote PWA 移动端弹出层与对比度适配', status: 'IDLE', stepCount: 6, projectId: 'proj-agy-studio', projectName: 'AGY Studio', lastModifiedTime: isoMinsAgo(2), pinned: false, waitingSteps: [] },
    { id: c2, title: '等待确认：交互方案与键盘弹起适配策略', summary: '等待确认：交互方案与键盘弹起适配策略', status: 'WAITING', stepCount: 6, projectId: 'proj-agy-studio', projectName: 'AGY Studio', lastModifiedTime: isoMinsAgo(5), pinned: false, waitingSteps: askWaiting },
    { id: c3, title: 'FlashAttention-3 长上下文吞吐回归实验', summary: 'FlashAttention-3 长上下文吞吐回归实验', status: 'IDLE', stepCount: 7, projectId: 'proj-vlm-eval', projectName: 'VLM Benchmark', lastModifiedTime: isoMinsAgo(18), pinned: true, waitingSteps: [] },
    { id: c4, title: '更新中文与英文快速上手文档站点', summary: '更新中文与英文快速上手文档站点', status: 'DONE', stepCount: 4, projectId: 'proj-docs-site', projectName: 'Docs Site', lastModifiedTime: isoMinsAgo(64), pinned: false, waitingSteps: [] },
  ];
  const snapshots = new Map([
    [c1, {
      cascadeId: c1, status: 'IDLE', source: 'cdp', totalSteps: 6, lastStepIdx: 5, hasMore: true, nextBeforeIdx: 2, waitingSteps: [],
      steps: [
        { idx: 0, type: 'USER_INPUT', status: 'DONE', createdAt: isoMinsAgo(12), text: '请排查 Remote PWA 移动端弹出层定位与深色模式对比度问题。' },
        { idx: 1, type: 'TOOL_CALL', status: 'DONE', createdAt: isoMinsAgo(11), toolCalls: [
          { id: 'tc-norm-1', name: 'read_file', args: JSON.stringify({ Path: '/workspace/remote/pwa/src/styles/mobile-polish.css' }), output: 'Read 142 lines.' },
          { id: 'tc-norm-2', name: 'update_steps', args: JSON.stringify({ steps: [{ title: '扫描移动端弹出层堆叠上下文', status: 'done' }, { title: '核验 WCAG AA 对比度与触控目标尺寸', status: 'in_progress' }, { title: '运行真实 Chrome 并行 UI 回归', status: 'pending' }] }) },
        ] },
        { idx: 2, type: 'PLANNER_RESPONSE', status: 'DONE', createdAt: isoMinsAgo(9), text: buildNormalMarkdownBody() },
      ],
    }],
    [c2, {
      cascadeId: c2, status: 'WAITING', source: 'cdp', totalSteps: 6, lastStepIdx: 5, hasMore: false, waitingSteps: askWaiting,
      steps: [
        { idx: 0, type: 'USER_INPUT', status: 'DONE', createdAt: isoMinsAgo(25), text: '帮我评估移动端软键盘弹出后的弹窗裁切方案。' },
        { idx: 1, type: 'TOOL_CALL', status: 'DONE', createdAt: isoMinsAgo(24), toolCalls: [
          { id: 'tc-wait-1', name: 'grep_search', args: JSON.stringify({ Query: 'rc-model-popover', Path: 'remote/pwa/src/styles' }), output: 'mobile-polish.css:127: max-height:55dvh' },
          { id: 'tc-wait-2', name: 'run_command', args: JSON.stringify({ CommandLine: 'node --test test/remote-pwa.test.mjs', toolSummary: 'Run PWA unit checks' }), output: 'pass 48, fail 0' },
        ] },
        { idx: 2, type: 'PLANNER_RESPONSE', status: 'DONE', createdAt: isoMinsAgo(20), text: '已完成第一轮静态扫描与视口高度采样：\n\n- `visualViewport.height` 会同步更新 `--rc-app-h`，但弹出层当前仍使用 `55dvh`。\n- 在 375×420 软键盘高度下，`55dvh` 容易导致弹窗顶部越界。\n- 请确认下方的目标策略后继续实施。' },
        { idx: 3, type: 'USER_INPUT', status: 'DONE', createdAt: isoMinsAgo(15), text: '同时列一下需要一起验证的对比度与无障碍检查项，给出推荐选项。' },
        { idx: 4, type: 'PLANNER_RESPONSE', status: 'DONE', createdAt: isoMinsAgo(10), text: '已汇总两道决策题（含推荐方案），同时补充多轮内容以便测试时间线滚动和「回到底部」悬浮按钮。\n\n```css\n:is(.rc-model-popover, .rc-ctx-popover) {\n  max-height: min(55dvh, calc(var(--rc-app-h, 100dvh) - 128px));\n}\n```' },
      ],
    }],
    [c3, {
      cascadeId: c3, status: 'IDLE', source: 'cdp', totalSteps: 7, lastStepIdx: 6, hasMore: false, waitingSteps: [],
      resumeState: { cascadeId: c3, interrupted: true, active: false, lastIdx: 6, reason: 'mid_tool' },
      steps: [
        { idx: 0, type: 'USER_INPUT', status: 'DONE', createdAt: isoMinsAgo(30), text: '运行 128k 序列长度 FlashAttention-3 对比评测。' },
        { idx: 1, type: 'TOOL_CALL', status: 'DONE', createdAt: isoMinsAgo(22), toolCalls: [{ id: 'tc-pin-plan', name: 'update_steps', args: JSON.stringify({ steps: [{ title: '加载基线检查点', status: 'done' }, { title: '采集 128k 吞吐数据', status: 'done' }] }) }] },
        { idx: 2, type: 'PLANNER_RESPONSE', status: 'DONE', createdAt: isoMinsAgo(19), text: '基线吞吐提升 **+34.2%**，峰值显存下降 19%。' },
      ],
    }],
    [c4, {
      cascadeId: c4, status: 'DONE', source: 'cdp', totalSteps: 2, lastStepIdx: 1, hasMore: false, waitingSteps: [],
      steps: [
        { idx: 0, type: 'USER_INPUT', status: 'DONE', createdAt: isoMinsAgo(70), text: '同步最新文档站点部署指南。' },
        { idx: 1, type: 'PLANNER_RESPONSE', status: 'DONE', createdAt: isoMinsAgo(64), text: '已完成中英文快速上手文档同步。' },
      ],
    }],
  ]);
  const worktreeByCid = {
    [c1]: { projectId: 'proj-agy-studio', repoName: 'AGY Studio', branch: 'feat/remote-polish' },
    [c2]: { projectId: 'proj-agy-studio', repoName: 'AGY Studio', branch: 'fix/timeline-wrap' },
    [c3]: { projectId: 'proj-vlm-eval', repoName: 'VLM Benchmark', branch: 'exp/flash-attn-v3' },
  };
  const opusByCid = { [c1]: { proposal: { id: 'opus-norm-1', kind: 'risk', reason: 'Pre-merge high-risk changes (remote/pwa/src/composer-bar.mjs)', ts: Date.now() - 120_000 } } };
  const metricsByCid = {
    [c1]: { ctxLimit: 200_000, ctxPct: 64, ctxRatioStr: '128k / 200k', lastCacheRate: 88.4, sessionCacheRate: 81.2, displayTps: 52, ttft: 0.9, useStream: true, turns: 4, calls: 9 },
    [c2]: { ctxLimit: 200_000, ctxPct: 48, ctxRatioStr: '96k / 200k', lastCacheRate: 84.0, sessionCacheRate: 79.5, displayTps: 46, ttft: 1.1, useStream: true, turns: 3, calls: 6 },
    [c3]: { ctxLimit: 200_000, ctxPct: 79, ctxRatioStr: '158k / 200k', lastCacheRate: 91.0, sessionCacheRate: 86.3, displayTps: 61, ttft: 0.8, useStream: true, turns: 6, calls: 14 },
  };
  const inboxItems = [
    { schema: 1, id: `question:${c2}:hash-ask-normal-01`, kind: 'question', priority: 95, cid: c2, title: '等待确认：交互方案与键盘弹起适配策略', project: 'AGY Studio', branch: 'fix/timeline-wrap', summary: '请选择移动端输入框弹窗的最大高度策略', updatedAt: Date.now() - 300_000, meta: { projectId: 'proj-agy-studio' } },
    { schema: 1, id: 'review:normal-1', kind: 'review', priority: 75, cid: c1, title: 'Opus Gate 待审查：Remote PWA 弹出层重构', project: 'AGY Studio', branch: 'feat/remote-polish', summary: '涉及 3 个关键前端样式与控制器文件，建议合入前审查。', updatedAt: Date.now() - 600_000, meta: { projectId: 'proj-agy-studio' } },
    { schema: 1, id: 'landable:normal-1', kind: 'landable', priority: 65, cid: c3, title: '可合入回执：exp/flash-attn-v3', project: 'VLM Benchmark', branch: 'exp/flash-attn-v3', summary: '全部单测与基准回归通过，工作区干净，可回桌面端合入。', updatedAt: Date.now() - 900_000, receiptSummary: { verificationState: 'passed', headShortSha: 'a1b2c3d', ahead: 2, dirtyCount: 0, added: 84, deleted: 19 }, meta: { projectId: 'proj-vlm-eval' } },
  ];
  return { profile: 'normal', projects, conversations, snapshots, worktreeByCid, opusByCid, metricsByCid, inboxItems, quota, todayUsage, usageDays, models };
}

function buildStressProfile(usageDays, todayUsage, models, quota) {
  const projects = [
    { id: 'proj-agy-studio', name: 'AGY Studio 核心工程', shortPath: '~/Developer/agy-studio', isGitRepo: true, worktrees: [{ name: 'main', branch: 'main', isMain: true }, { name: 'overflow', branch: LONG_BRANCH, isMain: false }, { name: 'ui-audit', branch: 'feat/parallel-chrome-ui-e2e', isMain: false }, { name: 'perf', branch: 'perf/timeline-incremental', isMain: false }, { name: 'extra', branch: 'chore/deps-cleanup', isMain: false }] },
    { id: 'proj-vlm-eval', name: 'Multimodal-LLM-LongContext-Research', shortPath: '~/Research/mllm-long-context', isGitRepo: true, worktrees: [{ name: 'main', branch: 'main', isMain: true }, { name: 'exp-1', branch: 'exp/rope-scaling-512k', isMain: false }] },
    { id: 'proj-mobile-app', name: 'Android Companion APK', shortPath: '~/Developer/agy-android', isGitRepo: true, worktrees: [{ name: 'main', branch: 'main', isMain: true }] },
    { id: 'proj-docs-site', name: 'Docs & Playground', shortPath: '~/Developer/agy-docs', isGitRepo: false, worktrees: [] },
  ];
  const stressWaiting = [
    { stepIndex: 4, waitingStepHash: 'hash-stress-ask-01', interactionCase: 'askQuestion', questions: [{ question: 'Stress 回归发现超长公式与表格溢出，优先修复哪一项？', isMultiSelect: false, options: [{ id: 's-opt-1', text: '(Recommended) 为 .rc-md-math-inline 与表格启用独立横向滚动' }, { id: 's-opt-2', text: '仅缩小移动端全局字体尺寸' }] }] },
    { stepIndex: 5, waitingStepHash: 'hash-stress-perm-02', interactionCase: 'permission', toolName: 'run_command', commandLine: 'npm run test:ui:chrome -- --surface pwa --workers 4', action: 'Execute parallel Chrome visual audit suite' },
  ];
  const { stressPrimary: c1, stressResume: c2, stressPinnedUnread: c3 } = PWA_FIXTURE_IDS;
  const conversations = [
    { id: c1, title: '超长混合标题 Stress Audit: 移动端 Markdown 表格 + MathML Core + 弹出层堆叠与暗黑对比度压测', summary: '超长混合标题 Stress Audit', status: 'WAITING', stepCount: 12, projectId: 'proj-agy-studio', projectName: 'AGY Studio 核心工程', lastModifiedTime: isoMinsAgo(1), pinned: true, waitingSteps: stressWaiting },
    { id: c2, title: '中断续跑与 Opus Gate 双横幅压测 · VeryLongUnbrokenIdentifierForOverflowVerification2026', summary: '中断续跑与 Opus Gate 双横幅压测', status: 'IDLE', stepCount: 10, projectId: 'proj-vlm-eval', projectName: 'Multimodal-LLM-LongContext-Research', lastModifiedTime: isoMinsAgo(3), pinned: true, waitingSteps: [] },
    { id: c3, title: '置顶未读测试：超长分支名与徽标挤压检测（360px Android Narrow Viewport）', summary: '置顶未读测试', status: 'IDLE', stepCount: 8, projectId: 'proj-agy-studio', projectName: 'AGY Studio 核心工程', lastModifiedTime: isoMinsAgo(4), pinned: true, waitingSteps: [] },
  ];
  const extras = [
    ['正在运行：并行编译 8 个远程前端包与 CSS 对比度检查', 'RUNNING', 'proj-agy-studio'],
    ['后台任务监控：长序列 FlashAttention 评测作业 #42', 'IDLE', 'proj-vlm-eval'],
    ['待审批：执行数据库迁移与本地 SQLite WAL 快照验证', 'WAITING', 'proj-agy-studio'],
    ['Android 原生保活服务与 WebView 暗黑主题同步', 'RUNNING', 'proj-mobile-app'],
    ['修复 Viewer Drawer 顶部动作组在 360px 下不换行溢出', 'IDLE', 'proj-agy-studio'],
    ['评估 Liquid Glass 低/中/高档位在浅色壁纸上的文字可读性', 'DONE', 'proj-agy-studio'],
    ['排查 960px 桌面三栏宽度分配导致的中间栏挤压问题', 'IDLE', 'proj-agy-studio'],
    ['Multi-GPU Distributed Gradient Checkpointing Ablation Run #17', 'RUNNING', 'proj-vlm-eval'],
    ['LaTeX Array Column Alignment & Hline MathML Rendering Audit', 'IDLE', 'proj-vlm-eval'],
    ['验证 Esc 关闭模态框后移动端 history.state 栈一致性', 'IDLE', 'proj-mobile-app'],
    ['文档站点搜索索引与双语切换无障碍键盘焦点测试', 'DONE', 'proj-docs-site'],
    ['压缩历史对话上下文并生成可合入交付回执 (Receipt)', 'DONE', 'proj-agy-studio'],
    ['修复嵌套 role="button" 与未绑定键盘激活的柱状图节点', 'IDLE', 'proj-agy-studio'],
    ['WebSocket 断线重连 seq 增量回放与环形缓冲区溢出恢复', 'DONE', 'proj-mobile-app'],
    ['端到端压测：18 会话并发列表分组与筛选性能基准', 'DONE', 'proj-docs-site'],
  ];
  for (let i = 0; i < extras.length; i += 1) {
    const idxNum = String(i + 4).padStart(2, '0');
    const [title, status, projectId] = extras[i];
    const proj = projects.find((p) => p.id === projectId);
    conversations.push({
      id: `22222222-2222-4222-8222-2222222222${idxNum}`, title, summary: title, status, stepCount: 5 + (i % 14),
      projectId, projectName: proj?.name || '', lastModifiedTime: isoMinsAgo(6 + i * 7), pinned: false, backgroundRunning: i === 1,
      waitingSteps: status === 'WAITING' ? [{ stepIndex: 3, waitingStepHash: `hash-wait-extra-${idxNum}`, interactionCase: 'permission', toolName: 'run_command', commandLine: 'sqlite3 state.vscdb "PRAGMA integrity_check;"' }] : [],
    });
  }
  const worktreeByCid = {
    [c1]: { projectId: 'proj-agy-studio', repoName: 'AGY Studio 核心工程', branch: LONG_BRANCH },
    [c2]: { projectId: 'proj-vlm-eval', repoName: 'Multimodal-LLM-LongContext-Research', branch: 'exp/rope-scaling-512k' },
    [c3]: { projectId: 'proj-agy-studio', repoName: 'AGY Studio 核心工程', branch: LONG_BRANCH },
  };
  const snapshots = new Map([
    [c1, {
      cascadeId: c1, status: 'WAITING', source: 'cdp', totalSteps: 12, lastStepIdx: 11, hasMore: true, nextBeforeIdx: 4, waitingSteps: stressWaiting,
      steps: [
        { idx: 4, type: 'USER_INPUT', status: 'DONE', createdAt: isoMinsAgo(15), text: '请输出覆盖宽表格、嵌套强调、括号链接、双围栏代码块与复杂 LaTeX 公式的压力测试回复。' },
        { idx: 5, type: 'TOOL_CALL', status: 'DONE', createdAt: isoMinsAgo(14), toolCalls: [
          { id: 'tc-stress-1', name: 'read_file', args: JSON.stringify({ Path: '/workspace/remote/pwa/src/timeline-markdown.mjs' }), output: 'Loaded timeline-markdown.mjs (540 lines)' },
          { id: 'tc-stress-plan', name: 'update_steps', args: JSON.stringify({ steps: [{ title: '构造 5 列宽 Markdown 表格与长表头', status: 'done' }, { title: '注入宽行内公式与 array \\hline 块级公式', status: 'done' }, { title: '挂载 AskQuestion 与工具审批等待卡片', status: 'done' }] }) },
        ] },
        { idx: 6, type: 'PLANNER_RESPONSE', status: 'DONE', createdAt: isoMinsAgo(10), text: buildStressMarkdownBody() },
        { idx: 7, type: 'ERROR_MESSAGE', status: 'ERROR', createdAt: isoMinsAgo(8), text: 'API error (attempt 1): Post "https://api.example.invalid/v1/stream": request failed: context deadline exceeded' },
      ],
    }],
    [c2, {
      cascadeId: c2, status: 'IDLE', source: 'cdp', totalSteps: 10, lastStepIdx: 9, hasMore: false, waitingSteps: [],
      resumeState: { cascadeId: c2, interrupted: true, active: false, lastIdx: 9, reason: 'aborted' },
      steps: [
        { idx: 0, type: 'USER_INPUT', status: 'DONE', createdAt: isoMinsAgo(18), text: '继续执行 512k RoPE scaling 长上下文验证。' },
        { idx: 1, type: 'TOOL_CALL', status: 'DONE', createdAt: isoMinsAgo(14), toolCalls: [{ id: 'tc-s2-plan', name: 'update_steps', args: JSON.stringify({ steps: [{ title: '核验 RoPE base=10M 梯度稳定性', status: 'done' }, { title: '输出显存与吞吐汇总表', status: 'done' }] }) }] },
        { idx: 2, type: 'PLANNER_RESPONSE', status: 'DONE', createdAt: isoMinsAgo(12), text: buildStressMarkdownBody() },
      ],
    }],
  ]);
  const opusByCid = {
    [c1]: { proposal: { id: 'opus-stress-1', kind: 'risk', reason: 'Pre-merge high-risk changes (remote/pwa/src/timeline-markdown.mjs, math-render.mjs)', ts: Date.now() - 60_000 } },
    [c2]: { proposal: { id: 'opus-stress-2', kind: 'stop', reason: 'Substantial workspace diff (14 files, 680 lines)', ts: Date.now() - 90_000 } },
  };
  const metricsByCid = {
    [c1]: { ctxLimit: 200_000, ctxPct: 86, ctxRatioStr: '172k / 200k', lastCacheRate: 92.3, sessionCacheRate: 87.6, displayTps: 64, ttft: 0.7, useStream: true, turns: 8, calls: 19 },
    [c2]: { ctxLimit: 200_000, ctxPct: 92, ctxRatioStr: '184k / 200k', lastCacheRate: 85.1, sessionCacheRate: 80.4, displayTps: 38, ttft: 1.4, useStream: true, turns: 7, calls: 15 },
  };
  const inboxItems = [
    { schema: 1, id: `lock:${c1}:lock-1`, kind: 'lock', priority: 100, cid: c1, title: '锁冲突确认：主分支保护策略', project: 'AGY Studio 核心工程', branch: LONG_BRANCH, summary: '检测到写操作触达受保护配置，需人工确认后继续。', updatedAt: Date.now() - 120_000, meta: { projectId: 'proj-agy-studio' } },
    { schema: 1, id: `question:${c1}:hash-stress-ask-01`, kind: 'question', priority: 92, cid: c1, title: '待回复：超长公式与表格溢出修复优先级', project: 'AGY Studio 核心工程', branch: LONG_BRANCH, summary: '请确认移动端 MathML 行内公式与表格滚动策略。', updatedAt: Date.now() - 240_000, meta: { projectId: 'proj-agy-studio' } },
    { schema: 1, id: 'review:stress-1', kind: 'review', priority: 82, cid: c1, title: '待审查：暗黑模式紫色审查徽标对比度核验', project: 'AGY Studio 核心工程', branch: LONG_BRANCH, summary: '检验 .rc-inbox-kind-pill[data-tone="review"] 在深色背景下的 WCAG AA 对比度与移除/恢复流程。', updatedAt: Date.now() - 420_000, meta: { projectId: 'proj-agy-studio', isSubagent: true, parentTitle: '主协调会话' } },
    { schema: 1, id: 'swarm:stress-collision-1', kind: 'swarm_alert', priority: 80, cid: c2, title: '并发编辑告警：多工作树修改同一样式文件', project: 'AGY Studio 核心工程', branch: 'feat/parallel-chrome-ui-e2e', summary: '两个并行子代理同时触及 mobile-polish.css，建议复核。', updatedAt: Date.now() - 560_000, meta: { projectId: 'proj-agy-studio', alertType: 'collision', collisionMode: 'mixed', collisionFiles: ['remote/pwa/src/styles/mobile-polish.css', 'remote/pwa/src/composer-bar.mjs'] } },
    { schema: 1, id: 'landable:stress-1', kind: 'landable', priority: 68, cid: c2, title: '可合入回执：exp/rope-scaling-512k', project: 'Multimodal-LLM-LongContext-Research', branch: 'exp/rope-scaling-512k', summary: '全部单元测试通过，支持直接查看交付回执。', updatedAt: Date.now() - 780_000, receiptSummary: { verificationState: 'passed', headShortSha: 'a1b2c3d', ahead: 3, dirtyCount: 0, added: 128, deleted: 24 }, meta: { projectId: 'proj-vlm-eval' } },
  ];
  return { profile: 'stress', projects, conversations, snapshots, worktreeByCid, opusByCid, metricsByCid, inboxItems, quota, todayUsage, usageDays, models };
}

function buildProfileData(profileName) {
  const usageDays = makeUsageDays(14);
  const todayUsage = usageDays[usageDays.length - 1];
  const models = buildModelCatalog();
  const quota = buildDefaultQuota();
  if (profileName === 'empty') {
    return { profile: 'empty', projects: [], conversations: [], snapshots: new Map(), worktreeByCid: {}, opusByCid: {}, metricsByCid: {}, inboxItems: [], quota: null, todayUsage: { date: todayUsage.date, totalTokens: 0, requests: 0, uncached: 0, cacheRead: 0, output: 0 }, usageDays: [], models };
  }
  return profileName === 'stress'
    ? buildStressProfile(usageDays, todayUsage, models, quota)
    : buildNormalProfile(usageDays, todayUsage, models, quota);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k) out[k] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

const extractProfileFromName = (name, fb = 'normal') => {
  const m = /\[(empty|normal|stress)\]/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : fb === 'empty' || fb === 'stress' ? fb : 'normal';
};

const extractProfileFromDeviceId = (deviceId, fb = 'normal') => {
  const m = /^e2e-(empty|normal|stress)-/i.exec(String(deviceId || ''));
  return m ? m[1].toLowerCase() : fb === 'empty' || fb === 'stress' ? fb : 'normal';
};

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (c) => {
      bytes += c.length;
      if (bytes > 512 * 1024) return reject(new Error('payload_too_large'));
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  applySecurityHeaders(res);
  res.setHeader('Content-Security-Policy', STRICT_CSP);
  const body = JSON.stringify(data);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(body, 'utf8'));
  res.end(body);
}

function createSessionRpcHandler(profileName, turboActive) {
  const data = buildProfileData(profileName);
  const globalPreset = turboActive ? 3 : 1;

  function getOrBuildSnapshot(cid) {
    if (data.snapshots.has(cid)) return data.snapshots.get(cid);
    const convo = data.conversations.find((c) => c.id === cid);
    const snap = {
      cascadeId: cid, status: convo?.status || 'IDLE', source: 'cdp', totalSteps: 2, lastStepIdx: 1, hasMore: false,
      waitingSteps: Array.isArray(convo?.waitingSteps) ? convo.waitingSteps : [],
      steps: [
        { idx: 0, type: 'USER_INPUT', status: 'DONE', createdAt: isoMinsAgo(12), text: convo?.title || '开始会话' },
        { idx: 1, type: 'PLANNER_RESPONSE', status: 'DONE', createdAt: isoMinsAgo(10), text: buildNormalMarkdownBody() },
      ],
    };
    data.snapshots.set(cid, snap);
    return snap;
  }

  const getHealth = () => ({
    ok: true, protocol: 'maga-remote/1', transport: 'loopback', gatewayFingerprint: GATEWAY_FINGERPRINT,
    hostAttached: true, turboActive: Boolean(turboActive), globalPreset,
    capabilities: { compact: true }, slashCommands: data.models.slashCommands,
  });

  function handleRpc(method, params = {}) {
    const cid = String(params?.cascadeId || '').trim();
    switch (method) {
      case 'convo.list':
        return { ok: true, source: 'cdp', globalPreset, conversations: data.conversations, projects: data.projects, projectSortMode: 'fixed' };
      case 'convo.snapshot': {
        const snap = getOrBuildSnapshot(cid || data.conversations[0]?.id || PWA_FIXTURE_IDS.normalActive);
        if (Number.isInteger(params?.beforeIdx) && params.beforeIdx > 0) {
          return { ...snap, hasMore: false, nextBeforeIdx: null, steps: [{ idx: 0, type: 'USER_INPUT', status: 'DONE', createdAt: isoMinsAgo(40), text: '早期历史消息。' }, { idx: 1, type: 'PLANNER_RESPONSE', status: 'DONE', createdAt: isoMinsAgo(38), text: '已加载历史上下文快照。' }] };
        }
        return snap;
      }
      case 'convo.watch':
        return { ok: true, cascadeId: cid, watched: Boolean(params?.watch !== false) };
      case 'convo.send': {
        const snap = getOrBuildSnapshot(cid);
        const nextIdx = (snap.lastStepIdx ?? snap.steps.length - 1) + 1;
        snap.steps.push({ idx: nextIdx, type: 'USER_INPUT', status: 'DONE', createdAt: new Date().toISOString(), text: String(params?.text || '') });
        snap.lastStepIdx = nextIdx;
        snap.totalSteps = nextIdx + 1;
        return { ok: true, accepted: true, cascadeId: cid };
      }
      case 'convo.approve': {
        const snap = getOrBuildSnapshot(cid);
        const hash = String(params?.waitingStepHash || '');
        snap.waitingSteps = (snap.waitingSteps || []).filter((w) => !hash || w.waitingStepHash !== hash);
        const convo = data.conversations.find((c) => c.id === cid);
        if (convo) {
          convo.waitingSteps = snap.waitingSteps;
          if (convo.waitingSteps.length === 0) convo.status = 'IDLE';
        }
        return { ok: true, cascadeId: cid, decision: params?.decision || 'allow_once' };
      }
      case 'convo.cancel':
        return { ok: true, cascadeId: cid, canceled: true };
      case 'convo.resumeState': {
        const snap = getOrBuildSnapshot(cid);
        return { ok: true, ...(snap.resumeState || { cascadeId: cid, interrupted: false, active: false, lastIdx: -1 }) };
      }
      case 'convo.resume': {
        const snap = getOrBuildSnapshot(cid);
        snap.resumeState = { cascadeId: cid, interrupted: false, active: false, lastIdx: snap.lastStepIdx ?? 0 };
        return { ok: true, cascadeId: cid, resumed: true };
      }
      case 'convo.compact':
        return { ok: true, cascadeId: cid, compacted: true };
      case 'convo.create': {
        const newId = crypto.randomUUID();
        const title = String(params?.text || '新会话').slice(0, 60);
        const proj = data.projects.find((p) => p.id === params?.projectId);
        data.conversations.unshift({ id: newId, title, summary: title, status: 'IDLE', stepCount: 1, projectId: proj?.id || '', projectName: proj?.name || '', lastModifiedTime: new Date().toISOString(), pinned: false, waitingSteps: [] });
        return { ok: true, cascadeId: newId };
      }
      case 'convo.annotate': {
        const convo = data.conversations.find((c) => c.id === cid);
        if (convo && params?.patch && typeof params.patch === 'object') {
          if (typeof params.patch.pinned === 'boolean') convo.pinned = params.patch.pinned;
          if (typeof params.patch.title === 'string' && params.patch.title.trim()) {
            convo.title = params.patch.title.trim();
            convo.summary = convo.title;
          }
          if (params.patch.archived === true) {
            const idx = data.conversations.indexOf(convo);
            if (idx >= 0) data.conversations.splice(idx, 1);
          }
        }
        return { ok: true, cascadeId: cid };
      }
      case 'models.list':
        return data.models;
      case 'models.select': {
        const target = String(params?.model || '');
        for (const fam of data.models.families) {
          const v = fam.variants.find((item) => item.value === target);
          if (v) {
            data.models.selected = { value: v.value, baseName: fam.baseName, effort: v.effort, displayEffort: v.displayEffort, isOrchestrator: Boolean(fam.isOrchestrator), ...(v.plannerValue ? { plannerValue: v.plannerValue } : {}) };
            break;
          }
        }
        return { ok: true, selected: data.models.selected };
      }
      case 'studio.overview': {
        const activeCid = cid || data.conversations[0]?.id || '';
        const activeMetrics = (activeCid && data.metricsByCid[activeCid]) || Object.values(data.metricsByCid)[0] || null;
        const activeOpus = (activeCid && data.opusByCid[activeCid]) || null;
        return {
          ok: true, quota: data.quota, todayUsage: data.todayUsage, usageDays: data.usageDays, projects: data.projects, worktreeByCid: data.worktreeByCid,
          activeCascade: activeCid ? { cascadeId: activeCid, metrics: activeMetrics, opusGate: activeOpus, autoCompact: { pending: activeCid === PWA_FIXTURE_IDS.stressResume } } : null,
          studioPrefs: { ...data.models.studioPrefs, opusGateMode: 'semi', opusGateModel: 'opus', desktopSidebarListStyle: 'project', sidebarProjectSortMode: 'fixed' },
        };
      }
      case 'studio.inbox':
      case 'inbox.list': {
        const items = params?.projectId ? data.inboxItems.filter((it) => !it.meta?.projectId || it.meta.projectId === params.projectId) : data.inboxItems;
        return { ok: true, items, counts: { total: items.length } };
      }
      case 'convo.artifacts':
      case 'artifacts.list':
        return { ok: true, cascadeId: cid, artifacts: buildArtifactsMap(cid || PWA_FIXTURE_IDS.normalActive).list };
      case 'convo.artifactRead':
      case 'artifacts.read': {
        const art = buildArtifactsMap(cid || PWA_FIXTURE_IDS.normalActive);
        return art.docs[String(params?.fileName || params?.name || 'implementation_plan.md')] || art.docs['implementation_plan.md'];
      }
      case 'project.gitStatus':
      case 'git.status': {
        const wt = cid ? data.worktreeByCid[cid] : null;
        const pid = String(params?.projectId || wt?.projectId || data.projects[0]?.id || 'proj-agy-studio');
        return buildGitFixtures(pid, wt?.branch || (data.profile === 'stress' ? LONG_BRANCH : 'feat/remote-polish')).status;
      }
      case 'project.gitDiff':
      case 'git.diff': {
        const wt = cid ? data.worktreeByCid[cid] : null;
        const gitFix = buildGitFixtures(String(params?.projectId || wt?.projectId || 'proj-agy-studio'), wt?.branch || 'feat/remote-polish');
        return params?.commitHash && !params?.filePath ? gitFix.commitFiles : gitFix.diff;
      }
      case 'convo.receipt':
      case 'receipt.get':
        return buildReceiptFixture(cid || PWA_FIXTURE_IDS.normalActive, (cid && data.worktreeByCid[cid]?.branch) || 'feat/remote-polish');
      case 'fs.listDirs':
      case 'fs.list': {
        const cur = String(params?.dirPath || '/Users/demo/Developer');
        return {
          ok: true, currentPath: cur, parentPath: cur === '/Users/demo' ? '' : '/Users/demo', canCreateHere: true,
          roots: [{ label: 'Developer', path: '/Users/demo/Developer' }, { label: 'Research', path: '/Users/demo/Research' }],
          entries: [
            { name: 'agy-studio', path: `${cur}/agy-studio`, isGitRepo: true },
            { name: 'vlm-benchmark', path: `${cur}/vlm-benchmark`, isGitRepo: true },
            { name: 'scratch-notes', path: `${cur}/scratch-notes`, isGitRepo: false },
          ],
        };
      }
      case 'project.create': {
        const name = String(params?.name || 'New Project').trim();
        const proj = { id: `proj-${Date.now().toString(36)}`, name, shortPath: `~/Developer/${name}`, isGitRepo: false, worktrees: [] };
        data.projects.push(proj);
        return { ok: true, project: proj };
      }
      case 'opus.dismiss':
        if (cid && data.opusByCid[cid]) delete data.opusByCid[cid];
        return { ok: true };
      default:
        return { ok: true };
    }
  }

  return { data, getHealth, handleRpc };
}

function attachMockWsSocket(socket, req, head, { epoch, activeSockets }) {
  const cookies = parseCookies(req.headers.cookie);
  const url = new URL(req.url || '/ws', 'http://127.0.0.1');
  const cookieProfile = url.searchParams.get('profile') || cookies.e2e_profile || 'normal';
  const cookieTurbo = url.searchParams.get('turbo') === '1' || cookies.e2e_turbo === '1';

  activeSockets.add(socket);
  socket.setNoDelay?.(true);
  let rxBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let fragChunks = null;
  let fragBytes = 0;
  let fragCompressed = false;
  let closed = false;
  let session = null;

  const sendJson = (obj) => {
    if (closed || socket.destroyed || !socket.writable) return;
    try { socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'))); } catch {}
  };

  const closeSocket = (code = 1000, reason = '') => {
    if (closed) return;
    closed = true;
    activeSockets.delete(socket);
    if (!socket.destroyed && socket.writable) {
      try { socket.write(encodeWsFrame(0x8, encodeClosePayload(code, reason))); } catch {}
    }
    try { socket.destroy(); } catch {}
  };

  const handleText = (rawText) => {
    let msg;
    try { msg = JSON.parse(rawText); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello') {
      const profile = extractProfileFromDeviceId(msg.deviceId, cookieProfile);
      const isTurbo = cookieTurbo || /-turbo-/i.test(String(msg.deviceId || ''));
      session = createSessionRpcHandler(profile, isTurbo);
      sendJson({
        type: 'welcome', epoch, seq: 1, deviceRole: 'steer', gatewayFingerprint: GATEWAY_FINGERPRINT,
        health: session.getHealth(), conversations: session.data.conversations, projects: session.data.projects, projectSortMode: 'fixed',
      });
      return;
    }
    if (msg.type === 'ping') return sendJson({ type: 'pong', ts: typeof msg.ts === 'number' ? msg.ts : Date.now() });
    if (msg.type === 'pong') return;
    if (msg.type === 'req') {
      if (!session) session = createSessionRpcHandler(cookieProfile, cookieTurbo);
      try {
        sendJson({ type: 'res', reqId: msg.reqId, ok: true, result: session.handleRpc(String(msg.method || ''), msg.params || {}) });
      } catch (err) {
        sendJson({ type: 'res', reqId: msg.reqId, ok: false, error: String(err?.message || 'rpc_error') });
      }
    }
  };

  const consumeFrames = () => {
    while (rxBuf.length >= 2 && !closed) {
      const b0 = rxBuf[0];
      const b1 = rxBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv1 = (b0 & 0x40) !== 0;
      const opcode = b0 & 0x0f;
      if ((b1 & 0x80) === 0) return closeSocket(1002, 'unmasked_frame');
      let offset = 2;
      let payloadLen = b1 & 0x7f;
      if (payloadLen === 126) {
        if (rxBuf.length < offset + 2) return;
        payloadLen = rxBuf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (rxBuf.length < offset + 8) return;
        const big = rxBuf.readBigUInt64BE(offset);
        if (big > BigInt(MAX_WS_FRAME_BYTES)) return closeSocket(1009, 'frame_too_large');
        payloadLen = Number(big);
        offset += 8;
      }
      if (payloadLen > MAX_WS_FRAME_BYTES) return closeSocket(1009, 'frame_too_large');
      const totalLen = offset + 4 + payloadLen;
      if (rxBuf.length < totalLen) return;
      const maskKey = rxBuf.subarray(offset, offset + 4);
      const rawPayload = rxBuf.subarray(offset + 4, totalLen);
      rxBuf = rxBuf.subarray(totalLen);
      const unmasked = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) unmasked[i] = rawPayload[i] ^ maskKey[i & 3];
      if ((opcode & 0x08) !== 0) {
        if (opcode === 0x8) return closeSocket(1000, 'normal_closure');
        if (opcode === 0x9) { try { socket.write(encodeWsFrame(0x0a, unmasked.subarray(0, 125))); } catch {} }
        continue;
      }
      if (opcode === 0x1) {
        if (fin) handleText((rsv1 ? inflateWsPayload(unmasked, MAX_WS_FRAME_BYTES) : unmasked).toString('utf8'));
        else { fragChunks = [unmasked]; fragBytes = unmasked.length; fragCompressed = rsv1; }
      } else if (opcode === 0x0 && fragChunks) {
        fragChunks.push(unmasked);
        fragBytes += unmasked.length;
        if (fin) {
          const combined = Buffer.concat(fragChunks, fragBytes);
          const buf = fragCompressed ? inflateWsPayload(combined, MAX_WS_FRAME_BYTES) : combined;
          fragChunks = null; fragBytes = 0; fragCompressed = false;
          handleText(buf.toString('utf8'));
        }
      }
    }
  };

  socket.on('data', (chunk) => {
    rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, chunk]) : Buffer.from(chunk);
    try { consumeFrames(); } catch { closeSocket(1002, 'frame_parse_error'); }
  });
  socket.on('close', () => { closed = true; activeSockets.delete(socket); });
  socket.on('error', () => { closed = true; activeSockets.delete(socket); });
  if (rxBuf.length > 0) consumeFrames();
}

export async function startPwaHarnessServer() {
  const tmpDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pwa-e2e-dist-'));
  await buildRemotePwa({ outDir: tmpDistDir });

  const epoch = crypto.randomBytes(8).toString('hex');
  const activeSockets = new Set();
  let deviceSeq = 0;

  const server = http.createServer(async (req, res) => {
    try {
      const method = String(req.method || 'GET').toUpperCase();
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const cookies = parseCookies(req.headers.cookie);

      if (url.pathname === '/__e2e/blank') {
        applySecurityHeaders(res);
        const body = '<!doctype html><html><head><meta charset="utf-8"><title>E2E Blank</title></head><body></body></html>';
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Length', Buffer.byteLength(body, 'utf8'));
        return res.end(body);
      }

      if (url.pathname === '/api/health') {
        const turbo = url.searchParams.get('turbo') === '1' || cookies.e2e_turbo === '1';
        return sendJson(res, 200, {
          ok: true, protocol: 'maga-remote/1', transport: 'loopback', gatewayFingerprint: GATEWAY_FINGERPRINT,
          hostAttached: true, turboActive: turbo, globalPreset: turbo ? 3 : 1, capabilities: { compact: true },
        });
      }

      if (url.pathname === '/api/pair/complete' && method === 'POST') {
        const body = await readJsonBody(req);
        const profile = extractProfileFromName(body?.deviceName, cookies.e2e_profile || 'normal');
        const turbo = cookies.e2e_turbo === '1' || Boolean(body?.turboAcknowledged);
        deviceSeq += 1;
        return sendJson(res, 200, { ok: true, deviceId: `e2e-${profile}${turbo ? '-turbo' : ''}-${deviceSeq}`, role: 'steer', gatewayFingerprint: GATEWAY_FINGERPRINT });
      }

      if (url.pathname === '/api/auth/challenge') {
        return sendJson(res, 200, { ok: true, nonce: crypto.randomBytes(16).toString('hex'), expiresAt: Date.now() + 60_000 });
      }

      if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'not_found' });

      const resolved = resolveStaticFile(url.pathname, tmpDistDir);
      if (!resolved.ok) return sendJson(res, resolved.status || 404, { ok: false, error: resolved.error || 'not_found' });

      applySecurityHeaders(res);
      res.setHeader('Content-Security-Policy', STRICT_CSP);
      if (url.pathname === '/' || url.pathname === '/index.html') {
        const setCookies = [];
        const qProfile = url.searchParams.get('profile');
        if (qProfile === 'empty' || qProfile === 'normal' || qProfile === 'stress') setCookies.push(`e2e_profile=${qProfile}; Path=/; SameSite=Lax`);
        const qTurbo = url.searchParams.get('turbo');
        if (qTurbo === '1' || qTurbo === '0') setCookies.push(`e2e_turbo=${qTurbo}; Path=/; SameSite=Lax`);
        if (setCookies.length > 0) res.setHeader('Set-Cookie', setCookies);
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', resolved.contentType);
      res.setHeader('Content-Length', resolved.size);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      if (method === 'HEAD') return res.end();
      fs.createReadStream(resolved.filePath).pipe(res);
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(err?.message || 'internal_error') });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname !== '/ws') return writeHttpRejection(socket, 404, 'not_found');
    const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
    if (!wsKey) return writeHttpRejection(socket, 400, 'missing_ws_key');
    const accept = crypto.createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    attachMockWsSocket(socket, req, head, { epoch, activeSockets });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    distDir: tmpDistDir,
    async close() {
      for (const s of Array.from(activeSockets)) { try { s.destroy(); } catch {} }
      activeSockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
      try { fs.rmSync(tmpDistDir, { recursive: true, force: true }); } catch {}
    },
  };
}

export async function seedPwaStorage(
  page,
  baseUrl,
  { theme = 'dark', glass = 'on', glassLevel = 'medium', wallpaper = false, wallpaperId = '', surfaceAlpha = null, layoutPref = 'auto', sidebarCollapsed = null, overviewCollapsed = null, extraStorage = null } = {}
) {
  await page.goto(`${baseUrl}/__e2e/blank`, { waitAfterLoadMs: 30 });
  const chosenWp = wallpaperId || (wallpaper === true ? (theme === 'light' ? 'wp-04' : 'wp-01') : wallpaper ? String(wallpaper) : 'none');
  await page.evalFn(
    (cfg) => {
      localStorage.setItem('agy_remote_theme_v2', cfg.theme);
      localStorage.setItem('ui.liquidGlass', cfg.glass === false || cfg.glass === 'off' ? 'off' : 'on');
      localStorage.setItem('ui.liquidGlassLevel', cfg.glassLevel || 'medium');
      localStorage.setItem('ui.wallpaper', cfg.wallpaper);
      if (cfg.wallpaper && cfg.wallpaper !== 'none') {
        localStorage.setItem('ui.wallpaperTone', 'vivid');
        localStorage.setItem('ui.wallpaperOpacity', '52');
      }
      if (cfg.surfaceAlpha !== null && cfg.surfaceAlpha !== undefined) localStorage.setItem('ui.surfaceAlpha', String(cfg.surfaceAlpha));
      if (cfg.layoutPref) localStorage.setItem('agy_remote_layout_mode', cfg.layoutPref);
      if (cfg.sidebarCollapsed !== null) localStorage.setItem('agy_remote_sidebar_collapsed', cfg.sidebarCollapsed ? 'true' : 'false');
      if (cfg.overviewCollapsed !== null) localStorage.setItem('agy_remote_overview_collapsed', cfg.overviewCollapsed ? 'true' : 'false');
      if (cfg.extraStorage && typeof cfg.extraStorage === 'object') {
        for (const [k, v] of Object.entries(cfg.extraStorage)) localStorage.setItem(k, String(v));
      }
    },
    { theme, glass, glassLevel, wallpaper: chosenWp, surfaceAlpha, layoutPref, sidebarCollapsed, overviewCollapsed, extraStorage }
  );
}

export async function pairAndBootPwa(
  page,
  baseUrl,
  { profile = 'normal', theme = 'dark', glass = 'on', glassLevel = 'medium', wallpaper = false, wallpaperId = '', surfaceAlpha = null, layoutPref = 'auto', turbo = false, sidebarCollapsed = null, overviewCollapsed = null, extraStorage = null } = {}
) {
  await seedPwaStorage(page, baseUrl, { theme, glass, glassLevel, wallpaper, wallpaperId, surfaceAlpha, layoutPref, sidebarCollapsed, overviewCollapsed, extraStorage });
  const pairUrl = `${baseUrl}/?profile=${encodeURIComponent(profile)}&turbo=${turbo ? '1' : '0'}#pair=TESTE2E123456789`;
  await page.goto(pairUrl, { waitAfterLoadMs: 80 });

  const pairReady = await page.waitForSelector('#rc-pair-submit', { timeoutMs: 12_000, visible: true });
  if (!pairReady) throw new Error(`PWA pairing screen did not render at ${pairUrl}`);

  await page.evalFn(
    ({ deviceLabel, needTurbo }) => {
      const nameInput = document.getElementById('rc-device-name');
      if (nameInput) {
        nameInput.value = deviceLabel;
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (needTurbo) {
        const cb = document.getElementById('rc-turbo-ack');
        if (cb && !cb.checked) {
          cb.checked = true;
          cb.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      const btn = document.getElementById('rc-pair-submit');
      if (btn && !btn.disabled) btn.click();
    },
    { deviceLabel: `Chrome E2E [${profile}]`, needTurbo: Boolean(turbo) }
  );

  const booted = await page.waitForFn(
    (expectNonEmpty) => {
      const dot = document.querySelector('.rc-brand-dot');
      if (!dot || dot.getAttribute('data-state') !== 'connected') return false;
      return !expectNonEmpty || Boolean(document.querySelector('.rc-convo-item'));
    },
    { timeoutMs: 15_000, args: [profile !== 'empty'] }
  );
  if (!booted) {
    const diag = await page.evalFn(() => ({
      hasTopbar: Boolean(document.querySelector('.rc-topbar')),
      wsState: document.querySelector('.rc-brand-dot')?.getAttribute('data-state') || '',
      pairError: document.querySelector('.rc-error-banner')?.textContent || '',
      convoCount: document.querySelectorAll('.rc-convo-item').length,
    }));
    throw new Error(`PWA workspace failed to boot (${profile}): ${JSON.stringify(diag)}`);
  }

  await page.waitForFn(
    (isEmpty) => {
      const mode = document.getElementById('app')?.getAttribute('data-layout-mode');
      const hasOverview = Boolean(document.querySelector('.rc-ov-card'));
      if (isEmpty) return hasOverview;
      return mode === 'desktop' ? hasOverview && Boolean(document.querySelector('.rc-step, .rc-waiting-card, .rc-empty-card')) : hasOverview;
    },
    { timeoutMs: 8_000, args: [profile === 'empty'] }
  );
  await new Promise((r) => setTimeout(r, 120));
}
