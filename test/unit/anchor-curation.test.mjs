import { deepEqual, doesNotMatch, equal, match, ok, throws } from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTempDir } from '../helpers/tmp.mjs';
import {
  computeCanonicalRepoIdentity, parseSessionAnchorLines, readAnchorDecisions,
  compileBoundarySnapshot, matchGlobalBoundaries, parseBoundaryLines,
} from '../../core/shared/anchor-paths.mjs';
import { readJsonl } from '../../core/shared/fs-atomic.mjs';
import { evaluateHookEvent } from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import { MCP_TOOLS, validateCall } from '../../studio/plugin/maga-anchors/mcp/anchors-mcp-server.mjs';
import { getWorkingGuidelines, handleAnchorsRpc, undoWorkingGuideline } from '../../core/daemon/services/memory-rules-service.mjs';
import {
  dismissAnchorCandidate, getAnchorCurationSummary, listProjectAnchorCandidates, promoteAnchorCandidate, undoMemoryCard,
} from '../../core/daemon/services/anchor-curation-service.mjs';
import { enrichAnchorsStatus, handleAnchorsStatusRpc } from '../../core/daemon/rpc/domains/anchors.mjs';
import { resolveRpc } from '../../core/daemon/rpc/registry.mjs';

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
  deepEqual(line, { id: 'anc:123456789abc', rev: 1, status: 'active', allow: '', deny: '', subjects: [],
    replaces: '', source: '', proposedScope: 'session', missingAllowBoundary: false,
    kind: 'dead_end', when: 'offline', text: 'Avoid retry', anchorId: 'anc:123456789abc', ts: 23,
    repoHash: 'new', scope: 'project', branch: 'fix/a', rel: 'src', subagent: true });
  write(join(opts.stateDir, 'anchor-decisions.jsonl'), 'bad row\n{"anchorId":"anc:123456789abc","decision":"discarded"}\n');
  equal(readAnchorDecisions(opts.stateDir).get(line.anchorId).decision, 'discarded');
});

test('AC2 tool schemas and handlers enforce 3-tool surface, action add/revoke, and RE2-safe patterns', () => {
  const schemas = Object.fromEntries(MCP_TOOLS.map(tool => [tool.name, tool.inputSchema]));
  deepEqual(Object.keys(schemas).sort(), ['anchor', 'history_read', 'history_search']);
  deepEqual(schemas.anchor.required, ['kind', 'text']);
  equal(schemas.anchor.properties.scope, undefined);
  deepEqual(schemas.anchor.properties.action.enum, ['add', 'revoke']);
  deepEqual(schemas.anchor.properties.kind.enum, ['boundary', 'veto', 'dead_end', 'quant']);
  equal(schemas.anchor.properties.subjects.items.pattern, '^\\S+$');
  equal(schemas.anchor.properties.replaces.pattern, '^anc:[0-9a-f]{12}$');
  deepEqual(schemas.history_search.required, []);
  equal(schemas.history_search.properties.recencyDecay.type, 'boolean');
  deepEqual(schemas.history_read.required, ['conversationId']);
  for (const { properties } of Object.values(schemas)) {
    for (const field of Object.values(properties)) if (field.pattern) doesNotMatch(field.pattern, /\(\?<?[!=]|\\[1-9]/);
  }
  const args = { kind: 'quant', text: 'x'.repeat(500) };
  equal(validateCall('anchor', args).action, 'add');
  equal(validateCall('anchor', { ...args, action: 'revoke' }).action, 'revoke');
  for (const invalid of [{ kind: 'other' }, { action: 'delete' }, { when: ' ' }, { when: 'x'.repeat(161) }, { text: args.text + 'x' }]) {
    throws(() => validateCall('anchor', { ...args, ...invalid }));
  }
  for (const retired of ['memory_note', 'anchor_dismiss', 'history_list', 'history_brief']) {
    throws(() => validateCall(retired, {}), /Unknown tool/);
  }
});

test('AC3 session anchors persist to unified stateDir path, survive compaction re-anchor, and support revoke', async t => {
  const { root, repoRoot, opts, anchor, post } = fixture(t);
  const cwd = join(repoRoot, 'src', 'lib');
  mkdir(cwd);
  anchor('Keep\nbackups', { when: 'before\nupgrade' }, { cwd, parentConversationId: cid });
  const unifiedFile = join(opts.stateDir, 'anchors-data', 'sessions', `${cid}.md`);
  const records = parseSessionAnchorLines(read(unifiedFile));
  equal(records.length, 1);
  equal(records[0].when, 'before upgrade');
  equal(records[0].text, 'Keep backups');
  equal(listProjectAnchorCandidates({ repoRoot }, opts).error, 'curation_retired');
  const transcriptPath = join(root, 'transcript.jsonl');
  write(transcriptPath, '{"type":"CHECKPOINT","status":"DONE","step_index":9}\n');
  const invoke = () => evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: repoRoot, transcriptPath }, opts);
  const result = await invoke();
  const steps = result.injectSteps.map(step => step.systemMessage.systemMessage);
  equal(steps.length, 1);
  match(steps[0], /\[when: before upgrade\] Keep backups/);
  match(steps[0], /history_search/);
  doesNotMatch(steps[0], /<!--/);
  deepEqual(await invoke(), {});
  post('anchor', { kind: 'veto', text: 'Keep backups', action: 'revoke' });
  equal(parseSessionAnchorLines(read(unifiedFile)).length, 0);
  match(read(unifiedFile), /rev:2 status:revoked/);
});

