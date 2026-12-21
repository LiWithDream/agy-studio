import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTempDir } from '../helpers/tmp.mjs';
import { requestHistory, resolveHistoryIpcPaths } from '../../core/shared/history-ipc.mjs';
import { transcriptPaths } from '../../core/shared/transcript.mjs';
import { createHistoryIndexService } from '../../core/daemon/services/history-index-service.mjs';
import { startHistoryIpcServer } from '../../core/daemon/services/history-ipc.mjs';
import { dispatchRpc } from '../../core/daemon/rpc/dispatch.mjs';

const serverFile = fileURLToPath(new URL('../../studio/plugin/maga-anchors/mcp/anchors-mcp-server.mjs', import.meta.url));
const conversationId = 'local-session';
const foreign = 'other-session';

async function fixture(t, run) {
  const root = makeTempDir('history-ipc-', t);
  const stateDir = path.join(root, 'state'), brainDir = path.join(root, 'brain');
  const workspaceRoot = path.join(root, 'local'), other = path.join(root, 'other');
  const summariesDbPath = path.join(root, 'conversation_summaries.db');
  const db = new DatabaseSync(summariesDbPath);
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id,workspace_uris,title,parent_conversation_id)');
    for (const [cid, dir] of [[conversationId, workspaceRoot], [foreign, other]]) {
      fs.mkdirSync(dir);
      db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?)')
        .run(cid, JSON.stringify([pathToFileURL(dir).href]), cid, cid === conversationId ? foreign : null);
      const { full } = transcriptPaths(cid, { brainDir });
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, [
        { type: 'USER_INPUT', step_index: 1, content: '检索目标 ' + cid },
        { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [
          { name: 'edit_file', args: { Path: 'report.md' } },
          { name: 'run_command', id: 'check', args: { CommandLine: 'verify report' } },
        ] },
        { type: 'GENERIC', step_index: 3, tool_call_id: 'check', exit_code: 0 },
      ].map(row => JSON.stringify(row)).join('\n') + '\n');
    }
  } finally { db.close(); }
  const service = createHistoryIndexService({ stateDir, brainDir, summariesDbPath });
  let server;
  try {
    assert.equal((await service.start()).ok, true);
    server = await startHistoryIpcServer({ stateDir, service });
    await run({ stateDir, workspaceRoot, other, service });
  } finally {
    await server?.close();
    await service.close();
  }
  assert.deepEqual(await requestHistory('list', {}, { stateDir, workspaceRoot }), { ok: false, error: 'unavailable' });
}

test('history IPC named pipe / UDS paths, authenticated read-only operations, workspace isolation and offline', async t => {
  await fixture(t, async ({ stateDir, workspaceRoot, other, service }) => {
    const paths = resolveHistoryIpcPaths({ stateDir });
    const windows = resolveHistoryIpcPaths({ stateDir, platform: 'win32' });
    assert.ok(windows.sockPath.startsWith('\\\\.\\pipe\\agy-history-'));
    assert.match(windows.sockPath, /-[0-9a-f]{16}$/);
    const long = resolveHistoryIpcPaths({ stateDir: stateDir + 'x'.repeat(120), platform: 'darwin' });
    assert.ok(Buffer.byteLength(long.sockPath) <= 95);
    if (process.platform !== 'win32') assert.equal(fs.statSync(paths.tokenPath).mode & 0o777, 0o600);
    const ask = (op, params) => requestHistory(op, params, { stateDir, workspaceRoot });
    const listed = await ask('list', {});
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.rows.map(row => row.conversationId), [conversationId]);
    assert.equal(JSON.stringify(listed).includes(foreign), false);
    const first = await ask('read', { conversationId, limit: 1 });
    assert.ok(first.cursor);
    const second = await ask('read', { conversationId, limit: 1, cursor: first.cursor });
    assert.equal(second.rows[0].step, 2);
    assert.equal((await ask('read', { conversationId, limit: 1, cursor: first.cursor + 'b' })).ok, false);
    assert.equal((await ask('brief', { conversationId: foreign })).error, 'forbidden');
    assert.equal((await ask('search', { query: '检索目标', parentCid: foreign })).error, 'forbidden');
    assert.equal((await ask('list', { workspace: other })).error, 'forbidden');
    assert.equal((await ask('sync', {})).error, 'invalid_request');
    assert.equal((await service.request('list', {}, { currentCid: conversationId })).rows[0].conversationId, conversationId);
    const noCaller = await dispatchRpc({ reqId: 1, action: 'history.list', payload: { workspaceRoot } });
    assert.equal(noCaller.result.error, 'forbidden');
    const original = fs.readFileSync(paths.tokenPath, 'utf8').trim();
    fs.writeFileSync(paths.tokenPath, (original[0] === '0' ? '1' : '0') + original.slice(1));
    assert.deepEqual(await ask('list', {}), { ok: false, error: 'unauthorized' });
  });
});

