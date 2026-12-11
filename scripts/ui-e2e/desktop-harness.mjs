/**
 * Isolated Real-Chrome Desktop Injected UI Harness Server (`scripts/ui-e2e/desktop-harness.mjs`).
 * Compiles real `user/src/entry.mjs` + `studio/entry.mjs` + `user/custom.css` + all 20 `studio/styles/*.css`
 * in memory (zero writes to repo or ~/.gemini) and serves a faithful Antigravity Desktop 2.0 host DOM
 * with deterministic RPC mocks, React Fiber/Redux bindings, and empty|normal|stress profiles.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  buildStudioBundle,
  buildUserCustomJs,
  CSS_BEGIN,
  CSS_END,
  REPO_ROOT,
  stripBlock,
} from '../../studio/build.mjs';
import { DEFAULT_STUDIO_PREFS } from '../../studio/shared/prefs-schema.mjs';

const DEFAULT_CID = '11111111-2222-3333-4444-555555555555';

const escHtml = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const safeJson = (v) =>
  JSON.stringify(v)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

function dayOffset(daysAgo) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function buildUsageDays(profile) {
  if (profile === 'empty') return [];
  const specs =
    profile === 'stress'
      ? [
          ['Gemini 4 Neon Experimental Long Horizon Ultra (XHigh)', 8_420_000],
          ['Claude Opus 5.5 Extended Reasoning Architecture Preview (High)', 6_180_000],
          ['Gemini 4 Hydrogen Deep Research Multimodal Preview (XHigh)', 4_910_000],
          ['Gemini 4 Carbon High-Throughput Audit Engine (High)', 3_440_000],
          ['GPT-6.2 Sol Cross-Family Backend Reviewer (High)', 2_380_000],
          ['Gemini 4 Argon Fast Synthesis Companion (Medium)', 1_650_000],
        ]
      : [
          ['Gemini 4 Neon (High)', 1_850_000],
          ['Gemini 4 Hydrogen (High)', 920_000],
          ['Claude Opus 5.5 (High)', 640_000],
        ];
  const days = [];
  for (let ago = 13; ago >= 0; ago -= 1) {
    const scale = 0.55 + ((14 - ago) % 5) * 0.16;
    const models = specs.map(([name, base], idx) => {
      const total = Math.round(base * scale * (1 - idx * 0.04));
      const cacheRead = Math.round(total * 0.62);
      const cacheWrite = Math.round(total * 0.11);
      const uncached = Math.round(total * 0.17);
      return { name, requests: Math.max(2, Math.round((14 - idx) * scale * 2)), uncached, cacheRead, cacheWrite, output: Math.max(1200, total - cacheRead - cacheWrite - uncached) };
    });
    const sum = (k) => models.reduce((a, m) => a + m[k], 0);
    days.push({ date: dayOffset(ago), requests: sum('requests'), uncached: sum('uncached'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'), output: sum('output'), models });
  }
  return days;
}

function buildProfileFixture({ profile, platform, lang, cid, subagents, overview = true }) {
  const isWin = platform === 'win32';
  const rootPrefix = isWin ? 'C:/Users/tester/Developer' : '/Users/tester/Developer';
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = Date.now();
  const primaryDir = `${rootPrefix}/agy-studio-demo`;
  const primaryWt = `${rootPrefix}/agy-studio-wt/feat-parallel-chrome-ui-e2e`;
  const activeBranch = profile === 'stress' ? 'feat/super-long-parallel-chrome-ui-audit-worktree-branch-name-v2' : 'feat/parallel-chrome-ui-e2e';

  const projects =
    profile === 'empty'
      ? []
      : profile === 'normal'
        ? [
            { id: 'proj-1', name: 'AGY Studio', dirPath: primaryDir, remoteUrl: 'https://github.com/LiWithDream/agy-studio' },
            { id: 'proj-2', name: 'Multimodal Eval', dirPath: `${rootPrefix}/mm-eval`, remoteUrl: 'https://github.com/example/mm-eval' },
            { id: 'proj-3', name: 'Paper Drafts', dirPath: `${rootPrefix}/neurips-paper`, remoteUrl: '' },
            { id: 'proj-4', name: 'Remote Sandbox', dirPath: '', remoteUrl: 'https://github.com/example/remote-sandbox' },
          ]
        : Array.from({ length: 15 }, (_, i) => ({
            id: `proj-${i + 1}`,
            name: i === 0 ? 'AGY Studio Desktop & Remote Control Monorepo (主工作区 · 跨端实时测试)' : `Project ${i + 1} · 多模态长上下文对齐实验与自动化评测流水线 Workspace-${i + 1}`,
            dirPath: i === 0 ? primaryDir : i % 5 === 4 ? '' : `${rootPrefix}/workspace-long-repo-slug-${i + 1}`,
            remoteUrl: i % 3 === 0 ? `https://github.com/example/long-org-repo-${i + 1}` : '',
          }));

  const worktrees =
    profile === 'empty'
      ? []
      : profile === 'normal'
        ? [
            { path: primaryDir, realPath: primaryDir, branch: 'main', isMain: true, isProtected: true, dirtyCount: 0, ahead: 0, collisionCids: [] },
            { path: primaryWt, realPath: primaryWt, branch: activeBranch, isMain: false, isProtected: false, dirtyCount: 2, ahead: 3, collisionCids: [] },
            { path: `${rootPrefix}/agy-studio-wt/fix-overview-card`, realPath: `${rootPrefix}/agy-studio-wt/fix-overview-card`, branch: 'fix/overview-card', isMain: false, isProtected: false, dirtyCount: 0, ahead: 1, collisionCids: [] },
          ]
        : [
            { path: primaryDir, realPath: primaryDir, branch: 'main', isMain: true, isProtected: true, dirtyCount: 0, ahead: 0, collisionCids: [] },
            { path: primaryWt, realPath: primaryWt, branch: activeBranch, isMain: false, isProtected: false, dirtyCount: 5, ahead: 7, collisionCids: ['chat-col-1'] },
            ...Array.from({ length: 10 }, (_, idx) => {
              const br = `feat/stress-parallel-worktree-branch-name-overflow-check-${idx + 1}-extra`;
              const wtP = `${rootPrefix}/agy-studio-wt/${br.replace(/\//g, '-')}`;
              return { path: wtP, realPath: wtP, branch: br, isMain: false, isProtected: false, dirtyCount: idx % 3, ahead: idx + 1, collisionCids: [] };
            }),
          ];

  const subChildren =
    profile === 'empty'
      ? []
      : profile === 'normal'
        ? [
            { id: 'sub-1', role: 'Scout (Overview)', agentName: 'scout-overview', typeName: 'scout', title: 'Audit overview usage layout', running: true, killed: false, calls: 6, outTok: 4200, lastModifiedMs: nowMs - 8000 },
            { id: 'sub-2', role: 'Worker (Settings)', agentName: 'worker-settings', typeName: 'worker', title: 'Verify drawer tabs & z-index', running: true, bgRunning: true, killed: false, calls: 9, outTok: 7800, lastModifiedMs: nowMs - 14000 },
            { id: 'sub-3', role: 'Verifier (Static)', agentName: 'verifier-static', typeName: 'verifier', title: 'Run invariants check', running: false, killed: false, calls: 4, outTok: 2100, lastModifiedMs: nowMs - 65000 },
          ]
        : Array.from({ length: 8 }, (_, idx) => ({
            id: `sub-${idx + 1}`,
            role: idx === 0 ? 'Swarm Worker (Ultra-Long Multimodal Verification Reviewer)' : `Worker ${idx + 1} · 并行视觉回归检查`,
            agentName: `worker-stress-${idx + 1}`,
            typeName: idx % 2 === 0 ? 'worker' : 'scout',
            title: `Parallel Chrome audit pass #${idx + 1} with long title for overflow test`,
            running: idx < 6,
            bgRunning: idx === 2 || idx === 3,
            stale: idx === 4,
            needsAttention: idx === 1,
            killed: false,
            calls: 5 + idx * 3,
            outTok: 3500 * (idx + 1),
            lastModifiedMs: nowMs - idx * 12000,
          }));

  const stepPlan =
    profile === 'empty'
      ? null
      : {
          hasLaterUserTurn: false,
          items:
            profile === 'stress'
              ? [
                  { title: '审计 Overview Usage 暗黑对比度与 284px > 280px 负外边距水平溢出问题', status: 'done' },
                  { title: '验证 Settings Drawer z-index 层级倒挂与窄视口 3 列卡片挤压情况', status: 'done' },
                  { title: '检查 Windows perf="lite" 模式下底栏呼吸动画是否彻底停止', status: 'in_progress' },
                  { title: '验证 Handoff Lineage Bar 与 Step Plan Bar 并排堆叠宽度对齐', status: 'pending' },
                  { title: '压力测试 15 个超长名称项目与 12 个工作树菜单的视口边界裁剪', status: 'pending' },
                  { title: '汇总所有真 Chrome 截图与自动化诊断结论', status: 'pending' },
                ]
              : [
                  { title: 'Inspect Desktop host DOM anchors & RPC schemas', status: 'done' },
                  { title: 'Build in-memory harness server for real bundles', status: 'done' },
                  { title: 'Run 24 parallel Chrome layout & contrast scenarios', status: 'in_progress' },
                  { title: 'Inspect screenshots & report verified findings', status: 'pending' },
                ],
        };

  const summaries = {};
  const byProject = {};
  const sidebarIds = [];
  const pinnedIds = [];
  const byParent = {};

  if (profile !== 'empty') {
    const primaryUri = `file://${primaryDir.startsWith('/') ? '' : '/'}${primaryDir}`;
    summaries[cid] = {
      summary: profile === 'stress' ? 'AGY Studio 全端并行真 Chrome UI 视觉与布局极限压测会话 (Stress Mode)' : 'Desktop UI layout & contrast verification',
      projectId: 'proj-1', status: 1, notFullyIdle: false, killed: false, stepCount: profile === 'stress' ? 42 : 12,
      createdTime: { seconds: nowSec - 7200 }, lastModifiedTime: { seconds: nowSec - 90 },
      workspaces: [{ workspaceFolderAbsoluteUri: primaryUri }],
      trajectoryMetadata: { projectId: 'proj-1', workspaces: [{ workspaceFolderAbsoluteUri: primaryUri }], workspaceUris: [primaryUri] },
      annotations: { title: profile === 'stress' ? 'AGY Studio 全端并行真 Chrome UI 极限压测与溢出排查对话' : 'Desktop UI E2E Verification', pinned: false, archived: false },
    };
    sidebarIds.push(cid);
    byProject['proj-1'] = [cid];

    for (let i = 0; i < (profile === 'stress' ? 4 : 2); i += 1) {
      const pid = `pin-chat-${i + 1}`;
      summaries[pid] = {
        summary: profile === 'stress' ? `置顶超长标题对话 #${i + 1} · 验证侧边栏快捷键徽章与操作按钮挤压不溢出` : `Pinned architecture notes #${i + 1}`,
        projectId: 'proj-1', status: i === 0 && profile === 'stress' ? 2 : 1, notFullyIdle: i === 0 && profile === 'stress',
        createdTime: { seconds: nowSec - 86400 * (i + 1) }, lastModifiedTime: { seconds: nowSec - 300 * (i + 1) },
        trajectoryMetadata: { projectId: 'proj-1', workspaceUris: [primaryUri] },
        annotations: { title: profile === 'stress' ? `置顶超长对话 #${i + 1} · Architecture & Layout Stress Test` : `Pinned Notes #${i + 1}`, pinned: true },
      };
      pinnedIds.push(pid);
      byProject['proj-1'].push(pid);
    }

    const chatsPerProj = profile === 'stress' ? 5 : 2;
    for (let pi = 0; pi < projects.length; pi += 1) {
      const proj = projects[pi];
      byProject[proj.id] = byProject[proj.id] || [];
      const pUri = proj.dirPath ? `file://${proj.dirPath.startsWith('/') ? '' : '/'}${proj.dirPath}` : '';
      for (let ci = 0; ci < chatsPerProj; ci += 1) {
        const chatId = `chat-${proj.id}-${ci + 1}`;
        summaries[chatId] = {
          summary: profile === 'stress' ? `${proj.name.slice(0, 24)} · 长标题任务 #${ci + 1} — Contrast & Overflow` : `${proj.name} task #${ci + 1}`,
          projectId: proj.id, status: pi === 1 && ci === 0 ? 2 : 1, notFullyIdle: pi === 1 && ci === 0,
          waitingSteps: pi === 0 && ci === 0 && profile === 'stress' ? [{ kind: 'terminal' }] : [],
          createdTime: { seconds: nowSec - 3600 * (pi + ci + 2) }, lastModifiedTime: { seconds: nowSec - 600 * (pi * 3 + ci + 1) },
          trajectoryMetadata: { projectId: proj.id, workspaceUris: pUri ? [pUri] : [] },
          annotations: { markedAsUnread: ci === 1 },
        };
        sidebarIds.push(chatId);
        byProject[proj.id].push(chatId);
      }
    }

    byParent[cid] = subChildren.map((ch) => ch.id);
    for (const ch of subChildren) {
      summaries[ch.id] = {
        summary: ch.title, parentConversationId: cid, status: ch.running ? 2 : 1, notFullyIdle: Boolean(ch.running), killed: Boolean(ch.killed),
        waitingSteps: ch.needsAttention ? [{ kind: 'approval' }] : [],
        createdTime: { seconds: Math.floor(ch.lastModifiedMs / 1000) - 120 }, lastModifiedTime: { seconds: Math.floor(ch.lastModifiedMs / 1000) },
        trajectoryMetadata: { parentConversationId: cid, subagentSpec: { role: ch.role, typeName: ch.typeName } },
        annotations: { title: ch.title },
      };
    }

    for (let h = 1; h <= (profile === 'stress' ? 6 : 3); h += 1) {
      summaries[`anc-hop-${h}`] = {
        summary: profile === 'stress' ? `Hop ${h} · 超长交接链路会话标题用于检测 Handoff Lineage Bar 宽度与截断表现` : `Lineage Hop ${h} · Milestone Checkpoint`,
        projectId: 'proj-1', status: 1, createdTime: { seconds: nowSec - 90000 * h }, lastModifiedTime: { seconds: nowSec - 40000 * h }, annotations: { archived: false },
      };
    }
  }

  const usageDays = buildUsageDays(profile);
  const globalTotalTokens = usageDays.reduce((a, d) => a + d.uncached + d.cacheRead + d.cacheWrite + d.output, 0);
  const byChat = Object.fromEntries(
    Object.keys(summaries).map((k) => [k, { totalTokens: profile === 'stress' ? 4_280_000 : 1_120_000, requests: profile === 'stress' ? 68 : 19 }])
  );

  const digestData =
    profile === 'empty'
      ? { ok: true, enabled: true, snoozed: false, scope: { repoRoot: '', projectId: '', projectName: '' }, scoped: { ruleHealth: [], orphanWorktrees: [], staleChats: [] } }
      : profile === 'normal'
        ? {
            ok: true, enabled: true, snoozed: false,
            scope: { repoRoot: primaryDir, projectId: 'proj-1', projectName: 'AGY Studio' },
            scoped: {
              ruleHealth: [{ fingerprint: 'rot-1', doc: 'AGENTS.md', line: 42, target: 'studio/legacy-hooks.mjs', repoRoot: primaryDir, projectName: 'AGY Studio' }],
              orphanWorktrees: [{ fingerprint: 'wt-1', repoRoot: primaryDir, worktreePath: `${rootPrefix}/agy-studio-wt/fix-overview-card`, branch: 'fix/overview-card', mergeKind: 'merged' }],
              staleChats: [
                { fingerprint: 'chat-1', cid: 'stale-1', title: 'Old CSS token refactor notes', reason: 'stale', ageDays: 18, repoRoot: primaryDir },
                { fingerprint: 'chat-2', cid: 'stale-2', title: 'Initial CDP smoke probe draft', reason: 'merged', branch: 'fix/overview-card', ageDays: 11, repoRoot: primaryDir },
              ],
            },
            otherWorkspaces: { repoCount: 1, itemCount: 2, repos: [{ projectId: 'proj-2', projectName: 'Multimodal Eval', repoRoot: `${rootPrefix}/mm-eval`, count: 2 }] },
          }
        : {
            ok: true, enabled: true, snoozed: false,
            scope: { repoRoot: primaryDir, projectId: 'proj-1', projectName: 'AGY Studio Desktop & Remote Control Monorepo' },
            scoped: {
              ruleHealth: Array.from({ length: 4 }, (_, i) => ({
                fingerprint: `rot-stress-${i + 1}`, doc: `docs/architecture/deeply-nested-module-governance-rules-section-${i + 1}.md`, line: 100 + i * 17,
                target: `studio/modules/retired-legacy-subsystem/very-long-component-filename-check-${i + 1}.mjs`, repoRoot: primaryDir, projectName: 'AGY Studio',
              })),
              orphanWorktrees: Array.from({ length: 4 }, (_, i) => ({
                fingerprint: `wt-stress-${i + 1}`, repoRoot: primaryDir,
                worktreePath: `${rootPrefix}/agy-studio-wt/merged-super-long-orphan-worktree-slug-${i + 1}`,
                branch: `feat/merged-super-long-orphan-worktree-branch-for-ellipsis-test-${i + 1}`, mergeKind: 'merged',
              })),
              staleChats: Array.from({ length: 4 }, (_, i) => ({
                fingerprint: `chat-stress-${i + 1}`, cid: `stale-stress-${i + 1}`,
                title: `已完结超长标题历史对话 #${i + 1} · 端到端并行 Chrome 自动化渲染与暗黑模式对比度回归测试记录 (120-char stress verification)`,
                reason: i % 2 === 0 ? 'merged' : 'stale', branch: `feat/old-merged-branch-${i + 1}`, ageDays: 14 + i * 7, repoRoot: primaryDir,
              })),
            },
            otherWorkspaces: {
              repoCount: 3, itemCount: 9,
              repos: [
                { projectId: 'proj-2', projectName: 'Multimodal Evaluation Pipeline', repoRoot: `${rootPrefix}/mm-eval`, count: 4 },
                { projectId: 'proj-3', projectName: 'NeurIPS Paper Writing Workspace', repoRoot: `${rootPrefix}/neurips-paper`, count: 3 },
                { projectId: 'proj-5', projectName: 'Kernel Benchmark Suite', repoRoot: `${rootPrefix}/workspace-long-repo-slug-5`, count: 2 },
              ],
            },
          };

  const ancestors =
    profile === 'empty'
      ? []
      : Array.from({ length: profile === 'stress' ? 6 : 3 }, (_, i) => ({
          cid: `anc-hop-${i + 1}`,
          title: profile === 'stress' ? `Hop ${i + 1} · 超长交接链路会话标题用于检测 Handoff Lineage Bar 宽度与截断表现` : `Lineage Hop ${i + 1} · Milestone`,
          hops: i + 1, ts: nowMs - (6 - i) * 3_600_000,
        }));

  const anchorsStatus =
    profile === 'empty'
      ? { ok: true, compactionCount: 0, repoRoot: '', handoffLineage: { ancestors: [], chain: [] }, charterSummary: null, repoPitfalls: [] }
      : {
          ok: true, compactionCount: profile === 'stress' ? 4 : 2, repoRoot: primaryDir, activeWorktreeRoot: primaryWt, phase: 'EXECUTING',
          handoffMeta: { approxKb: profile === 'stress' ? 184 : 62, hasCheckpoint: true, postTurnCount: 5 },
          handoffLineage: { ancestors, chain: [], latestCompactionCountAtHandoff: 0 },
          charterSummary: {
            revision: profile === 'stress' ? 5 : 2, hasSignal: true,
            vetoCount: profile === 'stress' ? 3 : 1, deadEndCount: profile === 'stress' ? 4 : 2, quantAnchorCount: profile === 'stress' ? 5 : 2,
            rootGoal: 'Verify Desktop UI layout, contrast, stacking, and Win32 lite parity',
            latestReceipt: {
              id: 'rcpt-1', kind: 'compaction', compactionNumber: profile === 'stress' ? 4 : 2, count: profile === 'stress' ? 7 : 3, ts: nowMs - 120_000,
              items: [
                { id: 'v4-1', kind: 'user_veto', statement: 'Never mutate Antigravity.app or app.asar', evidenceRef: 'AGENTS.md:5' },
                { id: 'v4-2', kind: 'verified_dead_end', tried: 'Negative horizontal margin on flex child', whyFailed: 'Causes 284px > 280px scroll overflow in overview card' },
                { id: 'v4-3', kind: 'quant_anchor', metricOrKey: 'overview_card_width', value: '280px', statement: 'Locked right overview card width' },
              ],
            },
          },
          repoPitfalls:
            profile === 'stress'
              ? [
                  { id: 'pit-1', kind: 'verified_dead_end', tried: 'Using var(--agy-z-dropdown) on settings drawer', whyFailed: 'Occluded by autonomy/worktree overlays (99992+)', escorted: false, status: 'active', ageHours: 2 },
                  { id: 'pit-2', kind: 'verified_dead_end', tried: 'Omitting .agy-speed-dot from perf=lite override', whyFailed: 'Leaves infinite GPU keyframes running on Windows', escorted: false, status: 'active', ageHours: 5 },
                ]
              : [],
          workspaceTruth: { branch: activeBranch, branchStatus: 'clean', headSha: 'a1b2c3d', dirtyStatus: 'dirty', dirtyCount: 2, topLevel: primaryWt },
        };

  const opusStatus =
    profile === 'empty'
      ? { ok: true, quotaState: { claude: { fiveHourRemainingPct: 92, weeklyRemainingPct: 86 }, gemini: { fiveHourRemainingPct: 98, weeklyRemainingPct: 95 } }, proposal: null }
      : {
          ok: true,
          quotaState: {
            claude: { fiveHourRemainingPct: profile === 'stress' ? 12 : 76, weeklyRemainingPct: profile === 'stress' ? 14 : 68 },
            gemini: { fiveHourRemainingPct: 84, weeklyRemainingPct: 79 },
          },
          proposal: {
            kind: profile === 'stress' ? 'risk' : 'plan',
            reason: profile === 'stress' ? 'High-risk file changes (studio/styles/studio-settings.css, studio/styles/footer-capsules.css)' : 'Plan artifact ready for review',
            diffHash: `hash-${profile}-1`, ts: nowMs - 30_000, quotaPool: 'claude',
            pool5hPct: profile === 'stress' ? 12 : 76, poolWeeklyPct: profile === 'stress' ? 14 : 68, quotaBlocked: profile === 'stress',
          },
        };

  const compactStatus =
    profile === 'empty'
      ? { ok: true, request: null }
      : { ok: true, request: { id: `cmp-${profile}-1`, kind: profile === 'stress' ? 'high_water' : 'long_timer', ctxPct: profile === 'stress' ? 94 : 62, ctxTokens: profile === 'stress' ? 188_000 : 124_000, waitSec: 420, reason: 'Long background wait while cache is warm', ts: nowMs - 20_000 } };

  const quotaGroups =
    profile === 'empty'
      ? []
      : [
          { displayName: 'Gemini', buckets: [{ displayName: '5h', window: '5h', remainingFraction: 0.72, resetTime: { seconds: String(nowSec + 10800) } }, { displayName: 'Weekly', window: 'weekly', remainingFraction: 0.64, resetTime: { seconds: String(nowSec + 345600) } }] },
          { displayName: 'Claude', buckets: [{ displayName: '5h', window: '5h', remainingFraction: profile === 'stress' ? 0.12 : 0.76, resetTime: { seconds: String(nowSec + 7200) } }, { displayName: 'Weekly', window: 'weekly', remainingFraction: profile === 'stress' ? 0.14 : 0.68, resetTime: { seconds: String(nowSec + 259200) } }] },
          { displayName: 'GPT (Pro)', source: 'codex', planType: 'Pro', buckets: [{ displayName: '5h', window: '5h', remainingFraction: 0.82, resetTime: { seconds: String(nowSec + 14400) } }, { displayName: 'Weekly', window: 'weekly', remainingFraction: 0.68, resetTime: { seconds: String(nowSec + 432000) } }] },
        ];

  const hasMetrics = profile !== 'empty';
  const ctxLimit = 200_000;
  const limitStr = '200k';
  const ctxTokens = !hasMetrics ? 0 : profile === 'stress' ? 188_000 : 84_000;
  const cachedTokens = !hasMetrics ? 0 : profile === 'stress' ? 142_000 : 62_000;
  const uncachedTokens = Math.max(0, ctxTokens - cachedTokens);
  const remainTokens = Math.max(0, ctxLimit - ctxTokens);
  const ctxPct = !hasMetrics ? 0 : Math.round((ctxTokens / ctxLimit) * 100);
  const ctxTier = ctxPct >= 75 ? 'crit' : ctxPct >= 60 ? 'warn' : 'cool';
  const ctxClass = ctxPct >= 90 ? 'ag-ctx-crit' : ctxPct >= 75 ? 'ag-ctx-warn' : 'ag-ctx-ok';
  const lastCacheRate = ctxTokens > 0 ? Number(((cachedTokens / ctxTokens) * 100).toFixed(1)) : 0;
  const sessionCacheRate = !hasMetrics ? 0 : profile === 'stress' ? 78.4 : 71.2;
  const totalThink = !hasMetrics ? 0 : profile === 'stress' ? 48_200 : 12_400;
  const totalResp = !hasMetrics ? 0 : profile === 'stress' ? 64_800 : 19_600;
  const totalOut = totalThink + totalResp;
  const ctxRatioStr = hasMetrics ? `${Math.round(ctxTokens / 1000)}k / ${limitStr}` : '';
  const displayTps = !hasMetrics ? 0 : profile === 'stress' ? 18 : 48;
  const ttft = !hasMetrics ? 0 : profile === 'stress' ? 3.2 : 1.1;
  const calls = !hasMetrics ? 0 : profile === 'stress' ? 88 : 14;
  const turns = !hasMetrics ? 0 : profile === 'stress' ? 29 : 6;
  const childCalls = !hasMetrics ? 0 : profile === 'stress' ? 16 : 3;
  const compactions = !hasMetrics ? 0 : profile === 'stress' ? 4 : 2;

  const metrics = {
    hasData: hasMetrics, cascadeId: cid,
    inlineHtml: hasMetrics ? `<span>${displayTps} tok/s</span><span class="ag-sep">·</span><span>TTFT ${ttft.toFixed(1)}s</span>` : '',
    tooltipHtml: '',
    stats: {
      ctx: ctxTokens, cached: cachedTokens, uncached: uncachedTokens, limit: ctxLimit, window: ctxLimit, limitStr, remain: remainTokens, pct: ctxPct,
      lastCacheRate, sessionCacheRate, cacheHitRate: lastCacheRate,
      turns, calls, compactions, totalThink, totalResp, totalOut,
      childCount: subChildren.length, childCalls, children: subChildren,
    },
    metrics: {
      displayTps, rawStreamTps: displayTps, e2eTps: displayTps, useStream: true, tps: displayTps, ttft, totDur: hasMetrics ? 4.8 : 0, outTok: hasMetrics ? 1850 : 0,
      ctx: ctxTokens, contextTokens: ctxTokens, ctxLimit, maxContextTokens: ctxLimit, window: ctxLimit, ctxLimitStr: limitStr, ctxRatioStr, ctxPct, pct: ctxPct, ctxClass, remainCtx: remainTokens,
      lastCacheRate, sessionCacheRate, cacheHitRate: lastCacheRate, compactionCount: compactions,
      turnSteps: hasMetrics ? 3 : 0, turnOut: hasMetrics ? 2400 : 0, turnDur: hasMetrics ? 5.2 : 0,
      totalThink, totalResp, totalOut, childCount: subChildren.length, childCalls, childOut: hasMetrics ? 6400 : 0,
    },
    latestStepPlan: stepPlan,
  };

  const speedText = !hasMetrics ? '' : profile === 'stress' ? '18 tok/s · TTFT 3.2s' : '48 tok/s · TTFT 1.1s';
  const studioPrefs = {
    ...DEFAULT_STUDIO_PREFS,
    uiModules: { ...DEFAULT_STUDIO_PREFS.uiModules, i18n: lang === 'zh', claudeUxInlineUndo: true, claudeUxFolderStatus: true, claudeUxRecentSection: true, claudeUxOverviewPanel: true, claudeUxContextRing: true, claudeUxProjects: true, claudeUxCustomizations: true },
  };

  return {
    cid, profile, platform, lang, subagents, overview, primaryDir, primaryWt, activeBranch,
    projects, worktrees, subChildren, summaries, byProject, sidebarIds, pinnedIds, byParent,
    usageDays, globalTotalTokens, byChat, digestData, anchorsStatus, opusStatus, compactStatus,
    quotaGroups, metrics, ctxPct, ctxTier, ctxRatioStr, speedText, studioPrefs,
  };
}

function buildHostStyles(sidebarW) {
  return `
  :root{--background:#fff;--foreground:#1c1c1a;--card:#fff;--card-foreground:#1c1c1a;--popover:#fff;--popover-foreground:#1c1c1a;--sidebar:#f9f9f8;--sidebar-foreground:#1c1c1a;--sidebar-secondary:#ecece9;--sidebar-muted:#f2f2ef;--muted:#f4f4f1;--muted-foreground:#6e6d68;--secondary:#f3f3ef;--secondary-foreground:#2e2e2b;--border:rgba(28,28,26,.12);--accent:#f0f0ec;--primary:#2f75c3;--primary-foreground:#fff;--font-sans:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",system-ui,sans-serif;--font-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;}
  html.dark,html[data-ag-theme-mode="dark"]{--background:#212120;--foreground:#ecece8;--card:#262624;--card-foreground:#ecece8;--popover:#2a2a28;--popover-foreground:#ecece8;--sidebar:#1a1a19;--sidebar-foreground:#ecece8;--sidebar-secondary:#2b2b29;--sidebar-muted:#242422;--muted:#2a2a28;--muted-foreground:#9a9994;--secondary:#2b2b29;--secondary-foreground:#d8d8d2;--border:rgba(255,255,255,.12);--accent:#30302d;--primary:#60a5fa;--primary-foreground:#111110;}
  *{box-sizing:border-box;}
  html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:var(--background);color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5;}
  #root{width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden;}
  .bg-sidebar{background:var(--sidebar);color:var(--sidebar-foreground);}
  .host-win-topbar{height:30px;min-height:30px;width:100%;display:flex;align-items:center;padding:0 12px;font-size:12px;color:var(--muted-foreground);border-bottom:1px solid var(--border);flex-shrink:0;}
  .host-app-shell{flex:1;min-height:0;width:100%;display:flex;overflow:hidden;position:relative;}
  .host-sb-track{width:${sidebarW}px;min-width:${sidebarW}px;max-width:${sidebarW}px;height:100%;overflow:hidden;border-right:1px solid var(--border);transition:width .5s cubic-bezier(.16,1,.3,1);flex-shrink:0;}
  .host-left-sidebar{width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden;padding:10px 8px;gap:6px;}
  .host-nav-group{display:flex;flex-direction:column;gap:2px;flex-shrink:0;}
  .host-nav-btn{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 8px;border:none;border-radius:7px;background:transparent;color:var(--sidebar-foreground);font-size:13px;text-align:left;cursor:pointer;}
  .host-nav-btn:hover{background:var(--sidebar-muted);}
  .host-sb-scroll{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;display:flex;flex-direction:column;gap:4px;}
  .host-sb-row{display:flex;align-items:center;justify-content:space-between;gap:6px;height:30px;padding:0 8px;border-radius:7px;position:relative;}
  .host-sb-link{flex:1;min-width:0;display:flex;align-items:center;color:inherit;text-decoration:none;font-size:12.5px;}
  .truncate{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}.min-w-0{min-width:0;}.flex{display:flex;}.flex-col{display:flex;flex-direction:column;}.flex-1{flex:1;min-width:0;}.w-full{width:100%;}.h-full{height:100%;}.relative{position:relative;}.overflow-y-auto{overflow-y:auto;}
  .host-proj-hdr{border:none;padding:4px 8px;font-size:12px;font-weight:600;color:var(--muted-foreground);text-align:left;cursor:pointer;}
  [data-testid="aux-pane-split"]{flex:1;min-width:0;display:flex;height:100%;overflow:hidden;}
  [data-main-content-body]{flex:1;min-width:0;display:flex;flex-direction:column;height:100%;overflow:hidden;background:var(--background);}
  .host-titlebar{height:44px;min-height:44px;padding:0 12px;display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid var(--border);flex-shrink:0;}
  .host-titlebar-left{flex:1;min-width:0;display:flex;align-items:center;gap:8px;overflow:hidden;}
  [data-testid="pane-titlebar-toolbar"]{display:flex;align-items:center;gap:6px;flex-shrink:0;}
  .host-tb-btn{height:26px;padding:0 8px;border-radius:6px;border:1px solid var(--border);background:var(--card);color:var(--foreground);font-size:12px;cursor:pointer;}
  [data-testid="conversation-view"]{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;}
  [data-autoscroll-overlay-host]{flex:1;min-height:0;position:relative;overflow:hidden;display:flex;flex-direction:column;}
  [data-testid="autoscroll-viewport"]{flex:1;min-height:0;overflow-y:auto;padding:18px 24px;display:flex;flex-direction:column;gap:16px;}
  [data-testid="user-input-step"]{display:flex;justify-content:flex-end;}
  [data-testid="user-message-bubble"]{max-width:78%;padding:10px 14px;border-radius:12px;background:var(--secondary);color:var(--foreground);display:flex;flex-direction:column;gap:8px;}
  .host-revert-btn{align-self:flex-end;font-size:11.5px;padding:3px 8px;border-radius:6px;border:1px solid var(--border);background:var(--card);color:var(--muted-foreground);cursor:pointer;}
  [data-testid="agent-response"]{display:flex;flex-direction:column;gap:10px;max-width:780px;}
  [data-testid="step-plan"]{padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:var(--card);font-size:12.5px;}
  .host-composer-shell{padding:8px 16px 14px;display:flex;flex-direction:column;align-items:center;flex-shrink:0;}
  #antigravity\\.agentSidePanelInputBox{width:100%;max-width:780px;border-radius:14px;border:1px solid var(--border);background:var(--card);padding:10px 12px 8px;display:flex;flex-direction:column;gap:8px;}
  [data-lexical-editor="true"]{min-height:36px;max-height:120px;overflow-y:auto;outline:none;font-size:13.5px;color:var(--foreground);}
  .agy-composer-footer{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-width:0;}
  .agy-composer-footer>div:first-child,.agy-composer-footer>div:last-child{display:flex;align-items:center;gap:6px;min-width:0;}
  .host-footer-btn{height:26px;padding:0 8px;border-radius:7px;border:1px solid var(--border);background:var(--muted);color:var(--foreground);font-size:12px;cursor:pointer;flex-shrink:0;}
  .host-aux-pane{width:340px;min-width:280px;max-width:44%;border-left:1px solid var(--border);background:var(--background);display:flex;flex-direction:column;overflow:hidden;flex-shrink:0;}
  [data-testid="subagent-tab-sidebar"]{display:flex;gap:6px;padding:8px;border-bottom:1px solid var(--border);overflow-x:auto;flex-shrink:0;}
  .host-sub-node{height:26px;padding:0 8px;border-radius:6px;border:1px solid var(--border);background:var(--card);color:var(--foreground);font-size:11.5px;white-space:nowrap;cursor:pointer;}
  [data-testid="subagent-tab-conversation"]{flex:1;min-height:0;display:flex;flex-direction:column;padding:12px;justify-content:space-between;}
  [data-testid="subagent-tab-composer"]{border:1px solid var(--border);border-radius:10px;padding:8px;background:var(--card);}
  [data-testid="overview-panel-host"]{width:304px;min-width:304px;max-width:304px;height:100%;border-left:1px solid var(--border);background:var(--sidebar);display:flex;flex-direction:column;overflow:hidden;flex-shrink:0;}
  [data-testid="overview-panel"]{width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden;}
  .host-ov-hdr{height:44px;padding:0 12px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--border);flex-shrink:0;font-size:13px;font-weight:600;}
  .host-ov-hdr-actions{display:flex;align-items:center;gap:6px;}
  .host-ov-scroll{flex:1;min-height:0;padding:12px;display:flex;flex-direction:column;gap:10px;}
  .host-ov-shortcuts{display:flex;gap:6px;}
  .host-ov-sc-btn{flex:1;height:28px;border-radius:7px;border:1px solid var(--border);background:var(--card);color:var(--foreground);font-size:11.5px;cursor:pointer;}
  .host-settings-dialog{position:fixed;inset:48px 64px;z-index:40;display:flex;border-radius:14px;border:1px solid var(--border);background:var(--background);overflow:hidden;box-shadow:0 16px 48px rgba(0,0,0,.22);}
  [data-testid="settings-sidebar"]{width:210px;padding:12px 8px;border-right:1px solid var(--border);background:var(--sidebar);display:flex;flex-direction:column;gap:4px;}
  .host-settings-right{flex:1;min-width:0;overflow-y:auto;padding:18px 22px;}`;
}

function buildBootstrapScript(fixture, view) {
  return `(function(){
const F=${safeJson(fixture)},VIEW=${safeJson(view)};
try{history.replaceState(null,'','/c/'+encodeURIComponent(F.cid)+(F.subagents?'?tab=subagent_convo__sub-1':''));}catch{}
try{localStorage.clear();if(F.quotaGroups.length)localStorage.setItem('ag_claude_ux_quota_cache_v1',JSON.stringify({tierName:'Ultra',accountKey:'e2e-tester',groups:F.quotaGroups}));}catch{}
const rpcLog=[];window.__e2eRpcLog=rpcLog;window.__e2eCleanups=[];
window.__ag_last_metrics=F.metrics;
window.__ag_ensure_metrics_pill_fn=()=>document.getElementById('ag-live-metrics-pill');
window.__ag_render_metrics=function(payload){window.__ag_last_metrics=payload;const pill=document.getElementById('ag-live-metrics-pill'),txt=document.getElementById('ag-live-metrics-text');if(!pill)return;if(typeof window.__agyStudioMetricsRenderer==='function'){window.__agyStudioMetricsRenderer(payload,pill,txt,Boolean(payload&&payload.hasData));return;}if(payload&&payload.hasData){pill.style.display='';if(txt&&F.speedText)txt.textContent=F.speedText;}else{pill.style.display='none';}};
window.__agRequestMetrics=()=>{};
let prefs=JSON.parse(JSON.stringify(F.studioPrefs));
window.ctx={boot:{platform:F.platform},studioPrefs:prefs,modules:{...prefs.uiModules},config:{modules:{...prefs.uiModules},cjkFontScale:'95'},onCleanup(fn){if(typeof fn==='function')window.__e2eCleanups.push(fn);}};
const ovBtn=document.querySelector('button[data-testid="toggle-overview-panel"]'),ovPanel=document.querySelector('[data-testid="overview-panel"]'),ovHost=document.querySelector('[data-testid="overview-panel-host"]');
if(ovBtn&&ovPanel)ovBtn.addEventListener('click',()=>{const n=ovBtn.getAttribute('aria-pressed')!=='true';ovBtn.setAttribute('aria-pressed',n?'true':'false');ovPanel.hidden=!n;ovPanel.setAttribute('aria-hidden',n?'false':'true');if(ovHost)ovHost.style.display=n?'':'none';});
const listeners=new Set();
const state={
  sidebarProjects:{projects:F.projects.map((p)=>({id:p.id,name:p.name,archived:false,folderUris:[...(p.dirPath?['file://'+(p.dirPath.startsWith('/')?'':'/')+p.dirPath]:[]),...(p.remoteUrl?[p.remoteUrl]:[])],remoteUrl:p.remoteUrl||''}))},
  trajectorySummaries:{summaries:F.summaries,indexes:{byProject:F.byProject,sidebar:F.sidebarIds,pinned:F.pinnedIds,byParent:F.byParent}},
  conversation:{localLastViewedTimes:{}},layout:{pendingSplitDrop:null,dragOverChatCascadeId:null}
};
const store={getState:()=>state,subscribe:(fn)=>{listeners.add(fn);return()=>listeners.delete(fn);},dispatch:(a)=>{if(a?.type==='layout/setPendingSplitDrop')state.layout.pendingSplitDrop=a.payload;if(a?.type==='layout/setDragOverChatCascadeId')state.layout.dragOverChatCascadeId=a.payload;listeners.forEach((fn)=>{try{fn();}catch{}});return a;}};
const router={state:{location:{pathname:'/c/'+F.cid,search:{},searchStr:''}},navigate:(o)=>{const to=o?.to||router.state.location.pathname;router.state.location.pathname=to;try{history.pushState(null,'',to);}catch{}window.dispatchEvent(new CustomEvent('agy:route-change',{detail:{pathname:to}}));}};
const pmSvc={projectsStateProvider:{getState:()=>state.sidebarProjects.projects.map((project)=>({project}))},getProjectStateProvider:(id)=>({getState:()=>({project:state.sidebarProjects.projects.find((p)=>p.id===id)||null})}),updateProject:async()=>({ok:true}),deleteProject:async()=>({ok:true})};
const sbActs={updateConversationAnnotations:async(id,patch)=>{const c=state.trajectorySummaries.summaries[id];if(c)c.annotations={...(c.annotations||{}),...patch};listeners.forEach((fn)=>{try{fn();}catch{}});return true;},deleteCascadeTrajectory:async()=>true};
const fiber={memoizedProps:{store,sidebarStore:store,sidebarRouter:router,sidebarActions:sbActs,sidebarGroups:F.projects.map((p)=>({id:p.id,label:p.name,conversationIds:F.byProject[p.id]||[]})),value:{store,navigate:router.navigate,state:router.state,core:{projectManagementService:pmSvc}}},dependencies:{firstContext:{memoizedValue:{store,navigate:router.navigate,state:router.state,core:{projectManagementService:pmSvc},stepHandler:{openConversation:()=>{}}},next:null}},return:null};
const bind=(el,f)=>{if(el)el.__reactFiber$e2e=f;};
[document.getElementById('root'),document.getElementById('root')?.firstElementChild,document.querySelector('[data-testid="conversation-list-sidebar"]'),document.querySelector('[data-testid="sidebar-navigation-items"]'),document.getElementById('antigravity.agentSidePanelInputBox'),...document.querySelectorAll('.bg-sidebar')].forEach((n)=>bind(n,fiber));
if(ovHost)bind(ovHost,{memoizedProps:{value:{breakpoint:F.overview?'large':'small',presentation:F.overview?'side-panel':'dropdown',cascadeId:F.cid,hydrated:true}},return:fiber});
const revBtn=document.querySelector('button[data-testid="revert-button"]');
if(revBtn){let convOnly=false;bind(revBtn,{memoizedProps:{cascadeId:F.cid,userStepIndex:1,items:[{chunk:{case:'text',value:F.lang==='zh'?'请对 AGY Studio 桌面端注入 UI 执行并行真 Chrome 布局、对比度与层级巡检。':'Run a parallel real-Chrome UI audit for layout, contrast, and z-index stacking.'}}],revertState:{canRevert:true,revertPreviewState:{conversationOnlyRevertEnabled:true,get conversationOnly(){return convOnly;},setConversationOnly(v){convOnly=Boolean(v);},revert:async()=>true}}},dependencies:{firstContext:{memoizedValue:{stepHandler:{getRevertPreviews:async()=>[{fileUri:'file:///Users/tester/Developer/agy-studio-demo/studio/styles/overview-usage.css'},{fileUri:'file:///Users/tester/Developer/agy-studio-demo/studio/styles/studio-settings.css'},{fileUri:'file:///Users/tester/Developer/agy-studio-demo/studio/modules/autonomy-pill.mjs'}],revertToIndex:async()=>true},inputBoxRef:{current:{lexicalRef:{current:{getRootElement:()=>document.querySelector('[data-lexical-editor="true"]')}},getMediaAttachments:()=>[],submit:()=>{}}}},next:null}},return:fiber});}
const LEGACY={getUsageStats:'studio.usage.get',getMaintenanceDigest:'maintenance.digest.get',refreshMaintenanceDigest:'maintenance.digest.refresh',getOpusGateStatus:'opus.status.get',getAutoCompactStatus:'compact.status.get',getAnchorsStatus:'anchors.status.get',getLineageCharter:'anchors.charter.get',updateLineageCharter:'anchors.charter.update',getResumeState:'conversation.resumeState.get',getSubagentMetrics:'conversation.subagentMetrics.get',getConvWorktreeMap:'git.worktreeBindings.get',listRepoWorktrees:'git.worktree.list',getTopbarVerifyLandStatus:'git.landingStatus.get',readProjectWorkspaceStatus:'project.workspace.read',readContext:'project.context.read',listContexts:'project.context.list',getStudioPrefs:'studio.prefs.get',saveStudioPrefs:'studio.prefs.save',saveUiPrefs:'studio.uiPrefs.save',getStudioVersionInfo:'studio.version.get',getProjectSuggestionsConfig:'project.suggestionsConfig.get',getGitWorkflowPolicy:'git.policy.get',getCodexStatus:'codex.status',getRemoteControlStatus:'remote.status.get',getOverviewSnapshot:'studio.overview.get'};
window.__agProjectCall=async function(rawAction,payload={}){
  const action=LEGACY[rawAction]||rawAction;rpcLog.push({action,payload,ts:Date.now()});
  switch(action){
    case 'studio.usage.get':return{ok:true,generatedAt:new Date().toISOString(),globalTotalTokens:F.globalTotalTokens,days:F.usageDays,undated:{requests:0,uncached:0,cacheRead:0,cacheWrite:0,output:0},byChat:F.byChat,byProject:Object.fromEntries(F.projects.map((p,i)=>[p.id,{totalTokens:Math.max(150000,Math.round(F.globalTotalTokens/(i+2))),requests:24+i*5}]))};
    case 'maintenance.digest.get':case 'maintenance.digest.refresh':return JSON.parse(JSON.stringify(F.digestData));
    case 'opus.status.get':return JSON.parse(JSON.stringify(F.opusStatus));
    case 'compact.status.get':return JSON.parse(JSON.stringify(F.compactStatus));
    case 'anchors.status.get':return JSON.parse(JSON.stringify(F.anchorsStatus));
    case 'anchors.charter.get':return{ok:true,summary:F.anchorsStatus.charterSummary,view:{revision:F.anchorsStatus.charterSummary?.revision||1,latestReceipt:F.anchorsStatus.charterSummary?.latestReceipt||null,v4Items:F.anchorsStatus.charterSummary?.latestReceipt?.items||[],repoPitfalls:F.anchorsStatus.repoPitfalls||[],workspaceTruth:F.anchorsStatus.workspaceTruth||null}};
    case 'conversation.resumeState.get':return{ok:true,interrupted:F.profile==='stress',lastIdx:12,reason:'mid_tool'};
    case 'conversation.subagentMetrics.get':{const stale=payload?.cascadeId==='sub-5';return{ok:true,hasData:true,modelName:'Claude Opus 5.5',effort:'High',contextTokens:128000,maxContextTokens:200000,pct:64,tps:38,ttft:1.4,llmRunning:!stale,running:true,activeBgCount:2,state:stale?'stale':'running',bgTasks:[{toolName:'run_command',detail:'npm run test:invariants',elapsedMs:95000,silentMs:stale?240000:12000,effectiveStaleMs:180000,isStale:stale}]};}
    case 'git.worktreeBindings.get':return{ok:true,entries:F.profile==='empty'?{}:{[F.cid]:{cid:F.cid,repoRoot:F.primaryDir,worktreePath:F.primaryWt,branch:F.activeBranch,source:'manual'}}};
    case 'git.worktree.list':return{ok:true,mainDirPath:F.primaryDir,worktrees:F.worktrees};
    case 'git.landingStatus.get':return{ok:true,isLinkedWorktree:F.profile!=='empty',repoRoot:F.primaryDir,worktreePath:F.primaryWt,branch:F.activeBranch,baseBranch:'main',added:F.profile==='stress'?184:42,deleted:F.profile==='stress'?37:9,ahead:F.profile==='stress'?7:3,behind:0,dirtyCount:0,filesChanged:F.profile==='stress'?14:5,canLand:true,verificationState:'passed',antiCheatAvailable:true,antiCheatPassed:true,headShortSha:'a1b2c3d',collisions:F.profile==='stress'?[{otherBranch:'fix/other-parallel-branch',hasMergeConflict:false,files:['studio/styles/topbar-worktree.css']}]:[]};
    case 'project.workspace.read':return{ok:true,dirPath:payload?.dirPath||F.primaryDir,mainDirPath:F.primaryDir,activeWorktreePath:F.primaryWt,branch:F.activeBranch,remoteUrl:'https://github.com/LiWithDream/agy-studio',remoteLabel:'LiWithDream/agy-studio',worktrees:F.worktrees,workflowPolicy:{mode:'protect-main',gitState:'ready',localGuardrailActive:true},git:{branch:F.activeBranch,ahead:3,dirtyCount:2,recentCommits:[{hash:'a1b2c3d',subject:'feat(ui-e2e): add parallel real-Chrome desktop harness',author:'Dev',age:'2h ago'},{hash:'d4e5f6a',subject:'fix(overview): align usage bar legend colors',author:'Dev',age:'1d ago'}]}};
    case 'project.context.read':return{ok:true,instructions:'# Project Instructions\\nAlways verify layout overflow, dark contrast, and z-index stacking in real Chrome.',files:[{relPath:'AGENTS.md',name:'AGENTS.md',absPath:F.primaryDir+'/AGENTS.md',bytes:4820},{relPath:'CHANGELOG.md',name:'CHANGELOG.md',absPath:F.primaryDir+'/CHANGELOG.md',bytes:12400}],extraFolders:[]};
    case 'project.context.list':return{ok:true,items:[]};
    case 'studio.prefs.get':return{ok:true,prefs};
    case 'studio.prefs.save':if(payload&&typeof payload==='object')prefs={...prefs,...(payload.patch||payload.prefs||payload)};return{ok:true,prefs};
    case 'studio.version.get':return{ok:true,local:{version:'2.6.0',channel:'stable',releaseTag:'v2.6.0'},status:{inProgress:false}};
    case 'project.suggestionsConfig.get':return{ok:true,enabled:true,autoRefresh:true,model:'gemini-3.8-flash',baseUrl:'https://generativelanguage.googleapis.com',hasApiKey:true,apiKeySource:'config',apiKeyMask:'AIza...fake'};
    case 'git.policy.get':return{ok:true,guardActive:true,policy:{defaultMode:'protect-main'},projectsSummary:[{id:'proj-1',name:'AGY Studio',dirPath:F.primaryDir,mode:'protect-main'}]};
    case 'codex.status':return{ok:true,codexAvailable:true,codexVersion:'codex 0.42.0',isThirdPartyRelay:false,provider:'openai',channel:{authMode:'oauth',model:'gpt-6.2-sol',reasoningEffort:'high',hasOauthCredential:true,hasApiKeyCredential:false},officialQuota:{available:true,planType:'Pro',primary:{remainingPct:82},secondary:{remainingPct:68}},telemetry:{last7dRuns:12,last7dEstimatedUsd:1.85}};
    case 'remote.status.get':return{ok:true,activeDeviceCount:2,gatewayFingerprint:'e2e000001234567890abcdef',detectedLanIps:['192.0.2.10'],config:{enabled:true,port:18791,transport:'loopback',allowedHosts:['127.0.0.1','localhost'],allowedOrigins:[],allowLocalPairingWithoutEdge:true},gateway:{running:true,port:18791,healthStatus:'ok'},devices:[{id:'dev-1',name:'Pixel 9 Pro (E2E)',role:'control',lastSeenAt:Date.now()-60000},{id:'dev-2',name:'iPad Pro (E2E)',role:'observe',lastSeenAt:Date.now()-300000}]};
    case 'studio.overview.get':return{ok:true,workspace:{dirPath:F.primaryDir,worktreePath:F.profile==='empty'?F.primaryDir:F.primaryWt,isWorktree:F.profile!=='empty',name:'AGY Studio',git:{branch:F.activeBranch,added:42,deleted:9,changedFiles:2}},rules:[],skills:{total:0,userCount:0,items:[]},agents:{total:0,items:[]},connectors:[]};
    default:return{ok:true};
  }
};
window.__e2eHarnessView=VIEW;window.__e2eHarnessFixture=F;
})();`;
}

function renderHarnessHtml({ platform, theme, lang, profile, view, subagents, overview = true, cid }) {
  const isDark = theme === 'dark';
  const isWin = platform === 'win32';
  const f = buildProfileFixture({ profile, platform, lang, cid, subagents, overview });
  const sidebarW = isWin ? 256 : 260;

  const pinnedRowsHtml = f.pinnedIds
    .map((pid, idx) => {
      const title = f.summaries[pid]?.annotations?.title || f.summaries[pid]?.summary || pid;
      return `<div data-index="${idx + 1}"><div data-testid="conversation-row-sidebar" data-cascade-id="${escHtml(pid)}" data-pinned="true" class="host-sb-row"><a href="/c/${escHtml(pid)}" aria-label="${escHtml(title)}" class="host-sb-link"><div class="flex-col min-w-0 flex-1"><span class="truncate">${escHtml(title)}</span></div></a><span class="agy-row-shortcut-badge">⌘${idx + 1}</span></div></div>`;
    })
    .join('');

  const nativeProjHtml = f.projects
    .slice(0, 4)
    .map((p, idx) => `<div data-index="${10 + idx}" data-sidebar-section-drop-id="${escHtml(p.id)}"><div class="group/header relative"><button type="button" data-testid="project-header" data-project-label="${escHtml(p.name)}" aria-expanded="true" class="flex w-full bg-sidebar host-proj-hdr">${escHtml(p.name)}</button></div></div>`)
    .join('');

  const stepPlanHtml = f.metrics.latestStepPlan
    ? `<div data-testid="step-plan"><ul>${f.metrics.latestStepPlan.items.map((it) => `<li data-testid="step-plan-item" data-status="${escHtml(it.status)}">${escHtml(it.title)}</li>`).join('')}</ul></div>`
    : '';

  const subNodesHtml = f.subChildren
    .slice(0, 5)
    .map((ch) => `<button type="button" data-testid="subagent-node" data-cascade-id="${escHtml(ch.id)}" class="host-sub-node">${escHtml(ch.role || ch.title)}</button>`)
    .join('');

  const ringCirc = (2 * Math.PI * 7).toFixed(2);
  const ringDash = (2 * Math.PI * 7 * (1 - f.ctxPct / 100)).toFixed(2);

  return `<!DOCTYPE html>
<html lang="${lang === 'zh' ? 'zh-CN' : 'en'}" data-ag-theme-mode="${isDark ? 'dark' : 'light'}" class="${isDark ? 'dark' : ''}" data-ag-ux-lang="${lang}" data-agy-platform="${platform}">
<head>
<meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>AGY Studio Desktop UI Harness (${escHtml(profile)})</title>
<style>${buildHostStyles(sidebarW)}</style>
<link rel="stylesheet" href="/bundle/studio.css" />
</head>
<body class="${isDark ? 'dark' : ''}">
<div id="root">
  ${isWin ? '<div class="bg-sidebar flex host-win-topbar">Antigravity Desktop (Win32)</div>' : ''}
  <div class="host-app-shell">
    <div class="host-sb-track"><div class="h-full w-full flex flex-col bg-sidebar host-left-sidebar">
      <div data-testid="sidebar-navigation-items" class="host-nav-group">
        <button type="button" data-testid="new-conversation-button" class="host-nav-btn">${lang === 'zh' ? '新对话' : 'New chat'}</button>
        <button type="button" data-testid="automations-button" class="host-nav-btn">${lang === 'zh' ? '自动化' : 'Automations'}</button>
        <button type="button" data-testid="settings-button" class="host-nav-btn">${lang === 'zh' ? '设置' : 'Settings'}</button>
      </div>
      <div class="host-sb-scroll"><div data-testid="conversation-list-sidebar"><div class="host-virtual-list">
        <div data-index="0" data-testid="section-header" data-title="Pinned"><span data-testid="pinned-section-header">${lang === 'zh' ? '置顶对话' : 'Pinned'}</span></div>
        ${pinnedRowsHtml}
        <div data-index="9" data-testid="section-header" data-title="Projects"><span>${lang === 'zh' ? '项目' : 'Projects'}</span><button type="button" data-testid="sidebar-add-project-button">+</button></div>
        ${nativeProjHtml}
      </div></div></div>
    </div></div>

    <div data-testid="aux-pane-split">
      <div data-main-content-body="1">
        <header class="host-titlebar @container/titlebar">
          <div class="host-titlebar-left"></div>
          <div data-testid="titlebar-service-announcement-slot"></div>
          <div data-testid="pane-titlebar-toolbar">
            <button type="button" data-testid="toggle-overview-panel" class="host-tb-btn" aria-pressed="${overview ? 'true' : 'false'}">${lang === 'zh' ? '概览' : 'Overview'}</button>
            <button type="button" data-testid="toggle-aux-sidebar" class="host-tb-btn" aria-expanded="${subagents ? 'true' : 'false'}">${lang === 'zh' ? '分屏' : 'Aux'}</button>
          </div>
        </header>
        <main data-testid="conversation-view">
          <div data-autoscroll-overlay-host="1"><div data-testid="autoscroll-viewport">
            <div data-testid="user-input-step"><div data-testid="user-message-bubble">
              <div data-testid="user-message-content"><span data-quotable="true">${lang === 'zh' ? '请对 AGY Studio 桌面端注入 UI 执行并行真 Chrome 布局、对比度与层级巡检。' : 'Run a parallel real-Chrome UI audit for layout, contrast, and z-index stacking.'}</span></div>
              <button type="button" data-testid="revert-button" class="host-revert-btn">${lang === 'zh' ? '撤回编辑' : 'Revert'}</button>
            </div></div>
            <div data-testid="agent-response">
              <div data-testid="tool-group-collapsible"><span data-testid="tool-group-elapsed">1.4s</span><span>${lang === 'zh' ? '已检查 20 个样式模块并汇总视觉回归指标。' : 'Audited 20 stylesheets and aggregated visual regression metrics.'}</span></div>
              ${stepPlanHtml}
            </div>
          </div></div>
          <div class="host-composer-shell">
            <div id="antigravity.agentSidePanelInputBox" data-testid="agent-input-box" data-media-drop-scope="1">
              <div contenteditable="true" data-lexical-editor="true" role="textbox" aria-label="Prompt editor"></div>
              <div class="agy-composer-footer">
                <div>
                  <button type="button" class="host-footer-btn" aria-label="Add context">+</button>
                  <button type="button" data-testid="model-selector-trigger" class="host-footer-btn">Gemini 4 Neon (High)</button>
                  <button type="button" id="ag-claude-ctx-ring" data-agy-ctx-tier="${f.ctxTier}" data-level="${f.ctxPct >= 85 ? 'crit' : f.ctxPct >= 70 ? 'warn' : 'normal'}" title="${f.ctxRatioStr ? `Context ${escHtml(f.ctxRatioStr)} (${f.ctxPct}%)` : 'No context usage yet'}" aria-label="Context ${f.ctxPct}%">
                    <svg width="14" height="14" viewBox="0 0 20 20" aria-hidden="true"><circle class="ag-ctx-ring-track" cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-opacity="0.2" stroke-width="2.1" /><circle class="ag-ctx-ring-arc" cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-width="2.1" stroke-dasharray="${ringCirc}" stroke-dashoffset="${ringDash}" /></svg>
                    <span class="ag-ctx-ring-txt">${f.ctxPct}%</span>
                  </button>
                  <div id="ag-live-metrics-pill" data-agy-speed-tier="${f.profile === 'stress' ? 'mid' : 'fast'}" data-agy-motion="${f.profile === 'empty' ? 'idle' : 'active'}">
                    <span class="agy-speed-dot" aria-hidden="true"></span><span id="ag-live-metrics-text">${escHtml(f.speedText)}</span>
                  </div>
                </div>
                <div>
                  <button type="button" data-testid="permissions-selector-trigger" class="host-footer-btn">Turbo</button>
                  <button type="button" data-testid="voice-start-button" class="host-footer-btn" aria-label="Voice">Mic</button>
                  <button type="button" data-testid="input-send-button" class="host-footer-btn" aria-label="Send">${lang === 'zh' ? '发送' : 'Send'}</button>
                </div>
              </div>
            </div>
          </div>
        </main>
      </div>
      ${subagents ? `<aside class="host-aux-pane"><div data-testid="subagent-tab-sidebar">${subNodesHtml}</div><div data-testid="subagent-tab-conversation"><div data-testid="autoscroll-viewport" style="padding:8px;"><div>${lang === 'zh' ? '子代理并行巡检日志输出中…' : 'Subagent worker executing parallel checks…'}</div></div><div data-testid="subagent-tab-composer" data-side-panel-composer="1"><div class="agy-composer-footer"><div><button type="button" class="host-footer-btn" aria-label="Add context">+</button></div><div><button type="button" data-testid="input-send-button" class="host-footer-btn">Send</button></div></div></div></div></aside>` : ''}
    </div>

    <aside data-testid="overview-panel-host"${overview ? '' : ' style="display:none"'}><div class="flex-1 flex flex-col h-full"><div data-testid="overview-panel"${overview ? '' : ' hidden aria-hidden="true"'}>
      <div class="host-ov-hdr"><span>${lang === 'zh' ? '概览' : 'Overview'}</span><div class="host-ov-hdr-actions"><button type="button" data-testid="overview-panel-customize-trigger" class="host-tb-btn" aria-label="Customize">⋯</button></div></div>
      <div class="overflow-y-auto host-ov-scroll"><div class="host-ov-shortcuts">
        <button type="button" data-testid="overview-panel-row-review" class="host-ov-sc-btn"><span>${lang === 'zh' ? '审查' : 'Review'}</span><span data-testid="overview-panel-row-review-detail"></span></button>
        <button type="button" data-testid="overview-panel-row-files" class="host-ov-sc-btn">${lang === 'zh' ? '文件' : 'Files'}</button>
      </div></div>
    </div></div></aside>
  </div>
  ${view === 'settings' ? '<div role="dialog" class="host-settings-dialog"><div data-testid="settings-sidebar"><div class="relative group/nav-item mx-2"><button type="button" data-testid="settings-nav-item-Appearance" class="host-nav-btn"><span>Appearance</span></button></div><div id="ag-claude-ux-settings-nav" class="relative group/nav-item mx-2"><button type="button" class="host-nav-btn bg-sidebar-secondary" aria-current="page"><span>AGY Studio</span></button></div></div><div class="host-settings-right"><div id="ag-claude-ux-settings-panel"></div></div></div>' : ''}
</div>
<script>${buildBootstrapScript(f, view)}</script>
<script src="/bundle/user.js"></script>
<script src="/bundle/studio.js"></script>
<script>(function(){if(window.__e2eHarnessView==='projects'){const go=(n=0)=>{if(window.__agClaudeUxBridge?.openProjectById){window.__agClaudeUxBridge.openProjectById(null);return;}if(n<30)setTimeout(()=>go(n+1),30);};setTimeout(()=>go(0),60);}})();</script>
</body>
</html>`;
}

/**
 * Compiles the real Desktop bundles in memory and starts an ephemeral HTTP harness server on `127.0.0.1:0`.
 * @returns {Promise<{ baseUrl: string, close: () => Promise<void> }>}
 */
