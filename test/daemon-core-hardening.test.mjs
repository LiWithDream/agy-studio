import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const importRepo = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitRepo(parentDir, name = 'repo') {
  const repoDir = path.join(parentDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# temp repo\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'init']);
  return fs.realpathSync.native(repoDir);
}

function encodeVarint(n) {
  const out = [];
  let v = Number(n) >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}

function encodeLengthDelimited(fieldNum, payloadBuf) {
  const buf = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf), 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

test('Fix 1: CDP injectNow refuses to lock injectedBundleHash on failed eval and applies exponential backoff until expiry or bundle hash change', async () => {
  const daemon = await importRepo('core/daemon.mjs');
  const { runtimeState, targetThemeModes } = await importRepo('core/daemon/env.mjs');
  const { getBundleHash } = await importRepo('core/daemon/prefs-bundle.mjs');

  const realWS = globalThis.WebSocket;
  const realWarn = console.warn;
  const prevInjected = runtimeState.onHostTargetInjected;
  daemon.rebuildBundleIfNeeded();
  daemon.attachedTargets.clear();
  daemon.skippedNonHostTargets.clear();

  let fakeNow = 100_000;
  let fakeBundleHash = getBundleHash() || 'bundle-hash-v1';
  let injectEvalAttempt = 0;
  let injectedCallbacks = 0;
  let warnLogs = [];
  let mode = 'exception'; // 'exception' -> 'cdp_error' -> 'ok' -> 'exception'

  class FlakyInjectSocket extends EventTarget {
    static OPEN = 1;
    constructor() {
      super();
      this.readyState = 1;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    emitEvent(method, params) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) }));
    }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      const replyRaw = (payload) =>
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, ...payload }) }));
      queueMicrotask(() => {
        if (method === 'Page.getFrameTree') {
          replyRaw({ result: { frameTree: { frame: { id: 'f-main' } } } });
        } else if (method === 'Runtime.enable') {
          this.emitEvent('Runtime.executionContextCreated', {
            context: { id: 42, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-main', isDefault: true } },
          });
          replyRaw({ result: {} });
        } else if (method === 'Runtime.evaluate' && String(params.expression).includes("return 'swarm'")) {
          replyRaw({ result: { result: { value: 'host' } } });
        } else if (method === 'Runtime.evaluate' && String(params.expression).startsWith('Boolean(document.getElementById("ag-custom-fonts"))')) {
          replyRaw({ result: { result: { value: true } } });
        } else if (
          method === 'Runtime.evaluate' &&
          (params.expression === 'window.__ag_watched_cascade_id || ""' ||
            String(params.expression).startsWith('window.__ag_render_metrics'))
        ) {
          replyRaw({ result: { result: { value: '' } } });
        } else if (method === 'Runtime.evaluate') {
          injectEvalAttempt += 1;
          if (mode === 'exception') {
            replyRaw({ result: { result: { type: 'object' }, exceptionDetails: { text: 'Uncaught ReferenceError' } } });
          } else if (mode === 'cdp_error') {
            replyRaw({ error: { code: -32000, message: 'Cannot find context with specified id' } });
          } else {
            replyRaw({ result: { result: { value: 'dark' } } });
          }
        } else {
          replyRaw({ result: {} });
        }
      });
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }

  try {
    globalThis.WebSocket = FlakyInjectSocket;
    console.warn = (...args) => {
      warnLogs.push(args.join(' '));
    };
    runtimeState.onHostTargetInjected = () => {
      injectedCallbacks += 1;
    };

    const fakePage = {
      id: 'flaky-cdp-target',
      type: 'page',
      url: 'https://127.0.0.1:60000/c/11111111-1111-1111-1111-111111111111',
      webSocketDebuggerUrl: 'ws://127.0.0.1:60000/devtools/page/flaky-cdp-target',
    };
    await daemon.attachTarget(
      fakePage,
      { channel: 'test', portFile: '', fallbackPort: 0, conversationsDir: os.tmpdir() },
      { now: () => fakeNow, getBundleHash: () => fakeBundleHash }
    );
    const entry = daemon.attachedTargets.get(fakePage.id);
    assert.ok(entry, 'target must attach');
    assert.equal(injectEvalAttempt, 1);
    assert.equal(entry.injectedBundleHash, '', 'exception eval must NOT lock injectedBundleHash');
    assert.equal(entry.injectFailCount, 1);
    assert.equal(entry.nextInjectRetryAt, fakeNow + 1000, 'first failure schedules 1000ms backoff');
    assert.equal(warnLogs.length, 1, 'first failure of streak logs once');
    assert.equal(injectedCallbacks, 0, 'failed eval must NOT fire onHostTargetInjected');

    // Immediate non-forced retry during backoff window must be skipped (zero CPU spin)
    fakeNow += 500;
    await entry.checkAndInject(false);
    assert.equal(injectEvalAttempt, 1, 'checkAndInject must skip immediate retry while inside backoff window');

    // Retry once 1000ms backoff expires -> CDP protocol error doubles backoff to 2000ms without re-logging
    fakeNow += 500;
    mode = 'cdp_error';
    await entry.checkAndInject(false);
    assert.equal(injectEvalAttempt, 2, 'checkAndInject must retry once backoff expires');
    assert.equal(entry.injectedBundleHash, '', 'CDP error must NOT lock injectedBundleHash');
    assert.equal(entry.injectFailCount, 2);
    assert.equal(entry.nextInjectRetryAt, fakeNow + 2000, 'second failure schedules 2000ms backoff');
    assert.equal(warnLogs.length, 1, 'repeated failures in same streak must NOT spam logs');
    assert.equal(injectedCallbacks, 0);

    // Verify exponential progression caps at 60000ms
    const expectedDelays = [4000, 8000, 16000, 32000, 60000, 60000];
    for (const expectedDelay of expectedDelays) {
      fakeNow = entry.nextInjectRetryAt - 1;
      const beforeSkip = injectEvalAttempt;
      await entry.checkAndInject(false);
      assert.equal(injectEvalAttempt, beforeSkip, 'must skip 1ms before backoff expiry');
      fakeNow = entry.nextInjectRetryAt;
      await entry.checkAndInject(false);
      assert.equal(injectEvalAttempt, beforeSkip + 1);
      assert.equal(entry.nextInjectRetryAt, fakeNow + expectedDelay, `backoff delay must equal ${expectedDelay}ms`);
    }
    assert.equal(warnLogs.length, 1, 'persistent failure streak logs only once');

    // Bundle hash change resets backoff immediately without waiting 60s, and healthy eval resets counters
    fakeNow += 10;
    fakeBundleHash = `${fakeBundleHash}-v2`;
    mode = 'ok';
    await entry.checkAndInject(false);
    assert.equal(injectEvalAttempt, 9, 'bundle hash change must bypass active backoff and retry immediately');
    assert.equal(entry.injectedBundleHash, fakeBundleHash);
    assert.equal(entry.injectFailCount, 0, 'healthy eval must reset injectFailCount to 0');
    assert.equal(entry.nextInjectRetryAt, 0, 'healthy eval must clear nextInjectRetryAt');
    assert.equal(targetThemeModes.get(fakePage.id), 'dark');
    assert.equal(injectedCallbacks, 1);

    // Forced re-inject failure clears locked hash & starts a fresh streak (logs once); recovers after backoff expiry
    mode = 'exception';
    await entry.checkAndInject(true);
    assert.equal(injectEvalAttempt, 10);
    assert.equal(entry.injectedBundleHash, '', 'failed forced reinject must unlock hash for retry');
    assert.equal(entry.injectFailCount, 1);
    assert.equal(entry.nextInjectRetryAt, fakeNow + 1000);
    assert.equal(warnLogs.length, 2, 'new failure streak after recovery logs once');

    mode = 'ok';
    await entry.checkAndInject(false);
    assert.equal(injectEvalAttempt, 10, 'must still respect backoff after forced failure');
    fakeNow += 1000;
    await entry.checkAndInject(false);
    assert.equal(injectEvalAttempt, 11);
    assert.equal(entry.injectedBundleHash, fakeBundleHash);
    assert.equal(entry.injectFailCount, 0);
    assert.equal(entry.nextInjectRetryAt, 0);
    assert.equal(injectedCallbacks, 2);
  } finally {
    console.warn = realWarn;
    runtimeState.onHostTargetInjected = prevInjected;
    for (const [, e] of daemon.attachedTargets.entries()) {
      try {
        e.ws.close();
      } catch {}
    }
    daemon.attachedTargets.clear();
    targetThemeModes.clear();
    globalThis.WebSocket = realWS;
  }
});

