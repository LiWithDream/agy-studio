import { deepEqual, equal, match, notEqual, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path, { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createUsageHistory } from '../../vendor/agy-capsule/usage_history.mjs';
import { motionThemes } from '../../vendor/agy-capsule/motion_themes.mjs';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(TEST_DIR, '..', '..');
const HERMETIC_STATE = fixtureDir('maga-proj-sugg-state-');
process.env.ANTI_CLAUDE_STATE_DIR = HERMETIC_STATE;
process.on('exit', () => { try { fs.rmSync(HERMETIC_STATE, { recursive: true, force: true }); } catch {} });
const { DEFAULT_SUGGESTIONS_MODEL, DEFAULT_GEMINI_BASE_URL, SUGGESTIONS_PROMPT_VERSION, extractMergedBranchesFromCommits, loadProjectSuggestionsConfig,
  getPublicProjectSuggestionsConfig, saveProjectSuggestionsConfig, readTranscriptTailSummary, collectProjectBriefAsync, getProjectSuggestions,
  testProjectSuggestionsConfig } = await import('../../core/daemon/services/project-suggestions.mjs');
const { sanitizeStudioPrefs } = await import('../../core/daemon/prefs-bundle.mjs');
function makeSandbox() {
  const root = fs.realpathSync(fixtureDir('maga-sugg-unit-')), projDir = join(root, 'repo');
  const wtDir = join(root, 'repo-wt', 'feat-demo'), brainDir = join(root, 'brain'), cacheDir = join(root, 'cache');
  const convWtDir = join(root, 'conv-wt'), configFile = join(root, 'project-suggestions-config.json'); ensureDir(projDir); ensureDir(wtDir); ensureDir(brainDir);
  ensureDir(cacheDir); ensureDir(convWtDir);
  return { root, projDir, wtDir, brainDir, cacheDir, convWtDir, configFile, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('project-suggestions config: 0o600 permissions, key masking, partial save preservation, clear, env fallback & sanitization', () => {
  const sb = makeSandbox();
  try {
    const emptyCfg = getPublicProjectSuggestionsConfig({ configFile: sb.configFile, env: {} }); expectFields(emptyCfg, { hasApiKey: false, apiKeySource: 'none' });
    equal(emptyCfg.model, DEFAULT_SUGGESTIONS_MODEL); equal(emptyCfg.baseUrl, DEFAULT_GEMINI_BASE_URL);
    const saved = saveProjectSuggestionsConfig({ apiKey: 'AIzaTestSecretKey9876', model: '../bad-model', baseUrl: 'http://untrusted.example.com' }, {
      configFile: sb.configFile, env: {} });
    expectFields(saved, { hasApiKey: true, apiKeySource: 'config', apiKeyMask: 'AIza••••9876' }); equal(saved.model, DEFAULT_SUGGESTIONS_MODEL);
    equal(saved.baseUrl, DEFAULT_GEMINI_BASE_URL); equal('apiKey' in saved, false);
    if (process.platform !== 'win32') { const mode = fs.statSync(sb.configFile).mode & 0o777; equal(mode, 0o600); }
    const updated = saveProjectSuggestionsConfig({ enabled: false, model: 'gemini-2.5-flash', baseUrl: 'http://127.0.0.1:8787/' }, { configFile: sb.configFile,
      env: {} });
    expectFields(updated, { enabled: false, model: 'gemini-2.5-flash', baseUrl: 'http://127.0.0.1:8787', hasApiKey: true });
    equal(loadProjectSuggestionsConfig({ configFile: sb.configFile, env: {} }).apiKey, 'AIzaTestSecretKey9876');
    const cleared = saveProjectSuggestionsConfig({ clearApiKey: true }, { configFile: sb.configFile, env: {} });
    expectFields(cleared, { hasApiKey: false, apiKeySource: 'none' });
    const envFallback = getPublicProjectSuggestionsConfig({ configFile: sb.configFile, env: { GEMINI_API_KEY: 'AIzaEnvFallback1234' } });
    expectFields(envFallback, { hasApiKey: true, apiKeySource: 'env', apiKeyMask: 'AIza••••1234' });
    const sanitizedStudio = sanitizeStudioPrefs({ apiKey: 'AIzaLeaked', modelEffortPicker: true }); equal('apiKey' in sanitizedStudio, false);
  } finally { sb.cleanup(); }
});

test('readTranscriptTailSummary & collectProjectBriefAsync: 256KB tail read, USER_EXPLICIT, head+tail summary, merged-branch reconciliation & fingerprint invalidation',
  async () => {
  const sb = makeSandbox();
  try {
    const convId = '11111111-2222-4333-8444-555555555555', mergedConvId = '22222222-3333-4444-8555-666666666666';
    const logsDir = join(sb.brainDir, convId, '.system_generated', 'logs'); ensureDir(logsDir);
    const transcriptPath = join(logsDir, 'transcript.jsonl');
    const filler = JSON.stringify({ source: 'MODEL', type: 'GENERIC', content: 'x'.repeat(1800) });
    const oldLines = Array.from({ length: 50 }, () => filler).join('\n');
    const recentUser = JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-26T03:15:00+08:00',
      content: '<USER_REQUEST>\nFix worktree handoff bug in daemon\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time: 2026\n</ADDITIONAL_METADATA>' });
    const middleModelPadding = 'A'.repeat(260) + ' ' + 'M'.repeat(260);
    const recentModel = JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-26T03:18:45+08:00',
      content: `HeadStatus: Root cause located in worktrees.mjs. ${middleModelPadding} TailConclusion: All tests verified and deployed.` });
    fs.writeFileSync(transcriptPath, `${oldLines}\n${recentUser}\n${recentModel}\n`);
    const art1 = join(sb.brainDir, convId, 'implementation_plan.md'), art2 = join(sb.brainDir, convId, 'notes.md');
    fs.writeFileSync(art1, '# Plan\n'); fs.writeFileSync(art2, '# Notes\n');
    const tail = readTranscriptTailSummary(convId, sb.brainDir);
    expectFields(tail, { lastUserText: 'Fix worktree handoff bug in daemon', lastCreatedAt: '2026-11-26T03:18:45+08:00' });
    for (const pattern of [/HeadStatus: Root cause located in worktrees\.mjs/, /TailConclusion: All tests verified and deployed\./]) match(tail.lastModelText,
      pattern);
    equal(tail.artifacts.length, 2);
    const execGitMock = async (dir, args) => {
      if (dir === sb.projDir && args[0] === 'log') {
        return ["4abf39f\x1fMerge branch 'feat/already-merged'\x1f5 minutes ago\x1f1795634000",
          'c8fd986\x1ffix(projects): header polish\x1f10 minutes ago\x1f1795633700'].join('\n');
      }
      if (dir === sb.projDir && args[0] === 'rev-list') { return '2\t0\n'; }
      if (dir === sb.wtDir && args[0] === 'log') { return '3ee580a\x1ffeat(demo): work in progress\x1f1 hour ago\n'; }
      return null;
    };
    const opts = { brainDir: sb.brainDir, convWtDir: sb.convWtDir, execGitAsync: execGitMock, worktrees: [{ path: sb.projDir, realPath: sb.projDir, branch: 'main',
      isMain: true, ahead: 0, git: { changedFiles: 0 } }, { path: sb.wtDir, realPath: sb.wtDir, branch: 'feat/demo', isMain: false, ahead: 2, git: {
      changedFiles: 1 } }], wsStatus: { ok: true, git: { branch: 'main', changedFiles: 0 }, recentCommits: [{ hash: 'abc1234', subject: 'feat: init',
      relTime: '5m' }] }, convWorktreeMap: { entries: { [convId]: { cid: convId, branch: 'feat/demo', worktreePath: sb.wtDir }, [mergedConvId]: {
      cid: mergedConvId, branch: 'feat/already-merged', worktreePath: sb.projDir } } } };
    const brief1 = await collectProjectBriefAsync({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 1000 }, { id: mergedConvId,
      title: 'Already merged chat', updatedAt: 900 }], lang: 'en' }, opts);
    const brief2 = await collectProjectBriefAsync({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 1000 }, { id: mergedConvId,
      title: 'Already merged chat', updatedAt: 900 }], lang: 'en' }, opts);
    equal(SUGGESTIONS_PROMPT_VERSION, 2); equal(brief1.ok, true); equal(brief1.fingerprint, brief2.fingerprint);
    expectFields(brief1.git, { aheadOfUpstream: 2, mergedBranches: ['feat/already-merged'] });
    equal(extractMergedBranchesFromCommits(brief1.git.recentCommits).get('feat/already-merged')?.hash, '4abf39f');
    equal(brief1.activeWorktrees[1].latestCommit?.hash, '3ee580a'); equal(brief1.conversations[0].branch, 'feat/demo');
    equal(brief1.conversations[0].branchStatus, 'active_dirty'); equal(brief1.conversations[1].branchStatus, 'already_merged_into_main');
    equal(brief1.conversations[1].mergedCommit, '4abf39f'); equal(brief1.conversations[1].worktreePath, '');
    const briefDiff = await collectProjectBriefAsync({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 1000 }], lang: 'zh' }, opts);
    notEqual(brief1.fingerprint, briefDiff.fingerprint);
  } finally { sb.cleanup(); }
});

