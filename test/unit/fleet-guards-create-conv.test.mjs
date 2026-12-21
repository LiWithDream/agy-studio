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

const endpoint = 'http://127.0.0.1:1/product.v1.ConversationService/CreateConversation';
const executor = 'gemini-4-neon-high';
function fixtureGuard(t) {
  const stateDir = makeStateDir(executor);
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  return {
    check: (command) => checkCreateConversationGuard(command, { stateDir, cwd: stateDir }),
    script: (name, content) => {
      const file = path.join(stateDir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
    },
  };
}

test('P1.5 aliases and inline interpreters bind every request to its own body', (t) => {
  const { check } = fixtureGuard(t);
  const good = `irm -Uri ${endpoint} -Body '{"model":"${executor}","title":"foo; && bar"}'`;
  const missing = `iwr ${endpoint} -Body '{"title":"x"}'`;
  assert.equal(check(good), null);
  for (const cmd of [
    missing, `irm ${endpoint} -Body '{"model":"pro"}'`, `${good} && ${missing}`,
    `pwsh -NoProfile -c "irm ${endpoint}"`,
    `node -e "fetch('${endpoint}',{body:JSON.stringify({model:'${executor}'})}); fetch('${endpoint}',{body:'{}'})"`,
    `python -c "import requests; requests.post('${endpoint}', json={'model':'${executor}'}); requests.post('${endpoint}', json={})"`,
  ]) assert.equal(check(cmd)?.decision, 'deny', cmd);
  assert.equal(check(`node -e "fetch('${endpoint}',{body:JSON.stringify({model:'${executor}'})})"`), null);
  assert.equal(check(`python -c "import requests; requests.post('${endpoint}', json={'model':'${executor}'})"`), null);
});

test('P1.5 test fixtures and file arguments are inert while chained script entries still run', (t) => {
  const { script, check } = fixtureGuard(t);
  const bad = `fetch('${endpoint}', {body:JSON.stringify({model:'pro'})})`;
  script('test/unit/ok.test.mjs', bad);
  script('bad.mjs', bad);
  script('bad.py', `requests.post('${endpoint}', json={})`);
  script('ok.mjs', 'console.log(process.argv)');
  for (const cmd of [
    'node --test test/unit/ok.test.mjs', 'node --import ./test/hermetic-preload.mjs --test test/unit/ok.test.mjs',
    'node ok.mjs bad.py', 'git add bad.mjs', 'git diff -- bad.py', 'rg fetch bad.mjs',
    `rg "fetch('${endpoint}'); python bad.py" bad.mjs`,
  ]) assert.equal(check(cmd), null, cmd);
  for (const cmd of [
    'git status && python bad.py', 'node --test test/unit/ok.test.mjs && python bad.py',
    '& "python.exe" -X utf8 bad.py', 'node bad.mjs', 'pwsh -c "python bad.py"',
    `curl ${endpoint} -d '{"model":"${executor}"}' && node bad.mjs`,
  ]) assert.equal(check(cmd)?.decision, 'deny', cmd);
});

test('P1.5 dynamic RPC lists and repeated method calls stay isolated', (t) => {
  const { script, check } = fixtureGuard(t);
  const service = 'url = f"http://{addr}/ConversationService/{method}"';
  for (const name of ['models', 'models_to_try']) {
    script('dynamic.py', [service, `${name} = ["pro", "${executor}"]`,
      `rpc("CreateConversation", {"model": ${name}[0]})`].join('\n'));
    assert.match(check('python dynamic.py').reason, /"pro"/);
  }
  script('twice.py', [service, `rpc("CreateConversation", {"model":"${executor}"})`,
    'rpc("CreateConversation", {"title":"no model"})'].join('\n'));
  assert.match(check('python twice.py').reason, /Missing/);
});

test('P1.5 handoff requires a single inline payload with top-level model and exact tags', (t) => {
  const { check, script } = fixtureGuard(t);
  const post = (data) => `curl ${endpoint} --json '${JSON.stringify(data)}'`;
  const valid = { model: 'other', tags: ['milestone-handoff'] };
  assert.equal(check(post(valid)), null);
  for (const cmd of [
    post({ nested: valid }), post({ model: 'other', nested: valid }), post({ tags: valid.tags }),
    post({ ...valid, tags: [...valid.tags, 'extra'] }), post({ ...valid, model: 'pro' }),
    post({ ...valid, model: 'claude-opus' }), `${post(valid)} ; ${post({ model: executor })}`,
    `curl ${endpoint} -H '${JSON.stringify(valid)}' --data '{}'`,
  ]) assert.equal(check(cmd)?.decision, 'deny', cmd);
  script('handoff.ps1', post(valid));
  assert.equal(check('pwsh -File handoff.ps1')?.decision, 'deny');
});