test('Fix 2: createMilestoneHandoff serializes persisting charter sync and scanTailHandoffSignals parses Windows cd paths', async () => {
  const { createMilestoneHandoff } = await importRepo('studio/daemon/anchors-service.mjs');
  const {
    resolveCharterStorageContext,
    runSerializedCharterOp,
    scanTailHandoffSignals,
    syncAndBuildLineageCharterSerialized,
  } = await importRepo('studio/daemon/lineage-charter.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hardening-f2-'));
  try {
    const stateDir = path.join(tmpDir, 'state');
    const brainDir = path.join(tmpDir, 'brain');
    const conversationsDir = path.join(tmpDir, 'conversations');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(conversationsDir, { recursive: true });

    const cid = '22222222-3333-4444-5555-666666666666';
    const logsDir = path.join(brainDir, cid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const txPath = path.join(logsDir, 'transcript_full.jsonl');
    const lines = [
      JSON.stringify({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: 'Harden Windows path parsing and charter serialization.',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: 'Checked worktrees on Windows and POSIX.',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'cd C:\\Users\\dev\\MAGA-wt\\win-fix && npm test' } },
          { name: 'run_command', args: { CommandLine: 'cd /d "D:\\My Workspace\\repo-wt"; npm run test:smoke' } },
          { name: 'run_command', args: { CommandLine: "echo ok && cd 'E:/work/sub dir' && dir" } },
          { name: 'run_command', args: { CommandLine: 'cd /tmp/posix-wt && git status' } },
          { name: 'edit_file', args: { Path: 'C:\\Users\\dev\\MAGA-wt\\win-fix\\src\\index.mjs' } },
        ],
      }),
    ];
    fs.writeFileSync(txPath, `${lines.join('\n')}\n`, 'utf8');

    // 2a. scanTailHandoffSignals recognizes Windows drive paths (unquoted, double-quoted, /d, single-quoted, forward-slash) + POSIX
    const tail = scanTailHandoffSignals(txPath);
    assert.ok(tail.observedPaths.includes('C:\\Users\\dev\\MAGA-wt\\win-fix'));
    assert.ok(tail.observedPaths.includes('D:\\My Workspace\\repo-wt'));
    assert.ok(tail.observedPaths.includes('E:/work/sub dir'));
    assert.ok(tail.observedPaths.includes('/tmp/posix-wt'));
    assert.ok(tail.observedPaths.includes('C:\\Users\\dev\\MAGA-wt\\win-fix\\src\\index.mjs'));

    // 2b. createMilestoneHandoff serializes persisting charter writes behind runSerializedCharterOp
    const paths = { stateDir, brainDir, conversationsDir };
    const storage = resolveCharterStorageContext(cid, paths, {});
    const events = [];
    let releaseGate;
    const gateDone = new Promise((resolve) => {
      releaseGate = resolve;
    });

    const holder = runSerializedCharterOp(storage.charterFile, async () => {
      events.push('holder:start');
      await gateDone;
      events.push('holder:end');
    });

    let liveFetchAttempted = false;
    const handoffPromise = createMilestoneHandoff(
      { userInitiated: true, cascadeId: cid, preferRendererLaunch: true, nextStep: 'Verify serialization' },
      {
        stateDir,
        brainDir,
        conversationsDir,
        gitSnapshotOverride: null,
        activeParentSchedulesOverride: [],
        lsAddress: '',
        csrfToken: '',
        fetchImpl: async () => {
          liveFetchAttempted = true;
          throw new Error('hermetic test must never hit live Antigravity ConversationService');
        },
      }
    ).then((res) => {
      events.push('handoff:done');
      return res;
    });

    // Wait a tick while holder still holds the charter queue
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(events, ['holder:start'], 'createMilestoneHandoff must wait behind active serialized charter op');
    assert.equal(fs.existsSync(storage.charterFile), false, 'charter must not be written before serialized turn');

    releaseGate();
    const [, handoffRes] = await Promise.all([holder, handoffPromise]);
    assert.equal(handoffRes.ok, true);
    assert.equal(handoffRes.mode, 'prompt_ready');
    assert.equal(liveFetchAttempted, false, 'hermetic createMilestoneHandoff test must never call CreateConversation');
    assert.deepEqual(events, ['holder:start', 'holder:end', 'handoff:done']);
    assert.equal(fs.existsSync(storage.charterFile), true, 'persisting handoff writes charter after lock release');

    // 2b-bis. Explicit lsAddress: '' / csrfToken: '' must block fallback to process.env.ANTIGRAVITY_LS_ADDRESS
    const prevEnvLs = process.env.ANTIGRAVITY_LS_ADDRESS;
    const prevEnvCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    try {
      process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:59998';
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'env-leak-sentinel';
      const noFallbackRes = await createMilestoneHandoff(
        { userInitiated: true, cascadeId: cid, nextStep: 'Verify explicit empty lsAddress override' },
        {
          stateDir,
          brainDir,
          conversationsDir,
          gitSnapshotOverride: null,
          activeParentSchedulesOverride: [],
          lsAddress: '',
          csrfToken: '',
          fetchImpl: async () => {
            throw new Error('explicit empty lsAddress must prevent env fallback');
          },
        }
      );
      assert.equal(noFallbackRes.ok, true);
      assert.equal(noFallbackRes.mode, 'prompt_ready');
    } finally {
      if (prevEnvLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
      else process.env.ANTIGRAVITY_LS_ADDRESS = prevEnvLs;
      if (prevEnvCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevEnvCsrf;
    }

    // 2c. syncAndBuildLineageCharterSerialized with persist: false runs without writing
    const cidRo = '77777777-3333-4444-5555-666666666666';
    const roStorage = resolveCharterStorageContext(cidRo, paths, {});
    const roCharter = await syncAndBuildLineageCharterSerialized(cidRo, paths, { persist: false });
    assert.ok(roCharter);
    assert.equal(fs.existsSync(roStorage.charterFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Fix 3: locked RMW on pins.json and projects-registry.json prevents concurrent lost updates', async () => {
  const { setConversationWorktreeBindingAsync } = await importRepo('core/daemon/worktrees.mjs');
  const { recordManagedProjectDir, deleteProjectScheduledTask } = await importRepo('core/daemon/projects.mjs');
  const { withFileLockAsync } = await importRepo('core/shared/git-paths.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hardening-f3-'));
  try {
    const repo = initTempGitRepo(tmpDir, 'main-repo');
    const wtA = path.join(tmpDir, 'wt-a');
    const wtB = path.join(tmpDir, 'wt-b');
    git(repo, ['worktree', 'add', '-b', 'feat/a', wtA, 'main']);
    git(repo, ['worktree', 'add', '-b', 'feat/b', wtB, 'main']);
    const convWtDir = path.join(tmpDir, 'conv-worktrees');
    const pinsFile = path.join(convWtDir, 'pins.json');

    // 3a. Concurrent pin writes must all persist with zero lost updates
    const [r1, r2, r3] = await Promise.all([
      setConversationWorktreeBindingAsync(repo, 'cid-lock-0001', wtA, { convWtDir }),
      setConversationWorktreeBindingAsync(repo, 'cid-lock-0002', wtB, { convWtDir }),
      setConversationWorktreeBindingAsync(repo, 'cid-lock-0003', wtA, { convWtDir }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);
    const savedPins = JSON.parse(fs.readFileSync(pinsFile, 'utf8')).pins;
    assert.deepEqual(Object.keys(savedPins).sort(), ['cid-lock-0001', 'cid-lock-0002', 'cid-lock-0003']);
    assert.equal(fs.existsSync(`${pinsFile}.lock`), false, 'pins lock file must be cleaned up');

    // 3b. Active pins.json.lock delays unpin until released, then completes cleanly
    let releasePinLock;
    const pinLockHeld = new Promise((resolve) => {
      releasePinLock = resolve;
    });
    const order = [];
    const holder = withFileLockAsync(pinsFile, async () => {
      order.push('lock:held');
      await pinLockHeld;
      order.push('lock:release');
    });
    await new Promise((r) => setTimeout(r, 20));
    const unpinPromise = setConversationWorktreeBindingAsync(repo, 'cid-lock-0002', '', { convWtDir }).then((res) => {
      order.push('unpin:done');
      return res;
    });
    await new Promise((r) => setTimeout(r, 35));
    assert.deepEqual(order, ['lock:held'], 'unpin must wait while pins.json.lock is held');
    releasePinLock();
    const [, unpinRes] = await Promise.all([holder, unpinPromise]);
    assert.equal(unpinRes.ok, true);
    assert.deepEqual(order, ['lock:held', 'lock:release', 'unpin:done']);
    const afterUnpin = JSON.parse(fs.readFileSync(pinsFile, 'utf8')).pins;
    assert.deepEqual(Object.keys(afterUnpin).sort(), ['cid-lock-0001', 'cid-lock-0003']);

    // 3c. recordManagedProjectDir uses withFileLock & Windows case-insensitive dedupe/removal
    const regFile = path.join(tmpDir, 'projects-registry.json');
    const a1 = recordManagedProjectDir('C:\\Work\\ProjectOne', true, regFile, { platform: 'win32' });
    const a2 = recordManagedProjectDir('c:\\work\\projectone', true, regFile, { platform: 'win32' });
    const a3 = recordManagedProjectDir('C:\\Work\\ProjectTwo', true, regFile, { platform: 'win32' });
    assert.equal(a1.ok, true);
    assert.equal(a2.ok, true);
    assert.equal(a3.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(regFile, 'utf8')).dirs.length, 2, 'case-variant duplicate must collapse on win32');

    // Removing with differing case removes the original entry
    const rmOne = recordManagedProjectDir('c:\\WORK\\projectone', false, regFile, { platform: 'win32' });
    assert.equal(rmOne.ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(regFile, 'utf8')).dirs, ['C:\\Work\\ProjectTwo']);

    // Stale lock file is evicted automatically
    const lockPath = `${regFile}.lock`;
    fs.writeFileSync(lockPath, '99999:1\n', 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    const rmTwo = recordManagedProjectDir('C:\\Work\\ProjectTwo', false, regFile, { platform: 'win32' });
    assert.equal(rmTwo.ok, true);
    assert.equal(fs.existsSync(regFile), false, 'registry file is removed when last project is unregistered');
    assert.equal(fs.existsSync(lockPath), false, 'registry lock file is cleaned up');

    // 3d. deleteProjectScheduledTask honors custom registryFile without touching host registry
    const projDir = path.join(tmpDir, 'sched-proj');
    const sidecarsDir = path.join(tmpDir, 'sidecars');
    fs.mkdirSync(path.join(projDir, '.anti-claude'), { recursive: true });
    fs.mkdirSync(sidecarsDir, { recursive: true });
    recordManagedProjectDir(projDir, true, regFile);
    fs.writeFileSync(
      path.join(projDir, '.anti-claude', 'project-context.json'),
      JSON.stringify({ schema: 2, scheduledTasks: [{ id: 'task-1', name: 't1', sidecarId: '' }] }),
      'utf8'
    );
    deleteProjectScheduledTask({ dirPath: projDir, taskId: 'task-1' }, { sidecarsDir, registryFile: regFile });
    assert.equal(fs.existsSync(regFile), false, 'deleteProjectScheduledTask must update injected registryFile');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Fix 4: removeOrphanWorktree prunes stale pins.json & conv-worktrees/<cid>.json and catalog/canon caches invalidate on mtime change', async () => {
  const {
    getScopedMaintenanceDigestAsync,
    invalidateMaintenanceCatalogCache,
    removeOrphanWorktree,
    resolveCanonicalRepoRoot,
  } = await importRepo('studio/daemon/maintenance-service.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hardening-f4-'));
  try {
    const repo = initTempGitRepo(tmpDir, 'main-repo');
    const wtOrphan = path.join(tmpDir, 'wt-orphan');
    const wtKeep = path.join(tmpDir, 'wt-keep');
    git(repo, ['worktree', 'add', '-b', 'feat/merged-orphan', wtOrphan, 'main']);
    git(repo, ['worktree', 'add', '-b', 'feat/keep-active', wtKeep, 'main']);
    const wtOrphanReal = fs.realpathSync.native(wtOrphan);
    const wtKeepReal = fs.realpathSync.native(wtKeep);

    const stateDir = path.join(tmpDir, 'state');
    const nativeProjectsDir = path.join(stateDir, 'native-projects');
    const convWtDir = path.join(stateDir, 'conv-worktrees');
    fs.mkdirSync(nativeProjectsDir, { recursive: true });
    fs.mkdirSync(convWtDir, { recursive: true });
    fs.writeFileSync(
      path.join(nativeProjectsDir, 'proj-1.json'),
      JSON.stringify({ id: 'proj-1', name: 'Alpha Repo', folderUris: [pathToFileURL(repo).href] }),
      'utf8'
    );

    // Seed stale pin + stale hook binding pointing to orphan worktree AND unrelated pin + binding for kept worktree
    fs.writeFileSync(
      path.join(convWtDir, 'pins.json'),
      JSON.stringify({
        schema: 1,
        pins: {
          'cid-orphan-pin': { worktreePath: wtOrphan, branch: 'feat/merged-orphan', repoRoot: repo, updatedAt: 1000 },
          'cid-keep-pin': { worktreePath: wtKeepReal, branch: 'feat/keep-active', repoRoot: repo, updatedAt: 1000 },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(convWtDir, 'cid-orphan-hook.json'),
      JSON.stringify({ worktreePath: wtOrphanReal, branch: 'feat/merged-orphan', repoRoot: repo, updatedAt: 1000 }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(convWtDir, 'cid-keep-hook.json'),
      JSON.stringify({ worktreePath: wtKeepReal, branch: 'feat/keep-active', repoRoot: repo, updatedAt: 1000 }),
      'utf8'
    );

    const rmRes = await removeOrphanWorktree(
      { repoRoot: repo, worktreePath: wtOrphanReal, branch: 'feat/merged-orphan' },
      { stateDir, nativeProjectsDir, convWtDir, conversations: [] }
    );
    assert.equal(rmRes.ok, true, `expected removeOrphanWorktree ok, got: ${JSON.stringify(rmRes)}`);
    assert.equal(fs.existsSync(wtOrphanReal), false);

    // Verify stale pin and stale hook binding were pruned while kept ones remain untouched
    const pinsAfter = JSON.parse(fs.readFileSync(path.join(convWtDir, 'pins.json'), 'utf8')).pins;
    assert.equal(pinsAfter['cid-orphan-pin'], undefined, 'stale orphan pin must be removed from pins.json');
    assert.ok(pinsAfter['cid-keep-pin'], 'unrelated pin must remain in pins.json');
    assert.equal(fs.existsSync(path.join(convWtDir, 'cid-orphan-hook.json')), false, 'stale conv-worktrees/<cid>.json must be deleted');
    assert.equal(fs.existsSync(path.join(convWtDir, 'cid-keep-hook.json')), true, 'unrelated hook binding must remain');

    // 4b. Verify resolveCanonicalRepoRoot & catalog mtime cache hit + automatic invalidation on disk changes
    invalidateMaintenanceCatalogCache();
    const canon1 = resolveCanonicalRepoRoot(wtKeepReal);
    const canon2 = resolveCanonicalRepoRoot(wtKeepReal);
    assert.equal(canon1.canonicalRoot, repo);
    assert.equal(canon2.canonicalRoot, repo);
    assert.equal(canon1.isLinkedWorktree, true);

    // Non-git folder becomes a git repo -> cache invalidates via .git stat stamp
    const lateRepoDir = path.join(tmpDir, 'late-git');
    fs.mkdirSync(lateRepoDir, { recursive: true });
    const beforeGit = resolveCanonicalRepoRoot(lateRepoDir);
    assert.equal(beforeGit.isLinkedWorktree, false);
    git(lateRepoDir, ['init', '-b', 'main']);
    const afterGit = resolveCanonicalRepoRoot(lateRepoDir);
    assert.equal(afterGit.canonicalRoot, fs.realpathSync.native(lateRepoDir));

    // Digest catalog cache reflects updated native project metadata immediately when file changes
    const digest1 = await getScopedMaintenanceDigestAsync(
      { repoRoot: repo },
      { stateDir, nativeProjectsDir, convWtDir, conversations: [] }
    );
    assert.equal(digest1.ok, true);
    assert.equal(digest1.activeProjectName, 'Alpha Repo');

    // Modify native project JSON with bumped mtime/size -> cache must invalidate
    const projFile = path.join(nativeProjectsDir, 'proj-1.json');
    fs.writeFileSync(
      projFile,
      JSON.stringify({ id: 'proj-1', name: 'Renamed Alpha Repo V2', folderUris: [pathToFileURL(repo).href] }),
      'utf8'
    );
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(projFile, future, future);

    const digest2 = await getScopedMaintenanceDigestAsync(
      { repoRoot: repo },
      { stateDir, nativeProjectsDir, convWtDir, conversations: [] }
    );
    assert.equal(digest2.ok, true);
    assert.equal(digest2.activeProjectName, 'Renamed Alpha Repo V2');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Fix 5: UNC-safe withReadOnlySqlite, mtime-keyed positive/negative subagent cache, and Windows case-insensitive path comparisons', async () => {
  const {
    getDatabaseSync,
    isUncOrWslSqlitePath,
    needsTempCopyForSqlite,
    withReadOnlySqlite,
  } = await importRepo('core/shared/sqlite.mjs');
  const DatabaseSync = getDatabaseSync();
  const { clearSubagentDbCache, isSubagentConversationFromDb } = await importRepo('studio/daemon/opus-gate-service.mjs');
  const { verifyLiveScheduleStepDecoder } = await importRepo('studio/daemon/auto-compact-service.mjs');
  const { isRevealPathAuthorized } = await importRepo('core/daemon/rpc/domains/host.mjs');
  const { isPathInsideDir, normalizePathForCompare } = await importRepo('core/daemon/projects.mjs');

  // 5a. UNC / WSL / Windows non-ASCII path classification
  assert.equal(isUncOrWslSqlitePath('\\\\wsl$\\Ubuntu\\home\\dev\\a.db'), true);
  assert.equal(isUncOrWslSqlitePath('//server/share/a.db'), true);
  assert.equal(isUncOrWslSqlitePath('/mnt/c/Users/dev/a.db'), true);
  assert.equal(isUncOrWslSqlitePath('C:\\Users\\dev\\a.db'), false);
  assert.equal(needsTempCopyForSqlite('C:\\Users\\测试用户\\a.db', { platform: 'win32' }), true);
  assert.equal(needsTempCopyForSqlite('C:\\Users\\dev\\a.db', { platform: 'win32' }), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hardening-f5-'));
  const sqliteTmpDir = path.join(tmpDir, 'sq-tmp');
  fs.mkdirSync(sqliteTmpDir, { recursive: true });
  try {
    if (DatabaseSync) {
      // 5b. WAL-mode temp-copy read cleans up all temporary -wal/-shm files in finally
      const walDbPath = path.join(tmpDir, 'wal-sample.db');
      const writer = new DatabaseSync(walDbPath);
      try {
        writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE kv (k TEXT, v TEXT); INSERT INTO kv VALUES ('x', 'wal_live');");
        const val = withReadOnlySqlite(
          walDbPath,
          (db) => db.prepare("SELECT v FROM kv WHERE k = 'x'").get()?.v,
          { forceTempCopy: true, tmpDir: sqliteTmpDir }
        );
        assert.equal(val, 'wal_live');
        assert.deepEqual(fs.readdirSync(sqliteTmpDir), [], 'temp-copy SQLite files (-db/-wal/-shm) must be cleaned up');
      } finally {
        writer.close();
      }

      // 5c. isSubagentConversationFromDb caches negative AND positive reads by mtime/sidecar stamp and invalidates on update
      clearSubagentDbCache();
      const convDir = path.join(tmpDir, 'conversations');
      fs.mkdirSync(convDir, { recursive: true });
      const cid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      const convDbPath = path.join(convDir, `${cid}.db`);

      let openCount = 0;
      class CountingDatabaseSync extends DatabaseSync {
        constructor(...args) {
          openCount += 1;
          super(...args);
        }
      }

      // Missing table -> negative read cached across repeated calls
      const initDb = new DatabaseSync(convDbPath);
      initDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
      initDb.close();

      assert.equal(isSubagentConversationFromDb(cid, { conversationsDir: convDir, DatabaseSyncImpl: CountingDatabaseSync }), false);
      assert.equal(openCount, 1);
      assert.equal(isSubagentConversationFromDb(cid, { conversationsDir: convDir, DatabaseSyncImpl: CountingDatabaseSync }), false);
      assert.equal(openCount, 1, 'repeated negative read on unchanged DB must hit mtime-keyed cache');

      // Mutate DB to add trajectory_metadata_blob with parentId (field 5) -> invalidates cache and returns true
      const mutDb = new DatabaseSync(convDbPath);
      mutDb.exec('CREATE TABLE trajectory_metadata_blob (data BLOB)');
      const blob = encodeLengthDelimited(5, 'parent-cid-0001');
      mutDb.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(blob);
      mutDb.close();
      const bumped = new Date(Date.now() + 2000);
      fs.utimesSync(convDbPath, bumped, bumped);

      assert.equal(isSubagentConversationFromDb(cid, { conversationsDir: convDir, DatabaseSyncImpl: CountingDatabaseSync }), true);
      assert.equal(openCount, 2, 'mutated DB stamp must invalidate negative cache');
      assert.equal(isSubagentConversationFromDb(cid, { conversationsDir: convDir, DatabaseSyncImpl: CountingDatabaseSync }), true);
      assert.equal(openCount, 2, 'subsequent positive read on unchanged DB must hit cache');

      // 5d. verifyLiveScheduleStepDecoder works via shared withReadOnlySqlite on WAL-mode DB
      const stepDbPath = path.join(convDir, '11111111-2222-3333-4444-555555555555.db');
      const stepDb = new DatabaseSync(stepDbPath);
      try {
        stepDb.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
        const toolPayload = encodeLengthDelimited(5, encodeLengthDelimited(4, encodeLengthDelimited(2, 'schedule')));
        stepDb.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (1, 132, ?)').run(toolPayload);
        const decRes = verifyLiveScheduleStepDecoder(convDir);
        assert.equal(decRes.status, 'verified');
        assert.equal(decRes.scheduleRows, 1);
      } finally {
        stepDb.close();
      }
    }

    // 5e. Windows case-insensitive path comparisons in host.mjs & projects.mjs
    assert.equal(
      normalizePathForCompare('C:\\Users\\Alice\\Repo', 'win32'),
      normalizePathForCompare('c:\\users\\alice\\repo', 'win32')
    );
    assert.equal(
      isPathInsideDir('C:\\Users\\Alice\\Repo', 'c:\\users\\alice\\repo\\src\\app.mjs', { platform: 'win32' }),
      true
    );
    assert.equal(
      isPathInsideDir('C:\\Users\\Alice\\Repo', 'C:\\Users\\Alice\\RepoOther\\app.mjs', { platform: 'win32' }),
      false
    );
    assert.equal(
      isRevealPathAuthorized('c:\\users\\alice\\.gemini\\agents.md', {
        globalAgentsMd: 'C:\\Users\\Alice\\.gemini\\AGENTS.md',
        allowedRoots: ['C:\\Work\\ProjectA'],
        platform: 'win32',
      }),
      true
    );
    assert.equal(
      isRevealPathAuthorized('c:\\work\\projecta', {
        globalAgentsMd: 'C:\\Users\\Alice\\.gemini\\AGENTS.md',
        allowedRoots: ['C:\\Work\\ProjectA'],
        platform: 'win32',
      }),
      true
    );
    assert.equal(
      isRevealPathAuthorized('c:\\work\\projecta\\docs\\spec.md', {
        globalAgentsMd: 'C:\\Users\\Alice\\.gemini\\AGENTS.md',
        allowedRoots: ['C:\\Work\\ProjectA'],
        platform: 'win32',
      }),
      true
    );
    assert.equal(
      isRevealPathAuthorized('C:\\Windows\\System32\\cmd.exe', {
        globalAgentsMd: 'C:\\Users\\Alice\\.gemini\\AGENTS.md',
        allowedRoots: ['C:\\Work\\ProjectA'],
        platform: 'win32',
      }),
      false
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Fix 6: host contracts baseline bumped to 2.39.0 and retired dispatch.race_serial_launch removed', async () => {
  const {
    HOST_CONTRACTS,
    VERIFIED_HOST_BASELINES,
    isHostVersionAboveBaseline,
  } = await importRepo('studio/host/contracts.mjs');

  assert.equal(VERIFIED_HOST_BASELINES.latestVerifiedVersion, '2.39.0');
  assert.equal(isHostVersionAboveBaseline('2.39.0'), false);
  assert.equal(isHostVersionAboveBaseline('2.39.1'), true);
  assert.equal(isHostVersionAboveBaseline('2.40.0'), true);
  assert.equal(
    HOST_CONTRACTS.some((c) => c.id === 'dispatch.race_serial_launch'),
    false,
    'retired dispatch.race_serial_launch must be removed'
  );
  assert.equal(HOST_CONTRACTS.length, 15);
});