test('getProjectSuggestions & testProjectSuggestionsConfig: Gemini 3.8 Flash payload, hallucination guard, caching, cooldown, dedupe & error mapping',
  async () => {
  const sb = makeSandbox();
  try {
    const convId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'; ensureDir(join(sb.brainDir, convId));
    saveProjectSuggestionsConfig({ apiKey: 'AIzaMockKey123456', model: 'gemini-3.8-flash' }, { configFile: sb.configFile });
    let fetchCount = 0;
    let capturedReq = null;
    const mockFetch = async (url, init) => {
      fetchCount += 1; capturedReq = { url, init, body: JSON.parse(init.body) }; await new Promise((r) => setTimeout(r, 15));
      return { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true,
        text: 'Internal chain-of-thought reasoning that is not valid JSON...' }, { text: JSON.stringify({ suggestions: [{ label: 'Finish feat/demo tests',
        reason: 'Follows Fix handoff on feat/demo', prompt: 'In worktree feat/demo, add regression tests and run npm test.', sourceConvId: convId,
        sourceTitle: 'Fix handoff', branch: 'feat/demo', worktreePath: sb.wtDir, anchorFiles: ['core/daemon/services/project-suggestions.mjs',
        '../outside/secret.txt'] }, { label: 'Hallucinated worktree check', reason: 'Should drop fake worktreePath & fake convId',
        prompt: 'Check docs and clean up.', sourceConvId: '99999999-9999-4999-8999-999999999999', branch: 'main', worktreePath: '/tmp/nonexistent-worktree-path',
        anchorFiles: ['/etc/passwd'] }, { label: 'Merged branch check', reason: 'Should strip already-merged branch and its worktreePath',
        prompt: 'Run post-merge check.', sourceConvId: convId, branch: 'feat/done-already', worktreePath: sb.projDir, anchorFiles: [] }] }) }] } }],
        usageMetadata: { totalTokenCount: 420 } }) };
    };
    let nowMs = 1_700_000_000_000;
    const baseOpts = { configFile: sb.configFile, cacheDir: sb.cacheDir, brainDir: sb.brainDir, convWtDir: sb.convWtDir, fetchImpl: mockFetch, nowFn: () => nowMs,
      cooldownMs: 60_000, skipGitExec: true, worktrees: [{ path: sb.projDir, realPath: sb.projDir, branch: 'main', isMain: true, ahead: 0, git: {
      changedFiles: 0 } }, { path: sb.wtDir, realPath: sb.wtDir, branch: 'feat/demo', isMain: false, ahead: 1, git: { changedFiles: 0 } }], wsStatus: { ok: true,
      git: { branch: 'main', changedFiles: 0 }, recentCommits: [{ hash: '1111111', subject: "Merge branch 'feat/done-already'", relTime: '1m' }] },
      convWorktreeMap: { entries: {} } };
    const cacheMiss = await getProjectSuggestions({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 100 }], cacheOnly: true },
      baseOpts);
    equal(cacheMiss.needsRefresh, true); equal(cacheMiss.suggestions.length, 0); equal(fetchCount, 0);
    const [r1, r2] = await Promise.all([getProjectSuggestions({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 100 }] }, baseOpts),
      getProjectSuggestions({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 100 }] }, baseOpts)]);
    equal(fetchCount, 1); equal(r1.ok, true); equal(r2.ok, true); match(capturedReq.url, /\/v1beta\/models\/gemini-3\.8-flash:generateContent$/);
    equal(capturedReq.init.headers['x-goog-api-key'], 'AIzaMockKey123456'); equal(capturedReq.body.generationConfig.responseMimeType, 'application/json');
    ok(capturedReq.body.generationConfig.maxOutputTokens >= 4096); deepEqual(capturedReq.body.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
    ok(capturedReq.body.generationConfig.responseSchema);
    const sysInst = capturedReq.body.systemInstruction?.parts?.[0]?.text || '';
    for (const pattern of [/already_merged_into_main/, /git\.mergedBranches/, /2-4 words, max 22 chars/]) match(sysInst, pattern);
    equal(r1.suggestions[0].worktreePath, sb.wtDir); equal(r1.suggestions[0].sourceConvId, convId);
    deepEqual(r1.suggestions[0].anchorFiles, ['core/daemon/services/project-suggestions.mjs']); equal(r1.suggestions[1].worktreePath, '');
    equal(r1.suggestions[1].sourceConvId, ''); deepEqual(r1.suggestions[1].anchorFiles, []); equal(r1.suggestions[2].branch, '');
    equal(r1.suggestions[2].worktreePath, '');
    const r3 = await getProjectSuggestions({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 100 }] }, baseOpts);
    equal(r3.fromCache, true); equal(fetchCount, 1); nowMs += 10_000;
    const rCooldown = await getProjectSuggestions({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 100 }], lang: 'zh' }, baseOpts);
    equal(rCooldown.cooldown, true); equal(fetchCount, 1);
    const errRes401 = await getProjectSuggestions({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 100 }], force: true }, {
      ...baseOpts, fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'Unauthorized' }) });
    expectFields(errRes401, { ok: false, error: 'invalid_api_key' }); equal(errRes401.suggestions.length, 3);
    const errRes429 = await testProjectSuggestionsConfig({}, { ...baseOpts, fetchImpl: async () => ({ ok: false, status: 429,
      text: async () => 'Quota exceeded' }) });
    expectFields(errRes429, { ok: false, error: 'quota_exceeded' });
    const errTimeout = await testProjectSuggestionsConfig({}, { ...baseOpts, fetchImpl: async () => { const e = new Error('aborted'); e.name = 'AbortError';
    throw e; } });
    expectFields(errTimeout, { ok: false, error: 'timeout' });
    const okTest = await testProjectSuggestionsConfig({}, baseOpts); expectFields(okTest, { ok: true, model: 'gemini-3.8-flash' });
  } finally { sb.cleanup(); }
});

