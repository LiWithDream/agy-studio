import { deepEqual, doesNotMatch, equal, match, ok, throws } from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTempDir } from '../helpers/tmp.mjs';
import {
  computeCanonicalRepoIdentity, parseSessionAnchorLines, readAnchorDecisions,
} from '../../core/shared/anchor-paths.mjs';
import { readJsonl } from '../../core/shared/fs-atomic.mjs';
import { evaluateHookEvent } from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import { MCP_TOOLS, validateCall } from '../../studio/plugin/maga-anchors/mcp/anchors-mcp-server.mjs';
import { getWorkingGuidelines, handleAnchorsRpc, undoWorkingGuideline } from '../../core/daemon/services/memory-rules-service.mjs';
import { listProjectAnchorCandidates } from '../../core/daemon/services/anchor-curation-service.mjs';
import '../../core/daemon/rpc/domains/anchors.mjs';
import { resolveRpc } from '../../core/daemon/rpc/registry.mjs';
import { RPC_CONTRACT } from '../../studio/shared/rpc-contract.mjs';

const read = file => fs.readFileSync(file, 'utf8');
const write = (file, text) => fs.writeFileSync(file, text);
const mkdir = dir => fs.mkdirSync(dir, { recursive: true });
const cid = 'session_1';
const oldId = 'mem:111111111111', pinId = 'mem:222222222222';
const oldLine = `- [2025-07-04] Old lesson <!-- note:${oldId} cid:first -->`;
const pinned = `- Keep pinned <!-- note:${pinId} --> <!-- PiN -->`;
const full = ['# Heading', '', '- Keep hand-written', oldLine, pinned, ...Array(9).fill('- Manual')].join('\r\n') + '\r\n';

function fixture(t) {
  const root = makeTempDir('curation-', t), repoRoot = join(root, 'repo'), other = join(root, 'other');
  const stateDir = join(root, 'state'), pluginDataDir = join(root, 'plugin'), anchorsDataDir = join(stateDir, 'anchors-data');
  const memory = join(repoRoot, '.agents', 'memory');
  const opts = { homeDir: root, antigravityDir: root, stateDir, pluginDataDir, anchorsDataDir, brainDir: join(root, 'brain'),
    now: Date.UTC(2026, 4, 20), lsAddress: '' };
  for (const dir of [repoRoot, other]) {
    mkdir(join(dir, '.git'));
    write(join(dir, '.git', 'HEAD'), 'ref: refs/heads/feat/test\n');
  }
  mkdir(stateDir);
  mkdir(memory);
  const post = (name, args, extra = {}) => {
    const record = validateCall(name, args);
    evaluateHookEvent({ hookEventName: 'PostToolUse', cwd: repoRoot, conversationId: cid,
      toolCall: { name, args }, toolResult: { output: JSON.stringify(record) }, ...extra }, opts);
    return record;
  };
  const pre = (conversationId = cid, extra = {}) => evaluateHookEvent({
    hookEventName: 'PreInvocation', conversationId, cwd: repoRoot, ...extra,
  }, opts).injectSteps?.map(step => step.systemMessage.systemMessage) || [];
  const state = (id = cid) => JSON.parse(read(join(pluginDataDir, id + '.json')));
  const note = (text, fields = {}, extra) => post('memory_note', { topic: 'tips', text, ...fields }, extra);
  const anchor = (text, fields = {}, extra) => post('anchor', { kind: 'veto', text, scope: 'project', ...fields }, extra).anchorId;
  const rpc = (action, body = {}) => handleAnchorsRpc('anchors.' + action, { repoRoot, ...body }, opts);
  return { root, opts, repoRoot, other, memory, post, pre, state, note, anchor, rpc,
    journal: join(stateDir, 'memory-journal.jsonl'), index: join(memory, 'MEMORY.md'), card: join(memory, 'tips.md') };
}

