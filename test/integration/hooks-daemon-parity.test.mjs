import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { resolveGitContextDetailed } from '../../core/shared/git-workflow-core.mjs';
import { getRealPathPreserveCase } from '../../core/shared/git-paths.mjs';
import { buildPinnedHooksJsonForPlugin, extractPluginHookNodeBin, formatPinnedHookCommand } from '../../core/daemon/services/plugin-sync.mjs';
import { computePluginDirTag } from '../../core/shared/hook-daemon.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SYNTH_OID = '0123456789abcdef0123456789abcdef01234567';

const PLUGIN_HOOKS = [
  { id: 'anchor-guard', plugin: 'maga-anchors', rel: './hooks/anchor-guard.mjs' },
  { id: 'git-guard', plugin: 'maga-git-workflow', rel: './hooks/git-guard.mjs' },
  { id: 'gate-check', plugin: 'maga-opus-gate', rel: './hooks/gate-check.mjs' },
  { id: 'compact-check', plugin: 'maga-auto-compact', rel: './hooks/compact-check.mjs' },
  { id: 'codex-claim', plugin: 'maga-codex', rel: './hooks/codex-claim.mjs' },
];

function createGitFixtures(root) {
  const realRoot = getRealPathPreserveCase(root);

  const mainRepo = path.join(realRoot, 'main-repo');
  const mainGitDir = path.join(mainRepo, '.git');
  fs.mkdirSync(path.join(mainGitDir, 'objects'), { recursive: true });
  fs.writeFileSync(path.join(mainGitDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(mainRepo, 'sample.txt'), 'hello\n', 'utf8');

  const wtDir = path.join(realRoot, 'wt-feat');
  const wtGitDir = path.join(mainGitDir, 'worktrees', 'wt-feat');
  fs.mkdirSync(wtGitDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });
  fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');
  fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/wt-branch\n', 'utf8');
  fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
  fs.writeFileSync(path.join(wtGitDir, 'gitdir'), `${path.join(wtDir, '.git')}\n`, 'utf8');
  fs.writeFileSync(path.join(wtDir, 'sample.txt'), 'hello\n', 'utf8');

  const detachedRepo = path.join(realRoot, 'detached-repo');
  fs.mkdirSync(path.join(detachedRepo, '.git', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(detachedRepo, '.git', 'HEAD'), `${SYNTH_OID}\n`, 'utf8');

  const unbornRepo = path.join(realRoot, 'unborn-repo');
  fs.mkdirSync(path.join(unbornRepo, '.git', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(unbornRepo, '.git', 'HEAD'), 'ref: refs/heads/unborn-main\n', 'utf8');

  const nonGitDir = path.join(realRoot, 'non-git');
  fs.mkdirSync(nonGitDir, { recursive: true });

  return { mainRepo, wtDir, detachedRepo, unbornRepo, nonGitDir };
}

function killDaemonsInDir(sockDir) {
  if (!sockDir || !fs.existsSync(sockDir)) return;
  for (const name of fs.readdirSync(sockDir)) {
    if (!name.endsWith('.pid')) continue;
    const pidFile = path.join(sockDir, name);
    try {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGCONT'); } catch {}
        try { process.kill(pid, 'SIGTERM'); } catch {}
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    } catch {}
  }
}

async function waitForSocket(sockPath, pidPath, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(sockPath) && fs.existsSync(pidPath)) {
      const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          return pid;
        } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for daemon socket ${sockPath}`);
}

function runThinClient(pinnedCmd, pluginDir, payloadStr, env) {
  const res = spawnSync('sh', ['-c', pinnedCmd], {
    cwd: pluginDir,
    input: payloadStr,
    env,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 15_000,
  });
  assert.equal(res.error, undefined, `sh error: ${res.error?.message}`);
  assert.equal(res.status, 0, `sh exit ${res.status}, stderr: ${res.stderr}`);
  return res.stdout;
}

function runDirectFallback(hookScript, pluginDir, payloadStr, env) {
  const res = spawnSync(process.execPath, [hookScript], {
    cwd: pluginDir,
    input: payloadStr,
    env: { ...env, AGY_HOOK_DAEMON: '0' },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 15_000,
  });
  assert.equal(res.error, undefined, `node error: ${res.error?.message}`);
  assert.equal(res.status, 0, `node exit ${res.status}, stderr: ${res.stderr}`);
  return res.stdout;
}

test('Gate 1 + Gate 3: 200+ diverse payloads across all 5 hooks are byte-identical on daemon vs direct fallback and survive sh -c exit', { skip: process.platform !== 'darwin' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hd-p-'));
  const sockDir = fs.mkdtempSync('/tmp/agy-hd-t-');
  t.after(() => {
    killDaemonsInDir(sockDir);
    fs.rmSync(sockDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const fx = createGitFixtures(root);
  const tempHome = path.join(root, 'home');
  const stateDir = path.join(tempHome, '.gemini', 'antigravity', 'anti-claude');
  const conversationsDir = path.join(tempHome, '.gemini', 'antigravity', 'conversations');
  const pluginDataDir = path.join(root, 'plugin-data');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });

  const mainKey = resolveGitContextDetailed(fx.mainRepo).ctx.commonDirKey;
  fs.writeFileSync(path.join(stateDir, 'studio-prefs.json'), JSON.stringify({ opusGateMode: 'off', deterministicLocksEnabled: true }), 'utf8');
  fs.writeFileSync(path.join(stateDir, 'git-workflow-policy.json'), JSON.stringify({
    schema: 1,
    defaultMode: 'observe',
    blockForcePushProtected: true,
    projects: { [mainKey]: { mode: 'worktree-only' } },
  }), 'utf8');

  const baseEnv = {
    ...process.env,
    HOME: tempHome,
    USERPROFILE: tempHome,
    ANTI_CLAUDE_STATE_DIR: stateDir,
    ANTI_CLAUDE_CONVERSATIONS_DIR: conversationsDir,
    AGY_STUDIO_STATE_DIR: stateDir,
    PLUGIN_DATA: pluginDataDir,
    AGY_HOOK_SOCK_DIR: sockDir,
    AGY_HOOK_DAEMON: '1',
  };

  const hookMeta = new Map();
  for (const h of PLUGIN_HOOKS) {
    const pluginDir = path.join(REPO_ROOT, 'studio', 'plugin', h.plugin);
    const tag = computePluginDirTag(pluginDir);
    const rawHooksText = fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8');
    const pinnedText = buildPinnedHooksJsonForPlugin(h.plugin, rawHooksText, process.execPath, { platform: 'darwin', pluginDir });
    assert.equal(extractPluginHookNodeBin(h.plugin, JSON.parse(pinnedText)), process.execPath);
    const pinnedCmd = formatPinnedHookCommand(`node ${h.rel}`, process.execPath, { platform: 'darwin', pluginDir });
    hookMeta.set(h.id, { ...h, pluginDir, tag, pinnedCmd });
  }

  // Gate 3: Cold start via sh -c spawns detached daemon surviving sh -c exit, creates 0600 .sock in 0700 dir (<100 chars)
  const daemonPids = new Map();
  for (const h of PLUGIN_HOOKS) {
    const meta = hookMeta.get(h.id);
    const sockPath = path.join(sockDir, `${h.id}-${meta.tag}.sock`);
    const pidPath = path.join(sockDir, `${h.id}-${meta.tag}.pid`);
    assert.ok(sockPath.length < 100, `Socket path must be < 100 bytes: ${sockPath}`);

    const coldPayload = JSON.stringify({ hookEventName: 'Stop', conversationId: 'cold-start-1', cwd: fx.wtDir });
    const coldOut = runThinClient(meta.pinnedCmd, meta.pluginDir, coldPayload, baseEnv);
    const directOut = runDirectFallback(meta.rel, meta.pluginDir, coldPayload, baseEnv);
    assert.equal(coldOut, directOut);

    const pid = await waitForSocket(sockPath, pidPath);
    daemonPids.set(h.id, pid);

    const dirMode = fs.statSync(sockDir).mode & 0o777;
    const sockMode = fs.statSync(sockPath).mode & 0o777;
    assert.equal(dirMode, 0o700, `Socket dir must be 0700, got ${dirMode.toString(8)}`);
    assert.equal(sockMode, 0o600, `Socket must be 0600, got ${sockMode.toString(8)}`);

    // 2nd call hits the live daemon and preserves exact PID
    const warmOut = runThinClient(meta.pinnedCmd, meta.pluginDir, coldPayload, baseEnv);
    assert.equal(warmOut, directOut);
    assert.equal(Number(fs.readFileSync(pidPath, 'utf8').trim()), pid);
  }

  // Gate 1: Build 200+ diverse payloads across all 5 hooks (including quotes, backslashes, newlines, CJK UTF-8)
  const dirs = [fx.mainRepo, fx.wtDir, fx.detachedRepo, fx.unbornRepo, fx.nonGitDir];
  const editTools = ['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'];
  const commands = [
    'ls -la',
    'git status',
    'echo "hello \\"world\\" \\\\path\\\\to\\\\file"',
    'echo \'中文测试 🚀 line1\nline2\'',
    'node -v',
  ];

  const cases = [];
  for (const dir of dirs) {
    const sampleFile = path.join(dir, 'sample.txt');

    for (const tool of editTools) {
      const args = tool === 'write_to_file' || tool === 'replace_file_content' || tool === 'multi_replace_file_content'
        ? { TargetFile: sampleFile, CodeContent: '中文 "quoted" \\backslash\\\nline2' }
        : { Path: sampleFile, Target: 'hello', Replacement: '世界 "quoted" \\path\\\nline2' };
      cases.push({
        hook: 'git-guard',
        raw: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'parity-1', cwd: dir, toolCall: { name: tool, args } }),
      });
      cases.push({
        hook: 'anchor-guard',
        raw: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'parity-1', cwd: dir, toolCall: { name: tool, args } }),
      });
      cases.push({
        hook: 'gate-check',
        raw: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'parity-1', cwd: dir, toolCall: { name: tool, args } }),
      });
    }

    for (const cmd of commands) {
      cases.push({
        hook: 'git-guard',
        raw: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'parity-1', cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: cmd } } }),
      });
      cases.push({
        hook: 'anchor-guard',
        raw: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'parity-1', cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: cmd } } }),
      });
      cases.push({
        hook: 'gate-check',
        raw: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'parity-1', cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: cmd } } }),
      });
    }

    cases.push(
      {
        hook: 'anchor-guard',
        raw: JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'parity-ml', cwd: dir, note: '多行\n"引号"\n\\反斜杠\\' }, null, 2),
      },
      {
        hook: 'anchor-guard',
        raw: JSON.stringify({ hookEventName: 'PostToolUse', conversationId: 'parity-ml', cwd: dir, toolCall: { name: 'edit_file', args: { Path: sampleFile } }, toolResult: { ok: true } }),
      },
      {
        hook: 'anchor-guard',
        raw: JSON.stringify({ hookEventName: 'Stop', conversationId: 'parity-ml', cwd: dir }),
      },
      {
        hook: 'git-guard',
        raw: JSON.stringify({ hookEventName: 'SessionStart', conversationId: 'parity-ml', cwd: dir }, null, 2),
      },
      {
        hook: 'gate-check',
        raw: JSON.stringify({ hookEventName: 'PostToolUse', conversationId: 'parity-ml', cwd: dir, toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }),
      },
      {
        hook: 'gate-check',
        raw: JSON.stringify({ hookEventName: 'Stop', conversationId: 'parity-ml', cwd: dir }),
      },
      {
        hook: 'compact-check',
        raw: JSON.stringify({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', conversationId: 'parity-c1', cwd: dir, note: '中文\\n"test"' }),
      },
      {
        hook: 'compact-check',
        raw: JSON.stringify({ hookEventName: 'Stop', terminationReason: 'TOOL_CALL', conversationId: 'parity-c2', cwd: dir }, null, 2),
      },
      {
        hook: 'compact-check',
        raw: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'parity-c3', cwd: dir }),
      },
      {
        hook: 'codex-claim',
        raw: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'parity-x1', cwd: dir, toolCall: { name: 'call_mcp_tool', args: { ServerName: 'other', ToolName: 'noop', Arguments: {} } } }),
      },
      {
        hook: 'codex-claim',
        raw: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'parity-x2', cwd: dir, toolCall: { name: 'mcp_maga-codex_maga-codex_codex_review', args: { cwd: dir, prompt: '审查 "中文" \\path\\\nline2' } } }, null, 2),
      },
    );
  }

  assert.ok(cases.length >= 200, `Expected >= 200 parity cases, got ${cases.length}`);

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    const meta = hookMeta.get(c.hook);
    const daemonOut = runThinClient(meta.pinnedCmd, meta.pluginDir, c.raw, baseEnv);
    const directOut = runDirectFallback(meta.rel, meta.pluginDir, c.raw, baseEnv);
    assert.equal(daemonOut, directOut, `Mismatch on case #${i} (${c.hook})`);
  }

  for (const h of PLUGIN_HOOKS) {
    const meta = hookMeta.get(h.id);
    const pidPath = path.join(sockDir, `${h.id}-${meta.tag}.pid`);
    assert.equal(Number(fs.readFileSync(pidPath, 'utf8').trim()), daemonPids.get(h.id));
  }
});

