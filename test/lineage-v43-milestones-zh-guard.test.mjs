import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getDatabaseSync } from '../core/shared/sqlite.mjs';
import { getAnchorsStatus } from '../studio/daemon/anchors-service.mjs';
import { collectVerifiedLineageSignalsForLearn } from '../studio/daemon/learn-pack-service.mjs';
import {
  MAX_EXPLICIT_MILESTONES,
  dismissRepoPitfalls,
  extractExplicitMilestones,
  extractPassiveMilestones,
  extractVerifiedAnchorNominations,
  getReanchorPacketFilePath,
  listActiveRepoPitfalls,
  mergeMilestones,
  pickPlanHeadline,
  readEscortReceipts,
  syncRepoPitfalls,
} from '../studio/daemon/lineage-anchors-v4.mjs';
import { buildCharterViewModel, syncAndBuildLineageCharter, updateLineageCharter } from '../studio/daemon/lineage-charter.mjs';
import {
  evaluateHighWaterCaptureNudge,
  evaluateOptInRepoEscort,
  evaluatePostCompactionReanchor,
} from '../studio/plugin/maga-anchors/hooks/lib/reanchor.mjs';
import {
  MCP_TOOLS,
  dispatchJsonRpcMessage,
  handleAnchorRecordCall,
  handleMilestoneRecordCall,
} from '../studio/plugin/maga-anchors/mcp/anchors-mcp-server.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeEnv(prefix = 'agy-v43-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const [stateDir, brainDir, conversationsDir, pluginDataDir, homeDir] = [
    'state', 'brain', 'conversations', 'plugin-data', 'home',
  ].map((d) => path.join(root, d));
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  const configFile = path.join(root, 'config.json');
  for (const dir of [stateDir, brainDir, conversationsDir, pluginDataDir, homeDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(prefsFile, JSON.stringify({ anchorsEnabled: true, uiModules: { i18n: true } }), 'utf8');
  const paths = { stateDir, brainDir, conversationsDir, pluginDataDir, prefsFile, userConfigFile: configFile };
  return { root, stateDir, brainDir, conversationsDir, pluginDataDir, homeDir, prefsFile, paths, opts: { ...paths, homeDir } };
}

function encodeVarint(n) {
  const out = [];
  let v = n >>> 0;
  while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
  out.push(v);
  return Buffer.from(out);
}

function encodeProtoStr(fieldNo, str) {
  if (!str) return Buffer.alloc(0);
  const body = Buffer.from(String(str), 'utf8');
  return Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(body.length), body]);
}

function createConvDb(conversationsDir, cid, { parentId = '', rootId = cid, checkpoints = [] } = {}) {
  const DatabaseSync = getDatabaseSync();
  const db = new DatabaseSync(path.join(conversationsDir, `${cid}.db`));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (data BLOB)');
    db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)');
    const payload = Buffer.concat([encodeProtoStr(5, parentId), encodeProtoStr(6, rootId)]);
    db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(payload);
    const ins = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
    for (const cp of checkpoints) {
      ins.run(cp.idx, cp.stepType ?? 23, cp.status ?? 3, Buffer.from(cp.text || '', 'utf8'));
    }
  } finally {
    db.close();
  }
}

