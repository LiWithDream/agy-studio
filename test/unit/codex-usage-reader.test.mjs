import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createCodexUsageHistory } from '../../core/daemon/services/codex-usage-reader.mjs';
import { collectUsageStatsAsync } from '../../core/daemon/services/usage-service.mjs';
import { computeModelView, splitModelName } from '../../desktop/modules/usage-card-core.mjs';
import { motionThemes } from '../../vendor/agy-capsule/motion_themes.mjs';
import { createTrajectoryDb, encodeField, encodeLenField as bytes } from '../helpers/sqlite-proto.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';

const before = new Date(2026, 0, 3, 23, 59).toISOString();
const after = new Date(2026, 0, 4, 0, 1).toISOString();
const high = 'GPT-6.3-Astra (High)';
const empty = { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

function fixture(t) {
  const root = makeTempDir('agy-codex-usage-', t);
  const active = path.join(root, 'sessions');
  const archived = path.join(root, 'archived_sessions');
  const project = path.join(root, 'MAGA');
  const other = path.join(root, 'elsewhere');
  const directories = [active, archived];
  const conversationsDir = path.join(root, 'conversations');
  return { root, active, archived, project, other, directories, conversationsDir,
    payload: { conversationsDir, codexDirs: directories } };
}

function write(dir, name, ...events) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name + '.jsonl');
  fs.writeFileSync(file, events.map(event => typeof event === 'string' ? event : JSON.stringify(event)).join('\n'));
  return file;
}

function meta(id, cwd, repository_url) {
  return { type: 'session_meta', payload: { id, cwd, timestamp: before, git: { repository_url } } };
}

function turn(model = 'gpt-6.3-astra', effort, cwd) {
  return { type: 'turn_context', payload: { model, effort, cwd } };
}

function usage(input, output = 0, read = 0, write = 0) {
  return {
    input_tokens: input, cached_input_tokens: read, cache_write_input_tokens: write,
    output_tokens: output, reasoning_output_tokens: Math.floor(output / 2), total_tokens: input + output,
  };
}

function count(total, timestamp = before, last = total) {
  return { type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
    total_token_usage: total, last_token_usage: last, last_usage_includes_reasoning: true,
  } } };
}

test('active and archived scans deduplicate by session id, mtime and size and reuse cached files', async t => {
  const { active, archived, directories } = fixture(t);
  const nested = path.join(active, '2026', '01', '03');
  const old = write(nested, 'rollout-old', meta('moved'), turn(), count(usage(9999)));
  const recent = write(archived, 'rollout-new', { type: 'session_meta', payload: { session_id: 'moved' } }, count(usage(1)));
  const small = write(nested, 'rollout-small', meta('tie'), count(usage(80)));
  const large = write(path.join(archived, 'nested'), 'rollout-large', meta('tie'), turn(), count(usage(2)));
  const live = write(nested, 'rollout-live', meta('live'), count(usage(4)));
  fs.utimesSync(old, 1, 1);
  fs.utimesSync(recent, 2, 2);
  for (const file of [small, large]) fs.utimesSync(file, 3, 3);
  const streams = t.mock.method(fs, 'createReadStream');
  const history = createCodexUsageHistory({ directories });
  const first = history.read();
  assert.equal(history.read(), first);
  const data = await first;
  assert.equal(data.days[0].uncached, 7);
  assert.equal(data.days[0].requests, 3);
  assert.equal(streams.mock.callCount(), 5);
  assert.deepEqual(await history.read(), data);
  assert.equal(streams.mock.callCount(), 5);
  fs.unlinkSync(recent);
  fs.appendFileSync(live, '\n' + JSON.stringify(count(usage(8))));
  assert.equal((await history.read()).days[0].uncached, 10009);
  assert.equal(streams.mock.callCount(), 6);
});