test('AC1 canonical identity unifies symlinks and linked worktrees, parser honors legacy and per-line metadata', t => {
  const { root, repoRoot, other, opts } = fixture(t);
  const link = join(root, 'alias'), wt = join(root, 'linked'), gitDir = join(repoRoot, '.git', 'worktrees', 'linked');
  fs.symlinkSync(repoRoot, link, 'junction');
  mkdir(gitDir);
  mkdir(wt);
  write(join(wt, '.git'), 'gitdir: ' + gitDir);
  write(join(gitDir, 'commondir'), '../..');
  const identity = computeCanonicalRepoIdentity(repoRoot);
  match(identity.repoHash, /^[0-9a-f]{12}$/);
  deepEqual(computeCanonicalRepoIdentity(link), identity);
  equal(computeCanonicalRepoIdentity(wt).repoHash, identity.repoHash);
  equal(computeCanonicalRepoIdentity(wt).mainRoot, repoRoot);
  ok(computeCanonicalRepoIdentity(other).repoHash !== identity.repoHash);
  deepEqual(computeCanonicalRepoIdentity(root), { repoHash: 'none', mainRoot: '', commonDir: '', topLevel: '' });
  const [legacy, line] = parseSessionAnchorLines('<!-- repo: old -->\n- [veto] Keep <!-- id:inh:1 ts:1 -->\n' +
    '- [dead_end] [when: offline] Avoid retry <!-- id:anc:123456789abc ts:23 repo:new scope:project branch:fix/a rel:src subagent:1 -->');
  equal(legacy.scope, 'session');
  equal(legacy.repoHash, 'old');
  deepEqual(line, { kind: 'dead_end', when: 'offline', text: 'Avoid retry', anchorId: 'anc:123456789abc', ts: 23,
    repoHash: 'new', scope: 'project', branch: 'fix/a', rel: 'src', subagent: true });
  write(join(opts.stateDir, 'anchor-decisions.jsonl'), 'bad row\n{"anchorId":"anc:123456789abc","decision":"discarded"}\n');
  equal(readAnchorDecisions(opts.stateDir).get(line.anchorId).decision, 'discarded');
});

test('AC2 tool schemas and handlers enforce positive patterns, optional IDs, scope and text limits', () => {
  const schemas = Object.fromEntries(MCP_TOOLS.map(tool => [tool.name, tool.inputSchema]));
  deepEqual(schemas.anchor.required, ['kind', 'text']);
  deepEqual(schemas.memory_note.required, ['topic', 'text']);
  deepEqual(schemas.anchor_dismiss.required, ['anchorId']);
  deepEqual(schemas.history_list.required, []);
  deepEqual(schemas.history_search.required, ['query']);
  deepEqual(schemas.history_read.required, ['conversationId']);
  deepEqual(schemas.history_brief.required, ['conversationId']);
  deepEqual(schemas.anchor.properties.scope.enum, ['session', 'project']);
  for (const { properties } of Object.values(schemas)) {
    for (const field of Object.values(properties)) if (field.pattern) doesNotMatch(field.pattern, /\(\?<?[!=]|\\[1-9]/);
  }
  const args = { kind: 'quant', text: 'x'.repeat(500) };
  equal(validateCall('anchor', args).scope, 'session');
  for (const invalid of [{ kind: 'other' }, { scope: 'global' }, { when: ' ' }, { when: 'x'.repeat(161) }, { text: args.text + 'x' }]) {
    throws(() => validateCall('anchor', { ...args, ...invalid }));
  }
  const source = 'anc:abcdefabcdef';
  equal(validateCall('memory_note', { topic: 'tips', text: 'ok', replaces: oldId, source }).source, source);
  for (const invalid of [{ source: oldId }, { replaces: source }, { source: source + '1' }, { replaces: null }]) {
    throws(() => validateCall('memory_note', { topic: 'tips', text: 'ok', ...invalid }));
  }
  throws(() => validateCall('anchor_dismiss', { anchorId: oldId }));
  for (const reason of [' ', 'x'.repeat(161)]) throws(() => validateCall('anchor_dismiss', { anchorId: source, reason }));
});

test('AC3 project metadata survives compaction, subagents stay local and notices drain once alongside re-anchor', async t => {
  const { root, repoRoot, opts, anchor, note } = fixture(t);
  const cwd = join(repoRoot, 'src', 'lib');
  mkdir(cwd);
  anchor('Keep\nbackups', { when: 'before\nupgrade' }, { cwd, parentConversationId: cid });
  const roots = join(opts.pluginDataDir, 'repo-roots.json');
  const { repoHash } = computeCanonicalRepoIdentity(repoRoot);
  deepEqual(JSON.parse(read(roots)), { [repoHash]: repoRoot });
  fs.utimesSync(roots, 1, 1);
  anchor('Child one', {}, { isSubagent: true });
  anchor('Child two', {}, { parentConversationId: 'parent' });
  anchor('Child three', {}, { parent_conversation_id: 'parent' });
  equal(fs.statSync(roots).mtimeMs, 1000);
  const records = parseSessionAnchorLines(read(join(opts.pluginDataDir, 'sessions', cid + '.md')));
  equal(records[0].branch, 'feat/test');
  equal(records[0].rel, 'src/lib');
  equal(records[0].when, 'before upgrade');
  equal(records[0].text, 'Keep backups');
  equal(records.filter(row => row.subagent && row.scope === 'session').length, 3);
  equal(listProjectAnchorCandidates({ repoRoot }, opts).count, 1);
  const transcriptPath = join(root, 'transcript.jsonl');
  write(transcriptPath, '{"type":"CHECKPOINT","status":"DONE","step_index":9}\n');
  note('No target', { replaces: oldId });
  const invoke = () => evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: repoRoot, transcriptPath }, opts);
  const result = await invoke();
  const steps = result.injectSteps.map(step => step.systemMessage.systemMessage);
  equal(steps.length, 2);
  match(steps[0], /\[when: before upgrade\] Keep backups/);
  match(steps[0], /history_search/);
  doesNotMatch(steps[0], /<!--/);
  match(steps[1], /Memory Notice[\s\S]*replace_target_missing/);
  deepEqual(await invoke(), {});
});