function writeTranscript(brainDir, cid, steps) {
  const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const fp = path.join(logDir, 'transcript_full.jsonl');
  fs.writeFileSync(fp, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
  return fp;
}

function makeGitRepo(root, name = 'repo') {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
  return fs.realpathSync.native(repo);
}

test('1. Write-time Chinese UI guard on anchor_record & milestone_record stays hermetic and rejects bare boilerplate', async () => {
  const env = makeEnv('agy-v43-t1-');
  try {
    assert.deepEqual(MCP_TOOLS.map((t) => t.name), ['anchor_record', 'milestone_record']);
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'studio/plugin/maga-anchors/mcp_config.json'), 'utf8'));
    assert.equal(mcpCfg.mcpServers['maga-anchors'].tools.milestone_record.eager, true);

    // Hermetic default (no opts): English passes cleanly
    const hermeticEn = handleAnchorRecordCall({
      kind: 'verified_dead_end',
      statement: 'Do not enable minifyIdentifiers in build script',
      tried: 'minifyIdentifiers: true',
      why_failed: 'desktop regex assertions fail',
      evidence_ref: 'cmd#1',
    });
    assert.equal(hermeticEn.ok, true);

    // Chinese UI mode (via explicit isZhUi or temp Chinese studio-prefs.json): rejects pure English statement
    const rejAnchor = handleAnchorRecordCall(
      {
        kind: 'verified_dead_end',
        statement: 'Do not nest hooks inside PreInvocation',
        tried: 'nested hooks array',
        why_failed: 'host silently skipped hooks',
        evidence_ref: 'hooks.json',
      },
      { stateDir: env.stateDir }
    );
    assert.equal(rejAnchor.ok, false);
    assert.equal(rejAnchor.error, 'statement_requires_zh');

    // Dual-layer Chinese statement + English technical detail/tried/why_failed passes
    const okAnchor = handleAnchorRecordCall(
      {
        kind: 'verified_dead_end',
        scope: 'repo',
        statement: '插件非工具钩子必须采用扁平数组格式，不可嵌套 hooks 字段',
        detail: 'PreInvocation/Stop/SessionStart require flat [{type,command,timeout}] arrays.',
        tried: 'Wrapping PreInvocation inside {hooks:[...]}',
        why_failed: 'Host silently skipped hook execution',
        evidence_ref: 'hooks.json',
      },
      { stateDir: env.stateDir }
    );
    assert.equal(okAnchor.ok, true);

    // English UI mode allows English statements cleanly
    fs.writeFileSync(env.prefsFile, JSON.stringify({ anchorsEnabled: true, uiModules: { i18n: false } }), 'utf8');
    const enModeOk = handleAnchorRecordCall(
      {
        kind: 'user_veto',
        statement: 'Never auto-substitute Opus with smaller models',
        evidence_ref: 'turn#2',
      },
      { stateDir: env.stateDir }
    );
    assert.equal(enModeOk.ok, true);

    // Prefs v3 precedence: studio-prefs.json (uiPrefsUpdatedAt > 0, uiModules.i18n: true) overrides stale user/config.json (modules.i18n: false)
    const userCfgPath = path.join(env.stateDir, 'user', 'config.json');
    fs.mkdirSync(path.dirname(userCfgPath), { recursive: true });
    fs.writeFileSync(userCfgPath, JSON.stringify({ modules: { i18n: false } }), 'utf8');
    fs.writeFileSync(
      env.prefsFile,
      JSON.stringify({ schemaVersion: 3, uiPrefsUpdatedAt: Date.now() + 5000, uiModules: { i18n: true } }),
      'utf8'
    );
    const v3PrefWins = handleAnchorRecordCall(
      { kind: 'user_veto', statement: 'Do not fall back to stale config', evidence_ref: 'turn#3' },
      { stateDir: env.stateDir }
    );
    assert.equal(v3PrefWins.ok, false);
    assert.equal(v3PrefWins.error, 'statement_requires_zh');

    // milestone_record: bare workflow verbs rejected, concrete subject + outcome accepted
    for (const badTitle of ['创建工作树并补齐单测', '推进阶段并合并部署', '推进', 'Create worktree and run tests']) {
      const r = handleMilestoneRecordCall(
        { stage_key: 'bad-stage', title: badTitle, status: 'done' },
        { isZhUi: false }
      );
      assert.equal(r.ok, false, `must reject bare workflow title: ${badTitle}`);
      assert.equal(r.error, 'milestone_missing_subject');
    }

    // milestone_record Chinese UI enforcement
    const rejMsZh = handleMilestoneRecordCall(
      { stage_key: 'cache-stage', title: 'Implement Redis cache invalidation layer', status: 'active' },
      { isZhUi: true }
    );
    assert.equal(rejMsZh.ok, false);
    assert.equal(rejMsZh.error, 'title_requires_zh');

    const okMs = handleMilestoneRecordCall(
      {
        stage_key: 'lineage-v43-guard',
        title: '完成任务谱系写时中文护栏与显式阶段里程碑改造',
        status: 'active',
        detail: '新增 milestone_record 按 stage_key 原位更新，中文界面拦截纯英文写入。',
        evidence_ref: 'turn#10',
      },
      { isZhUi: true }
    );
    assert.equal(okMs.ok, true);
    assert.equal(okMs.received, true);
    assert.match(okMs.milestoneId, /^ms:exp:[0-9a-f]{12}$/);
    assert.equal(okMs.stageKey, 'lineage-v43-guard');

    // Calling milestone_record via JSON-RPC does NOT pollute anchor_record adoption count
    const rpcRes = await dispatchJsonRpcMessage(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'milestone_record',
          arguments: { stage_key: 'stage-a', title: '完成谱系工作记忆 v4 架构落地', status: 'done' },
        },
      },
      { recordAdoption: true, pluginDataDir: env.pluginDataDir, isZhUi: true }
    );
    assert.equal(rpcRes.result.isError, false);
    assert.equal(fs.existsSync(path.join(env.pluginDataDir, '_adoption.json')), false);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('2. Track A explicit milestones upsert by stage_key, ignore mcp_rejected, override passive plans & stay excluded from /learn', () => {
  const env = makeEnv('agy-v43-t2-');
  const repo = makeGitRepo(env.root, 'explicit-repo');
  const primaryCid = 'v43-explicit-primary';
  const subCid = 'v43-explicit-sub';
  try {
    createConvDb(env.conversationsDir, primaryCid, { rootId: primaryCid });
    createConvDb(env.conversationsDir, subCid, { rootId: primaryCid });
    const tx = [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '推进三个大阶段' },
      {
        step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            id: 'up-1', name: 'update_steps',
            args: { steps: [{ title: '创建工作树', status: 'done' }, { title: '补齐单测', status: 'in_progress' }] },
          },
          {
            id: 'ms-bad', name: 'mcp_maga-anchors_maga-anchors_milestone_record',
            args: { stage_key: 'stage-bad', title: 'English title rejected by MCP', status: 'active' },
          },
          {
            id: 'ms-a1', name: 'mcp_maga-anchors_maga-anchors_milestone_record',
            args: { stage_key: 'stage-a', title: '启动谱系工作记忆 v4 底座改造', status: 'active', detail: '停用外部提炼，切换原生锚点' },
          },
        ],
      },
      { step_index: 3, source: 'SYSTEM', type: 'TOOL_RESULT', call_id: 'ms-bad', isError: true, content: '{"ok":false,"error":"title_requires_zh"}' },
      {
        step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            id: 'ms-b1', name: 'milestone_record',
            args: { stage_key: 'stage-b', title: '完成 300k 上限与 EOS 跨角色泄漏隔离', status: 'done', detail: 'commit cc5b25d', evidence_ref: 'cc5b25d' },
          },
          {
            id: 'ms-a2', name: 'mcp_maga-anchors_maga-anchors_milestone_record',
            args: { stage_key: 'stage-a', title: '完成谱系工作记忆 v4 底座落地', status: 'done', detail: '已合并 main (dd77511)', evidence_ref: 'dd77511' },
          },
        ],
      },
      {
        step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            id: 'ms-c1', name: 'call_mcp_tool',
            args: {
              ServerName: 'maga-anchors',
              ToolName: 'milestone_record',
              Arguments: { stage_key: 'stage-c', title: '推进任务谱系 v4.3 中文护栏与阶段里程碑', status: 'active', detail: '正在实测验证' },
            },
          },
          {
            id: 'dead-1', name: 'mcp_maga-anchors_maga-anchors_anchor_record',
            args: {
              kind: 'verified_dead_end',
              scope: 'repo',
              statement: '禁止嵌套插件非工具钩子结构，会导致静默失效',
              tried: 'Wrap PreInvocation in {hooks:[...]}',
              why_failed: 'Antigravity host skipped all hooks',
              evidence_ref: 'hooks.json',
            },
          },
        ],
      },
    ];
    writeTranscript(env.brainDir, primaryCid, tx);
    writeTranscript(env.brainDir, subCid, tx);

    assert.deepEqual(extractExplicitMilestones(subCid, env.paths), [], 'subagents cannot emit primary milestones');
    const explicit = extractExplicitMilestones(primaryCid, env.paths);
    assert.equal(explicit.length, 3, 'mcp_rejected excluded; stage-a upserted in-place');
    assert.deepEqual(explicit.map((m) => [m.stageKey, m.status]), [
      ['stage-a', 'done'],
      ['stage-b', 'done'],
      ['stage-c', 'active'],
    ]);
    assert.equal(explicit[0].title, '完成谱系工作记忆 v4 底座落地');
    assert.equal(explicit[0].evidenceRef, 'dd77511');
    assert.ok(explicit.length <= MAX_EXPLICIT_MILESTONES);

    // Explicit overrides passive plans completely and publishes newest activeMilestone on re-anchor packet
    const gitRoots = { topLevel: repo, mainRoot: repo };
    const built = syncAndBuildLineageCharter(primaryCid, env.paths, { gitRoots, persist: true });
    assert.equal(built.milestones.length, 3);
    assert.equal(built.milestones.every((m) => m.source === 'milestone_record'), true);
    const pkt = JSON.parse(fs.readFileSync(getReanchorPacketFilePath(primaryCid, env.stateDir), 'utf8'));
    assert.equal(pkt.activeMilestone?.stageKey, 'stage-c');
    assert.equal(pkt.activeMilestone?.status, 'active');

    // Non-vacuous strict /learn exclusion: verified repo dead-end IS collected while explicit milestones are excluded
    const learn = collectVerifiedLineageSignalsForLearn({
      repoRoot: repo,
      stateDir: env.stateDir,
      brainDir: env.brainDir,
      conversationsDir: env.conversationsDir,
    });
    assert.equal(learn.tier0Verified.length, 1, 'real verified repo dead-end must be collected');
    assert.equal(learn.tier0Verified[0].kind, 'verified_dead_end');
    assert.equal(learn.tier0Candidates.length, 0);
    const allLearnText = JSON.stringify([learn.tier0Verified, learn.tier0Candidates]);
    assert.equal(allLearnText.includes('stage-a'), false, 'milestones must never enter /learn');
    assert.equal(allLearnText.includes('stage-c'), false, 'milestones must never enter /learn');
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('2b. Real Antigravity positional GENERIC replies without call_id filter MCP-rejected anchor_record & milestone_record', () => {
  const env = makeEnv('agy-v43-t2b-');
  const cid = 'v43-positional-reject';
  try {
    createConvDb(env.conversationsDir, cid, { rootId: cid });
    // Real Antigravity transcript shape: tool_calls only have ['name', 'args'] (no id),
    // followed positionally by GENERIC replies with Created At / Completed At headers and no call_id.
    writeTranscript(env.brainDir, cid, [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '记录关键避坑与阶段进展' },
      {
        step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'update_focus', args: { focus: '记录锚点' } },
          {
            name: 'mcp_maga-anchors_maga-anchors_anchor_record',
            args: { kind: 'verified_dead_end', statement: 'Pure English rejected statement', tried: 'X', why_failed: 'Y', evidence_ref: 'e1' },
          },
          {
            name: 'mcp_maga-anchors_maga-anchors_milestone_record',
            args: { stage_key: 'bad-en', title: 'Pure English rejected milestone', status: 'active' },
          },
        ],
      },
      { step_index: 3, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-12-11T23:00:00+08:00\nCompleted At: 2026-12-11T23:00:01+08:00\nOK' },
      { step_index: 4, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-12-11T23:00:00+08:00\nCompleted At: 2026-12-11T23:00:01+08:00\n{"ok":false,"received":false,"error":"statement_requires_zh","message":"rewrite in zh"}' },
      { step_index: 5, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-12-11T23:00:00+08:00\nCompleted At: 2026-12-11T23:00:01+08:00\n{"ok":false,"received":false,"error":"title_requires_zh","message":"rewrite in zh"}' },
      {
        step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'mcp_maga-anchors_maga-anchors_anchor_record',
            args: { kind: 'verified_dead_end', statement: '中文改写后的已排除方案', tried: 'X', why_failed: 'Y', evidence_ref: 'e1' },
          },
          {
            name: 'mcp_maga-anchors_maga-anchors_milestone_record',
            args: { stage_key: 'good-zh', title: '完成中文护栏与定位关联修复', status: 'active' },
          },
        ],
      },
      { step_index: 7, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-12-11T23:00:05+08:00\nCompleted At: 2026-12-11T23:00:06+08:00\n{"ok":true,"received":true,"nominationId":"nom:123456789abc","kind":"verified_dead_end","scope":"session","note":"Nomination received; daemon verifies trajectory authority before durable commit."}' },
      { step_index: 8, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-12-11T23:00:05+08:00\nCompleted At: 2026-12-11T23:00:06+08:00\n{"ok":true,"received":true,"milestoneId":"ms:exp:123456789abc","stageKey":"good-zh","status":"active","note":"Stage milestone received; daemon verifies trajectory authority before durable commit."}' },
    ]);

    const anchors = extractVerifiedAnchorNominations(cid, env.paths);
    assert.equal(anchors.items.length, 1, 'positional MCP-rejected English anchor_record must not leak');
    assert.equal(anchors.items[0].statement, '中文改写后的已排除方案');
    assert.equal(anchors.rejected.some((r) => r.reason === 'mcp_rejected'), true);

    const milestones = extractExplicitMilestones(cid, env.paths);
    assert.equal(milestones.length, 1, 'positional MCP-rejected English milestone_record must not leak');
    assert.equal(milestones[0].stageKey, 'good-zh');
    assert.equal(milestones[0].title, '完成中文护栏与定位关联修复');
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('3. Track B plan-level fallback aggregates multi-phase update_steps with subject-first headlines & upgrades legacy micro-steps', () => {
  const env = makeEnv('agy-v43-t3-');
  const cid = 'v43-plan-fallback';
  try {
    createConvDb(env.conversationsDir, cid, { rootId: cid });
    writeTranscript(env.brainDir, cid, [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '多阶段任务' },
      {
        step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [{
          id: 'p1-a', name: 'update_steps',
          args: {
            steps: [
              { title: '创建隔离工作树并核查边界', status: 'in_progress' },
              { title: '实现 300k 绝对上限与 EOS 泄漏隔离', status: 'pending' },
              { title: '补齐单测并跑通全量不变量检查', status: 'pending' },
              { title: '合并主干并部署重启', status: 'pending' },
            ],
          },
        }],
      },
      {
        step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [{
          id: 'p1-b', name: 'update_steps',
          args: {
            steps: [
              { title: '创建隔离工作树并核查边界', status: 'done' },
              { title: '实现 300k 绝对上限与 EOS 泄漏隔离', status: 'done' },
              { title: '补齐单测并跑通全量不变量检查', status: 'done' },
              { title: '合并主干并部署重启', status: 'done' },
            ],
          },
        }],
      },
      {
        step_index: 12, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [{
          id: 'p2-a', name: 'update_steps',
          args: {
            steps: [
              { title: '创建隔离工作树', status: 'done' },
              { title: '修复 hooks.json 嵌套失活并恢复实时写入', status: 'in_progress' },
              { title: '推送主分支并清理工作树', status: 'pending' },
            ],
          },
        }],
      },
    ]);

    const plans = extractPassiveMilestones(cid, env.paths);
    assert.equal(plans.length, 2, 'consecutive updates to Plan 1 collapse into 1 stage; Plan 2 is stage 2');
    assert.equal(plans[0].title, '实现 300k 绝对上限与 EOS 泄漏隔离');
    assert.equal(plans[0].status, 'done');
    assert.equal(plans[0].subSteps.length, 4);
    assert.match(plans[1].title, /修复 hooks\.json 嵌套失活并恢复实时写入/);
    assert.match(plans[1].title, /\(1\/3\)/);
    assert.equal(plans[1].status, 'active');
    assert.equal(plans[1].subSteps.length, 3);

    // Subject-first scorer prefers concrete 300k tag over vague step
    assert.equal(
      pickPlanHeadline([
        { title: '补入规则微调并提交复验', status: 'done' },
        { title: '合并主干并推送远端', status: 'done' },
        { title: '全量部署重启并启用300k上限', status: 'done' },
        { title: '清理工作树', status: 'done' },
      ], 'done'),
      '全量部署重启并启用300k上限'
    );

    // Upgrading legacy raw v4.2 micro-steps replaces them with plan-aggregated stages
    const upgraded = mergeMilestones(
      [{ id: 'ms:legacy1', title: '创建工作树', status: 'done', source: 'update_steps', stepIdx: 2, updatedAtMs: 100 }],
      { explicit: [], passive: plans },
      []
    );
    assert.equal(upgraded.length, 2);
    assert.equal(upgraded.every((m) => m.source === 'update_steps_plan'), true);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('4. Re-anchor supports bilingual high-water nudge, explicit activeMilestone stage-spine, and receipt dismissed filtering', () => {
  const env = makeEnv('agy-v43-t4-');
  const repo = makeGitRepo(env.root, 'reanchor-repo');
  const cid = 'v43-reanchor-chat';
  try {
    createConvDb(env.conversationsDir, cid, {
      rootId: cid,
      checkpoints: [{ idx: 20, status: 3, text: 'Summary covering generic chat without active stage.' }],
    });

    // Bilingual high-water capture nudge (Zh vs En)
    const zhState = {};
    const zhNudge = evaluateHighWaterCaptureNudge(cid, { cwd: repo }, env.paths, zhState, {
      completedCheckpointIdx: 20, ctxPctOverride: 70, ctxTokensOverride: 200000,
    });
    assert.match(zhNudge.step.systemMessage.systemMessage, /上下文已达 >=65%/);
    assert.match(zhNudge.step.systemMessage.systemMessage, /milestone_record/);

    fs.writeFileSync(env.prefsFile, JSON.stringify({ anchorsEnabled: true, uiModules: { i18n: false } }), 'utf8');
    const enState = {};
    const enNudge = evaluateHighWaterCaptureNudge(cid, { cwd: repo }, env.paths, enState, {
      completedCheckpointIdx: 20, ctxPctOverride: 70, ctxTokensOverride: 200000,
    });
    assert.match(enNudge.step.systemMessage.systemMessage, /Context >=65%/);
    assert.match(enNudge.step.systemMessage.systemMessage, /milestone_record/);

    // Explicit activeMilestone omitted from checkpoint injects [当前阶段] spine in Zh mode
    fs.writeFileSync(env.prefsFile, JSON.stringify({ anchorsEnabled: true, uiModules: { i18n: true } }), 'utf8');
    writeTranscript(env.brainDir, cid, [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '锁定中文护栏' },
      {
        step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            id: 'a-1', name: 'anchor_record',
            args: { kind: 'user_veto', statement: '中文界面严禁写入纯英文主标题', evidence_ref: 'turn#1' },
          },
          {
            id: 'm-1', name: 'milestone_record',
            args: { stage_key: 'stage-zh-guard', title: '正在推进任务谱系中文护栏与阶段里程碑', status: 'active', detail: '含 MCP 写时拦截与前端折叠' },
          },
        ],
      },
      { step_index: 20, source: 'SYSTEM', type: 'CHECKPOINT', content: 'Summary covering generic chat without active stage.' },
    ]);

    const gitRoots = { topLevel: repo, mainRoot: repo };
    const built = syncAndBuildLineageCharter(cid, env.paths, { gitRoots, persist: true });
    assert.equal(built.v4Items.length, 1);
    const rState = { v4BoundaryBaselined: true, lastProcessedCheckpointIdx: 0 };
    const reanchor = evaluatePostCompactionReanchor(cid, { cwd: repo }, env.paths, rState);
    assert.ok(reanchor.step?.systemMessage?.systemMessage);
    assert.match(reanchor.step.systemMessage.systemMessage, /\[当前阶段\].*正在推进任务谱系中文护栏与阶段里程碑/);

    // Dismissing the anchor filters it out of view.latestReceipt (banner vanishes) while disk receipt stays immutable
    const anchorId = built.v4Items[0].id;
    const upd = updateLineageCharter({ cid, op: 'dismiss_v4_item', id: anchorId }, env.paths, { gitRoots });
    assert.equal(upd.ok, true);
    assert.equal(upd.view.latestReceipt, null, 'dismissed receipt item must clear banner');
    assert.equal(readEscortReceipts(cid, env.paths).latestReceipt?.items?.length, 1, 'disk receipt remains immutable');

    // Cold fast preview (getAnchorsStatus when disk cache has no cachedStatusPreview) must also filter dismissed receipt
    const charterDir = path.join(env.stateDir, 'lineage-v4');
    for (const ent of fs.readdirSync(charterDir)) {
      if (ent.startsWith(`${cid}--`) && ent.endsWith('.json')) {
        const fp = path.join(charterDir, ent);
        const doc = JSON.parse(fs.readFileSync(fp, 'utf8'));
        delete doc.cachedStatusPreview;
        fs.writeFileSync(fp, JSON.stringify(doc, null, 2), 'utf8');
      }
    }
    const coldStatus = getAnchorsStatus({ cascadeId: cid, repoRoot: repo }, env.opts);
    assert.equal(coldStatus.charterSummary?.latestReceipt ?? null, null, 'cold fast preview must not leak dismissed receipt');

    // Batch dismiss_repo_pitfalls removes all targeted pitfalls atomically
    syncRepoPitfalls(
      repo,
      'other-cid',
      [
        { id: 'v4:verified_dead_end:en1', kind: 'verified_dead_end', scope: 'repo', statement: 'Old English dead-end one', tried: 'A', whyFailed: 'B', evidenceRef: 'e1' },
        { id: 'v4:verified_dead_end:en2', kind: 'verified_dead_end', scope: 'repo', statement: 'Old English dead-end two', tried: 'C', whyFailed: 'D', evidenceRef: 'e2' },
        { id: 'v4:verified_dead_end:zh1', kind: 'verified_dead_end', scope: 'repo', statement: '保留这条中文避坑记录', tried: 'E', whyFailed: 'F', evidenceRef: 'e3' },
      ],
      env.paths
    );
    const batchRes = updateLineageCharter(
      { cid, op: 'dismiss_repo_pitfalls', ids: ['v4:verified_dead_end:en1', 'v4:verified_dead_end:en2'] },
      env.paths,
      { gitRoots }
    );
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.dismissedCount, 2);
    assert.equal(batchRes.remainingCount, 1);
    const remaining = listActiveRepoPitfalls(repo, env.paths, { readOnly: true });
    assert.deepEqual(remaining.map((p) => p.id), ['v4:verified_dead_end:zh1']);

    // Direct dismissRepoPitfalls helper and Zh escort copy
    const directRes = dismissRepoPitfalls(repo, ['v4:verified_dead_end:zh1'], env.paths);
    assert.equal(directRes.ok, true);
    assert.equal(directRes.remainingCount, 0);

    const escortFile = path.join(env.stateDir, 'lineage-v4', 'escort', `${cid}.json`);
    fs.mkdirSync(path.dirname(escortFile), { recursive: true });
    fs.writeFileSync(escortFile, JSON.stringify({
      schema: 4,
      cid,
      escortRevision: 1,
      items: [{ id: 'p-zh', kind: 'verified_dead_end', statement: '不要开启 minifyIdentifiers' }],
    }), 'utf8');
    const escRes = evaluateOptInRepoEscort(cid, env.paths, { consumedEscortRevision: 0 }, { cwd: repo });
    assert.match(escRes.step.systemMessage.metadata.user_markdown, /近 72h 同仓避坑/);
    assert.equal(buildCharterViewModel(cid, env.paths, { gitRoots }).view.repoPitfalls.length, 0);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('5. UI drawer hides empty milestone detail toggles, renders subSteps, folds legacy English pitfalls & triggers batch clear', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    const { createLineageCharterCardView } = await import(
      pathToFileURL(path.join(REPO_ROOT, 'studio/modules/lineage-charter-card.mjs')).href
    );
    let batchPitfallsArgs = null;
    const card = createLineageCharterCardView({
      onDismissRepoPitfalls: (ids) => { batchPitfallsArgs = ids; return true; },
    });
    dom.window.document.body.appendChild(card.el);

    card.render({
      cid: 'ui-v43-chat',
      expanded: true,
      loading: false,
      isZh: true,
      view: {
        milestones: [
          { id: 'ms:plain', title: '完成基础结构对齐', status: 'done', stepIdx: 809 },
          {
            id: 'ms:plan1',
            title: '完成任务谱系 v4.3 改造',
            status: 'active',
            source: 'update_steps_plan',
            subSteps: [
              { title: '新增中文写时护栏', status: 'done' },
              { title: '实机截屏验证', status: 'active' },
            ],
          },
          { id: 'ms:s3', title: '阶段三：压缩脉络校验', status: 'done', stepIdx: 811 },
          { id: 'ms:s4', title: '阶段四：避坑库批量清理', status: 'done', stepIdx: 812 },
          { id: 'ms:s5', title: '阶段五：冷启动预览过滤', status: 'done', stepIdx: 813 },
          { id: 'ms:s6', title: '阶段六：回执脱敏核验', status: 'done', stepIdx: 814 },
          { id: 'ms:s7', title: '阶段七：失败态红叉展示', status: 'failed', stepIdx: 815 },
          { id: 'ms:s8', title: '阶段八：上线烟测归档', status: 'pending', stepIdx: 816 },
        ],
        v4Items: [],
        repoPitfalls: [
          { id: 'pit-zh', statement: '禁止在 build.mjs 开启标识符混淆', tried: 'minifyIdentifiers', whyFailed: 'tests fail' },
          { id: 'pit-en', statement: 'Do not merge core.gen.mjs bundles', tried: 'merge', whyFailed: 'exceeds 2000L' },
        ],
      },
    });

    const msRows = [...card.el.querySelectorAll('.agy-hlb-ms-row')];
    assert.equal(msRows.length, 8, 'drawer must render up to 8 explicit stages without clipping #7-#8');
    assert.equal(msRows[0].querySelector('.agy-hlb-v4-act.is-toggle'), null, 'milestone with only stepIdx hides Details toggle');
    assert.ok(msRows[1].querySelector('.agy-hlb-v4-act.is-toggle'), 'milestone with subSteps shows Details toggle');
    assert.equal(msRows[1].querySelectorAll('.agy-hlb-ms-substep').length, 2);
    assert.equal(msRows[6].classList.contains('is-failed'), true, 'failed milestone uses is-failed class');
    assert.equal(msRows[6].querySelector('.agy-hlb-ms-glyph')?.textContent, '✕', 'failed milestone renders ✕ glyph');

    // Mixed pitfalls: Chinese pitfall shown directly, legacy English pitfall folded behind sub-toggle with 1-click clear
    const legacyBar = card.el.querySelector('.agy-hlb-pitfalls-legacy-bar');
    assert.ok(legacyBar, 'legacy English pitfall bar rendered inside pitfalls section');
    const clearBtn = [...legacyBar.querySelectorAll('button')].find((b) => b.textContent.includes('清理早期英文'));
    assert.ok(clearBtn, '1-click legacy English pitfall clear button exists');
    clearBtn.click();
    assert.deepEqual(batchPitfallsArgs, ['pit-en']);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});
