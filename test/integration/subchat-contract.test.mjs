import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { getDatabaseSync } from '../../core/shared/sqlite.mjs';

test('Phase-0 Contract: conversation.subchat.{link,list,collect} and HistoryIndexStore parentCid linkage', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-subchat-contract-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const stateDir = path.join(tmpRoot, 'anti-claude');
  const brainDir = path.join(tmpRoot, 'brain');
  const conversationsDir = path.join(tmpRoot, 'conversations');
  const workspaceDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const parentCid = '11111111-1111-4111-8111-111111111111';
  const childCid = '22222222-2222-4222-8222-222222222222';
  const summariesDbPath = path.join(tmpRoot, 'conversation_summaries.db');
  const DatabaseSync = getDatabaseSync();
  assert.ok(DatabaseSync, 'node:sqlite must be available');

  const db = new DatabaseSync(summariesDbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      workspace_uris TEXT NOT NULL,
      title TEXT,
      parent_conversation_id TEXT,
      last_modified_time INTEGER
    );
  `);
  const wsJson = JSON.stringify([pathToFileURL(workspaceDir).href]);
  db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?)').run(parentCid, wsJson, 'Master Task', '', Date.now());
  db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?)').run(childCid, wsJson, '[Track-A] Child Task', '', Date.now());
  db.close();

  const childLogDir = path.join(brainDir, childCid, '.system_generated', 'logs');
  fs.mkdirSync(childLogDir, { recursive: true });
  fs.writeFileSync(
    path.join(childLogDir, 'transcript.jsonl'),
    JSON.stringify({
      step_index: 1,
      type: 'USER_INPUT',
      source: 'USER',
      content: `# Sub-chat Task (parent: conversation://${parentCid})\nImplement track A scene mesh.`,
      created_at: Date.now(),
    }) + '\n',
    'utf8'
  );

  const { linkSubchatRelations, listSubchatRelations, collectSubchatBriefs } = await import(
    '../../core/daemon/services/subchat-service.mjs'
  );
  const opts = { stateDir, brainDir, conversationsDir, summariesDbPath, lsAddress: '' };

  const linked = await linkSubchatRelations(
    {
      parentCid,
      parentTitle: 'Master Task',
      projectId: 'proj-alpha',
      children: [{ cid: childCid, title: '[Track-A] Child Task', track: 'Track-A', archived: false }],
    },
    opts
  );
  assert.equal(linked.ok, true);
  assert.equal(linked.linkedCount, 1);

  const listed = await listSubchatRelations({ parentCid }, opts);
  assert.equal(listed.ok, true);
  assert.equal(listed.relations[childCid]?.parentCid, parentCid);
  assert.equal(listed.relations[childCid]?.track, 'Track-A');

  const collected = await collectSubchatBriefs({ parentCid, parentTitle: 'Master Task' }, opts);
  assert.equal(collected.ok, true);
  assert.equal(collected.children.length, 1);
  assert.equal(collected.children[0].cid, childCid);
  assert.match(collected.digestPrompt, /Track-A/);

  const { HistoryIndexStore } = await import('../../core/daemon/services/history-index-store.mjs');
  const store = new HistoryIndexStore({ stateDir, brainDir, summariesDbPath });
  try {
    store.refreshSessions();
    const row = store.db.prepare('SELECT parentCid FROM sessions WHERE cid=?').get(childCid);
    assert.equal(row?.parentCid, parentCid);
  } finally {
    store.close();
  }
});
