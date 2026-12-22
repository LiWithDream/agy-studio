import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSubchatTags,
  buildSubchatTrees,
  detectProjectSeriesGroups,
  detectSubchatSeriesPrefix,
  extractSubchatTrackBadge,
  formatSubchatDigestPrompt,
  matchBatchSubchatCandidates,
  parseSubchatTags,
  resolveSubchatParentId,
  stripSubchatTrackTitle,
} from '../../studio/shared/subchat-tree.mjs';

test('parseSubchatTags and buildSubchatTags preserve unrelated tags and handle unlink override', () => {
  const linked = buildSubchatTags(['pei27', 'track-vfx', 'subchat:parent:old-parent-1234'], 'parent-main-0001', 'Pei27-G');
  assert.deepEqual(linked, ['pei27', 'track-vfx', 'subchat', 'subchat:parent:parent-main-0001', 'subchat:track:Pei27-G']);
  const parsed = parseSubchatTags(linked);
  assert.equal(parsed.parentCid, 'parent-main-0001');
  assert.equal(parsed.track, 'Pei27-G');
  assert.equal(parsed.unlinked, false);

  const unlinked = buildSubchatTags(linked, '');
  assert.deepEqual(unlinked, ['pei27', 'track-vfx', 'subchat:unlinked']);
  const parsedUnlinked = parseSubchatTags(unlinked);
  assert.equal(parsedUnlinked.parentCid, '');
  assert.equal(parsedUnlinked.unlinked, true);
});

test('resolveSubchatParentId honors annotations unlink over immutable metadata tags and prevents self-link', () => {
  const sum = {
    annotations: { tags: ['subchat:unlinked'] },
    trajectoryMetadata: { tags: ['subchat', 'subchat:parent:parent-main-0001'] },
  };
  assert.equal(resolveSubchatParentId('child-a-0001', sum, { 'child-a-0001': { parentCid: 'parent-main-0001' } }), '');
  assert.equal(
    resolveSubchatParentId('child-a-0001', { trajectoryMetadata: { tags: ['subchat:parent:child-a-0001'] } }),
    ''
  );
  assert.equal(
    resolveSubchatParentId('child-a-0001', { trajectoryMetadata: { tags: ['subchat:parent:parent-main-0001'] } }),
    'parent-main-0001'
  );
});

test('extractSubchatTrackBadge prefers tag track and falls back to bracketed title prefix', () => {
  assert.equal(extractSubchatTrackBadge('[Pei27-G 雨夜与特效重制] 石桥', []), 'Pei27-G');
  assert.equal(extractSubchatTrackBadge('Regular title', ['subchat:track:track-a']), 'track-a');
  assert.equal(extractSubchatTrackBadge('No bracket title', []), '');
});

test('buildSubchatTrees retains archived children from daemon relationMap and rolls up statuses', () => {
  const summaries = new Map([
    ['parent-0001', { annotations: { title: 'Demo Boss Fight Optimization · 续' }, trajectoryMetadata: { projectId: 'proj-1' }, lastModifiedTime: 1700000100 }],
    ['child-live-g', { annotations: { title: '[Pei27-G 雨夜] 特效', tags: ['subchat:parent:parent-0001'] }, trajectoryMetadata: { projectId: 'proj-1' }, lastModifiedTime: 1700000200 }],
  ]);
  const relationMap = {
    'child-arch-a': { parentCid: 'parent-0001', projectId: 'proj-1', title: '[Pei27-A 室外场景] 山道', archived: true, updatedAt: 1700000050 },
    'child-live-g': { parentCid: 'parent-0001', projectId: 'proj-1', title: '[Pei27-G 雨夜] 特效', archived: false, updatedAt: 1700000200 },
  };
  const statuses = new Map([['child-live-g', { kind: 'running', subkind: 'orbit' }]]);
  const { trees, parentByChild } = buildSubchatTrees({
    summaries,
    relationMap,
    statuses,
    activeCid: 'child-live-g',
    projectLabels: new Map([['proj-1', '霜刃录开发']]),
  });

  assert.equal(trees.length, 1);
  assert.equal(trees[0].id, 'parent-0001');
  assert.equal(trees[0].counts.total, 2);
  assert.equal(trees[0].counts.active, 1);
  assert.equal(trees[0].counts.archived, 1);
  assert.equal(trees[0].counts.running, 1);
  assert.equal(trees[0].dominantKind, 'running');
  assert.equal(trees[0].children[0].id, 'child-live-g');
  assert.equal(trees[0].children[1].id, 'child-arch-a');
  assert.equal(trees[0].children[1].archived, true);
  assert.equal(parentByChild.get('child-arch-a'), 'parent-0001');
});