test('Studio settings falls back cleanly when legacy workspace-ai-suggestions view is requested', async () => {
  const { createStudioSettingsRuntime } = await import('../../desktop/modules/studio-settings.mjs');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/c/conv-sugg', runScripts: 'outside-only' });
  const win = dom.window, doc = win.document;
  const keys = ['window', 'document', 'location', 'CustomEvent', 'Event', 'requestAnimationFrame', 'cancelAnimationFrame'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: win.location });
  Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: win.CustomEvent });
  Object.defineProperty(globalThis, 'Event', { configurable: true, value: win.Event });
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: (cb) => setTimeout(cb, 0) });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, value: (id) => clearTimeout(id) });
  try {
    const studioPrefs = { get: () => ({ overviewUsageEnabled: true, overviewUsageDefaultPeriod: 'day', subagentFooterEnabled: true, motionLevel: 'off',
      defaultTierByFamily: {} }), getBaseState: () => ({ modules: { claudeUxProjects: true } }), getModelCatalog: () => ({ executors: [], planners: [],
      families: [] }), getHostPref: () => 0, getStepStreamMode: () => 'compact', subscribe: () => () => {} };
    const settingsRt = createStudioSettingsRuntime({ studioPrefs });
    settingsRt.openDrawer('workspace-ai-suggestions');
    await new Promise((r) => setTimeout(r, 20));
    const drawer = doc.getElementById('agy-maga-settings-drawer');
    ok(drawer);
    equal(drawer.getAttribute('data-open'), '1');
    equal(drawer.querySelector('.agy-ms-back'), null);
    deepEqual([...drawer.querySelectorAll('[data-ms-nav]')].map((b) => b.getAttribute('data-ms-nav')), [
      'chat', 'models', 'automation', 'rules', 'appearance', 'remote', 'system',
    ]);
    equal(drawer.querySelector('[data-ms-nav="workspace-ai-suggestions"]'), null);
    equal(drawer.querySelectorAll('[data-ms-ai-input], input[type="password"]').length, 0);
    settingsRt.pushView('workspace-ai-suggestions');
    await new Promise((r) => setTimeout(r, 20));
    equal(drawer.querySelectorAll('[data-ms-ai-input], input[type="password"]').length, 0);
    settingsRt.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    win.close();
  }
});

