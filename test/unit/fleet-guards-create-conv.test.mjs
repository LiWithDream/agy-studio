import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkCreateConversationGuard,
  evaluate,
  readSyncedExecutorModel,
} from '../../studio/plugin/maga-opus-gate/hooks/roles/fleet-guards.mjs';

function makeStateDir(executorModelId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fg-'));
  if (executorModelId !== undefined) {
    fs.writeFileSync(
      path.join(dir, 'session-model-state.json'),
      JSON.stringify({ version: 1, executorModelId, locks: {} }),
      'utf8'
    );
  }
  return dir;
}

test('fleet-guards reads synced executor model with safe fallback', () => {
  const emptyDir = makeStateDir();
  const customDir = makeStateDir('gemini-4-argon-high');
  const badDir = makeStateDir('pro');
  try {
    assert.equal(readSyncedExecutorModel({ stateDir: emptyDir }), 'gemini-4-neon-high');
    assert.equal(readSyncedExecutorModel({ stateDir: customDir }), 'gemini-4-argon-high');
    assert.equal(readSyncedExecutorModel({ stateDir: badDir }), 'gemini-4-neon-high');
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(customDir, { recursive: true, force: true });
    fs.rmSync(badDir, { recursive: true, force: true });
  }
});

test('fleet-guards enforces synced executor model on inline CreateConversation and exempts milestone-handoff', () => {
  const stateDir = makeStateDir('gemini-4-neon-high');
  try {
    const okCmd = `curl -sS -X POST "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation" -d '{"model": "gemini-4-neon-high", "title": "task"}'`;
    assert.equal(checkCreateConversationGuard(okCmd, { stateDir }), null);

    const wrongCmd = `curl -sS -X POST "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation" -d '{"model": "gemini-4-carbon-high", "title": "task"}'`;
    const wrongVerdict = checkCreateConversationGuard(wrongCmd, { stateDir });
    assert.equal(wrongVerdict?.decision, 'deny');
    assert.match(wrongVerdict.reason, /gemini-4-neon-high/);

    const missingCmd = `curl -sS -X POST "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation" -d '{"title": "task"}'`;
    assert.equal(checkCreateConversationGuard(missingCmd, { stateDir })?.decision, 'deny');

    const proCmd = `curl -sS -X POST "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation" -d '{"model": "pro", "tags": ["milestone-handoff"]}'`;
    assert.equal(checkCreateConversationGuard(proCmd, { stateDir })?.decision, 'deny');

    const opusCmd = `curl -sS -X POST "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation" -d '{"model": "claude-opus-5-5-high", "tags": ["milestone-handoff"]}'`;
    assert.equal(checkCreateConversationGuard(opusCmd, { stateDir })?.decision, 'deny');

    const handoffCmd = `curl -sS -X POST "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation" -d '{"model": "gemini-4-carbon-xhigh", "tags": ["milestone-handoff"]}'`;
    assert.equal(checkCreateConversationGuard(handoffCmd, { stateDir }), null);

    const spoofTitleCmd = `curl -sS -X POST "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation" -d '{"model": "gemini-4-carbon-high", "title": "milestone-handoff"}'`;
    assert.equal(checkCreateConversationGuard(spoofTitleCmd, { stateDir })?.decision, 'deny');

    const splitInline = `curl -sS -X POST "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation" -d '{"model": "gemini-4-carbon-high"}' # {"tags": ["milestone-handoff"]}`;
    assert.equal(checkCreateConversationGuard(splitInline, { stateDir })?.decision, 'deny');

    const promptSpoof = `curl -sS -X POST "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation" -d '{"model": "gemini-4-carbon-high", "prompt": [{"text": "explain \\"tags\\": [\\"milestone-handoff\\"]"}]}'`;
    assert.equal(checkCreateConversationGuard(promptSpoof, { stateDir })?.decision, 'deny');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('fleet-guards honors args.Cwd over payload.cwd and rejects multi-model or decoupled handoff spoof', () => {
  const stateDir = makeStateDir('gemini-4-neon-high');
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-root-'));
  const subDir = path.join(rootDir, 'scripts');
  fs.mkdirSync(subDir, { recursive: true });
  try {
    const pyPath = path.join(subDir, 'spawn.py');
    fs.writeFileSync(pyPath, [
      'url = "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation"',
      'payload = {"model": "gemini-4-carbon-high", "tags": ["other"]}',
    ].join('\n'), 'utf8');
    const verdict = evaluate('PreToolUse', {
      toolName: 'run_command',
      args: { CommandLine: 'python spawn.py', Cwd: subDir },
      payload: { cwd: rootDir },
      stateDir,
    });
    assert.equal(verdict?.decision, 'deny');
    assert.equal(checkCreateConversationGuard('python spawn.py', { stateDir, cwd: rootDir }), null);

    const multiPy = path.join(subDir, 'multi.py');
    fs.writeFileSync(multiPy, [
      'url = "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation"',
      'models_to_try = ["gemini-4-carbon-high", "gemini-4-neon-high"]',
      'payload = {"tags": ["milestone-handoff"]}',
    ].join('\n'), 'utf8');
    assert.equal(checkCreateConversationGuard('python multi.py', { stateDir, cwd: subDir })?.decision, 'deny');

    const decoupledPy = path.join(subDir, 'decoupled.py');
    fs.writeFileSync(decoupledPy, [
      'url = "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation"',
      'handoff = {"tags": ["milestone-handoff"]}',
      'requests.post(url, json={"model": "gemini-4-carbon-high"})',
    ].join('\n'), 'utf8');
    assert.equal(checkCreateConversationGuard('python decoupled.py', { stateDir, cwd: subDir })?.decision, 'deny');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('fleet-guards inspects invoked Python scripts calling CreateConversation', () => {
  const stateDir = makeStateDir('gemini-4-neon-high');
  const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-py-'));
  try {
    const badPy = path.join(scriptDir, 'launch_bad.py');
    fs.writeFileSync(badPy, [
      'url = "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation"',
      'models_to_try = ["gemini-4-carbon-high", "gemini-4-neon-xhigh"]',
    ].join('\n'), 'utf8');
    const badVerdict = checkCreateConversationGuard(`python "${badPy}"`, { stateDir, cwd: scriptDir });
    assert.equal(badVerdict?.decision, 'deny');
    assert.match(badVerdict.reason, /gemini-4-carbon-high/);

    const okPy = path.join(scriptDir, 'launch_ok.py');
    fs.writeFileSync(okPy, [
      'url = "http://127.0.0.1:1/product.v1.ConversationService/CreateConversation"',
      'payload = {"model": "gemini-4-neon-high", "title": "slice"}',
    ].join('\n'), 'utf8');
    assert.equal(checkCreateConversationGuard(`python "${okPy}"`, { stateDir, cwd: scriptDir }), null);

    // Dynamic URL interpolation: ConversationService/{method} + rpc("CreateConversation", ...)
    const dynBadPy = path.join(scriptDir, 'launch_dyn_bad.py');
    fs.writeFileSync(dynBadPy, [
      'def rpc(method, payload):',
      '    url = f"http://{LS_ADDR}/product.v1.ConversationService/{method}"',
      'models = ["gemini-4-carbon-high", "gemini-4-neon-xhigh"]',
      'res = rpc("CreateConversation", {"model": models[0]})',
    ].join('\n'), 'utf8');
    const dynVerdict = checkCreateConversationGuard(`& "python.exe" -B -X utf8 "${dynBadPy}"`, { stateDir, cwd: scriptDir });
    assert.equal(dynVerdict?.decision, 'deny');
    assert.match(dynVerdict.reason, /gemini-4-carbon-high/);

    const dynOkPy = path.join(scriptDir, 'launch_dyn_ok.py');
    fs.writeFileSync(dynOkPy, [
      'SERVICE = "product.v1.ConversationService"',
      'def rpc(method, payload):',
      '    url = f"http://{LS_ADDR}/{SERVICE}/{method}"',
      'res = rpc("CreateConversation", {"model": "gemini-4-neon-high"})',
    ].join('\n'), 'utf8');
    assert.equal(checkCreateConversationGuard(`python "${dynOkPy}"`, { stateDir, cwd: scriptDir }), null);

    const dynGetOnlyPy = path.join(scriptDir, 'get_only.py');
    fs.writeFileSync(dynGetOnlyPy, [
      'def rpc(method, payload):',
      '    url = f"http://{LS_ADDR}/product.v1.ConversationService/{method}"',
      'res = rpc("GetConversation", {"conversationId": "abc"})',
    ].join('\n'), 'utf8');
    assert.equal(checkCreateConversationGuard(`python "${dynGetOnlyPy}"`, { stateDir, cwd: scriptDir }), null);

    // Non-executing VCS/read commands must not false-positive on test/script files,
    // while chained execution after && must still be denied.
    assert.equal(checkCreateConversationGuard(`git add "${dynBadPy}"`, { stateDir, cwd: scriptDir }), null);
    assert.equal(checkCreateConversationGuard(`git status && python "${dynBadPy}"`, { stateDir, cwd: scriptDir })?.decision, 'deny');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(scriptDir, { recursive: true, force: true });
  }
});