test('Gate 2: SIGSTOP on daemon falls back seamlessly within <= 1.2s with identical stdout', { skip: process.platform !== 'darwin' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hd-stop-'));
  const sockDir = fs.mkdtempSync('/tmp/agy-hd-s-');
  let daemonPid = 0;
  t.after(() => {
    if (daemonPid > 0) {
      try { process.kill(daemonPid, 'SIGCONT'); } catch {}
      try { process.kill(daemonPid, 'SIGKILL'); } catch {}
    }
    killDaemonsInDir(sockDir);
    fs.rmSync(sockDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const pluginDir = path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors');
  const tag = computePluginDirTag(pluginDir);
  const pinnedCmd = formatPinnedHookCommand('node ./hooks/anchor-guard.mjs', process.execPath, { platform: 'darwin', pluginDir });
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    PLUGIN_DATA: path.join(root, 'plugin-data'),
    AGY_HOOK_SOCK_DIR: sockDir,
    AGY_HOOK_DAEMON: '1',
  };

  const payload = JSON.stringify({
    hookEventName: 'PreToolUse',
    conversationId: 'sigstop-test-1',
    cwd: root,
    toolCall: { name: 'run_command', args: { CommandLine: 'echo "frozen 中文 \\\\test"' } },
  });

  const expected = runDirectFallback('./hooks/anchor-guard.mjs', pluginDir, payload, env);
  const firstOut = runThinClient(pinnedCmd, pluginDir, payload, env);
  assert.equal(firstOut, expected);

  daemonPid = await waitForSocket(path.join(sockDir, `anchor-guard-${tag}.sock`), path.join(sockDir, `anchor-guard-${tag}.pid`));

  process.kill(daemonPid, 'SIGSTOP');

  const t0 = performance.now();
  const fallbackOut = runThinClient(pinnedCmd, pluginDir, payload, env);
  const elapsedMs = performance.now() - t0;

  assert.equal(fallbackOut, expected, 'Fallback stdout must be byte-identical to direct execution');
  assert.ok(elapsedMs <= 1200, `SIGSTOP fallback took ${elapsedMs.toFixed(1)}ms (budget <= 1200ms)`);
});

test('Gate 4: 3 sequential PreToolUse hooks via sh -c thin client achieve >= 2x speedup over direct fallback (strict <= 30ms with AGY_STRICT_PERF_GATE=1)', { skip: process.platform !== 'darwin' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hd-b-'));
  const sockDir = fs.mkdtempSync('/tmp/agy-hd-b-');
  t.after(() => {
    killDaemonsInDir(sockDir);
    fs.rmSync(sockDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const fx = createGitFixtures(root);
  const tempHome = path.join(root, 'home');
  const stateDir = path.join(tempHome, '.gemini', 'antigravity', 'anti-claude');
  const pluginDataDir = path.join(root, 'plugin-data');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'studio-prefs.json'), JSON.stringify({ opusGateMode: 'off', deterministicLocksEnabled: true }), 'utf8');

  const env = {
    ...process.env,
    HOME: tempHome,
    USERPROFILE: tempHome,
    ANTI_CLAUDE_STATE_DIR: stateDir,
    AGY_STUDIO_STATE_DIR: stateDir,
    PLUGIN_DATA: pluginDataDir,
    AGY_HOOK_SOCK_DIR: sockDir,
    AGY_HOOK_DAEMON: '1',
  };

  const triHooks = [
    { id: 'anchor-guard', pluginDir: path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors') },
    { id: 'git-guard', pluginDir: path.join(REPO_ROOT, 'studio', 'plugin', 'maga-git-workflow') },
    { id: 'gate-check', pluginDir: path.join(REPO_ROOT, 'studio', 'plugin', 'maga-opus-gate') },
  ].map((h) => ({
    ...h,
    rel: `./hooks/${h.id}.mjs`,
    tag: computePluginDirTag(h.pluginDir),
    cmd: formatPinnedHookCommand(`node ./hooks/${h.id}.mjs`, process.execPath, { platform: 'darwin', pluginDir: h.pluginDir }),
  }));

  const payload = JSON.stringify({
    hookEventName: 'PreToolUse',
    conversationId: 'bench-gate4',
    cwd: fx.wtDir,
    toolCall: { name: 'run_command', args: { CommandLine: 'ls' } },
  });

  const daemonPids = new Map();
  for (const h of triHooks) {
    assert.equal(runThinClient(h.cmd, h.pluginDir, payload, env), '{"decision":"allow"}\n');
    const sockPath = path.join(sockDir, `${h.id}-${h.tag}.sock`);
    const pidPath = path.join(sockDir, `${h.id}-${h.tag}.pid`);
    daemonPids.set(h.id, await waitForSocket(sockPath, pidPath));
  }

  const daemonSamples = [];
  for (let i = 0; i < 30; i += 1) {
    const t0 = performance.now();
    for (const h of triHooks) {
      const out = runThinClient(h.cmd, h.pluginDir, payload, env);
      assert.equal(out, '{"decision":"allow"}\n');
    }
    daemonSamples.push(performance.now() - t0);
  }
  daemonSamples.sort((a, b) => a - b);
  const daemonP50 = daemonSamples[Math.ceil(0.5 * daemonSamples.length) - 1];
  const daemonP95 = daemonSamples[Math.ceil(0.95 * daemonSamples.length) - 1];

  // Verify all 3 daemon sockets still exist and their PIDs are alive
  for (const h of triHooks) {
    const sockPath = path.join(sockDir, `${h.id}-${h.tag}.sock`);
    const pidPath = path.join(sockDir, `${h.id}-${h.tag}.pid`);
    assert.ok(fs.existsSync(sockPath), `Daemon socket missing for ${h.id}: ${sockPath}`);
    const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
    assert.equal(pid, daemonPids.get(h.id), `Daemon PID changed for ${h.id}`);
    assert.doesNotThrow(() => process.kill(pid, 0), `Daemon PID ${pid} for ${h.id} is not alive`);
  }

  if (process.env.AGY_STRICT_PERF_GATE === '1') {
    assert.ok(daemonP50 <= 30, `Combined 3-hook p50=${daemonP50.toFixed(2)}ms (p95=${daemonP95.toFixed(2)}ms) exceeded 30ms strict target`);
  } else {
    const directSamples = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      for (const h of triHooks) {
        const out = runDirectFallback(h.rel, h.pluginDir, payload, env);
        assert.equal(out, '{"decision":"allow"}\n');
      }
      directSamples.push(performance.now() - t0);
    }
    directSamples.sort((a, b) => a - b);
    const directP50 = directSamples[Math.ceil(0.5 * directSamples.length) - 1];

    assert.ok(
      daemonP50 * 2 <= directP50,
      `Combined 3-hook daemon p50=${daemonP50.toFixed(2)}ms (p95=${daemonP95.toFixed(2)}ms) was not >= 2.0x faster than direct fallback p50=${directP50.toFixed(2)}ms`,
    );
    assert.ok(
      daemonP50 <= 120,
      `Combined 3-hook daemon p50=${daemonP50.toFixed(2)}ms (p95=${daemonP95.toFixed(2)}ms) exceeded 120ms CI ceiling (direct p50=${directP50.toFixed(2)}ms)`,
    );
  }
});