test('AC5 k/5 curation RPCs are retired while anchors.status.get exposes activeAnchors and lastReanchor', async t => {
  const { root, opts, repoRoot } = fixture(t);
  for (const retired of ['anchors.candidates.get', 'anchors.candidate.dismiss', 'anchors.candidate.promote']) {
    equal(resolveRpc(retired), undefined);
  }
  ok(resolveRpc('anchors.status.get'));
  equal(listProjectAnchorCandidates({ repoRoot }, opts).error, 'curation_retired');
  equal(dismissAnchorCandidate({ repoRoot, anchorId: 'anc:000000000001' }, opts).error, 'curation_retired');
  equal(promoteAnchorCandidate({ repoRoot, anchorId: 'anc:000000000001' }, opts).error, 'curation_retired');
  equal(getAnchorCurationSummary(repoRoot, opts).count, 0);

  // Primary store: <stateDir>/anchors-data/sessions/<cid>.md + <cid>.json
  const primarySessions = join(opts.stateDir, 'anchors-data', 'sessions');
  mkdir(primarySessions);
  const lines = [
    '- [dead_end] [when: offline] Avoid retry <!-- id:anc:000000000001 ts:1 -->',
    '- [veto] [when: release] Never skip build <!-- id:anc:000000000002 ts:2 -->',
    ...Array.from({ length: 13 }, (_, i) => `- [quant] Metric #${i} <!-- id:anc:${String(i + 10).padStart(12, '0')} ts:${i + 3} -->`),
  ];
  write(join(primarySessions, `${cid}.md`), lines.join('\n') + '\n');
  write(join(opts.stateDir, 'anchors-data', `${cid}.json`), JSON.stringify({
    lastReanchoredCheckpointStep: 14,
    lastReanchoredCheckpointSig: 'abc123',
  }));
  const primaryStatus = await handleAnchorsStatusRpc({ cascadeId: cid, repoRoot }, opts);
  equal(primaryStatus.ok, true);
  equal(primaryStatus.activeAnchors.length, 12);
  const first = primaryStatus.activeAnchors[0];
  deepEqual([first.kind, first.text, first.when, first.anchorId, first.rev, first.missingAllowBoundary],
    ['veto', 'Never skip build', 'release', 'anc:000000000002', 1, true]);
  deepEqual(primaryStatus.lastReanchor, { checkpointStep: 14, checkpointOffset: null, at: null, count: 0, anchorCount: 0, status: 'empty' });

  // Manual one-click delete via anchors.session.delete (by anchorId & invalid cid).
  ok(resolveRpc('anchors.session.delete'));
  equal((await handleAnchorsRpc('anchors.session.delete', { cascadeId: '../bad', anchorId: 'anc:000000000002' }, opts)).ok, false);
  const delById = await handleAnchorsRpc('anchors.session.delete', { cascadeId: cid, anchorId: 'anc:000000000002' }, opts);
  equal(delById.ok, true);
  equal(delById.removed, true);
  equal(delById.activeAnchors.some(a => a.anchorId === 'anc:000000000002'), false);

  // Read-only fallback store: <antigravityDir>/plugin_data/maga-anchors/sessions/<cid>.md + <cid>.json
  const fallbackCid = 'session_legacy';
  const legacyDir = join(root, 'plugin_data', 'maga-anchors');
  mkdir(join(legacyDir, 'sessions'));
  write(join(legacyDir, 'sessions', `${fallbackCid}.md`), '- [veto] [when: ci] Keep lockfile\n');
  write(join(legacyDir, `${fallbackCid}.json`), JSON.stringify({ lastReanchoredCheckpointStep: 7 }));
  const fallbackStatus = enrichAnchorsStatus({ ok: true, cid: fallbackCid, compactionCount: 2 }, { cascadeId: fallbackCid }, {
    stateDir: opts.stateDir, antigravityDir: root,
  });
  const legacy = row => ({ kind: row.kind, text: row.text, when: row.when });
  deepEqual(fallbackStatus.activeAnchors.map(legacy), [{ kind: 'veto', text: 'Keep lockfile', when: 'ci' }]);
  deepEqual(fallbackStatus.lastReanchor, { checkpointStep: 7, compactionCount: 2, anchorCount: 1, count: 1, status: 'injected' });

  // Deleting a legacy fallback anchor writes filtered/empty file to primary store so it does not resurrect,
  // and explicit empty when: '' matches only the unconditioned row (not [when: release]).
  const sameTextCid = 'session_when_exact';
  write(join(legacyDir, 'sessions', `${sameTextCid}.md`), '- [veto] [when: release] Keep lockfile\n- [veto] Keep lockfile\n');
  const delEmptyWhen = await handleAnchorsRpc('anchors.session.delete', {
    cascadeId: sameTextCid, kind: 'veto', text: 'Keep lockfile', when: '',
  }, { ...opts, antigravityDir: root });
  equal(delEmptyWhen.ok, true);
  equal(delEmptyWhen.removed, true);
  deepEqual(delEmptyWhen.activeAnchors.map(legacy), [{ kind: 'veto', text: 'Keep lockfile', when: 'release' }]);

  const delLegacy = await handleAnchorsRpc('anchors.session.delete', {
    cascadeId: fallbackCid, kind: 'veto', text: 'Keep lockfile', when: 'ci',
  }, { ...opts, antigravityDir: root });
  equal(delLegacy.ok, true);
  equal(delLegacy.removed, true);
  deepEqual(delLegacy.activeAnchors, []);
  const afterLegacyDel = await handleAnchorsStatusRpc({ cascadeId: fallbackCid, repoRoot }, { ...opts, antigravityDir: root });
  deepEqual(afterLegacyDel.activeAnchors, []);
});

