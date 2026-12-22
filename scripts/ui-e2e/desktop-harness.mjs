/**
 * Isolated Real-Chrome Desktop Injected UI Harness Server (`scripts/ui-e2e/desktop-harness.mjs`).
 * Compiles real `desktop/entry.mjs` + `user/custom.css` + all `studio/styles/*.css`
 * in memory (zero writes to repo or ~/.gemini) and serves a faithful Antigravity Desktop 2.0 host DOM
 * with stateful deterministic RPC mocks, React Fiber/Redux bindings, Appearance Studio presets,
 * and empty|normal|stress profiles plus URL query flags.
 */
import fs from 'node:fs';
import { fixtureProfile, listenLocal, respond, themeLocale, usageHistory } from './harness-common.mjs';
import http from 'node:http';
import path from 'node:path';
import { buildStudioBundle, CSS_BEGIN, CSS_END, REPO_ROOT, stripBlock } from '../../studio/build.mjs';
import { DEFAULT_STUDIO_PREFS } from '../../studio/shared/prefs-schema.mjs';
import { RPC_CONTRACT } from '../../studio/shared/rpc-contract.mjs';

const DEFAULT_CID = '11111111-2222-3333-4444-555555555555';

const WALLPAPER_PALETTES = Object.freeze([
  ['wp-01', '#0f172a', '#312e81', '#ec4899', '#38bdf8'], ['wp-02', '#3b1d36', '#be185d', '#fb923c', '#fde68a'],
  ['wp-03', '#1c1917', '#44403c', '#b45309', '#fef3c7'], ['wp-04', '#0c4a6e', '#0284c7', '#2dd4bf', '#e0f2fe'],
  ['wp-05', '#1e1b4b', '#5b21b6', '#c084fc', '#e9d5ff'], ['wp-06', '#064e3b', '#0f766e', '#34d399', '#a7f3d0'],
  ['wp-07', '#14532d', '#4d7c0f', '#a3e635', '#ecfccb'], ['wp-08', '#450a0a', '#991b1b', '#f87171', '#fee2e2'],
  ['wp-09', '#090d1f', '#1d4ed8', '#818cf8', '#f472b6'], ['wp-10', '#29170b', '#78350f', '#f59e0b', '#fef08a'],
]);