test('matchBatchSubchatCandidates filters same-project prefix matches and excludes cycles', () => {
  const items = [
    { id: 'parent-0001', title: 'Demo Boss Fight Optimization · 续', projectId: 'proj-1', updatedAt: 100 },
    { id: 'child-a-0001', title: '[Pei27-A 室外场景] 山道', projectId: 'proj-1', updatedAt: 90 },
    { id: 'child-b-0002', title: '[Pei27-B 多游资产] 动作', projectId: 'proj-1', updatedAt: 95 },
    { id: 'other-proj-1', title: '[Pei27-X 其他项目]', projectId: 'proj-2', updatedAt: 99 },
  ];
  const matched = matchBatchSubchatCandidates(items, { parentCid: 'parent-0001', projectId: 'proj-1', query: '[Pei27-' });
  assert.deepEqual(matched.map((m) => m.id), ['child-b-0002', 'child-a-0001']);
  assert.equal(matched[0].track, 'Pei27-B');
});

test('formatSubchatDigestPrompt produces concise markdown summary with conversation URIs', () => {
  const md = formatSubchatDigestPrompt({
    parentTitle: 'Demo Boss Fight Optimization · 续',
    parentCid: 'parent-0001',
    children: [
      { cid: 'child-a-0001', title: '[Pei27-A 室外场景] 山道', track: 'Pei27-A', status: 'idle', branch: 'feat/pei27-a', files: ['src/scene.ts'], brief: 'Done mountain road mesh.' },
    ],
    lang: 'zh',
  });
  assert.match(md, /子对话并行进展汇总/);
  assert.match(md, /conversation:\/\/parent-0001/);
  assert.match(md, /conversation:\/\/child-a-0001/);
  assert.match(md, /feat\/pei27-a/);
  assert.match(md, /src\/scene\.ts/);
});

test('stripSubchatTrackTitle, detectSubchatSeriesPrefix, and detectProjectSeriesGroups handle bracket series', () => {
  assert.equal(stripSubchatTrackTitle('[Pei27-E 主角定制] 戚无咎真人', 'Pei27-E'), '主角定制 · 戚无咎真人');
  assert.equal(stripSubchatTrackTitle('[Pei27-E] 戚无咎真人', 'Pei27-E'), '戚无咎真人');
  assert.equal(stripSubchatTrackTitle('Regular Title', 'Pei27-E'), 'Regular Title');
  assert.equal(detectSubchatSeriesPrefix('[Pei27-E 主角定制] 戚无咎真人'), '[Pei27-');
  assert.equal(detectSubchatSeriesPrefix('Demo Boss Fight Optimization'), '');

  const items = [
    { id: 'parent-0001', title: 'Demo Boss Fight Optimization · 续', projectId: 'proj-1', updatedAt: 200 },
    { id: 'child-a-0001', title: '[Pei27-A 室外场景] 山道', projectId: 'proj-1', updatedAt: 100 },
    { id: 'child-b-0002', title: '[Pei27-B 多游资产] 动作', projectId: 'proj-1', updatedAt: 150 },
    { id: 'child-c-0003', title: '[Pei27-C 核心战斗] 拼刀', projectId: 'proj-1', updatedAt: 120 },
    { id: 'other-1000', title: '[Other-1] Single', projectId: 'proj-1', updatedAt: 190 },
  ];
  const groups = detectProjectSeriesGroups(items, {
    parentCid: 'parent-0001',
    projectId: 'proj-1',
    parentByChild: new Map([['child-c-0003', 'parent-other']]),
  });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].prefix, '[Pei27-');
  assert.equal(groups[0].count, 2);
  assert.deepEqual(groups[0].items.map((x) => x.id), ['child-b-0002', 'child-a-0001']);
});