function mcpBatch({ stateDir, workspaceRoot }, calls) {
  const child = spawn(process.execPath, [serverFile], {
    cwd: workspaceRoot, windowsHide: true, timeout: 15000,
    env: { ...process.env, AGY_STUDIO_STATE_DIR: stateDir, ANTI_CLAUDE_STATE_DIR: stateDir },
  });
  const chunks = [];
  child.stdout.on('data', data => chunks.push(data));
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) return reject(new Error('MCP process failed ' + stderr));
      resolve(Buffer.concat(chunks));
    });
    child.stdin.end(calls.map(([id, name, args, framed]) => {
      const json = JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
      return framed ? 'Content-Length: ' + Buffer.byteLength(json) + '\r\n\r\n' + json : json + '\n';
    }).join(''));
  });
}

function decodeFrames(buffer) {
  const responses = new Map();
  while (buffer.length) {
    const header = /^Content-Length: (\d+)\r\n\r\n/i.exec(buffer.toString('latin1'));
    const start = header?.[0].length ?? 0;
    const end = header ? start + Number(header[1]) : buffer.indexOf(10);
    assert.ok(end > start && end <= buffer.length);
    const { id, result } = JSON.parse(buffer.toString('utf8', start, end));
    const body = JSON.parse(result.content[0].text);
    assert.equal(result.isError, !body.ok);
    assert.equal(responses.has(id), false);
    responses.set(id, { body, framed: !!header });
    buffer = buffer.subarray(end + (header ? 0 : 1));
  }
  return responses;
}

test('mixed JSONL and Content-Length async MCP preserves ids, cwd binding, all four history and three original tools', async t => {
  let opts;
  await fixture(t, async ctx => {
    opts = ctx;
    const calls = [
      [0, 'history_search', { query: '检索目标' }, true],
      ['0', 'anchor', { kind: 'veto', text: 'Keep files' }, false],
      [2, 'history_list', {}, false],
      [3, 'memory_note', { topic: 'tests', text: 'Use fixtures' }, true],
      ['read', 'history_read', { conversationId, step: 1, full: true }, false],
      [5, 'anchor_dismiss', { anchorId: 'anc:111111111111' }, true],
      ['brief', 'history_brief', { conversationId }, true],
      [7, 'history_read', { conversationId: foreign, full: true }, true],
      [8, 'history_list', { workspace: ctx.other }, false],
      [9, 'history_list', { workspaceRoot: ctx.other }, true],
      [10, 'anchor', { kind: 'invalid', text: 'x' }, false],
    ];
    const responses = decodeFrames(await mcpBatch(ctx, calls));
    assert.equal(responses.size, calls.length);
    for (const [id, , , framed] of calls) assert.equal(responses.get(id).framed, framed);
    const result = id => responses.get(id).body;
    assert.deepEqual(result(0).rows.map(r => r.conversationId), [conversationId]);
    assert.equal(result('0').kind, 'veto');
    assert.equal(result(2).rows.length, 1);
    assert.match(result(3).noteId, /^mem:/);
    assert.equal(result('read').rows[0].body, '检索目标 ' + conversationId);
    assert.equal(result(5).anchorId, 'anc:111111111111');
    assert.match(result('brief').brief, /检索目标[\s\S]*report\.md[\s\S]*PASS #2 verify report/);
    assert.equal(result(7).error, 'forbidden');
    assert.equal(result(8).error, 'forbidden');
    assert.equal(result(9).error, 'invalid_arguments');
    assert.equal(result(10).error, 'Invalid kind');
  });
  const offline = decodeFrames(await mcpBatch(opts, [[1, 'history_list', {}, false]]));
  assert.equal(offline.get(1).body.error, 'unavailable');
});