test('AC4 feedback persists disabled, session cap, duplicate and fuse rejections with bounded queue', t => {
  const { opts, note, state, pre, journal, post } = fixture(t);
  const prefs = join(opts.stateDir, 'studio-prefs.json');
  write(prefs, '{"conversationMemoryEnabled":false}');
  note('Initial');
  match(pre()[0], /disabled/);
  write(prefs, '{}');
  note('Initial');
  equal(state().memoryRejectCount, 0);
  note('INITIAL');
  match(pre()[0], /duplicate/);
  note('Second');
  note('Third');
  note('Fourth');
  match(pre()[0], /session_cap/);
  const extra = { conversationId: 'fused' };
  for (let i = 0; i < 3; i++) post('anchor_dismiss', { anchorId: 'anc:000000000000' }, extra);
  note('Blocked', {}, extra);
  note('Still blocked', {}, extra);
  equal(state('fused').memoryRejectCount, 5);
  equal(state('fused').pendingMemoryFeedback.length, 4);
  match(pre('fused')[0], /source_anchor_invalid[\s\S]*reject_fuse_tripped/);
  equal(readJsonl(journal).length, 3);
});

test('AC4 full card offers only exact unpinned IDs and replaces in place with a lossless journal', t => {
  const { note, state, pre, journal, card, index, opts, repoRoot } = fixture(t);
  write(card, full);
  note('Next');
  const [feedback] = pre();
  match(feedback, /card_full.*mem:111111111111: Old lesson/);
  doesNotMatch(feedback, /222222222222|Manual|hand-written/);
  note('Invalid', { replaces: pinId });
  match(pre()[0], /replace_target_protected/);
  equal(read(card), full);
  equal(fs.existsSync(index), false);
  const { noteId } = note('Next', { replaces: oldId });
  equal(state().memoryRejectCount, 0);
  const [row] = readJsonl(journal);
  equal(row.replacedLine, oldLine);
  equal(row.replacedNoteId, oldId);
  equal(row.replacedText, 'Old lesson');
  equal(read(card), full.replace(oldLine, `- [2026-05-20] Next <!-- note:${noteId} cid:session_ -->`));
  equal(undoWorkingGuideline({ repoRoot, noteId }, opts).ok, true);
  equal(read(card), full);
  match(read(index), /Old lesson/);
});