test('readProjectWorkspaceStatusAsync & handleProjectRpcRequest return Git commits/branch/version/dirty/remote safely and reject unsafe dirs', async () => {
  const { readProjectWorkspaceStatusAsync, readGitCommitDetailAsync, handleProjectRpcRequest } = await import('../../core/daemon/overview-skills.mjs');
  const { normalizeGitRemoteUrl, openExternalUrl } = await import('../../core/daemon/projects.mjs');
  const direct = await readProjectWorkspaceStatusAsync(REPO, { force: true }); equal(direct.ok, true); equal(direct.dirPath, REPO);
  const expectedPkgVersion = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version; equal(direct.pkgVersion, expectedPkgVersion);
  ok(Array.isArray(direct.scripts) && direct.scripts.includes('test')); ok(direct.git && direct.git.branch);
  ok(Array.isArray(direct.recentCommits) && direct.recentCommits.length >= 1);
  ok(direct.recentCommits[0].hash && direct.recentCommits[0].fullHash && direct.recentCommits[0].subject); ok(Array.isArray(direct.dirtyFiles));
  equal(typeof direct.remoteUrl, 'string'); ok(direct.latestTag === null || (typeof direct.latestTag === 'string' && direct.latestTag.startsWith('v')));
  const tmpGitRepo = realpathSync(fixtureDir('maga-ws-status-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpGitRepo, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init'], { cwd: tmpGitRepo,
      stdio: 'pipe' });
    execFileSync('git', ['tag', 'v0.9.9'], { cwd: tmpGitRepo, stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:LiWithDream/agy-studio.git'], { cwd: tmpGitRepo, stdio: 'pipe' });
    const tmpStatus = await readProjectWorkspaceStatusAsync(tmpGitRepo, { force: true });
    expectFields(tmpStatus, { ok: true, remoteUrl: 'https://github.com/LiWithDream/agy-studio', latestTag: 'v0.9.9' });
  } finally { rmSync(tmpGitRepo, { recursive: true, force: true }); }
  const detailOk = await readGitCommitDetailAsync(REPO, direct.recentCommits[0].hash); equal(detailOk.ok, true);
  equal(detailOk.fullHash, direct.recentCommits[0].fullHash); ok(Array.isArray(detailOk.files));
  const detailBad = await readGitCommitDetailAsync(REPO, 'bad;rm'); expectFields(detailBad, { ok: false, error: 'invalid_commit_hash' });
  deepEqual(normalizeGitRemoteUrl('git@github.com:LiWithDream/MAGA.git'), { url: 'https://github.com/LiWithDream/MAGA', label: 'LiWithDream/MAGA' });
  equal(openExternalUrl('file:///etc/passwd').ok, false);
  const rpcOk = await handleProjectRpcRequest(JSON.stringify({ reqId: 'ws-1', action: 'project.workspace.read', payload: { dirPath: REPO } }));
  equal(rpcOk?.reqId, 'ws-1'); equal(rpcOk?.result?.ok, true); equal(rpcOk?.result?.pkgVersion, expectedPkgVersion);
  const unsafeEtc = await readProjectWorkspaceStatusAsync('/etc'); expectFields(unsafeEtc, { ok: false, error: 'invalid_project_dir' });
  const unsafeRoot = await readProjectWorkspaceStatusAsync('/'); equal(unsafeRoot.ok, false);
});

test('Cockpit filters cards and opens a remote read-only Room without local RPCs', async () => {
  const { fetchProjectWorkspaceStatus } = await import('../../desktop/modules/projects/workspace-ui.mjs');
  const { createProjectsModule } = await import('../../desktop/modules/projects/index.mjs');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const w = dom.window, d = w.document, keys = ['window', 'document', 'location', 'requestAnimationFrame', 'cancelAnimationFrame'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = w; globalThis.document = d;
  globalThis.location = w.location; globalThis.requestAnimationFrame = w.requestAnimationFrame.bind(w);
  globalThis.cancelAnimationFrame = w.cancelAnimationFrame.bind(w);
  try {
    const remoteId = 'rc~dev~proj-maga';
    const remoteChat = 'rc~dev~aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const projects = [
      { id: 'proj-maga', name: 'MAGA', folderUris: ['file:///tmp/maga'] },
      { id: remoteId, name: 'Remote', folderUris: ['file:///tmp/maga'] },
    ];
    const summaries = {
      waiting: { summary: 'Confirm', waitingSteps: [{ metadata: { toolCall: { name: 'run_command' } } }] },
      running: { summary: 'Building', status: 2 },
      unread: { summary: 'Review', annotations: { markedAsUnread: true } },
      older: { summary: 'Older' }, oldest: { summary: 'Oldest' },
      [remoteChat]: { summary: 'Remote result', projectId: remoteId },
    };
    const byProject = { 'proj-maga': ['waiting', 'running', 'unread', 'older', 'oldest'] };
    const state = { sidebarProjects: { projects }, trajectorySummaries: { summaries, indexes: { byProject } } };
    const rpcCalls = [], dispatches = [];
    w.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      return { ok: true, git: { branch: 'main' } };
    };
    const store = { getState: () => state, dispatch: action => dispatches.push(action) };
    const mod = createProjectsModule({
      FEAT: { projects: true }, L: zh => zh, state: {}, frame: fn => w.requestAnimationFrame(fn), later: w.setTimeout.bind(w),
      sidebarRecents: {
        findSidebarBindings: () => ({ store }),
        readSidebarControls: () => ({ locations: [{ id: 'local' }, { id: 'rc~dev', availability: 'online' }] }),
      },
    }, {});
    mod.openProjectsView();
    const view = d.getElementById('ag-claude-projects-view');
    equal(view.dataset.agProjView, 'hub');
    equal(view.querySelector('[data-view], .ag-proj-strip'), null);
    equal(view.querySelector('.ag-hub-dec-card[data-kind="approval"]').dataset.cid, 'waiting');
    const local = view.querySelector('[data-terminal-id="local"] .ag-hub-card');
    equal(local.dataset.instanceKey, 'local::proj-maga');
    match(local.textContent, /1 待确认/);
    equal(view.querySelector('[data-terminal-id="local"] .ag-hub-terminal-head').textContent.trim(), '本机');
    equal(local.querySelector('.ag-proj-status')?.dataset.status, 'waiting');
    const search = view.querySelector('#ag-proj-search-input');
    search.value = 'Remote result';
    search.dispatchEvent(new w.Event('input'));
    equal(view.querySelectorAll('.ag-hub-card').length, 1);
    equal(view.querySelector('.ag-hub-dec-card[data-cid="waiting"]'), null);
    const remote = view.querySelector('[data-terminal-id="rc~dev"] .ag-hub-card');
    equal(remote.querySelector('.ag-proj-card-usage'), null);
    match(remote.textContent, /Remote/);
    remote.querySelector('.ag-hub-menu-toggle').click();
    equal(view.querySelector('.ag-hub-menu [data-action="project"], .ag-hub-menu [data-action="new-chat"]'), null);
    mod.openProjectsView(remoteId);
    const room = view.querySelector('.ag-hub-room');
    equal(room.querySelector('.ag-pd-switcher')?.selectedOptions?.[0]?.textContent?.trim()
      ?? room.querySelector('.ag-pd-switcher option[selected], .ag-pd-switcher option')?.textContent?.trim(), 'Remote');
    equal(room.querySelector('.ag-pd-chat-row')?.dataset.cid, remoteChat);
    equal(room.querySelector('.ag-pd-composer-wrap, .ag-pd-side'), null);
    equal(room.textContent.includes('新建对话'), false);
    equal(mod.startNewChatInProjectById(remoteId), false);
    const cache = { projectsWorkspaceStatusMap: {}, projectsWorkspaceBusyDirs: new Set(), pdWorkflowPolicyByProj: {} };
    equal(fetchProjectWorkspaceStatus({ id: remoteId, dirPath: '/tmp/maga' }, cache), null);
    mod.closeProjectsView();
    equal(view.dataset.open, 'false');
    equal(view.isConnected, false);
    deepEqual(dispatches, []);
    deepEqual(rpcCalls.filter(c => c.action !== 'studio.inbox.get' && c.action !== 'git.remoteStatus.get'), []);
    deepEqual(rpcCalls.filter(c => c.action === 'git.remoteStatus.get'), [{ action: 'git.remoteStatus.get', payload: { dirPath: '/tmp/maga', mode: 'light' } }]);
    mod.dispose();

    const localProject = { id: 'proj-maga', dirPath: '/tmp/maga' };
    const result = await fetchProjectWorkspaceStatus(localProject, cache);
    equal(result.git.branch, 'main');
    equal(fetchProjectWorkspaceStatus(localProject, cache), result);
    deepEqual(rpcCalls.filter(c => c.action !== 'studio.inbox.get' && c.action !== 'git.remoteStatus.get'), [{ action: 'project.workspace.read', payload: { dirPath: '/tmp/maga', worktreePath: '', force: false } }]);
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});

test('createUsageHistory summarizeForIds and summarizeGroups aggregate per-project usage in memory', async () => {
  const dir = fixtureDir('maga-usage-hist-');
  let history;
  let historyTree;
  try {
    for (const cid of ['c1', 'c2', 'c3']) { writeFileSync(join(dir, `${cid}.db`), `${cid}-sqlite-stub`); }
    let readCalls = 0;
    const tToday = new Date(); tToday.setHours(10, 0, 0, 0);
    const todayMs = tToday.getTime();
    const byCid = { c1: [{ id: 'r1', at: todayMs, model: 'Claude Opus 4.6 (High)', uncached: 100, cacheRead: 900, cacheWrite: 200, output: 300 }, { id: 'dup',
      at: todayMs, model: 'Claude Opus 4.6 (High)', uncached: 50, cacheRead: 0, cacheWrite: 0, output: 50 }], c2: [{ id: 'dup', at: todayMs,
      model: 'Claude Opus 4.6 (High)', uncached: 200, cacheRead: 1000, cacheWrite: 100, output: 200 }], c3: [{ id: 'r3', at: todayMs,
      model: 'Gemini 3.1 Pro (Medium)', uncached: 400, cacheRead: 600, cacheWrite: 0, output: 500 }] };
    history = createUsageHistory({ directories: [dir], recentMs: 0, readRequests: (dbPath) => { readCalls += 1; const cid = path.basename(dbPath, '.db');
    return byCid[cid] || []; } });
    const base = await history.read(); equal(readCalls, 3); equal(base.days.length, 1);
    const sub = history.summarizeForIds(['c1', 'c2']); equal(readCalls, 3); equal(sub.globalTotalTokens, 4500); equal(sub.days[0].requests, 2);
    equal(sub.byChat.c1.totalTokens, 1600); equal(sub.byChat.c2.totalTokens, 1500);
    equal(sub.days[0].uncached + sub.days[0].cacheRead + sub.days[0].cacheWrite + sub.days[0].output, 3000);
    const empty = history.summarizeForIds([]); equal(empty.days.length, 0); expectFields(empty, { globalTotalTokens: 4500, byChat: {} });
    const grouped = history.summarizeGroups({ pA: ['c1', 'c2'], pB: ['c3'], pEmpty: [] }); equal(readCalls, 3);
    deepEqual(grouped.byProject, { pA: { totalTokens: 3000, requests: 2 }, pB: { totalTokens: 1500, requests: 1 }, pEmpty: { totalTokens: 0, requests: 0 } });
    const cChild = 'child-opus-1', cGrand = 'grand-opus-2'; writeFileSync(join(dir, `${cChild}.db`), 'child-stub');
    writeFileSync(join(dir, `${cGrand}.db`), 'grand-stub');
    historyTree = createUsageHistory({ directories: [dir], recentMs: 0, readRequests: (dbPath) => {
      const cid = path.basename(dbPath, '.db');
      if (cid === 'c1') return { parentId: '', rootId: '', requests: byCid.c1 };
      if (cid === 'c2') return { parentId: '', rootId: '', requests: byCid.c2 };
      if (cid === 'c3') return { parentId: '', rootId: '', requests: byCid.c3 };
      if (cid === cChild) {
        return { parentId: 'c1', rootId: 'c1', requests: [{ id: 'opus-1', at: todayMs, model: 'Claude Opus 5.5 (High)', uncached: 500, cacheRead: 1500,
          cacheWrite: 0, output: 200 }] };
      }
      if (cid === cGrand) {
        return { parentId: cChild, rootId: 'c1', requests: [{ id: 'opus-2', at: todayMs, model: 'Claude Opus 5.5 (High)', uncached: 300, cacheRead: 400,
          cacheWrite: 0, output: 100 }, { id: 'opus-1', at: todayMs, model: 'Claude Opus 5.5 (High)', uncached: 500, cacheRead: 1500, cacheWrite: 0,
          output: 200 }] };
      }
      return [];
    } });
    await historyTree.read();
    const treeForTopOnly = historyTree.summarizeForIds(['c1']); equal(treeForTopOnly.byChat.c1.totalTokens, 1600 + 2200 + 800);
    equal(treeForTopOnly.byChat.c1.requests, 4);
    const opusDayModel = treeForTopOnly.days[0].models.find((m) => m.name === 'Claude Opus 5.5 (High)');
    equal(opusDayModel ? opusDayModel.uncached + opusDayModel.cacheRead + opusDayModel.cacheWrite + opusDayModel.output : 0, 3000);
    const treeBothPassed = historyTree.summarizeForIds(['c1', cChild]);
    const opusBoth = treeBothPassed.days[0].models.find((m) => m.name === 'Claude Opus 5.5 (High)');
    equal(opusBoth.uncached + opusBoth.cacheRead + opusBoth.cacheWrite + opusBoth.output, 3000);
    const groupedTree = historyTree.summarizeGroups({ pA: ['c1', 'c2'], pB: ['c3'] }); equal(groupedTree.byProject.pA.totalTokens, 1600 + 1500 - 100 + 3000);
  } finally { history?.dispose?.(); historyTree?.dispose?.(); rmSync(dir, { recursive: true, force: true }); }
});

test('usage-card-core scopes model breakdown to active Day/Week/Month bucket and supports bar/KPI linkage', async () => {
  const { computeModelView, buildUsageBody, resolveUsageInteraction } = await import('../../desktop/modules/usage-card-core.mjs');
  const { createOverviewUsageRuntime } = await import('../../desktop/modules/overview-usage.mjs');
  const colorForModel = (_name, idx) => `#color${idx}`, today = '2026-11-28';
  const sampleData = { ok: true, days: [{ date: '2026-10-15', requests: 8, models: [{ name: 'Model Delta (High)', requests: 8, uncached: 4000, cacheRead: 3000,
    cacheWrite: 500, output: 500 }] }, { date: '2026-11-18', requests: 4, models: [{ name: 'Model Gamma (Medium)', requests: 4, uncached: 2000, cacheRead: 1500,
    cacheWrite: 0, output: 500 }] }, { date: '2026-11-25', requests: 2, models: [{ name: 'Model Beta (High)', requests: 2, uncached: 1000, cacheRead: 800,
    cacheWrite: 0, output: 200 }] }, { date: '2026-11-28', requests: 1, models: [{ name: 'Model Alpha (High)', requests: 1, uncached: 500, cacheRead: 400,
    cacheWrite: 0, output: 100 }] }] };
  const dayView = computeModelView(sampleData, today, 'day', 0, colorForModel);
  expectFields(dayView, { isCurrentBucket: true, activeIndex: 13, tokens: 1000, requests: 1, windowTokens: 7000 });
  deepEqual(dayView.models.map((m) => [m.name, m.tokens]), [['Model Alpha', 1000]]);
  const weekView = computeModelView(sampleData, today, 'week', 0, colorForModel);
  expectFields(weekView, { isCurrentBucket: true, activeIndex: 11, tokens: 3000, requests: 3 });
  deepEqual(weekView.models.map((m) => [m.name, m.tokens]), [['Model Beta', 2000], ['Model Alpha', 1000]]);
  const monthView = computeModelView(sampleData, today, 'month', 0, colorForModel);
  expectFields(monthView, { isCurrentBucket: true, activeIndex: 11, tokens: 7000, requests: 7 });
  deepEqual(monthView.models.map((m) => [m.name, m.tokens]), [['Model Gamma', 4000], ['Model Beta', 2000], ['Model Alpha', 1000]]);
  const octView = computeModelView(sampleData, today, 'month', 0, colorForModel, 10);
  expectFields(octView, { isCurrentBucket: false, activeIndex: 10, tokens: 8000, requests: 8 });
  deepEqual(octView.models.map((m) => [m.name, m.tokens]), [['Model Delta', 8000]]);
  const prevPageDay = computeModelView(sampleData, today, 'day', -1, colorForModel); equal(prevPageDay.isCurrentBucket, false);
  equal(prevPageDay.activeBar.from, '2026-11-14'); equal(prevPageDay.tokens, 0);
  const prevPageWeek = computeModelView(sampleData, today, 'week', -1, colorForModel); equal(prevPageWeek.isCurrentBucket, false);
  equal(prevPageWeek.activeBar.from, '2026-08-31');
  const olderWeekWithData = computeModelView({ ok: true, days: [{ date: '2026-08-10', requests: 3, models: [{ name: 'Model Alpha', requests: 3, uncached: 500,
    cacheRead: 0, cacheWrite: 0, output: 0 }] }, { date: '2026-11-28', requests: 1, models: [{ name: 'Model Alpha', requests: 1, uncached: 100, cacheRead: 0,
    cacheWrite: 0, output: 0 }] }] }, today, 'week', -1, colorForModel);
  equal(olderWeekWithData.activeBar.from, '2026-08-10'); equal(olderWeekWithData.tokens, 500);
  const dNow = new Date(), pad2 = (n) => String(n).padStart(2, '0');
  const fmtD = (dt) => `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`, todayStr = fmtD(dNow);
  const prevMonthDate = new Date(dNow.getFullYear(), dNow.getMonth() - 1, 15), prevMonthStr = fmtD(prevMonthDate);
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="zh-CN"><body>
      <div data-testid="overview-panel"><div id="ag-claude-ov-sections"></div></div>
    </body></html>`, {
    url: 'http://127.0.0.1/' });
  const w = dom.window, d = w.document, keys = ['window', 'document', 'location', 'localStorage', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = w; globalThis.document = d;
  globalThis.location = w.location; globalThis.localStorage = w.localStorage; globalThis.CustomEvent = w.CustomEvent;
  try {
    w.__agProjectCall = async (action) => {
      if (action === 'studio.usage.get') {
        return { ok: true, generatedAt: Date.now(), days: [{ date: prevMonthStr, requests: 6, uncached: 4000, cacheRead: 0, cacheWrite: 0, output: 0, models: [{
          name: 'Prev Month Model', requests: 6, uncached: 4000, cacheRead: 0, cacheWrite: 0, output: 0 }] }, { date: todayStr, requests: 2, uncached: 1500,
          cacheRead: 0, cacheWrite: 0, output: 0, models: [{ name: 'Today Model', requests: 2, uncached: 1500, cacheRead: 0, cacheWrite: 0, output: 0 }] }] };
      }
      return { ok: false };
    };
    const studioPrefs = { get: () => ({ overviewUsageEnabled: true, overviewUsageDefaultPeriod: 'day' }), subscribe: () => () => {} };
    const ovUsage = createOverviewUsageRuntime({ motionThemes: () => motionThemes, studioPrefs }); ovUsage.sync(); await new Promise((r) => setTimeout(r, 20));
    const card = d.getElementById('agy-ov-usage-card'); ok(card);
    const seg = card.querySelector('.agy-usage-seg'); equal(seg.getAttribute('data-lang'), 'zh');
    deepEqual([...seg.querySelectorAll('button')].map((b) => b.textContent), ['按日', '按周', '按月']);
    equal(card.querySelector('.agy-usage-breakdown-title')?.textContent, '今日明细');
    deepEqual([...card.querySelectorAll('.agy-usage-model-name')].map((n) => n.textContent), ['Today Model']);
    equal(card.querySelector('[data-agy-usage-kpi="today"]').getAttribute('aria-pressed'), 'true');
    equal(card.querySelector('[data-agy-usage-bar="13"]').getAttribute('data-agy-active'), '1');
    equal(card.querySelector('.agy-usage-foot > span')?.textContent, '今日 1.5k · 2 次请求'); card.querySelector('[data-agy-usage-period="week"]').click();
    equal(card.querySelector('.agy-usage-chart')?.getAttribute('data-period'), 'week');
    equal(card.querySelector('.agy-usage-breakdown-title')?.textContent, '本周明细');
    equal(card.querySelector('[data-agy-usage-kpi="week"]').getAttribute('aria-pressed'), 'true');
    equal(card.querySelector('[data-agy-usage-bar="11"]').getAttribute('data-agy-active'), '1'); card.querySelector('[data-agy-usage-kpi="month"]').click();
    equal(card.querySelector('.agy-usage-chart')?.getAttribute('data-period'), 'month');
    equal(card.querySelector('.agy-usage-breakdown-title')?.textContent, '本月明细');
    equal(card.querySelector('[data-agy-usage-kpi="month"]').getAttribute('aria-pressed'), 'true');
    deepEqual([...card.querySelectorAll('.agy-usage-model-name')].map((n) => n.textContent), ['Today Model']);
    const bar10 = card.querySelector('[data-agy-usage-bar="10"]'); deepEqual(resolveUsageInteraction(bar10, card), { type: 'bar', index: 10 }); bar10.click();
    equal(card.querySelector('[data-agy-usage-bar="10"]').getAttribute('data-agy-active'), '1');
    equal(card.querySelector('[data-agy-usage-kpi="month"]').getAttribute('aria-pressed'), 'false');
    deepEqual([...card.querySelectorAll('.agy-usage-model-name')].map((n) => n.textContent), ['Prev Month Model']);
    equal(card.querySelector('.agy-usage-foot > span')?.textContent, '已选 4.0k · 6 次请求');
    const resetBtn = card.querySelector('[data-agy-usage-action="reset-current"]'); ok(resetBtn); equal(resetBtn.textContent, '回到本月'); resetBtn.click();
    equal(card.querySelector('[data-agy-usage-action="reset-current"]'), null); equal(card.querySelector('.agy-usage-breakdown-title')?.textContent, '本月明细');
    equal(card.querySelector('[data-agy-usage-bar="11"]').getAttribute('data-agy-active'), '1');
    card.querySelector('[data-agy-usage-bar="10"]').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    deepEqual([...card.querySelectorAll('.agy-usage-model-name')].map((n) => n.textContent), ['Prev Month Model']);
    d.documentElement.setAttribute('data-ag-ux-lang', 'en'); ovUsage.sync();
    const segEn = card.querySelector('.agy-usage-seg'); equal(segEn.getAttribute('data-lang'), 'en');
    deepEqual([...segEn.querySelectorAll('button')].map((b) => b.textContent), ['D', 'W', 'M']);
    const enBody = buildUsageBody({ data: sampleData, today, period: 'month', shift: 0, selectedBarIdx: 10, colorForModel, doc: d }).bodyEl;
    match(enBody.querySelector('.agy-usage-breakdown-title')?.textContent || '', /2026-10/);
    equal(enBody.querySelector('[data-agy-usage-action="reset-current"]')?.textContent, 'This month');
    equal(enBody.querySelector('.agy-usage-foot > span')?.textContent, 'Selected 8.0k · 8 req'); ovUsage.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});

test('sidebar row menu and compact Recents dispose their listeners and mounted menus', async () => {
  const { createSidebarRecentRowMenu } = await import('../../desktop/modules/sidebar/recent-row-menu.mjs');
  const { createSidebarRecentsModule } = await import('../../desktop/modules/sidebar-recents.mjs');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/c/chat-test', runScripts: 'outside-only',
    pretendToBeVisual: true });
  const w = dom.window, d = w.document;
  const keys = ['window', 'document', 'navigator', 'MutationObserver', 'Event', 'MouseEvent', 'KeyboardEvent', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) { Object.defineProperty(globalThis, k, { value: w[k], configurable: true, writable: true }); }
  try {
    const docAdded = [], docRemoved = [], winAdded = [], winRemoved = [], origDocAdd = d.addEventListener.bind(d);
    const origDocRemove = d.removeEventListener.bind(d), origWinAdd = w.addEventListener.bind(w);
    const origWinRemove = w.removeEventListener.bind(w);
    d.addEventListener = (type, fn, cap) => { docAdded.push({ type, fn, cap }); return origDocAdd(type, fn, cap); };
    d.removeEventListener = (type, fn, cap) => { docRemoved.push({ type, fn, cap }); return origDocRemove(type, fn, cap); };
    w.addEventListener = (type, fn, cap) => { winAdded.push({ type, fn, cap }); return origWinAdd(type, fn, cap); };
    w.removeEventListener = (type, fn, cap) => { winRemoved.push({ type, fn, cap }); return origWinRemove(type, fn, cap); };
    const rtMenu = { FEAT: { projects: true, i18n: false }, L: (_zh, en) => en, state: { recentLastSig: 'sig' }, frame: (fn) => fn(), escapeHtml: (s) => String(
      s ?? ''), hooks: {} };
    let menuSyncCount = 0;
    const recentRowMenu = createSidebarRecentRowMenu(rtMenu, { icons: { RECENT_PIN_SVG: 'p', RECENT_FOLDER_SVG: 'f', RECENT_RENAME_SVG: 'r',
      RECENT_ARCHIVE_SVG: 'a', RECENT_TRASH_SVG: 't', RECENT_COPY_SVG: 'c' }, findSidebarBindings: () => ({}), getSidebarActionsCtx: () => ({
      updateConversationAnnotations: async () => true, deleteCascadeTrajectory: async () => true }), openProjectsView: () => {},
      mutateRecentConversationAnnotation: async () => true, deleteRecentConversation: async () => true, syncSidebarEnhancements: () => { menuSyncCount += 1; } });
    equal(typeof recentRowMenu.getRecentRenamingId, 'function'); equal(typeof recentRowMenu.clearRecentRenamingId, 'function');
    equal(typeof recentRowMenu.openRecentRowMenu, 'function'); equal(typeof recentRowMenu.closeRecentRowMenu, 'function');
    equal(typeof recentRowMenu.startRecentInlineRename, 'function'); equal(typeof recentRowMenu.commitRecentInlineRename, 'function');
    equal(typeof recentRowMenu.dispose, 'function');
    recentRowMenu.openRecentRowMenu({ id: 'conv-1', title: 'Test Chat', projectId: 'p1', project: 'Demo' }, 20, 40);
    ok(d.getElementById('ag-recent-row-menu')); deepEqual(docAdded.map((x) => x.type), ['mousedown', 'keydown']);
    deepEqual(winAdded.map((x) => x.type), ['resize']); recentRowMenu.startRecentInlineRename('conv-1'); equal(d.getElementById('ag-recent-row-menu'), null);
    equal(recentRowMenu.getRecentRenamingId(), 'conv-1'); ok(menuSyncCount >= 1);
    recentRowMenu.openRecentRowMenu({ id: 'conv-1', title: 'Test Chat', projectId: 'p1', project: 'Demo' }, 20, 40);
    ok(d.getElementById('ag-recent-row-menu')); recentRowMenu.dispose(); equal(d.getElementById('ag-recent-row-menu'), null);
    equal(recentRowMenu.getRecentRenamingId(), ''); equal(docRemoved.some((x) => x.type === 'mousedown' && x.fn === docAdded[0].fn), true);
    equal(docRemoved.some((x) => x.type === 'keydown' && x.fn === docAdded[1].fn), true);
    equal(winRemoved.some((x) => x.type === 'resize' && x.fn === winAdded[0].fn), true);
    const parentRecents = createSidebarRecentsModule({ FEAT: { i18n: false, projects: false, folderStatus: false, recentSection: false },
      L: (_zh, en) => en, CFG_UI_STATE: { recentCollapsed: false }, docRoot: d.documentElement,
      state: { disposed: false }, frame: (fn) => fn(), later: (fn, ms) => setTimeout(fn, ms), cancelLater: (id) => clearTimeout(id), escapeHtml: (s) => String(
      s ?? ''), persistUiPrefsToDaemon: () => {}, syncAttrTargetSet: () => {}, hooks: {} });
    equal(typeof parentRecents.syncSidebarEnhancements, 'function'); equal(typeof parentRecents.openRecentRowMenu, 'function');
    equal(typeof parentRecents.closeRecentRowMenu, 'function');
    const pinnedDrag = docAdded.find(x => x.type === 'pointerdown');
    ok(pinnedDrag, 'native pinned drag listener attached');
    equal(typeof parentRecents.dispose, 'function'); parentRecents.openRecentRowMenu({ id: 'conv-parent', title: 'Parent Chat' }, 10, 10);
    ok(d.getElementById('ag-recent-row-menu')); parentRecents.dispose(); equal(d.getElementById('ag-recent-row-menu'), null);
    ok(docRemoved.some(x => x.type === 'pointerdown' && x.fn === pinnedDrag.fn && x.cap === pinnedDrag.cap));
    d.addEventListener = origDocAdd; d.removeEventListener = origDocRemove;
    w.addEventListener = origWinAdd; w.removeEventListener = origWinRemove;
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});