test('symlinks, missing roots and malformed or partial JSONL do not add usage or hide good events', async t => {
  const { root, active, directories } = fixture(t);
  const outside = path.join(root, 'outside');
  const file = write(outside, 'rollout-extra', meta('extra'), count(usage(100)));
  write(active, 'rollout', 'broken "turn_context"', meta('valid'), count(usage(7)), '{"type":"token_count"');
  fs.symlinkSync(outside, path.join(active, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  if (process.platform !== 'win32') fs.symlinkSync(file, path.join(active, 'extra.jsonl'));
  const history = createCodexUsageHistory({ directories });
  const data = await history.read();
  assert.equal(data.days[0].uncached, 7);
  assert.equal(data.days[0].requests, 1);
});

test('local midnight, duplicate totals, cache splits and inclusive reasoning match the chart schema and theme', async t => {
  const { directories, active } = fixture(t);
  const initial = usage(100, 20, 30, 10);
  write(active, 'session', meta('one'), turn('gpt-6.3-astra', 'high'), count(initial),
    turn('gpt-5.4', 'medium'), count(initial, after), count(usage(160, 32, 45, 15), after),
    turn(), count(usage(165, 33, 45, 15), after), count(usage(167, 34, 45, 15), 'invalid'));
  const result = await createCodexUsageHistory({ directories }).read();
  const first = { requests: 1, uncached: 60, cacheRead: 30, cacheWrite: 10, output: 20 };
  assert.deepEqual(result.days, [
    { date: '2026-01-03', ...first, models: [{ name: high, ...first }] },
    { date: '2026-01-04', requests: 2, uncached: 45, cacheRead: 15, cacheWrite: 5, output: 13, models: [
      { name: 'GPT-5.4 (Medium)', requests: 1, uncached: 40, cacheRead: 15, cacheWrite: 5, output: 12 },
      { name: 'GPT-6.3-Astra', ...empty, requests: 1, uncached: 5, output: 1 },
    ] },
  ]);
  assert.deepEqual(result.undated, { ...empty, requests: 1, uncached: 2, output: 1 });
  const parsed = splitModelName(result.days[0].models[0].name);
  assert.equal(parsed.family, 'GPT-6.3-Astra');
  assert.equal(parsed.tier, 'High');
  assert.equal(motionThemes().dotColorFor(parsed.family), motionThemes().CODEX_PALETTE.accent);
  assert.deepEqual(splitModelName('GPT-6.3-Astra (Persistent)'), {
    key: 'gpt-6-3-astra', family: 'GPT-6.3-Astra', tier: 'Persistent', isDisplay: true,
  });
});

test('computeModelView preserves every model family without collapsing into Other bucket', () => {
  const models = Array.from({ length: 9 }, (_, i) => ({
    name: i === 1 ? 'GPT-6.3-Astra (Persistent)' : i === 2 ? 'GPT-6.3-Astra (High)' : `Model ${i + 1} (High)`,
    requests: 1, uncached: (9 - i) * 100, cacheRead: 0, cacheWrite: 0, output: 0,
  }));
  const view = computeModelView({ days: [{ date: '2026-12-21', models }] }, '2026-12-21', 'day', 0, (_name, idx) => `#c${idx}`);
  assert.equal(view.models.length, 8);
  assert.equal(view.models.some(m => m.name === null), false);
  const astra = view.models.find(m => m.name === 'GPT-6.3-Astra');
  assert.ok(astra);
  assert.equal(astra.tokens, 1500);
  assert.deepEqual(astra.tiers.map(t => [t.tier, t.tokens]), [['Persistent', 800], ['High', 700]]);
});

test('missing and reset totals fall back to last usage once and resume from the right baseline', async t => {
  const { directories, active } = fixture(t);
  write(active, 'session', meta('one'), count(usage(0)), count(usage(50, 10)),
    count(null, before, usage(5, 2)), count(usage(55, 12)), count(usage(60, 13)),
    count(usage(10, 3), before, usage(4, 2)), count(usage(10, 3)), count(usage(12, 4)));
  const { days } = await createCodexUsageHistory({ directories }).read();
  assert.equal(days[0].requests, 5);
  assert.equal(days[0].uncached, 66);
  assert.equal(days[0].output, 16);
});

test('project paths match exact, child, deleted sibling worktree and live gitdir without prefix collisions', async t => {
  const { directories, active, project, root } = fixture(t);
  const gitdir = path.join(project, '.git', 'worktrees', 'branch');
  const linked = path.join(root, 'different-name');
  fs.mkdirSync(gitdir, { recursive: true });
  fs.mkdirSync(linked);
  fs.writeFileSync(path.join(linked, '.git'), 'gitdir: ' + path.relative(linked, gitdir) + '\n');
  write(active, 'a', meta('a', project), count(usage(1)));
  write(active, 'b', meta('b'), turn('gpt-5.4', 'high', path.join(project, 'child')), count(usage(2)));
  write(active, 'c', meta('c', project + '-wt/deleted'), count(usage(4)));
  write(active, 'd', meta('d', linked), count(usage(8)));
  write(active, 'e', meta('e', project + '-wt-other'), count(usage(16)));
  write(active, 'f', meta('f', project + '2'), count(usage(32)));
  const history = createCodexUsageHistory({ directories });
  await history.read();
  const detail = history.summarizeForDir(project + '/');
  assert.equal(detail.days[0].uncached, 15);
  assert.equal(detail.globalTotalTokens, 63);
  assert.deepEqual(history.summarizeForProjectDirs({ p: project }).byProject.p, { requests: 4, totalTokens: 15 });
});

test('origin matches normalized SSH and HTTPS URLs and invalidates the config cache on mtime changes', async t => {
  const { directories, archived, project, other } = fixture(t);
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  const file = path.join(project, '.git', 'config');
  const config = name => '[remote "upstream"]\n url = git@github.com:team/old.git\n[remote "origin"]\n url = git@github.com:Team/' + name + '.git\n';
  fs.writeFileSync(file, config('app'));
  write(archived, 'match', meta('match', other, 'https://github.com/team/app.git/'), count(usage(10)));
  write(archived, 'miss', meta('miss', other, 'https://github.com/team/old'), count(usage(20)));
  const history = createCodexUsageHistory({ directories });
  await history.read();
  const reads = t.mock.method(fs, 'readFileSync');
  assert.equal(history.summarizeForDir(project).days[0].uncached, 10);
  assert.equal(history.summarizeForProjectDirs({ p: project }).byProject.p.totalTokens, 10);
  assert.equal(reads.mock.calls.filter(call => call.arguments[0] === file).length, 1);
  fs.writeFileSync(file, config('old'));
  fs.utimesSync(file, 100, 100);
  assert.equal(history.summarizeForDir(project).days[0].uncached, 20);
});

function agyRow(model, input, dated = true) {
  const fields = [bytes(4, encodeField(2, 0, input)), bytes(21, model)];
  if (dated) fields.push(bytes(9, bytes(4, encodeField(1, 0, Date.parse(before) / 1000))));
  return bytes(1, Buffer.concat(fields));
}

function mixedFixture(t) {
  const f = fixture(t);
  createTrajectoryDb(path.join(f.conversationsDir, 'chat.db'), { genMetadata: [
    { idx: 0, data: agyRow('Gemini', 30) },
    { idx: 1, data: agyRow(high, 2) },
    { idx: 2, data: agyRow('Gemini', 7, false) },
  ] });
  write(f.active, 'a', meta('a', f.project), turn('gpt-6.3-astra', 'high'), count(usage(100, 20, 30, 10)));
  write(f.archived, 'b', meta('b', f.other), turn('gpt-5.4'), count(usage(40, 4), after), count(usage(43, 4), 'invalid'));
  return f;
}

test('Overview merges SQLite and JSONL days, identical model buckets and undated usage', async t => {
  const { payload } = mixedFixture(t);
  const result = await collectUsageStatsAsync(payload);
  assert.equal(result.unread, 0);
  assert.deepEqual(result.days, [
    { date: '2026-01-03', requests: 3, uncached: 92, cacheRead: 30, cacheWrite: 10, output: 20, models: [
      { name: high, requests: 2, uncached: 62, cacheRead: 30, cacheWrite: 10, output: 20 },
      { name: 'Gemini', ...empty, requests: 1, uncached: 30 },
    ] },
    { date: '2026-01-04', ...empty, requests: 1, uncached: 40, output: 4,
      models: [{ name: 'GPT-5.4', ...empty, requests: 1, uncached: 40, output: 4 }] },
  ]);
  assert.deepEqual(result.undated, { ...empty, requests: 2, uncached: 10 });
});

test('detail merges project usage and global share while preserving byChat and supporting zero chats', async t => {
  const { payload, project, other } = mixedFixture(t);
  const result = await collectUsageStatsAsync({ ...payload, conversationIds: ['chat', 'chat'], projectDir: project });
  assert.equal(result.conversationCount, 1);
  assert.deepEqual(result.byChat, { chat: { totalTokens: 39, requests: 3 } });
  assert.equal(result.globalTotalTokens, 206);
  assert.equal(result.days.length, 1);
  assert.equal(result.days[0].uncached, 92);
  assert.equal(result.days[0].output, 20);
  assert.equal(result.undated.uncached, 7);
  for (const options of [{ conversationIds: [] }, {}]) {
    const only = await collectUsageStatsAsync({ ...payload, ...options, projectDir: other });
    assert.equal(only.conversationCount, 0);
    assert.equal(only.globalTotalTokens, 206);
    assert.equal(only.days[0].uncached, 40);
    assert.equal(only.undated.uncached, 3);
  }
  const idsOnly = await collectUsageStatsAsync({ ...payload, conversationIds: ['chat'] });
  assert.equal(idsOnly.globalTotalTokens, 206);
  assert.equal(idsOnly.days[0].uncached, 32);
});

test('grid merges projects, supports empty chat lists and caps project directories at 120', async t => {
  const { payload, project, other } = mixedFixture(t);
  const result = await collectUsageStatsAsync({
    ...payload, projectGroups: { p: ['chat'], q: [], r: [] }, projectDirs: { p: project, q: other },
  });
  assert.equal(result.globalTotalTokens, 206);
  assert.deepEqual(result.byProject, {
    p: { requests: 4, totalTokens: 159 }, q: { requests: 2, totalTokens: 47 }, r: { requests: 0, totalTokens: 0 },
  });
  const projectDirs = Object.fromEntries(Array.from({ length: 121 }, (_, i) => ['p' + i, project]));
  const only = await collectUsageStatsAsync({ ...payload, projectGroups: { p0: [] }, projectDirs });
  assert.equal(only.globalTotalTokens, 206);
  assert.equal(Object.keys(only.byProject).length, 120);
  assert.deepEqual(only.byProject.p0, { requests: 1, totalTokens: 120 });
  assert.equal(only.byProject.p120, undefined);
});

test('custom conversation roots isolate Codex while the shared daemon reads both CODEX_HOME trees', async t => {
  const { root, conversationsDir, project } = mixedFixture(t);
  for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME']) {
    const saved = process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
    process.env[key] = root;
  }
  for (const custom of [{ conversationsDir }, { conversationsDirs: [conversationsDir] }]) {
    const agy = await collectUsageStatsAsync(custom);
    assert.equal(agy.days.length, 1);
    assert.equal(agy.days[0].uncached, 32);
    assert.equal(agy.undated.uncached, 7);
  }
  const live = await collectUsageStatsAsync({ force: true });
  assert.deepEqual(live.days.map(day => day.uncached), [60, 40]);
  const detail = await collectUsageStatsAsync({ projectDir: project });
  assert.equal(detail.globalTotalTokens, 167);
  assert.equal(detail.days[0].requests, 1);
  assert.deepEqual((await collectUsageStatsAsync({ force: true })).days, live.days);
});