test('AC4 topic and character budgets preserve the entire index, allow existing topics and trim only a new summary', t => {
  const { index, note, card, pre, memory } = fixture(t);
  const rows = Array.from({ length: 15 }, (_, i) => `- [topic${i}](topic${i}.md)`);
  const raw = '# Header\n\n' + rows.join('\n') + '\n';
  write(index, raw);
  note('Over limit');
  match(pre()[0], /topic_limit_reached.*topic0.*topic14/);
  equal(read(index), raw);
  equal(fs.existsSync(card), false);
  note('Existing', { topic: 'topic0' });
  match(read(join(memory, 'topic0.md')), /Existing/);
  const huge = '# ' + 'x'.repeat(2497) + '\n';
  write(index, huge);
  note('Too long');
  match(pre()[0], /index_char_limit/);
  equal(read(index), huge);
  equal(fs.existsSync(card), false);
  const prefix = huge.slice(0, 2460) + '\n';
  write(index, prefix);
  note('x'.repeat(120));
  equal(read(index).length, 2500);
  ok(read(index).startsWith(prefix));
});

test('AC4 source and wrapped dismiss resolve once, reject foreign, quantitative and decided anchors', t => {
  const { note, anchor, other, post, pre, opts, journal, repoRoot } = fixture(t);
  const source = anchor('Durable'), discard = anchor('Obsolete'), foreign = anchor('Foreign', {}, { cwd: other });
  const quant = anchor('Measure', { kind: 'quant' });
  note('Foreign', { source: foreign });
  note('Invalid', { source: quant });
  equal(pre()[0].match(/source_anchor_invalid/g).length, 2);
  const { noteId } = note('Promote', { source });
  const args = { anchorId: discard, reason: 'stale' };
  post('anchor_dismiss', args, { toolCall: { name: 'call_mcp_tool', args: {
    ToolName: 'default_api:mcp_maga-anchors_maga-anchors_anchor_dismiss', Arguments: JSON.stringify(args),
  } } });
  const decisions = readAnchorDecisions(opts.stateDir);
  equal(decisions.size, 2);
  equal(decisions.get(discard).reason, 'stale');
  equal(decisions.get(discard).decision, 'discarded');
  equal(decisions.get(source).noteId, noteId);
  equal(decisions.get(source).decision, 'promoted');
  equal(decisions.get(source).mainRoot, repoRoot);
  note('Again', { source });
  post('anchor_dismiss', args);
  post('anchor_dismiss', { anchorId: foreign });
  equal(pre()[0].match(/source_anchor_invalid/g).length, 3);
  equal(readJsonl(journal).length, 1);
  equal(readJsonl(join(opts.stateDir, 'anchor-decisions.jsonl')).length, 2);
});

test('AC5 curation RPC filters and orders both session stores, reports readiness, resolves and scopes decisions', async t => {
  const { anchor, opts, repoRoot, other, rpc, card, index, journal } = fixture(t);
  for (const action of ['anchors.candidates.get', 'anchors.candidate.dismiss', 'anchors.candidate.promote']) {
    ok(RPC_CONTRACT[action]);
    ok(resolveRpc(action));
  }
  const ids = [];
  for (let i = 0; i < 4; i++) {
    opts.now++;
    ids.unshift(anchor('Lesson ' + i, { kind: 'dead_end' }));
  }
  anchor('Quant', { kind: 'quant' });
  anchor('Local', { scope: 'session' });
  opts.now -= 10;
  anchor('Lesson 1', { kind: 'dead_end' }, { conversationId: 'second' });
  const otherId = anchor('Lesson 2', { kind: 'dead_end' }, { cwd: other });
  const { repoHash } = computeCanonicalRepoIdentity(repoRoot);
  const fallback = join(opts.anchorsDataDir, 'sessions');
  mkdir(fallback);
  write(join(fallback, 'older.md'), [
    `<!-- repo: ${repoHash} -->`,
    '- [veto] Inherited <!-- id:inh:000000000000 scope:project -->',
    '- [veto] No repo <!-- id:anc:000000000001 repo:none scope:project -->',
    '- [veto] Subagent <!-- id:anc:000000000002 scope:project subagent:1 -->',
    '- [veto] Legacy <!-- id:anc:000000000003 -->',
    '- [veto] Valid <!-- id:anc:000000000004 ts:1 scope:project -->',
  ].join('\n'));
  const result = await rpc('candidates.get', { lang: 'en' });
  equal(result.count, 5);
  equal(result.threshold, 5);
  equal(result.ready, true);
  deepEqual(result.candidates.map(item => item.anchorId), [...ids, 'anc:000000000004']);
  for (const pattern of [/current files/, /absolute dates/, /0–2/, /Zero promotions/, /tests or locks/, /source: 'anc:/,
    /anchor_dismiss/, /Resolve every listed ID/, /anc:000000000004/]) match(result.curationPrompt, pattern);
  const summary = getWorkingGuidelines({ repoRoot }, opts).anchorCuration;
  equal(summary.ready, true);
  deepEqual(summary.candidates, result.candidates);
  const dismissed = await rpc('candidate.dismiss', { anchorId: otherId, reason: 'expired' });
  equal(dismissed.decision, 'discarded');
  equal((await rpc('candidate.dismiss', { anchorId: otherId })).ok, false);
  equal((await rpc('candidates.get', { repoRoot: other })).count, 1);
  const promoted = await rpc('candidate.promote', { anchorId: ids[0], topic: 'tips', text: 'Verified' });
  equal(promoted.decision, 'promoted');
  match(read(card), /Verified/);
  match(read(index), /tips\.md/);
  equal(readJsonl(journal)[0].source, ids[0]);
  equal(readAnchorDecisions(opts.stateDir).get(ids[0]).noteId, promoted.noteId);
  const after = await rpc('candidates.get');
  equal(after.count, 3);
  equal(after.ready, false);
  match(after.curationPrompt, /晋升 0 条完全正常/);
});