function buildSvgWallpaperDataUrl(id, c0, c1, c2, c3) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800" viewBox="0 0 1280 800"><defs>` +
    `<linearGradient id="bg-${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c0}"/><stop offset="52%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient>` +
    `<radialGradient id="glow-${id}" cx="75%" cy="28%" r="55%"><stop offset="0%" stop-color="${c3}" stop-opacity="0.72"/><stop offset="100%" stop-color="${c1}" stop-opacity="0"/></radialGradient>` +
    `<pattern id="grid-${id}" width="64" height="64" patternUnits="userSpaceOnUse">` +
    `<path d="M64 0H0V64" fill="none" stroke="${c3}" stroke-opacity="0.16" stroke-width="1"/></pattern></defs>` +
    `<rect width="1280" height="800" fill="url(#bg-${id})"/><rect width="1280" height="800" fill="url(#glow-${id})"/><rect width="1280" height="800" fill="url(#grid-${id})"/>` +
    `<circle cx="260" cy="620" r="240" fill="${c2}" fill-opacity="0.24"/><circle cx="980" cy="210" r="190" fill="${c3}" fill-opacity="0.22"/></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const WALLPAPER_PRESET_MAP = Object.freeze(
  Object.fromEntries(WALLPAPER_PALETTES.map(([id, c0, c1, c2, c3]) => [id, buildSvgWallpaperDataUrl(id, c0, c1, c2, c3)]))
);

const LEGACY_RPC_ALIASES = Object.freeze(
  Object.fromEntries(Object.entries(RPC_CONTRACT).flatMap(([canonical, spec]) => (spec.legacy || []).map((alias) => [alias, canonical])))
);

const VALID_ACCENTS = new Set(['default', 'terracotta', 'indigo', 'emerald', 'rose', 'amber', 'mono']);
const VALID_RADII = new Set(['default', 'compact', 'rounded']);

const escHtml = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const safeJson = (v) =>
  JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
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
          ['Gemini 4 Carbon High-Throughput Audit Engine (High)', 3_440_000], ['GPT-6.2 Sol Cross-Family Backend Reviewer (High)', 2_380_000],
          ['Gemini 4 Argon Fast Synthesis Companion (Medium)', 1_650_000],
        ]
      : [['Gemini 4 Neon (High)', 1_850_000], ['Gemini 4 Hydrogen (High)', 920_000], ['Claude Opus 5.5 (High)', 640_000]];
  return usageHistory(14, (ago) => {
    const scale = 0.55 + ((14 - ago) % 5) * 0.16;
    const models = specs.map(([name, base], idx) => {
      const total = Math.round(base * scale * (1 - idx * 0.04)), cacheRead = Math.round(total * 0.62);
      const cacheWrite = Math.round(total * 0.11), uncached = Math.round(total * 0.17);
      return { name, requests: Math.max(2, Math.round((14 - idx) * scale * 2)), uncached, cacheRead, cacheWrite, output: Math.max(1200, total - cacheRead - cacheWrite - uncached) };
    });
    const sum = (k) => models.reduce((a, m) => a + m[k], 0);
    return { date: dayOffset(ago), requests: sum('requests'), uncached: sum('uncached'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'), output: sum('output'), models };
  });
}

function clampOptInt(raw, min, max, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function resolveWallpaperPref(raw) {
  const s = String(raw || '').trim();
  if (!s || s === 'off' || s === 'none' || s === '0') return 'none';
  if (s === 'on' || s === '1') return 'wp-01';
  if (Object.prototype.hasOwnProperty.call(WALLPAPER_PRESET_MAP, s)) return s;
  if (s === 'custom') return 'custom';
  return 'none';
}

function buildProfileFixture({
  profile, platform, lang, cid, subagents, overview = true, wallpaper = 'none', accent = 'default', radius = 'default', opacity = 35, blur = 8,
  dim = 35, browserHole = false, opusGate = '', autoCompact = '', resumeBanner = false, verifyLand = '', narrowSplit = false, themeAttr = 'both',
  ruleProposal = false, memoryNote = false,
}) {
  const isWin = platform === 'win32', rootPrefix = isWin ? 'C:/Users/tester/Developer' : '/Users/tester/Developer';
  const nowSec = Math.floor(Date.now() / 1000), nowMs = Date.now();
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
  const worktree = (path, branch, dirtyCount, ahead, collisionCids = []) => ({
    path, realPath: path, branch, isMain: branch === 'main', isProtected: branch === 'main', dirtyCount, ahead, collisionCids,
  });
  const worktrees = profile === 'empty' ? [] : [worktree(primaryDir, 'main', 0, 0)];
  if (profile === 'normal') {
    worktrees.push(worktree(primaryWt, activeBranch, 2, 3), worktree(`${rootPrefix}/agy-studio-wt/fix-overview-card`, 'fix/overview-card', 0, 1));
  } else if (profile === 'stress') {
    worktrees.push(worktree(primaryWt, activeBranch, 5, 7, ['chat-col-1']));
    for (let i = 0; i < 10; i++) {
      const branch = `feat/stress-parallel-worktree-branch-name-overflow-check-${i + 1}-extra`;
      worktrees.push(worktree(`${rootPrefix}/agy-studio-wt/${branch.replace(/\//g, '-')}`, branch, i % 3, i + 1));
    }
  }
  const wantsReviewingSubagent = opusGate === 'reviewing';
  const wantsIdleConversation = Boolean(
    !subagents && !wantsReviewingSubagent &&
    (opusGate === 'pending' || opusGate === 'manual' || autoCompact === 'armed' || autoCompact === 'running' || resumeBanner || verifyLand)
  );
  const subChildren =
    profile === 'empty'
      ? []
      : profile === 'normal'
        ? [
            { id: 'sub-1', role: 'Scout (Overview)', agentName: 'scout-overview', typeName: 'scout', title: 'Audit overview usage layout', running: !wantsIdleConversation, killed: false, calls: 6, outTok: 4200, lastModifiedMs: nowMs - 8000 },
            { id: 'sub-2', role: 'Worker (Settings)', agentName: 'worker-settings', typeName: 'worker', title: 'Verify drawer tabs & z-index', running: !wantsIdleConversation, bgRunning: !wantsIdleConversation, killed: false, calls: 9, outTok: 7800, lastModifiedMs: nowMs - 14000 },
            { id: 'sub-3', role: 'Verifier (Static)', agentName: 'verifier-static', typeName: 'verifier', title: 'Run invariants check', running: false, killed: false, calls: 4, outTok: 2100, lastModifiedMs: nowMs - 65000 },
          ]
        : Array.from({ length: 8 }, (_, idx) => ({
            id: `sub-${idx + 1}`, role: idx === 0 ? 'Swarm Worker (Ultra-Long Multimodal Verification Reviewer)' : `Worker ${idx + 1} · 并行视觉回归检查`,
            agentName: `worker-stress-${idx + 1}`, typeName: idx % 2 === 0 ? 'worker' : 'scout',
            title: `Parallel Chrome audit pass #${idx + 1} with long title for overflow test`, running: !wantsIdleConversation && idx < 6,
            bgRunning: !wantsIdleConversation && (idx === 2 || idx === 3), stale: idx === 4, needsAttention: idx === 1, killed: false,
            calls: 5 + idx * 3, outTok: 3500 * (idx + 1), lastModifiedMs: nowMs - idx * 12000,
          }));
  if (wantsReviewingSubagent) subChildren.push({
    id: 'sub-review-opus', role: 'review-opus', agentName: 'review-opus', typeName: 'reviewer', modelName: 'Claude Opus 5.5 (High)',
    title: 'Cross-family Opus architecture review', running: true, killed: false, calls: 4, outTok: 3200, lastModifiedMs: nowMs - 4000,
  });
  const titles = profile === 'stress' ? [
    '审计 Overview Usage 暗黑对比度与 284px > 280px 负外边距水平溢出问题', '验证 Settings Drawer z-index 层级倒挂与窄视口 3 列卡片挤压情况',
    '检查 Windows perf="lite" 模式下底栏呼吸动画是否彻底停止', '验证 Handoff Lineage Bar 与 Step Plan Bar 并排堆叠宽度对齐',
    '压力测试 15 个超长名称项目与 12 个工作树菜单的视口边界裁剪', '汇总所有真 Chrome 截图与自动化诊断结论',
  ] : [
    'Inspect Desktop host DOM anchors & RPC schemas', 'Build in-memory harness server for real bundles',
    'Run 40 parallel Chrome layout & contrast scenarios', 'Inspect screenshots & report verified findings',
  ];
  const items = titles.map((title, i) => ({ title, status: i < 2 ? 'done' : i === 2 ? 'in_progress' : 'pending' }));
  const stepPlan = profile === 'empty' ? null : { hasLaterUserTurn: false, items };
  const summaries = {}, byProject = {}, sidebarIds = [], pinnedIds = [], byParent = {};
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
        summary: profile === 'stress' ? `置顶超长标题对话 #${i + 1} · 验证侧边栏快捷键徽章与操作按钮挤压不溢出` : `Pinned architecture notes #${i + 1}`, projectId: 'proj-1', status: i === 0 && profile === 'stress' ? 2 : 1, notFullyIdle: i === 0 && profile === 'stress',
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
          trajectoryMetadata: { projectId: proj.id, workspaceUris: pUri ? [pUri] : [] }, annotations: { markedAsUnread: ci === 1 },
        };
        sidebarIds.push(chatId);
        byProject[proj.id].push(chatId);
      }
    }
    byParent[cid] = subChildren.map((ch) => ch.id);
    for (const ch of subChildren) {
      summaries[ch.id] = {
        summary: ch.title, parentConversationId: cid, status: ch.running ? 2 : 1, notFullyIdle: Boolean(ch.running), killed: Boolean(ch.killed),
        waitingSteps: ch.needsAttention ? [{ kind: 'approval' }] : [], createdTime: { seconds: Math.floor(ch.lastModifiedMs / 1000) - 120 }, lastModifiedTime: { seconds: Math.floor(ch.lastModifiedMs / 1000) },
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
  const ancestors =
    profile === 'empty'
      ? []
      : Array.from({ length: profile === 'stress' ? 6 : 3 }, (_, i) => ({
          cid: `anc-hop-${i + 1}`,
          title: profile === 'stress' ? `Hop ${i + 1} · 超长交接链路会话标题用于检测 Handoff Lineage Bar 宽度与截断表现` : `Lineage Hop ${i + 1} · Milestone`,
          hopIndex: i + 1, hops: i + 1, ts: nowMs - (6 - i) * 3_600_000,
        }));
  const pendingProposals = ruleProposal
    ? [
        {
          proposalId: 'prop-e2e-1', cid, target: '.agents/rules/reporting.md',
          diff: '+ Keep user-facing report main prose free of file paths and layer codes.',
          why: 'Prevent completion reports from regressing into code-diff ledgers',
        },
      ]
    : [];
  const recentNotes =
    profile === 'empty'
      ? []
      : [
          {
            noteId: 'note-e2e-1', cid, topic: 'host-quirks', relPath: '.agents/memory/host-quirks.md',
            path: `${primaryDir}/.agents/memory/host-quirks.md`, text: 'Antigravity 2.0 custom rules accept trigger:glob and model_decision.',
          },
        ];
  const anchorsStatus =
    profile === 'empty'
      ? { ok: true, compactionCount: 0, repoRoot: '', pendingProposals: [], recentMemoryNote: null }
      : {
          ok: true, compactionCount: profile === 'stress' ? 4 : 2, repoRoot: primaryDir, activeWorktreeRoot: primaryWt,
          pendingProposals, recentMemoryNote: memoryNote ? recentNotes[0] : null,
        };
  const guidelinesData =
    profile === 'empty'
      ? {
          ok: true, repoRoot: '', projectName: '', pendingProposals: [], rootAgents: { exists: false, path: '', lineCount: 0 }, onDemandRules: [],
          memory: { exists: false, path: '', topicCount: 0, recentNotes: [] }, recentNotes: [], gitProtection: null,
          deterministicLocks: { present: false, lockedFilesCount: 0, paramLocksCount: 0, bannedPatternsCount: 0, items: [] },
        }
      : {
          ok: true, repoRoot: primaryDir, projectName: 'AGY Studio', pendingProposals,
          rootAgents: { exists: true, path: `${primaryDir}/AGENTS.md`, relPath: 'AGENTS.md', lineCount: 48 },
          onDemandRules: [
            {
              name: 'reporting.md', relPath: '.agents/rules/reporting.md', path: `${primaryDir}/.agents/rules/reporting.md`,
              trigger: 'model_decision', description: 'Plain-language user delivery reports with trailing provenance block',
            },
          ],
          memory: {
            exists: true, path: `${primaryDir}/.agents/memory/MEMORY.md`, relPath: '.agents/memory/MEMORY.md', topicCount: recentNotes.length,
            recentNotes,
          },
          recentNotes,
          gitProtection: { repoRoot: primaryDir, effectiveMode: 'worktree-only', overrideMode: '', localGuardrailActive: true, remoteKill: 'guarded' },
          deterministicLocks: {
            present: true, locksFile: `${primaryDir}/.agents/locks.json`, lockedFilesCount: 1, paramLocksCount: 1, bannedPatternsCount: 0,
            items: [
              { kind: 'file', label: 'studio/shared/prefs-schema.mjs', quote: 'Schema v3 freeze' },
              { kind: 'param', label: 'LR=1e-4', quote: 'Frozen baseline LR' },
            ],
          },
        };
  let opusProposal =
    profile === 'empty'
      ? null
      : {
          kind: profile === 'stress' ? 'risk' : 'plan',
          reason: profile === 'stress' ? 'High-risk file changes (studio/styles/studio-settings.css, studio/styles/footer-capsules.css)' : 'Plan artifact ready for review',
          diffHash: `hash-${profile}-1`, ts: nowMs - 30_000, quotaPool: 'claude', pool5hPct: profile === 'stress' ? 12 : 76, poolWeeklyPct: profile === 'stress' ? 14 : 68, quotaBlocked: profile === 'stress',
        };
  if (opusGate === 'manual' || opusGate === 'off') {
    opusProposal = null;
  } else if (opusGate === 'pending') {
    opusProposal = {
      kind: 'plan', reason: 'Plan artifact ready for cross-family architecture review', diffHash: 'hash-opus-pending-1', ts: nowMs - 15_000,
      quotaPool: 'claude', pool5hPct: 76, poolWeeklyPct: 68, quotaBlocked: false,
    };
  }
  const opusStatus =
    profile === 'empty' && !opusProposal
      ? { ok: true, quotaState: { claude: { fiveHourRemainingPct: 92, weeklyRemainingPct: 86 }, gemini: { fiveHourRemainingPct: 98, weeklyRemainingPct: 95 } }, proposal: null }
      : {
          ok: true,
          quotaState: {
            claude: { fiveHourRemainingPct: profile === 'stress' ? 12 : 76, weeklyRemainingPct: profile === 'stress' ? 14 : 68 },
            gemini: { fiveHourRemainingPct: 84, weeklyRemainingPct: 79 },
          },
          proposal: opusProposal,
        };
  let compactRequest =
    profile === 'empty'
      ? null
      : { id: `cmp-${profile}-1`, kind: profile === 'stress' ? 'high_water' : 'long_timer', ctxPct: profile === 'stress' ? 94 : 62, ctxTokens: profile === 'stress' ? 188_000 : 124_000, waitSec: 420, reason: 'Long background wait while cache is warm', ts: nowMs - 20_000 };
  if (autoCompact === 'off') {
    compactRequest = null;
  } else if (autoCompact === 'armed') {
    compactRequest = { id: 'cmp-armed-1', kind: 'long_timer', ctxPct: 68, ctxTokens: 136_000, waitSec: 600, reason: 'Long background wait while Prompt Cache is hot', ts: nowMs - 10_000 };
  } else if (autoCompact === 'running') {
    compactRequest = { id: 'cmp-running-1', kind: 'high_water', ctxPct: 86, ctxTokens: 172_000, waitSec: 300, reason: 'Context reached 86% high-water cap', ts: nowMs - 5_000 };
  }
  const compactStatus = { ok: true, request: compactRequest };
  const resumeState = { ok: true, interrupted: Boolean(resumeBanner || profile === 'stress'), lastIdx: 12, reason: 'mid_tool' };
  const hasVerifyLand = verifyLand === '1' || verifyLand === 'ready' || verifyLand === 'collision';
  const landingStatus = {
    ok: true, isLinkedWorktree: profile !== 'empty' || hasVerifyLand, repoRoot: primaryDir, worktreePath: primaryWt, branch: activeBranch,
    baseBranch: 'main', added: profile === 'stress' ? 184 : 42, deleted: profile === 'stress' ? 37 : 9, ahead: profile === 'stress' ? 7 : 3,
    behind: 0, dirtyCount: 0, filesChanged: profile === 'stress' ? 14 : 5, canLand: verifyLand !== 'collision', verificationState: 'passed',
    antiCheatAvailable: true, antiCheatPassed: true, headShortSha: 'a1b2c3d',
    collisions:
      verifyLand === 'collision' || profile === 'stress'
        ? [{ otherBranch: 'fix/other-parallel-branch', hasMergeConflict: verifyLand === 'collision', files: ['studio/styles/topbar-worktree.css'] }]
        : [],
  };
  const quotaGroups =
    profile === 'empty'
      ? []
      : [
          { displayName: 'Gemini', buckets: [{ displayName: '5h', window: '5h', remainingFraction: 0.72, resetTime: { seconds: String(nowSec + 10800) } }, { displayName: 'Weekly', window: 'weekly', remainingFraction: 0.64, resetTime: { seconds: String(nowSec + 345600) } }] },
          { displayName: 'Claude', buckets: [{ displayName: '5h', window: '5h', remainingFraction: profile === 'stress' ? 0.12 : 0.76, resetTime: { seconds: String(nowSec + 7200) } }, { displayName: 'Weekly', window: 'weekly', remainingFraction: profile === 'stress' ? 0.14 : 68 / 100, resetTime: { seconds: String(nowSec + 259200) } }] },
          { displayName: 'GPT (Pro)', source: 'codex', planType: 'Pro', buckets: [{ displayName: '5h', window: '5h', remainingFraction: 0.82, resetTime: { seconds: String(nowSec + 14400) } }, { displayName: 'Weekly', window: 'weekly', remainingFraction: 0.68, resetTime: { seconds: String(nowSec + 432000) } }] },
        ];
  const hasMetrics = profile !== 'empty', ctxLimit = 200_000, limitStr = '200k';
  const ctxTokens = !hasMetrics ? 0 : profile === 'stress' ? 188_000 : 84_000;
  const cachedTokens = !hasMetrics ? 0 : profile === 'stress' ? 142_000 : 62_000;
  const uncachedTokens = Math.max(0, ctxTokens - cachedTokens), remainTokens = Math.max(0, ctxLimit - ctxTokens);
  const ctxPct = !hasMetrics ? 0 : Math.round((ctxTokens / ctxLimit) * 100);
  const ctxTier = ctxPct >= 75 ? 'crit' : ctxPct >= 60 ? 'warn' : 'cool';
  const ctxClass = ctxPct >= 90 ? 'ag-ctx-crit' : ctxPct >= 75 ? 'ag-ctx-warn' : 'ag-ctx-ok';
  const lastCacheRate = ctxTokens > 0 ? Number(((cachedTokens / ctxTokens) * 100).toFixed(1)) : 0;
  const value = (normal, stress) => !hasMetrics ? 0 : profile === 'stress' ? stress : normal;
  const sessionCacheRate = value(71.2, 78.4), totalThink = value(12_400, 48_200), totalResp = value(19_600, 64_800);
  const totalOut = totalThink + totalResp;
  const ctxRatioStr = hasMetrics ? `${Math.round(ctxTokens / 1000)}k / ${limitStr}` : '';
  const displayTps = value(48, 18), ttft = value(1.1, 3.2);
  const calls = value(14, 88), turns = value(6, 29), childCalls = value(3, 16), compactions = value(2, 4);
  const metrics = {
    hasData: hasMetrics, cascadeId: cid,
    inlineHtml: hasMetrics ? `<span>${displayTps} tok/s</span><span class="ag-sep">·</span><span>TTFT ${ttft.toFixed(1)}s</span>` : '',
    tooltipHtml: '',
    stats: {
      ctx: ctxTokens, cached: cachedTokens, uncached: uncachedTokens, limit: ctxLimit, window: ctxLimit, limitStr, remain: remainTokens, pct: ctxPct,
      lastCacheRate, sessionCacheRate, cacheHitRate: lastCacheRate, turns, calls, compactions, totalThink, totalResp, totalOut, childCount: subChildren.length, childCalls, children: subChildren,
    },
    metrics: {
      displayTps, rawStreamTps: displayTps, e2eTps: displayTps, useStream: true, tps: displayTps, ttft, totDur: hasMetrics ? 4.8 : 0, outTok: hasMetrics ? 1850 : 0,
      ctx: ctxTokens, contextTokens: ctxTokens, ctxLimit, maxContextTokens: ctxLimit, window: ctxLimit, ctxLimitStr: limitStr, ctxRatioStr, ctxPct, pct: ctxPct, ctxClass, remainCtx: remainTokens,
      lastCacheRate, sessionCacheRate, cacheHitRate: lastCacheRate, compactionCount: compactions, turnSteps: hasMetrics ? 3 : 0, turnOut: hasMetrics ? 2400 : 0, turnDur: hasMetrics ? 5.2 : 0, totalThink, totalResp, totalOut, childCount: subChildren.length, childCalls, childOut: hasMetrics ? 6400 : 0,
    },
    latestStepPlan: stepPlan,
  };
  const speedText = hasMetrics ? `${displayTps} tok/s · TTFT ${ttft}s` : '';
  const studioPrefs = {
    ...DEFAULT_STUDIO_PREFS, appearanceWallpaper: wallpaper, appearanceWallpaperOpacity: opacity, appearanceWallpaperBlur: blur,
    appearanceWallpaperDim: dim, appearanceAccent: accent, appearanceRadiusScale: radius, opusGateMode: opusGate === 'off' ? 'off' : 'on',
    autoCompactMode: autoCompact === 'off' ? 'off' : 'semi',
    fleetVerifyMode: hasVerifyLand ? 'semi' : (opusGate || autoCompact) && !verifyLand ? 'off' : DEFAULT_STUDIO_PREFS.fleetVerifyMode,
    uiModules: {
      ...DEFAULT_STUDIO_PREFS.uiModules, i18n: lang === 'zh', claudeUxInlineUndo: true, claudeUxFolderStatus: true, claudeUxRecentSection: true,
      claudeUxOverviewPanel: true, claudeUxContextRing: true, claudeUxProjects: true, claudeUxCustomizations: true,
    },
  };
  return {
    cid, profile, platform, lang, subagents, overview, primaryDir, primaryWt, activeBranch, browserHole, opusGate, autoCompact, resumeBanner, verifyLand, narrowSplit, themeAttr, projects, worktrees, subChildren, summaries, byProject, sidebarIds, pinnedIds, byParent, usageDays, globalTotalTokens, byChat, anchorsStatus, guidelinesData, opusStatus, compactStatus, resumeState, landingStatus, quotaGroups, metrics, ctxPct, ctxTier, ctxRatioStr, speedText, studioPrefs,
  };
}

function buildHostStyles(sidebarW, narrowSplit = false) {
  const sbW = narrowSplit ? 196 : sidebarW, ovW = narrowSplit ? 228 : 304, auxW = narrowSplit ? 196 : 340;
  const auxMinW = narrowSplit ? 180 : 280;
  return `
  :root{--background:#fff;--foreground:#1c1c1a;--card:#fff;--card-foreground:#1c1c1a;--popover:#fff;--popover-foreground:#1c1c1a;--sidebar:#f9f9f8;--sidebar-foreground:#1c1c1a;--sidebar-secondary:#ecece9;--sidebar-muted:#f2f2ef;--muted:#f4f4f1;--muted-foreground:#6e6d68;--secondary:#f3f3ef;--secondary-foreground:#2e2e2b;--border:rgba(28,28,26,.12);--accent:#f0f0ec;--primary:#2f75c3;--primary-foreground:#fff;--shell-canvas:#f9f9f8;--font-sans:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",system-ui,sans-serif;--font-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;}
  html.dark,html[data-ag-theme-mode="dark"]{--background:#212120;--foreground:#ecece8;--card:#262624;--card-foreground:#ecece8;--popover:#2a2a28;--popover-foreground:#ecece8;--sidebar:#1a1a19;--sidebar-foreground:#ecece8;--sidebar-secondary:#2b2b29;--sidebar-muted:#242422;--muted:#2a2a28;--muted-foreground:#9a9994;--secondary:#2b2b29;--secondary-foreground:#d8d8d2;--border:rgba(255,255,255,.12);--accent:#30302d;--primary:#60a5fa;--primary-foreground:#111110;--shell-canvas:#1a1a19;}
  *{box-sizing:border-box;}
  html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:var(--background);color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5;}
  #root{width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden;background:var(--shell-canvas);}
  .agy-shell,.agy-inset-shell{width:100%;height:100%;display:flex;flex:1;min-height:0;min-width:0;overflow:hidden;background:var(--shell-canvas);}
  .bg-sidebar{background:var(--sidebar);color:var(--sidebar-foreground);}
  .host-win-topbar{height:30px;min-height:30px;width:100%;display:flex;align-items:center;padding:0 12px;font-size:12px;color:var(--muted-foreground);border-bottom:1px solid var(--border);flex-shrink:0;}
  .host-app-shell{flex:1;min-height:0;width:100%;display:flex;overflow:hidden;position:relative;}
  .host-sb-track{width:${sbW}px;min-width:${sbW}px;max-width:${sbW}px;height:100%;overflow:hidden;border-right:1px solid var(--border);transition:width .5s cubic-bezier(.16,1,.3,1);flex-shrink:0;}
  .host-left-sidebar{width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden;padding:10px 8px;gap:6px;}
  .host-nav-group{display:flex;flex-direction:column;gap:2px;flex-shrink:0;}
  .host-nav-btn{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 8px;border:none;border-radius:7px;background:transparent;color:var(--sidebar-foreground);font-size:13px;text-align:left;cursor:pointer;}
  .host-nav-btn:hover{background:var(--sidebar-muted);}
  .host-sb-scroll{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;display:flex;flex-direction:column;gap:4px;}
  .host-sec-hdr{display:flex;align-items:center;justify-content:space-between;padding:4px 8px;font-size:11.5px;font-weight:600;color:var(--muted-foreground);}
  .host-sec-hdr button{border:none;background:transparent;color:var(--sidebar-foreground);cursor:pointer;padding:0 4px;border-radius:4px;font-size:12px;line-height:1;}
  .host-sb-row{display:flex;align-items:center;justify-content:space-between;gap:6px;height:30px;padding:0 8px;border-radius:7px;position:relative;}
  .host-sb-row[data-selected="true"]{background:var(--sidebar-secondary);}
  .host-sb-link{flex:1;min-width:0;display:flex;align-items:center;color:inherit;text-decoration:none;font-size:12.5px;}
  .truncate{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}.min-w-0{min-width:0;}.flex{display:flex;}.flex-col{display:flex;flex-direction:column;}.flex-1{flex:1;min-width:0;}.w-full{width:100%;}.h-full{height:100%;}.relative{position:relative;}.overflow-y-auto{overflow-y:auto;}
  .host-proj-hdr{border:none;padding:4px 8px;font-size:12px;font-weight:600;color:var(--muted-foreground);text-align:left;cursor:pointer;}
  [data-testid="aux-pane-split"]{flex:1;min-width:0;display:flex;height:100%;overflow:hidden;}
  [data-main-content-body]{flex:1;min-width:0;display:flex;flex-direction:column;height:100%;overflow:hidden;background:var(--background);}
  .host-titlebar{height:44px;min-height:44px;padding:0 12px;display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid var(--border);flex-shrink:0;background:var(--background);}
  .host-titlebar-left{flex:1;min-width:0;display:flex;align-items:center;gap:8px;overflow:hidden;}
  [data-testid="pane-titlebar-toolbar"]{display:flex;align-items:center;gap:6px;flex-shrink:0;}
  .host-tb-btn{height:26px;padding:0 8px;border-radius:6px;border:1px solid var(--border);background:var(--card);color:var(--foreground);font-size:12px;white-space:nowrap;cursor:pointer;}
  [data-testid="conversation-view"]{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;}
  [data-autoscroll-overlay-host]{flex:1;min-height:0;position:relative;overflow:hidden;display:flex;flex-direction:column;}
  [data-testid="autoscroll-viewport"]{flex:1;min-height:0;overflow-y:auto;padding:${narrowSplit ? '12px 12px' : '18px 24px'};display:flex;flex-direction:column;gap:16px;}
  [data-testid="user-input-step"]{display:flex;justify-content:flex-end;}
  [data-testid="user-message-bubble"]{max-width:78%;padding:10px 14px;border-radius:12px;background:var(--secondary);color:var(--foreground);display:flex;flex-direction:column;gap:8px;}
  .host-revert-btn{align-self:flex-end;font-size:11.5px;padding:3px 8px;border-radius:6px;border:1px solid var(--border);background:var(--card);color:var(--muted-foreground);cursor:pointer;}
  [data-testid="agent-response"]{display:flex;flex-direction:column;gap:10px;max-width:780px;}
  [data-markdown-root] pre{margin:0;padding:10px 12px;border-radius:9px;border:1px solid var(--border);background:var(--muted);color:var(--foreground);font-family:var(--font-mono);font-size:12px;line-height:1.45;overflow-x:auto;}
  [data-testid="step-plan"]{padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:var(--card);font-size:12.5px;}
  .host-composer-shell{padding:${narrowSplit ? '6px 8px 10px' : '8px 16px 14px'};display:flex;flex-direction:column;align-items:center;flex-shrink:0;}
  #antigravity\\.agentSidePanelInputBox{width:100%;max-width:780px;border-radius:14px;border:1px solid var(--border);background:var(--card);padding:10px 12px 8px;display:flex;flex-direction:column;gap:8px;}
  [data-lexical-editor="true"]{min-height:36px;max-height:120px;overflow-y:auto;outline:none;font-size:13.5px;color:var(--foreground);}
  .agy-composer-footer{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-width:0;}
  .agy-composer-footer>div:first-child,.agy-composer-footer>div:last-child{display:flex;align-items:center;gap:6px;min-width:0;}
  .host-footer-btn{height:26px;padding:0 8px;border-radius:7px;border:1px solid var(--border);background:var(--muted);color:var(--foreground);font-size:12px;line-height:1;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;}
  .host-footer-btn[data-testid="voice-start-button"],.host-footer-btn[data-testid="input-send-button"]{padding:0;font-size:11px;}
  .host-aux-pane{width:${auxW}px;min-width:${auxMinW}px;max-width:44%;border-left:1px solid var(--border);background:var(--background);display:flex;flex-direction:column;overflow:hidden;flex-shrink:0;}
  [data-testid="subagent-tab-sidebar"]{display:flex;gap:6px;padding:8px;border-bottom:1px solid var(--border);overflow-x:auto;flex-shrink:0;}
  .host-sub-node{height:26px;padding:0 8px;border-radius:6px;border:1px solid var(--border);background:var(--card);color:var(--foreground);font-size:11.5px;white-space:nowrap;cursor:pointer;}
  [data-testid="subagent-tab-conversation"]{flex:1;min-height:0;display:flex;flex-direction:column;padding:12px;justify-content:space-between;}
  [data-testid="subagent-tab-composer"]{border:1px solid var(--border);border-radius:10px;padding:8px;background:var(--card);}
  [data-testid="overview-panel-host"]{width:${ovW}px;min-width:${ovW}px;max-width:${ovW}px;height:100%;border-left:1px solid var(--border);display:flex;flex-direction:column;overflow:hidden;flex-shrink:0;}
  [data-testid="overview-panel-host-sibling"]{background:var(--sidebar);}
  [data-testid="overview-panel"]{width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden;}
  .host-ov-hdr{height:44px;padding:0 12px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--border);flex-shrink:0;font-size:13px;font-weight:600;}
  .host-ov-hdr-actions{display:flex;align-items:center;gap:6px;}
  .host-ov-scroll{flex:1;min-height:0;padding:12px;display:flex;flex-direction:column;gap:10px;}
  .host-ov-shortcuts{display:flex;gap:6px;}
  .host-ov-sc-btn{flex:1;height:28px;border-radius:7px;border:1px solid var(--border);background:var(--card);color:var(--foreground);font-size:11.5px;cursor:pointer;}
  .host-settings-dialog{position:fixed;inset:48px 64px;z-index:40;display:flex;border-radius:14px;border:1px solid var(--border);background:var(--background);overflow:hidden;box-shadow:0 16px 48px rgba(0,0,0,.22);}
  [data-testid="settings-sidebar"]{width:210px;padding:12px 8px;border-right:1px solid var(--border);background:var(--sidebar);display:flex;flex-direction:column;gap:4px;flex-shrink:0;}
  .host-settings-right{flex:1;min-width:0;display:flex;flex-direction:column;overflow:hidden;}
  .host-settings-right-inner{flex:1;min-width:0;overflow-y:auto;padding:18px 22px;}`;
}

function buildBootstrapScript(fixture, view) {
  return `(function(){
const F=${safeJson(fixture)},VIEW=${safeJson(view)};
const WP_PRESETS=${safeJson(WALLPAPER_PRESET_MAP)};
const LEGACY=${safeJson(LEGACY_RPC_ALIASES)};
try{history.replaceState(null,'','/c/'+encodeURIComponent(F.cid)+(F.subagents?'?tab=subagent_convo__sub-1':''));}catch{}
try{localStorage.clear();if(F.quotaGroups.length)localStorage.setItem('ag_claude_ux_quota_cache_v1',JSON.stringify({tierName:'Ultra',accountKey:'e2e-tester',groups:F.quotaGroups}));}catch{}
const rpcLog=[];window.__e2eRpcLog=rpcLog;window.__e2eCleanups=[];
window.__ag_last_metrics=F.metrics;
window.__agRequestMetrics=()=>{};
let prefs=structuredClone(F.studioPrefs);
let customWallpaperDataUrl='';
let opusState=structuredClone(F.opusStatus);
let compactState=structuredClone(F.compactStatus);
let anchorsState=structuredClone(F.anchorsStatus);
let guidelinesState=structuredClone(F.guidelinesData);
let updateJob={inProgress:false};
let updateLastCheck=null;
let aiSuggState={enabled:true,autoRefresh:true,model:'gemini-3.8-flash',baseUrl:'https://generativelanguage.googleapis.com',hasApiKey:true,apiKeySource:'config',apiKeyMask:'AIza...fake'};
let gitPolicyState={
  guardActive:true,pluginInstalled:true,hookNode:{ok:true,pinned:true,nodeBin:'/usr/local/bin/node'},denyCount24h:2,
  policy:{defaultMode:'protect-main',blockForcePushProtected:true,blockPushTags:false,projects:{}},
  projectsSummary:[
    {id:'proj-1',name:'AGY Studio',dirPath:F.primaryDir,mode:'worktree-only',localGuardrailActive:true,remoteKill:'guarded'},
    {id:'proj-2',name:'Multimodal Eval',dirPath:(F.platform==='win32'?'C:/Users/tester/Developer':'/Users/tester/Developer')+'/mm-eval',mode:'protect-main',overrideMode:'protect-main',localGuardrailActive:false,remoteKill:'guarded'}
  ],
  staleProjects:[],
  recentEvents:[
    {repoName:'AGY Studio',mode:'worktree-only',ts:Date.now()-1800000,reason:'Blocked direct commit on protected branch main'},
    {repoName:'Multimodal Eval',mode:'protect-main',ts:Date.now()-7200000,reason:'Blocked force-push targeting origin/main'}
  ]
};
let codexState={
  codexAvailable:true,codexVersion:'codex 0.42.0',isThirdPartyRelay:false,provider:'openai',
  transport:{providerId:'openai',baseUrl:''},
  channel:{authMode:'oauth',model:'gpt-6.2-sol',reasoningEffort:'high',baseUrl:'',providerId:'openai',savedRelayBaseUrl:'https://relay.example.com/v1',savedRelayProviderId:'custom_relay',hasOauthCredential:true,hasApiKeyCredential:true},
  officialQuota:{available:true,planType:'Pro',primary:{remainingPct:82,resetsAt:Math.floor(Date.now()/1000)+14400},secondary:{remainingPct:68,resetsAt:Math.floor(Date.now()/1000)+432000}},
  telemetry:{last7dRuns:12,last7dEstimatedUsd:1.85}
};
let remoteState={
  activeDeviceCount:2,revokedDeviceCount:1,hostCount:1,gatewayFingerprint:'e2e000001234567890abcdef',
  detectedLanIps:['192.0.2.10'],
  config:{enabled:true,port:18791,transport:'loopback',allowedHosts:['127.0.0.1','localhost'],allowedOrigins:[],cfAccessTeamDomain:'',cfAccessAud:'',tailscaleAllowedUsers:[],allowLocalPairingWithoutEdge:true,androidIncludeUaTag:false,androidUaTag:''},
  gateway:{running:true,port:18791,healthStatus:'ok'},
  tunnel:{ready:true,reachable:true,readyConnections:4,protocol:'quic',lastRestartAt:Date.now()-3600000,lastRestartReason:'config_reload'},
  devices:[
    {deviceId:'dev-1',name:'Pixel 9 Pro (E2E)',role:'steer',lastSeenAt:Date.now()-60000},
    {deviceId:'dev-2',name:'iPad Pro (E2E)',role:'observe',lastSeenAt:Date.now()-300000}
  ]
};
let convWorktreeBindings=F.profile==='empty'&&!F.verifyLand?{}:{[F.cid]:{cid:F.cid,repoRoot:F.primaryDir,worktreePath:F.primaryWt,branch:F.activeBranch,source:'manual'}};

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
const quotaSvc={userTier:{id:'ultra',name:'Google AI Ultra'},email:'e2e@example.com',retrieveUserQuotaSummary:async()=>({groups:F.quotaGroups.filter((g)=>g.source!=='codex')})};
const fiber={memoizedProps:{store,sidebarStore:store,sidebarRouter:router,sidebarActions:sbActs,sidebarGroups:F.projects.map((p)=>({id:p.id,label:p.name,conversationIds:F.byProject[p.id]||[]})),value:{store,navigate:router.navigate,state:router.state,quotaSvc,core:{projectManagementService:pmSvc,quotaSvc}}},dependencies:{firstContext:{memoizedValue:{store,navigate:router.navigate,state:router.state,quotaSvc,core:{projectManagementService:pmSvc,quotaSvc},stepHandler:{openConversation:()=>{}}},next:null}},return:null};
const bind=(el,f)=>{if(el)el.__reactFiber$e2e=f;};
[document.getElementById('root'),document.getElementById('root')?.firstElementChild,document.querySelector('[data-testid="conversation-list-sidebar"]'),document.querySelector('[data-testid="sidebar-navigation-items"]'),document.getElementById('antigravity.agentSidePanelInputBox'),...document.querySelectorAll('.bg-sidebar')].forEach((n)=>bind(n,fiber));
if(ovHost)bind(ovHost,{memoizedProps:{value:{breakpoint:F.overview?'large':'small',presentation:F.overview?'side-panel':'dropdown',cascadeId:F.cid,hydrated:true}},return:fiber});

const modelBtn=document.querySelector('button[data-testid="model-selector-trigger"]');
if(modelBtn){
  const variants=(name,id,levels)=>levels.map(level=>({label:name+' ('+level+')',modelId:id+'-'+level.toLowerCase()}));
  const modelOptions=[
    ...variants('Gemini 4 Neon','gemini-4-neon',['Low','Medium','High','XHigh']),
    ...variants('Claude Opus 5.5','claude-opus-5-5',['Medium','High']),
    ...variants('Gemini 4 Carbon','gemini-4-carbon',['High']),...variants('Gemini 4 Hydrogen','gemini-4-hydrogen',['High'])
  ];
  const modelSelector={
    placement:'footer',conversationId:F.cid,selectedModel:modelOptions[2],modelOptions,
    setSelectedModel(opt){
      if(!opt||!opt.label)return;
      const found=modelOptions.find((m)=>m.label===opt.label)||opt;
      modelSelector.selectedModel=found;
      modelBtn.textContent=found.label;
    },
  };
  bind(modelBtn,{memoizedProps:modelSelector,return:fiber});
}

const revBtn=document.querySelector('button[data-testid="revert-button"]');
if(revBtn){let convOnly=false;bind(revBtn,{memoizedProps:{cascadeId:F.cid,userStepIndex:1,items:[{chunk:{case:'text',value:F.lang==='zh'?'请对 AGY Studio 桌面端注入 UI 执行并行真 Chrome 布局、对比度与层级巡检。':'Run a parallel real-Chrome UI audit for layout, contrast, and z-index stacking.'}}],revertState:{canRevert:true,revertPreviewState:{conversationOnlyRevertEnabled:true,get conversationOnly(){return convOnly;},setConversationOnly(v){convOnly=Boolean(v);},revert:async()=>true}}},dependencies:{firstContext:{memoizedValue:{stepHandler:{getRevertPreviews:async()=>[{fileUri:'file:///Users/tester/Developer/agy-studio-demo/studio/styles/overview-usage.css'},{fileUri:'file:///Users/tester/Developer/agy-studio-demo/studio/styles/studio-settings.css'},{fileUri:'file:///Users/tester/Developer/agy-studio-demo/desktop/modules/autonomy-pill.mjs'}],revertToIndex:async()=>true},inputBoxRef:{current:{lexicalRef:{current:{getRootElement:()=>document.querySelector('[data-lexical-editor="true"]')}},getMediaAttachments:()=>[],submit:()=>{}}}},next:null}},return:fiber});}

const addCtxBtn=document.querySelector('[data-testid="add-context-button"]');
if(addCtxBtn){
  let addCtxOpen=false,addCtxMenu=null,addCtxSentinels=[];
  const inRect=(r,x,y)=>Boolean(r&&r.width>0&&r.height>0&&x>=r.left&&x<=r.right&&y>=r.top&&y<=r.bottom);
  const closeAddCtx=()=>{
    if(!addCtxOpen)return;
    addCtxOpen=false;
    addCtxBtn.setAttribute('aria-expanded','false');
    addCtxBtn.removeAttribute('data-popup-open');
    for(const n of addCtxSentinels)n.remove();
    addCtxSentinels=[];
    if(addCtxMenu){addCtxMenu.remove();addCtxMenu=null;}
  };
  const openAddCtx=()=>{
    if(addCtxOpen||!addCtxBtn.parentElement)return;
    addCtxOpen=true;
    addCtxBtn.setAttribute('aria-expanded','true');
    addCtxBtn.setAttribute('data-popup-open','');
    const mkGuard=()=>{
      const s=document.createElement('span');
      s.setAttribute('aria-hidden','true');s.setAttribute('tabindex','0');s.setAttribute('data-base-ui-focus-guard','');
      s.setAttribute('style','clip-path:inset(50%);overflow:hidden;white-space:nowrap;border:0;padding:0;width:1px;height:1px;margin:-1px;position:fixed;top:0;left:0');
      return s;
    };
    const g1=mkGuard(),g2=mkGuard();
    const owns=document.createElement('span');
    owns.setAttribute('aria-owns','e2e-add-ctx-menu');
    owns.setAttribute('style','clip-path:inset(50%);position:fixed;top:0;left:0');
    addCtxBtn.parentElement.append(g1,g2,owns);
    addCtxSentinels=[g1,g2,owns];
    const br=addCtxBtn.getBoundingClientRect();
    const menu=document.createElement('div');
    menu.id='e2e-add-ctx-menu';menu.setAttribute('role','menu');
    const left=Math.max(8,Math.min(Math.round(br.left),Math.max(8,window.innerWidth-194)));
    const bottom=Math.max(8,Math.round(window.innerHeight-br.top+6));
    menu.setAttribute('style','position:fixed;z-index:6000;width:186px;padding:6px;background:var(--card,#fff);border:1px solid var(--border);border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.18);left:'+left+'px;bottom:'+bottom+'px');
    for(const label of (F.lang==='zh'?['添加文件或文件夹','添加网页链接']:['Add files or folders','Add web link'])){
      const item=document.createElement('button');
      item.type='button';item.setAttribute('role','menuitem');
      item.setAttribute('style','display:block;width:100%;text-align:left;padding:6px 8px;border:none;border-radius:6px;background:transparent;color:var(--foreground);font-size:12px;cursor:pointer');
      item.textContent=label;
      menu.appendChild(item);
    }
    document.body.appendChild(menu);
    addCtxMenu=menu;
  };
  addCtxBtn.addEventListener('mousedown',(e)=>{if(e.button!==0)return;if(!addCtxOpen)openAddCtx();});
  document.addEventListener('mouseup',(e)=>{
    if(!addCtxOpen)return;
    const br=addCtxBtn.getBoundingClientRect(),mr=addCtxMenu?addCtxMenu.getBoundingClientRect():null;
    if(!inRect(br,e.clientX,e.clientY)&&!inRect(mr,e.clientX,e.clientY))closeAddCtx();
  });
  document.addEventListener('keydown',(e)=>{if(addCtxOpen&&e.key==='Escape')closeAddCtx();});
}

const versionInfo={
  ok:true,local:{version:'2.6.0',channel:'stable',releaseTag:'v2.6.0',shortSha:'a1b2c3d'},eligibility:{canSelfUpdate:true},
  releasePageUrl:'https://github.com/LiWithDream/agy-studio/releases/tag/v2.7.0',
  manualCommand:'curl -fsSL https://raw.githubusercontent.com/LiWithDream/agy-studio/main/install.sh | sh',
};
window.__agProjectCall=async function(rawAction,payload={}){
  const action=LEGACY[rawAction]||rawAction;rpcLog.push({action,payload,ts:Date.now()});
  switch(action){
    case 'studio.appearance.get':{
      const hasCustom=Boolean(customWallpaperDataUrl);
      if(payload?.includeAllPresets)return{ok:true,hasCustom,customDataUrl:customWallpaperDataUrl||'',presets:Object.entries(WP_PRESETS).map(([id,dataUrl])=>({id,dataUrl}))};
      const id=String(payload?.id||'').trim(),dataUrl=id==='custom'?customWallpaperDataUrl:WP_PRESETS[id];
      return dataUrl?{ok:true,id,hasCustom,dataUrl}:{ok:false,found:false,hasCustom,error:'wallpaper_not_found'};
    }
    case 'studio.appearance.upload':{
      const url=typeof payload?.dataUrl==='string'&&payload.dataUrl?payload.dataUrl:WP_PRESETS['wp-01'];
      customWallpaperDataUrl=url;
      return{ok:true,hasCustom:true,dataUrl:customWallpaperDataUrl};
    }
    case 'studio.appearance.clear':{
      customWallpaperDataUrl='';
      return{ok:true,hasCustom:false};
    }
    case 'studio.usage.get':return{ok:true,generatedAt:new Date().toISOString(),globalTotalTokens:F.globalTotalTokens,days:F.usageDays,undated:{requests:0,uncached:0,cacheRead:0,cacheWrite:0,output:0},byChat:F.byChat,byProject:Object.fromEntries(F.projects.map((p,i)=>[p.id,{totalTokens:Math.max(150000,Math.round(F.globalTotalTokens/(i+2))),requests:24+i*5}]))};
    case 'opus.status.get':return structuredClone(opusState);
    case 'opus.handoff.build':return{ok:true,swarmPrompt:'/swarm review current worktree diff'};
    case 'opus.boostHandoff.build':return{ok:true,brief:'Investigate persistent test failure in UI E2E scenario.'};
    case 'opus.plugin.sync':case 'opus.quota.save':case 'fleet.plugin.sync':return{ok:true};
    case 'compact.status.get':return structuredClone(compactState);
    case 'compact.request.claim':return{ok:true,matched:Boolean(compactState.request),claimToken:'e2e-claim-1'};
    case 'compact.request.commit':case 'compact.request.dismiss':compactState={ok:true,request:null};return{ok:true,matched:true};
    case 'compact.request.release':case 'compact.plugin.sync':return{ok:true,matched:true};
    case 'anchors.status.get':return structuredClone(anchorsState);
    case 'anchors.handoff.create':return{ok:true,mode:'created',handoffPrompt:'# Milestone Handoff',newConversationId:'22222222-3333-4444-5555-666666666666',fallbackTitle:'UI E2E Milestone Continuation'};
    case 'anchors.plugin.sync':case 'anchors.retiredFiles.cleanup':return{ok:true};
    case 'studio.guidelines.get':return structuredClone(guidelinesState);
    case 'studio.guidelines.save':case 'studio.guidelines.dismiss':{
      const pid=String(payload?.proposalId||'');
      if(pid){
        anchorsState={...anchorsState,pendingProposals:(anchorsState.pendingProposals||[]).filter((p)=>p.proposalId!==pid)};
        guidelinesState={...guidelinesState,pendingProposals:(guidelinesState.pendingProposals||[]).filter((p)=>p.proposalId!==pid)};
      }
      return{ok:true};
    }
    case 'studio.guidelines.undo':{
      const nid=String(payload?.noteId||'');
      if(nid){
        if(anchorsState.recentMemoryNote?.noteId===nid)anchorsState={...anchorsState,recentMemoryNote:null};
        const nextNotes=(guidelinesState.recentNotes||[]).filter((n)=>n.noteId!==nid);
        guidelinesState={...guidelinesState,recentNotes:nextNotes,memory:guidelinesState.memory?{...guidelinesState.memory,recentNotes:nextNotes,topicCount:nextNotes.length}:null};
      }
      return{ok:true};
    }
    case 'studio.fastIo.sync':return{ok:true,installed:payload?.enabled!==false};
    case 'conversation.resumeState.get':return structuredClone(F.resumeState);
    case 'conversation.maintOutcome.get':return{ok:true,cascadeId:payload?.cascadeId||F.cid,status:'clean',reason:'marker_clean'};
    case 'conversation.backgroundTasks.get':return{ok:true,tasks:[]};
    case 'conversation.subagentMetrics.get':{const stale=payload?.cascadeId==='sub-5';return{ok:true,hasData:true,modelName:'Claude Opus 5.5',effort:'High',contextTokens:128000,maxContextTokens:200000,pct:64,tps:38,ttft:1.4,llmRunning:!stale,running:true,activeBgCount:2,state:stale?'stale':'running',bgTasks:[{toolName:'run_command',detail:'npm run test:invariants',elapsedMs:95000,silentMs:stale?240000:12000,effectiveStaleMs:180000,isStale:stale}]};}
    case 'git.worktreeBindings.get':return{ok:true,entries:structuredClone(convWorktreeBindings)};
    case 'git.worktreeBinding.set':if(payload?.cid)convWorktreeBindings[payload.cid]={...payload};return{ok:true,entries:convWorktreeBindings};
    case 'git.worktree.list':return{ok:true,mainDirPath:F.primaryDir,worktrees:F.worktrees};
    case 'git.landingStatus.get':return structuredClone(F.landingStatus);
    case 'git.remoteStatus.get':{
      const dir=String(payload?.dirPath||F.primaryDir);
      const isMain=dir===F.primaryDir;
      return{
        ok:true,dirPath:dir,mainDirPath:dir,hasGit:true,hasRemote:isMain,branch:isMain?'dev':'main',
        remoteUrl:isMain?'https://github.com/LiWithDream/agy-studio':'',
        remoteLabel:isMain?'LiWithDream/agy-studio':'',
        githubRepo:isMain?'LiWithDream/agy-studio':'',
        dirtyCount:0,ahead:0,behind:isMain&&F.profile!=='empty'?3:0,
        incomingCommits:isMain&&F.profile!=='empty'&&payload?.mode!=='light'?[
          {hash:'6e3364e2',author:'LiWithDream',subject:'feat(workflow): tri-model rigor and guardrails',relTime:'2 hours ago'},
          {hash:'eac00c95',author:'LiWithDream',subject:'feat(anchors): scope rule approval to global rules',relTime:'4 hours ago'},
        ]:[],
        staleRemote:false,probeError:'',
        prs:isMain&&F.profile!=='empty'?[
          {number:14,title:'fix(remote): improve mobile composer stability',author:'contributor',headRefName:'fix/mobile-composer',baseRefName:'dev',isDraft:false,reviewDecision:'REVIEW_REQUIRED',updatedAt:'2026-12-22T01:00:00Z',url:'https://github.com/LiWithDream/agy-studio/pull/14'},
        ]:[],
        openPrCount:isMain&&F.profile!=='empty'?1:0,
        prsAvailable:isMain,prReason:isMain?'':'no_remote',fetchedAt:Date.now(),
      };
    }
    case 'git.policy.get':return{ok:true,...structuredClone(gitPolicyState)};
    case 'git.policy.set':{
      if(payload?.defaultMode)gitPolicyState.policy.defaultMode=payload.defaultMode;
      if(typeof payload?.blockForcePushProtected==='boolean')gitPolicyState.policy.blockForcePushProtected=payload.blockForcePushProtected;
      if(typeof payload?.blockPushTags==='boolean')gitPolicyState.policy.blockPushTags=payload.blockPushTags;
      if(payload?.dirPath){
        gitPolicyState.projectsSummary=gitPolicyState.projectsSummary.map((pr)=>{
          if(pr.dirPath!==payload.dirPath)return pr;
          const next={...pr};
          if(payload.mode!==undefined){next.overrideMode=payload.mode==='default'?'':payload.mode;next.mode=payload.mode==='default'?gitPolicyState.policy.defaultMode:payload.mode;}
          if(payload.remoteKill!==undefined)next.remoteKill=payload.remoteKill;
          return next;
        });
      }
      if(payload?.pruneStale)gitPolicyState.staleProjects=[];
      return{ok:true,...structuredClone(gitPolicyState)};
    }
    case 'git.plugin.sync':return{ok:true,guardActive:true};
    case 'project.workspace.read':return{ok:true,dirPath:payload?.dirPath||F.primaryDir,mainDirPath:F.primaryDir,activeWorktreePath:F.primaryWt,branch:F.activeBranch,remoteUrl:'https://github.com/LiWithDream/agy-studio',remoteLabel:'LiWithDream/agy-studio',worktrees:F.worktrees,workflowPolicy:{mode:'protect-main',gitState:'ready',localGuardrailActive:true},git:{branch:F.activeBranch,ahead:3,dirtyCount:2,recentCommits:[{hash:'a1b2c3d',subject:'feat(ui-e2e): add parallel real-Chrome desktop harness',author:'Dev',age:'2h ago'},{hash:'d4e5f6a',subject:'fix(overview): align usage bar legend colors',author:'Dev',age:'1d ago'}]}};
    case 'project.context.read':return{ok:true,instructions:'# Project Instructions\\nAlways verify layout overflow, dark contrast, and z-index stacking in real Chrome.',files:[{relPath:'AGENTS.md',name:'AGENTS.md',absPath:F.primaryDir+'/AGENTS.md',bytes:4820},{relPath:'CHANGELOG.md',name:'CHANGELOG.md',absPath:F.primaryDir+'/CHANGELOG.md',bytes:12400}],extraFolders:[]};
    case 'project.context.list':return{ok:true,items:[]};
    case 'project.suggestionsConfig.get':return{ok:true,...aiSuggState};
    case 'project.suggestionsConfig.save':{
      if(payload?.clearApiKey){aiSuggState={...aiSuggState,hasApiKey:false,apiKeySource:'none',apiKeyMask:''};}
      else{
        if(typeof payload?.enabled==='boolean')aiSuggState.enabled=payload.enabled;
        if(typeof payload?.autoRefresh==='boolean')aiSuggState.autoRefresh=payload.autoRefresh;
        if(payload?.model)aiSuggState.model=String(payload.model);
        if(payload?.baseUrl)aiSuggState.baseUrl=String(payload.baseUrl);
        if(payload?.apiKey){aiSuggState.hasApiKey=true;aiSuggState.apiKeySource='config';aiSuggState.apiKeyMask='AIza...fake';}
      }
      return{ok:true,...aiSuggState};
    }
    case 'project.suggestionsConfig.test':return{ok:true,latencyMs:142,model:aiSuggState.model};
    case 'studio.prefs.get':return{ok:true,prefs};
    case 'studio.prefs.save':{
      if(payload&&typeof payload==='object'){
        const patch=payload.patch||payload.prefs||payload;
        prefs={...prefs,...patch};
        window.ctx.studioPrefs=prefs;
      }
      return{ok:true,prefs};
    }
    case 'studio.uiPrefs.save':{
      if(payload&&typeof payload==='object'){
        const patch=payload.modules||payload.patch||payload;
        prefs.uiModules={...(prefs.uiModules||{}),...patch};
        window.ctx.modules={...prefs.uiModules};
      }
      return{ok:true,prefs};
    }
    case 'studio.version.get':case 'studio.update.get':return {...structuredClone(versionInfo),status:updateJob,lastCheck:updateLastCheck};
    case 'studio.update.check':{
      updateLastCheck={...structuredClone(versionInfo),check:{
        updateAvailable:true,channel:'stable',latestVersion:'2.7.0',latestTag:'v2.7.0',releasePageUrl:versionInfo.releasePageUrl,
        notes:['Desktop Appearance Studio v2 True Glass','Expanded 40-scenario real-Chrome UI E2E coverage'],
      }};
      return structuredClone(updateLastCheck);
    }
    case 'studio.update.start':{
      updateJob={inProgress:true,phase:'downloading',toVersion:'2.7.0'};
      return{ok:true,started:true,status:updateJob};
    }
    case 'codex.status':return{ok:true,...structuredClone(codexState)};
    case 'codex.config.save':{
      const ch={...codexState.channel};
      if(payload?.authMode)ch.authMode=payload.authMode;
      if(payload?.model)ch.model=payload.model;
      if(payload?.reasoningEffort)ch.reasoningEffort=payload.reasoningEffort;
      if(payload?.baseUrl!==undefined)ch.baseUrl=String(payload.baseUrl||'');
      if(payload?.apiKey)ch.hasApiKeyCredential=true;
      const isRelay=ch.authMode==='api_key'&&Boolean(ch.baseUrl);
      codexState={...codexState,channel:ch,isThirdPartyRelay:isRelay,provider:isRelay?'custom_relay':'openai'};
      return{ok:true,status:structuredClone(codexState)};
    }
    case 'codex.login.start':return{ok:true,loginUrl:'https://auth.openai.com/e2e-mock-oauth',status:structuredClone(codexState)};
    case 'codex.plugin.sync':return{ok:true};
    case 'remote.status.get':return{ok:true,...structuredClone(remoteState)};
    case 'remote.config.save':{
      remoteState={
        ...remoteState,
        config:{...remoteState.config,...(payload&&typeof payload==='object'?payload:{})},
        gateway:{...remoteState.gateway,running:payload?.enabled!==undefined?Boolean(payload.enabled):remoteState.config.enabled,port:Number(payload?.port||remoteState.config.port||18791)},
      };
      return{ok:true,...structuredClone(remoteState)};
    }
    case 'remote.pairing.create':return{
      ok:true,
      code:'AGY-8492-E2E',
      pairingUrl:'http://127.0.0.1:'+(remoteState.config.port||18791)+'/pair#code=AGY-8492-E2E',
      role:payload?.role||'observe',
      expiresAt:Date.now()+(Number(payload?.ttlSec)||120)*1000,
    };
    case 'remote.device.revoke':{
      remoteState.devices=remoteState.devices.filter((d)=>d.deviceId!==payload?.deviceId);
      remoteState.activeDeviceCount=remoteState.devices.length;
      remoteState.revokedDeviceCount=(remoteState.revokedDeviceCount||0)+1;
      return{ok:true,...structuredClone(remoteState)};
    }
    case 'remote.deviceRole.update':{
      remoteState.devices=remoteState.devices.map((d)=>d.deviceId===payload?.deviceId?{...d,role:payload.role}:d);
      return{ok:true,...structuredClone(remoteState)};
    }
    case 'remote.diagnostics.run':return{ok:true,items:[]};
    case 'studio.overview.get':return{ok:true,workspace:{dirPath:F.primaryDir,worktreePath:F.profile==='empty'?F.primaryDir:F.primaryWt,isWorktree:F.profile!=='empty',name:'AGY Studio',git:{branch:F.activeBranch,added:42,deleted:9,changedFiles:2}},rules:[],skills:{total:0,userCount:0,items:[]},agents:{total:0,items:[]},connectors:[]};
    default:return{ok:true};
  }
};
window.__e2eHarnessView=VIEW;window.__e2eHarnessFixture=F;
})();`;
}

function renderHarnessHtml(options) {
  const { platform, theme, lang, profile, view, subagents, overview, browserHole, narrowSplit, themeAttr } = options;
  const isDark = theme === 'dark', isWin = platform === 'win32', f = buildProfileFixture(options);
  const localize = (zh, en) => lang === 'zh' ? zh : en;
  const sidebarW = isWin ? 256 : 260;
  const shortcutPrefix = isWin ? 'Ctrl+' : '⌘';
  const pinnedRowsHtml = f.pinnedIds
    .map((pid, idx) => {
      const title = f.summaries[pid]?.annotations?.title || f.summaries[pid]?.summary || pid;
      return `<div data-index="${idx + 1}"><div data-testid="conversation-row-sidebar" data-cascade-id="${escHtml(pid)}" data-pinned="true"${idx === 0 ? ' data-selected="true"' : ''} class="host-sb-row"><a href="/c/${escHtml(pid)}" aria-label="${escHtml(title)}" class="host-sb-link"><div class="flex-col min-w-0 flex-1"><span class="truncate">${escHtml(title)}</span></div></a><span class="agy-row-shortcut-badge">${shortcutPrefix}${idx + 1}</span></div></div>`;
    })
    .join('');
  const nativeProjHtml = f.projects.slice(0, profile === 'stress' ? 6 : 4)
    .map((p, idx) => `<div data-index="${10 + idx}" data-sidebar-section-drop-id="${escHtml(p.id)}"><div class="group/header relative"><button type="button" data-testid="project-header" data-project-label="${escHtml(p.name)}" aria-expanded="true" class="flex w-full bg-sidebar host-proj-hdr">${escHtml(p.name)}</button></div></div>`)
    .join('');
  const standaloneRowsHtml = f.sidebarIds.slice(0, profile === 'stress' ? 24 : profile === 'normal' ? 4 : 0)
    .map((sid, idx) => {
      const title = f.summaries[sid]?.annotations?.title || f.summaries[sid]?.summary || sid;
      return `<div data-index="${51 + idx}" data-sidebar-section-id="standalone"><div data-testid="conversation-row-sidebar" data-cascade-id="${escHtml(sid)}" class="host-sb-row"><a href="/c/${escHtml(sid)}" aria-label="${escHtml(title)}" class="host-sb-link"><div class="flex-col min-w-0 flex-1"><span class="truncate">${escHtml(title)}</span></div></a></div></div>`;
    })
    .join('');
  const stepPlanHtml = f.metrics.latestStepPlan
    ? `<div data-testid="step-plan"><ul>${f.metrics.latestStepPlan.items.map((it) => `<li data-testid="step-plan-item" data-status="${escHtml(it.status)}">${escHtml(it.title)}</li>`).join('')}</ul></div>`
    : '';
  const subNodesHtml = f.subChildren.slice(0, 5)
    .map((ch) => `<button type="button" data-testid="subagent-node" data-cascade-id="${escHtml(ch.id)}" class="host-sub-node">${escHtml(ch.role || ch.title)}</button>`)
    .join('');
  const htmlThemeAttrs =
    isDark
      ? themeAttr === 'class' ? 'class="dark"' : themeAttr === 'attr' ? 'data-ag-theme-mode="dark"' : 'data-ag-theme-mode="dark" class="dark"'
      : 'data-ag-theme-mode="light"';
  const bodyThemeClass = isDark && themeAttr !== 'attr' ? 'dark' : '';
  const bodyHoleAttr = browserHole ? ' data-has-browser-hole="true"' : '';
  const settingsDialogHtml =
    view === 'settings'
      ? `<div role="dialog" data-split-root="true" class="host-settings-dialog">` +
        `<div data-testid="settings-sidebar">` +
        `<div class="relative group/nav-item mx-2"><button type="button" data-testid="settings-nav-item-General" class="host-nav-btn"><span>${localize('通用', 'General')}</span></button></div>` +
        `<div class="relative group/nav-item mx-2"><button type="button" data-testid="settings-nav-item-Appearance" class="host-nav-btn bg-sidebar-secondary"><span>${localize('外观', 'Appearance')}</span></button></div>` +
        `<div class="relative group/nav-item mx-2"><button type="button" data-testid="settings-nav-item-Models" class="host-nav-btn"><span>${localize('模型', 'Models')}</span></button></div>` +
        `</div>` +
        `<div class="host-settings-right"><div class="host-settings-right-inner"><div data-testid="native-settings-placeholder"><h3>${localize('外观设置', 'Appearance')}</h3><p>${localize('选择左侧 AGY Studio 进入增强设置面板。', 'Select AGY Studio in the sidebar to open Studio settings.')}</p></div></div></div>` +
        `</div>`
      : '';
  return `<!DOCTYPE html>
<html lang="${localize('zh-CN', 'en')}" ${htmlThemeAttrs} data-ag-ux-lang="${lang}" data-agy-platform="${platform}">
<head>
<meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>AGY Studio Desktop UI Harness (${escHtml(profile)})</title>
<style>${buildHostStyles(sidebarW, narrowSplit)}</style>
<link rel="stylesheet" href="/bundle/studio.css" />
</head>
<body class="${bodyThemeClass}" data-agy-theme="${isDark ? 'dark' : 'light'}"${bodyHoleAttr}>
<div id="root">
  ${isWin ? '<div class="bg-sidebar flex host-win-topbar">Antigravity Desktop (Win32)</div>' : ''}
  <div class="agy-shell host-app-shell${narrowSplit ? ' is-narrow-split' : ''}">
    <div class="host-sb-track"><div class="h-full w-full flex flex-col bg-sidebar host-left-sidebar">
      <div data-testid="sidebar-navigation-items" class="host-nav-group">
        <button type="button" data-testid="new-conversation-button" class="host-nav-btn">${localize('新对话', 'New chat')}</button>
        <button type="button" data-testid="automations-button" class="host-nav-btn">${localize('自动化', 'Automations')}</button>
        <button type="button" data-testid="settings-button" class="host-nav-btn">${localize('设置', 'Settings')}</button>
      </div>
      <div class="host-sb-scroll"><div data-testid="conversation-list-sidebar"><div class="host-virtual-list">
        <div data-index="0" data-testid="section-header" data-title="Pinned" class="bg-sidebar host-sec-hdr"><span data-testid="pinned-section-header">${localize('置顶对话', 'Pinned')}</span></div>
        ${pinnedRowsHtml}
        <div data-index="0" data-sidebar-section-drop-id="main-section-header" class="bg-sidebar" style="position: sticky; top: 0px; z-index: 10; width: 100%;"><div data-testid="section-header" data-section-id="main-section-header" data-title="Projects"><div class="group/section-header bg-sidebar host-sec-hdr"><span>${localize('项目', 'Projects')}</span><button type="button" data-testid="sidebar-add-project-button">+</button></div></div></div>
        ${nativeProjHtml}
        <div data-index="50" data-sidebar-section-drop-id="standalone" class="bg-sidebar" style="position: sticky; top: 0px; z-index: 20; width: 100%;"><div data-testid="section-header" data-section-id="standalone" data-title="Conversations"><div class="group/section-header bg-sidebar host-sec-hdr"><span>${localize('对话', 'Conversations')}</span></div></div></div>
        ${standaloneRowsHtml}
      </div></div></div>
    </div></div>

    <div class="agy-inset-shell" data-testid="aux-pane-split">
      <div data-main-content-body="1">
        <header data-main-content-header="1" class="host-titlebar @container/titlebar">
          <div class="host-titlebar-left"></div>
          <div data-testid="titlebar-service-announcement-slot"></div>
          <div data-testid="pane-titlebar-toolbar">
            <button type="button" data-testid="toggle-overview-panel" class="host-tb-btn" aria-pressed="${overview ? 'true' : 'false'}">${localize('概览', 'Overview')}</button>
            <button type="button" data-testid="toggle-aux-sidebar" class="host-tb-btn" aria-expanded="${subagents ? 'true' : 'false'}">${localize('分屏', 'Aux')}</button>
          </div>
        </header>
        <main data-testid="conversation-view">
          <div data-autoscroll-overlay-host="1"><div data-testid="autoscroll-viewport">
            <div data-testid="user-input-step"><div data-testid="user-message-bubble">
              <div data-testid="user-message-content"><span data-quotable="true">${localize('请对 AGY Studio 桌面端注入 UI 执行并行真 Chrome 布局、对比度与层级巡检。', 'Run a parallel real-Chrome UI audit for layout, contrast, and z-index stacking.')}</span></div>
              <button type="button" data-testid="revert-button" class="host-revert-btn">${localize('撤回编辑', 'Revert')}</button>
            </div></div>
            <div data-testid="agent-response">
              <div data-testid="tool-group-collapsible"><span data-testid="tool-group-elapsed">1.4s</span><span>${localize('已检查 20 个样式模块并汇总视觉回归指标。', 'Audited 20 stylesheets and aggregated visual regression metrics.')}</span></div>
              <div data-markdown-root="1"><pre><code>const glassLayer = getComputedStyle(sidebar).backdropFilter;\nassert.strictEqual(nestedSidebar.backdropFilter, 'none');</code></pre></div>
              ${stepPlanHtml}
            </div>
          </div></div>
          <div class="host-composer-shell">
            <div id="antigravity.agentSidePanelInputBox" data-testid="agent-input-box" data-media-drop-scope="1">
              <div contenteditable="true" data-lexical-editor="true" role="textbox" aria-label="Prompt editor"></div>
              <div class="agy-composer-footer">
                <div>
                  <button type="button" data-testid="add-context-button" class="host-footer-btn" aria-label="Add context" aria-expanded="false" aria-haspopup="menu">+</button>
                  <button type="button" data-testid="model-selector-trigger" class="host-footer-btn">Gemini 4 Neon (High)</button>
                  <div id="ag-live-metrics-pill" data-agy-speed-tier="${f.profile === 'stress' ? 'mid' : 'fast'}" data-agy-motion="${f.profile === 'empty' ? 'idle' : 'active'}">
                    <span class="agy-speed-dot" aria-hidden="true"></span><span id="ag-live-metrics-text">${escHtml(f.speedText)}</span>
                  </div>
                </div>
                <div>
                  <button type="button" data-testid="permissions-selector-trigger" class="host-footer-btn">Turbo</button>
                  <button type="button" data-testid="voice-start-button" class="host-footer-btn" aria-label="Voice">Mic</button>
                  <button type="button" data-testid="input-send-button" class="host-footer-btn" aria-label="Send">${localize('发送', 'Send')}</button>
                </div>
              </div>
            </div>
          </div>
        </main>
      </div>
      ${subagents ? `<aside class="host-aux-pane"><div data-testid="subagent-tab-sidebar">${subNodesHtml}</div><div data-testid="subagent-tab-conversation"><div data-testid="autoscroll-viewport" style="padding:8px;"><div>${localize('子代理并行巡检日志输出中…', 'Subagent worker executing parallel checks…')}</div></div><div data-testid="subagent-tab-composer" data-side-panel-composer="1"><div class="agy-composer-footer"><div><button type="button" class="host-footer-btn" aria-label="Add context">+</button></div><div><button type="button" data-testid="input-send-button" class="host-footer-btn">Send</button></div></div></div></div></aside>` : ''}
    </div>

    <aside data-testid="overview-panel-host"${overview ? '' : ' style="display:none"'}><div data-testid="overview-panel-host-sibling" class="flex-1 flex flex-col h-full"><div data-testid="overview-panel"${overview ? '' : ' hidden aria-hidden="true"'}>
      <div class="host-ov-hdr"><span>${localize('概览', 'Overview')}</span><div class="host-ov-hdr-actions"><button type="button" data-testid="overview-panel-customize-trigger" class="host-tb-btn" aria-label="Customize">⋯</button></div></div>
      <div class="overflow-y-auto host-ov-scroll"><div class="host-ov-shortcuts">
        <button type="button" data-testid="overview-panel-row-review" class="host-ov-sc-btn"><span>${localize('审查', 'Review')}</span><span data-testid="overview-panel-row-review-detail"></span></button>
        <button type="button" data-testid="overview-panel-row-files" class="host-ov-sc-btn">${localize('文件', 'Files')}</button>
      </div></div>
    </div></div></aside>
  </div>
  ${settingsDialogHtml}
</div>
<script>${buildBootstrapScript(f, view)}</script>
<script src="/bundle/desktop.js"></script>
<script>window.__agyStudioDispose = window.__agyStudio?.dispose;</script>
<script>(function(){if(window.__e2eHarnessView==='projects'){const go=(n=0)=>{if(window.__agyStudio?.openProject){window.__agyStudio.openProject(null);return;}if(n<30)setTimeout(()=>go(n+1),30);};setTimeout(()=>go(0),60);}})();</script>
</body>
</html>`;
}

/**
 * Compiles the real Desktop bundles in memory and starts an ephemeral HTTP harness server on `127.0.0.1:0`.
 * @returns {Promise<{ baseUrl: string, close: () => Promise<void> }>}
 */
export async function startDesktopHarnessServer() {
  const { jsBlock: desktopJs, cssBlock: studioCss } = await buildStudioBundle({ allowPrebuilt: false });
  const baseUserCss = stripBlock(fs.readFileSync(path.join(REPO_ROOT, 'user', 'custom.css'), 'utf8'), CSS_BEGIN, CSS_END);
  const combinedCss = `${baseUserCss}\n\n${studioCss}`;
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1'), p = reqUrl.pathname;
    const js = 'application/javascript; charset=utf-8';
    if (p === '/bundle/desktop.js') return respond(res, 200, desktopJs, js);
    if (p === '/bundle/studio.css') return respond(res, 200, combinedCss, 'text/css; charset=utf-8');
    if (p === '/harness' || p === '/') {
      const sp = reqUrl.searchParams, accentParam = sp.get('accent') || 'default';
      const radiusParam = sp.get('radius') || 'default', themeAttrParam = sp.get('themeAttr') || 'both';
      const html = renderHarnessHtml({
        platform: sp.get('platform') === 'win32' ? 'win32' : 'darwin', ...themeLocale(sp.get('theme'), sp.get('lang')), profile: fixtureProfile(sp.get('profile')),
        view: sp.get('view') === 'projects' || sp.get('view') === 'settings' ? sp.get('view') : 'chat', subagents: sp.get('subagents') === '1',
        overview: sp.get('overview') !== '0', cid: sp.get('cid') || DEFAULT_CID, wallpaper: resolveWallpaperPref(sp.get('wallpaper')),
        accent: VALID_ACCENTS.has(accentParam) ? accentParam : 'default', radius: VALID_RADII.has(radiusParam) ? radiusParam : 'default',
        opacity: clampOptInt(sp.get('opacity'), 0, 100, 35), blur: clampOptInt(sp.get('blur'), 0, 32, 8),
        dim: clampOptInt(sp.get('dim'), 0, 85, 35), browserHole: sp.get('browserHole') === '1', opusGate: sp.get('opusGate') || '',
        autoCompact: sp.get('autoCompact') || '', resumeBanner: sp.get('resumeBanner') === '1', verifyLand: sp.get('verifyLand') || '',
        narrowSplit: sp.get('narrowSplit') === '1', themeAttr: themeAttrParam === 'class' || themeAttrParam === 'attr' ? themeAttrParam : 'both',
        ruleProposal: sp.get('ruleProposal') === '1', memoryNote: sp.get('memoryNote') === '1',
      });
      return respond(res, 200, html, 'text/html; charset=utf-8');
    }
    respond(res, 404, 'Not found');
  });
  const { baseUrl, close } = await listenLocal(server);
  return { baseUrl, close };
}