test('AC5 undoMemoryCard restores a replaced note without overwriting manual edits', t => {
  const { repoRoot, card, index } = fixture(t);
  write(card, '# Heading\n- Manual Current\n');
  const res = undoMemoryCard(repoRoot, 'tips', 'mem:999999999999', {
    text: 'Current',
    replacedLine: '- [2026-05-20] Original <!-- note:mem:111111111111 cid:session_ -->',
  });
  equal(res.ok, true);
  match(read(card), /Manual Current/);
  match(read(card), /Original/);
  match(read(index), /Original/);
});

test('replacement lineage, equal revision revocation and whole-record budgets', () => {
  const rows = parseBoundaryLines('- [veto] old <!-- id:anc:000000000001 -->\n' +
    '- [boundary] new || allow: yes || deny: no <!-- id:anc:000000000002 replaces:anc:000000000001 subjects:Token -->');
  const full = compileBoundarySnapshot(rows);
  equal(full.items.length, 1);
  equal(matchGlobalBoundaries(rows, 'token').rendered, full.rendered);
  equal(matchGlobalBoundaries(rows, 'other').rendered, '');
  const folded = compileBoundarySnapshot(rows, { maxChars: full.rendered.length - 1 });
  equal(folded.budgetFolded, true);
  equal(folded.rendered, '');
  equal(compileBoundarySnapshot([...rows, { ...rows[1], status: 'revoked' }]).items.length, 0);
});

test('document CAS rejects stale saves and snapshots the previous version', async t => {
  const { rpc, opts } = fixture(t);
  const scope = 'global';
  const { hash } = await rpc('doc.read', { scope });
  const body = { scope, content: '- [veto] Keep', baseHash: hash };
  const saved = await rpc('doc.save', body);
  equal(saved.ok, true);
  equal((await rpc('doc.save', body)).error, 'conflict_stale_hash');
  equal((await rpc('doc.save', { ...body, baseHash: saved.hash, content: 'updated' })).ok, true);
  const dir = join(opts.stateDir, 'rule-snapshots');
  ok(fs.readdirSync(dir).some(name => JSON.parse(read(join(dir, name))).content === body.content));
});