test('AC5 direct promotion enforces all three budgets, pin, missing and symlink checks before deciding', async t => {
  const { root, opts, repoRoot, anchor, rpc, pre, note, card, index, memory, journal } = fixture(t);
  const anchorId = anchor('Boundary');
  const promote = fields => rpc('candidate.promote', { anchorId, topic: 'tips', text: 'New lesson', ...fields });
  equal((await promote({ repoRoot: root })).error, 'source_anchor_invalid');
  equal((await promote({ topic: '../escape' })).error, 'invalid_topic');
  write(card, full);
  equal((await promote()).error, 'card_full');
  equal((await promote({ replaces: pinId })).error, 'replace_target_protected');
  equal((await promote({ replaces: 'mem:000000000000' })).error, 'replace_target_missing');
  write(index, '# ' + 'x'.repeat(2500));
  equal((await promote({ replaces: oldId })).error, 'index_char_limit');
  write(index, Array.from({ length: 15 }, (_, i) => `- [name](topic${i}.md)`).join('\n'));
  equal((await promote({ replaces: oldId })).error, 'topic_limit_reached');
  const outside = join(root, 'outside');
  fs.renameSync(memory, outside);
  fs.symlinkSync(outside, memory, 'junction');
  equal((await promote({ replaces: oldId })).error, 'symlink_target_forbidden');
  note('Through link');
  match(pre()[0], /symlink/);
  equal(read(card), full);
  equal(readAnchorDecisions(opts.stateDir).size, 0);
  equal(fs.existsSync(journal), false);
  equal(listProjectAnchorCandidates({ repoRoot }, opts).count, 1);
});

test('AC5 promotion history hides superseded notes and undo restores an absent line without overwriting manual edits', async t => {
  const { opts, repoRoot, anchor, rpc, note, card, index } = fixture(t);
  const { noteId: replaces } = note('Original');
  const before = read(card);
  const anchorId = anchor('Updated');
  const result = await rpc('candidate.promote', { anchorId, topic: 'tips', text: 'Current', replaces });
  equal(result.ok, true);
  const guidelines = () => getWorkingGuidelines({ repoRoot }, opts);
  const updated = guidelines();
  equal(updated.anchorCuration.recentReplacements[0].replacedNoteId, replaces);
  deepEqual(updated.memoryNotes.map(item => item.text), ['Current']);
  match(read(index), /Current/);
  write(card, '# Heading\n- Manual Current\n');
  equal(undoWorkingGuideline({ repoRoot, noteId: result.noteId }, opts).ok, true);
  equal(read(card), '# Heading\n- Manual Current\n' + before);
  match(read(index), /Original/);
  deepEqual(guidelines().memoryNotes.map(item => item.text), ['Original']);
  equal(guidelines().anchorCuration.recentReplacements.length, 0);
});