export async function startDesktopHarnessServer() {
  const [{ code: userJs }, { jsBlock: studioJs, cssBlock: studioCss }] = await Promise.all([
    buildUserCustomJs({ writeToRepo: false, allowPrebuilt: false }),
    buildStudioBundle({ allowPrebuilt: false }),
  ]);
  const baseUserCss = stripBlock(fs.readFileSync(path.join(REPO_ROOT, 'user', 'custom.css'), 'utf8'), CSS_BEGIN, CSS_END);
  const combinedCss = `${baseUserCss}\n\n${studioCss}`;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const p = reqUrl.pathname;
    if (p === '/bundle/user.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(userJs);
      return;
    }
    if (p === '/bundle/studio.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(studioJs);
      return;
    }
    if (p === '/bundle/studio.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(combinedCss);
      return;
    }
    if (p === '/harness' || p === '/') {
      const sp = reqUrl.searchParams;
      const html = renderHarnessHtml({
        platform: sp.get('platform') === 'win32' ? 'win32' : 'darwin',
        theme: sp.get('theme') === 'dark' ? 'dark' : 'light',
        lang: sp.get('lang') === 'en' ? 'en' : 'zh',
        profile: sp.get('profile') === 'empty' || sp.get('profile') === 'stress' ? sp.get('profile') : 'normal',
        view: sp.get('view') === 'projects' || sp.get('view') === 'settings' ? sp.get('view') : 'chat',
        subagents: sp.get('subagents') === '1',
        overview: sp.get('overview') !== '0',
        cid: sp.get('cid') || DEFAULT_CID,
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
