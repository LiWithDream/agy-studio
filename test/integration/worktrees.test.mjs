import { deepEqual, equal, ok, match, doesNotMatch, notEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path, { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { git as fixtureGit, createTmpRepo } from '../helpers/git.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(TEST_DIR, '..', '..');
function readDesktopCssSources() {
  const studioStylesDir = join(REPO, 'studio', 'styles');
  const styleFiles = fs.readdirSync(studioStylesDir).filter((name) => name.endsWith('.css')).sort().map((name) => join(studioStylesDir, name));
  return [join(REPO, 'user', 'custom.css'), ...styleFiles].map((p) => fs.readFileSync(p, 'utf8')).join('\n');
}
const gitSync = (cwd, args, env) => fixtureGit(cwd, args, { env });
const projectRepo = (t, branch = 'main', initialCommit = true) => createTmpRepo(t, { branch, initialCommit, files: initialCommit ? { 'README.md': '# Demo\n',
  '.gitignore': 'user/custom.js\n' } : {} });
function createNativeProjectFile(nativeProjectsDir, projName, folderPath) {
  ensureDir(nativeProjectsDir);
  const rec = { name: projName, projectResources: { resources: [{ gitFolder: { folderUri: pathToFileURL(folderPath).href } }] } };
  writeJson(join(nativeProjectsDir, `${projName}.json`), rec);
}

function settle(ms = 35) { return new Promise((resolve) => setTimeout(resolve, ms)); }

test('worktrees.mjs: porcelain -z parser, native projects discovery, stats gating, collision & pin precedence', async (t) => {
  const { getAuthorizedProjectDirs, listRepoWorktreesAsync, parseWorktreeListPorcelainZ, resolveConversationWorktreeAsync,
    setConversationWorktreeBindingAsync } = await import('../../core/daemon/worktrees.mjs');
  const samplePorcelain = ['worktree /tmp/repo', 'HEAD 1111111111111111111111111111111111111111', 'branch refs/heads/main', '', 'worktree /tmp/repo-wt/feat-a',
    'HEAD 2222222222222222222222222222222222222222', 'branch refs/heads/feat/a', 'locked reason here', '', 'worktree /tmp/repo-wt/detached',
    'HEAD 3333333333333333333333333333333333333333', 'detached', 'prunable gitdir file points to non-existent location', ''].join('\0') + '\0';
  const parsed = parseWorktreeListPorcelainZ(samplePorcelain); equal(parsed.length, 3); equal(parsed[0].isMain, true); equal(parsed[0].branch, 'main');
  equal(parsed[0].isProtected, true); equal(parsed[1].isMain, false); equal(parsed[1].branch, 'feat/a'); equal(parsed[1].locked, true);
  equal(parsed[2].detached, true); equal(parsed[2].prunable, true);
  const mainRepo = projectRepo(t, 'main'), wtParent = `${mainRepo}-wt`, wtAlpha = join(wtParent, 'alpha');
  const wtBeta = join(wtParent, 'beta'), wtDetached = join(wtParent, 'detached'), stateTmp = fixtureDir('maga-wt-state-');
  const convWtDir = join(stateTmp, 'conv-worktrees'), nativeProjectsDir = join(stateTmp, 'native-projects');
  const regFile = join(stateTmp, 'missing-registry.json');
  try {
    ensureDir(wtParent); gitSync(mainRepo, ['worktree', 'add', '-b', 'feat/alpha', '--', wtAlpha, 'main']);
    gitSync(mainRepo, ['worktree', 'add', '-b', 'feat/beta', '--', wtBeta, 'main']); gitSync(mainRepo, ['worktree', 'add', '--detach', '--', wtDetached, 'HEAD']);
    fs.writeFileSync(join(wtAlpha, 'README.md'), '# Demo edited\n'); fs.writeFileSync(join(wtBeta, 'beta.txt'), 'beta\n'); gitSync(wtBeta, ['add', 'beta.txt']);
    gitSync(wtBeta, ['commit', '-m', 'beta ahead']); createNativeProjectFile(nativeProjectsDir, 'demo', mainRepo);
    const authDirs = getAuthorizedProjectDirs({ registryFile: regFile, nativeProjectsDir }); equal(authDirs.includes(mainRepo), true); ensureDir(convWtDir);
    const cid1 = 'conv-alpha-111111', cid2 = 'conv-alpha-222222', now = Date.now();
    for (const c of [cid1, cid2]) {
      writeJson(join(convWtDir, `${c}.json`), { schema: 1, cid: c, worktreePath: wtAlpha, branch: 'feat/alpha', repoRoot: mainRepo, source: 'hook',
        updatedAt: now });
    }
    const gatedList = await listRepoWorktreesAsync(mainRepo, { force: true, includeStats: false, activeWorktreePath: wtAlpha, convWtDir });
    equal(gatedList.ok, true); equal(gatedList.mainDirPath, mainRepo); equal(gatedList.worktrees.length, 4);
    const gatedAlpha = gatedList.worktrees.find((w) => w.realPath === wtAlpha);
    const gatedBeta = gatedList.worktrees.find((w) => w.realPath === wtBeta); ok(gatedAlpha.git && gatedAlpha.git.changedFiles >= 1); equal(gatedBeta.git, null);
    deepEqual(gatedAlpha.collisionCids.sort(), [cid1, cid2].sort());
    const fullList = await listRepoWorktreesAsync(mainRepo, { force: true, includeStats: true, convWtDir });
    const fullBeta = fullList.worktrees.find((w) => w.realPath === wtBeta); equal(fullBeta.ahead, 1);
    const hookRes = await resolveConversationWorktreeAsync(mainRepo, cid1, { convWtDir }); equal(hookRes.worktreePath, wtAlpha);
    expectFields(hookRes, { branch: 'feat/alpha', isWorktree: true, source: 'hook' }); equal(hookRes.collisionCids.includes(cid2), true);
    const pinRes = await setConversationWorktreeBindingAsync(mainRepo, cid1, wtBeta, { convWtDir });
    expectFields(pinRes, { ok: true, mode: 'manual', branch: 'feat/beta' });
    const pinnedResolve = await resolveConversationWorktreeAsync(mainRepo, cid1, { convWtDir }); equal(pinnedResolve.worktreePath, wtBeta);
    expectFields(pinnedResolve, { branch: 'feat/beta', source: 'manual' });
    const pinDetached = await setConversationWorktreeBindingAsync(mainRepo, cid1, wtDetached, { convWtDir }); equal(pinDetached.ok, true);
    const detachedResolve = await resolveConversationWorktreeAsync(mainRepo, cid1, { convWtDir });
    expectFields(detachedResolve, { branch: 'HEAD', isWorktree: true });
    const unpinRes = await setConversationWorktreeBindingAsync(mainRepo, cid1, '', { convWtDir }); expectFields(unpinRes, { ok: true, mode: 'auto' });
    const afterUnpin = await resolveConversationWorktreeAsync(mainRepo, cid1, { convWtDir }); equal(afterUnpin.worktreePath, wtAlpha);
    equal(afterUnpin.source, 'hook');
    writeJson(join(convWtDir, 'pins.json'), { schema: 1, pins: { [cid1]: { worktreePath: join(wtParent, 'deleted-wt'), branch: 'feat/gone', repoRoot: mainRepo,
      updatedAt: Date.now() } } });
    const stalePinFallback = await resolveConversationWorktreeAsync(mainRepo, cid1, { convWtDir }); equal(stalePinFallback.worktreePath, wtAlpha);
    equal(stalePinFallback.source, 'hook');
  } finally {
    fs.rmSync(wtParent, { recursive: true, force: true }); fs.rmSync(mainRepo, { recursive: true, force: true });
    fs.rmSync(stateTmp, { recursive: true, force: true });
  }
});

test('worktrees.mjs: security guards, symlinked -wt block, node_modules clean remove, overview-skills & revealFile', async (t) => {
  const { collectAuthorizedWorktreeRootsAsync, createRepoWorktreeAsync, isAuthorizedWorktreePathAsync,
    removeRepoWorktreeAsync } = await import('../../core/daemon/worktrees.mjs');
  const { collectOverviewSnapshotAsync, handleProjectRpcRequest, readProjectWorkspaceStatusAsync } = await import('../../core/daemon/overview-skills.mjs');
  const mainRepo = projectRepo(t, 'main'), wtParent = `${mainRepo}-wt`, fakeEnvRoot = fixtureDir('maga-wt-sec-');
  const convWtDir = join(fakeEnvRoot, 'conv-worktrees'), nativeProjectsDir = join(fakeEnvRoot, 'native-projects');
  const symlinkParentRepo = projectRepo(t, 'main'), outsideTarget = join(fakeEnvRoot, 'outside-dir');
  try {
    ensureDir(join(mainRepo, 'node_modules', 'dep')); fs.writeFileSync(join(mainRepo, 'node_modules', 'dep', 'index.js'), 'export {};\n');
    fs.writeFileSync(join(mainRepo, 'AGENTS.md'), '# Main Local Rules\n'); createNativeProjectFile(nativeProjectsDir, 'mainrepo', mainRepo);
    const unreg = await createRepoWorktreeAsync(mainRepo, { type: 'feat', slug: 'ok-slug', authorizedDirs: [], nativeProjectsDir: join(fakeEnvRoot,
      'empty-native'), convWtDir });
    expectFields(unreg, { ok: false, error: 'unregistered_project_dir' });
    for (const [badOpts, expectedErr] of [[{ type: 'bogus', slug: 'ok' }, 'invalid_worktree_type'], [{ type: 'feat', slug: '../escape' }, 'invalid_worktree_slug'],
      [{ type: 'feat', slug: 'bad.lock' }, 'invalid_worktree_slug'], [{ type: 'feat', slug: '.hidden' }, 'invalid_worktree_slug'], [{ branch: 'feat/x',
      slug: 'x' }, null], [{ branch: 'notslashed' }, 'invalid_branch_format'], [{ type: 'feat', slug: 'flagbase', baseBranch: '--upload-pack=evil' },
      'invalid_base_branch']]) {
      if (!expectedErr) continue;
      const res = await createRepoWorktreeAsync(mainRepo, { ...badOpts, allowUnregistered: true, convWtDir });
      equal(res.ok, false); equal(res.error, expectedErr);
    }
    ensureDir(outsideTarget); fs.symlinkSync(outsideTarget, `${symlinkParentRepo}-wt`, process.platform === 'win32' ? 'junction' : 'dir');
    const symlinkRes = await createRepoWorktreeAsync(symlinkParentRepo, { type: 'feat', slug: 'sym-test', allowUnregistered: true, convWtDir });
    expectFields(symlinkRes, { ok: false, error: 'unsafe_worktree_parent' });
    const cid = 'cid-sec-test-123456';
    const created = await createRepoWorktreeAsync(mainRepo, { type: 'feat', slug: 'clean-wt', cid, nativeProjectsDir, convWtDir });
    expectFields(created, { ok: true, branch: 'feat/clean-wt' }); equal(fs.lstatSync(join(created.worktreePath, 'node_modules')).isSymbolicLink(), true);
    ensureDir(join(created.worktreePath, 'user')); fs.writeFileSync(join(created.worktreePath, 'user', 'custom.js'), '// built\n');
    fs.writeFileSync(join(created.worktreePath, 'README.md'), '# Edited inside WT\n');
    const geminiDir = join(fakeEnvRoot, '.gemini'); ensureDir(geminiDir);
    const snap = await collectOverviewSnapshotAsync({ dirPath: mainRepo, cid, force: true }, { convWtDir, homeDir: fakeEnvRoot, geminiDir, configDir: join(
      geminiDir, 'config'), skillsDir: join(geminiDir, 'skills'), agentsDir: join(geminiDir, 'agents'), builtinSkillsDir: join(geminiDir, 'builtin') });
    equal(snap.ok, true); equal(snap.workspace.dirPath, created.worktreePath); equal(snap.workspace.mainDirPath, mainRepo); equal(snap.workspace.isWorktree, true);
    expectFields(snap.workspace.git, { branch: 'feat/clean-wt', changedFiles: 1 });
    ok(snap.rules.some((r) => r.scope === 'project' && r.path === join(mainRepo, 'AGENTS.md')));
    const wsStatus = await readProjectWorkspaceStatusAsync(mainRepo, { force: true, worktreePath: created.worktreePath, convWtDir });
    equal(wsStatus.ok, true); equal(wsStatus.git.branch, 'feat/clean-wt'); equal(wsStatus.activeWorktreePath, created.worktreePath);
    equal(wsStatus.dirtyFiles.length, 1);
    const wtRoots = await collectAuthorizedWorktreeRootsAsync('', { authorizedDirs: [], nativeProjectsDir, convWtDir });
    equal(wtRoots.includes(created.worktreePath), true);
    equal(await isAuthorizedWorktreePathAsync(created.worktreePath, { authorizedDirs: [], nativeProjectsDir, convWtDir }), true);
    equal(await isAuthorizedWorktreePathAsync('/etc', { authorizedDirs: [], nativeProjectsDir, convWtDir }), false);
    const revealDenied = JSON.parse(JSON.stringify(await handleProjectRpcRequest(JSON.stringify({ reqId: 'r1', action: 'host.file.reveal', payload: {
      targetPath: '/etc/hosts' } }))));
    expectFields(revealDenied.result, { ok: false, error: 'path_outside_project' });
    const rmMain = await removeRepoWorktreeAsync(mainRepo, { worktreePath: mainRepo, nativeProjectsDir, convWtDir });
    expectFields(rmMain, { ok: false, error: 'cannot_remove_main_worktree' });
    const rmActive = await removeRepoWorktreeAsync(mainRepo, { worktreePath: created.worktreePath, nativeProjectsDir, convWtDir });
    expectFields(rmActive, { ok: false, error: 'worktree_active_in_conversation' });
    const rmDirty = await removeRepoWorktreeAsync(mainRepo, { worktreePath: created.worktreePath, forceActive: true, nativeProjectsDir, convWtDir });
    expectFields(rmDirty, { ok: false, error: 'git_worktree_remove_failed' }); gitSync(created.worktreePath, ['restore', '--', 'README.md']);
    const rmClean = await removeRepoWorktreeAsync(mainRepo, { worktreePath: created.worktreePath, deleteBranch: true, forceActive: true, nativeProjectsDir,
      convWtDir });
    equal(rmClean.ok, true, rmClean.detail || rmClean.error); equal(rmClean.branchDeleted, true); equal(fs.existsSync(created.worktreePath), false);
    const pinsJson = JSON.parse(fs.readFileSync(join(convWtDir, 'pins.json'), 'utf8')); equal(pinsJson.pins[cid], undefined);
  } finally {
    fs.rmSync(wtParent, { recursive: true, force: true }); fs.rmSync(`${symlinkParentRepo}-wt`, { recursive: true, force: true });
    fs.rmSync(mainRepo, { recursive: true, force: true }); fs.rmSync(symlinkParentRepo, { recursive: true, force: true });
    fs.rmSync(fakeEnvRoot, { recursive: true, force: true });
  }
});

test('deploy-meta provenance, single-desktop deploy guard & standalone studio/wt-cli.mjs lifecycle work end-to-end', async (t) => {
  const { evaluateDeployGuard, readDeployMeta, writeDeployMeta } = await import('../../studio/deploy-meta.mjs');
  const mainRepo = projectRepo(t, 'main'), wtParent = `${mainRepo}-wt`, tmpState = fixtureDir('maga-deploy-meta-');
  const metaPath = join(tmpState, 'deploy-meta.json'), wtCliPath = join(REPO, 'studio', 'wt-cli.mjs');
  try {
    const guardMain = evaluateDeployGuard(mainRepo, { metaPath }); expectFields(guardMain, { allowed: true, preview: false, warnings: [] });
    const mainMeta = writeDeployMeta(mainRepo, metaPath); expectFields(mainMeta, { branch: 'main', isLinkedWorktree: false, dirty: false });
    const readMain = readDeployMeta(metaPath); expectFields(readMain, { present: true, nonMainWarning: null });
    const createdOut = execFileSync(process.execPath, [wtCliPath, 'new', 'fix/cli-smoke', '--repo', mainRepo], { encoding: 'utf8' });
    const createdJson = JSON.parse(createdOut); expectFields(createdJson, { ok: true, branch: 'fix/cli-smoke' });
    const blockedWtGuard = evaluateDeployGuard(createdJson.worktreePath, { metaPath }); equal(blockedWtGuard.allowed, false);
    match(blockedWtGuard.reason || '', /LaunchAgent daemon|split-brain/i); match(blockedWtGuard.reason || '', /Currently live bundle was deployed from 'main'/);
    match(blockedWtGuard.reason || '', /--preview/);
    const blockedWtInstallGuard = evaluateDeployGuard(createdJson.worktreePath, { mode: 'install', metaPath }); equal(blockedWtInstallGuard.allowed, false);
    match(blockedWtInstallGuard.reason || '', /--preview/);
    const allowedWtInstallPreview = evaluateDeployGuard(createdJson.worktreePath, { mode: 'install', allowNonMain: true, metaPath });
    equal(allowedWtInstallPreview.allowed, true);
    const previewGuard = evaluateDeployGuard(createdJson.worktreePath, { allowNonMain: true, metaPath });
    expectFields(previewGuard, { allowed: true, preview: true }); equal(previewGuard.warnings.length, 2);
    const wtMeta = writeDeployMeta(createdJson.worktreePath, metaPath, { preview: true });
    expectFields(wtMeta, { branch: 'fix/cli-smoke', isLinkedWorktree: true, preview: true });
    const readWt = readDeployMeta(metaPath); equal(readWt.present, true); match(readWt.nonMainWarning || '', /fix\/cli-smoke/);
    gitSync(mainRepo, ['checkout', '-b', 'feat/drifted']);
    const driftedGuard = evaluateDeployGuard(mainRepo, { metaPath }); equal(driftedGuard.allowed, false); match(driftedGuard.reason || '', /feat\/drifted/);
    const installNonMainGuard = evaluateDeployGuard(mainRepo, { mode: 'install', metaPath }); expectFields(installNonMainGuard, { allowed: true, preview: false });
    gitSync(mainRepo, ['checkout', 'main']); fs.writeFileSync(join(mainRepo, 'README.md'), '# Dirty main\n');
    const docsDirtyMainGuard = evaluateDeployGuard(mainRepo, { metaPath });
    expectFields(docsDirtyMainGuard, { allowed: true, preview: false });
    ok(docsDirtyMainGuard.warnings.some((w) => /docs-only/i.test(w)));
    const installDirtyGuard = evaluateDeployGuard(mainRepo, { mode: 'install', metaPath }); expectFields(installDirtyGuard, { allowed: true, preview: false });
    ok(installDirtyGuard.warnings.some((w) => /uncommitted changes/i.test(w)));
    const dirtyMainPreview = evaluateDeployGuard(mainRepo, { allowNonMain: true, metaPath }); expectFields(dirtyMainPreview, { allowed: true, preview: true });
    ok(dirtyMainPreview.warnings.length >= 1); gitSync(mainRepo, ['restore', '--', 'README.md']);
    fs.writeFileSync(join(mainRepo, 'runtime.mjs'), 'export const x = 1;\n');
    const dirtyMainGuard = evaluateDeployGuard(mainRepo, { metaPath }); equal(dirtyMainGuard.allowed, false); match(dirtyMainGuard.reason || '', /dirty primary/);
    const dirtyMainForced = evaluateDeployGuard(mainRepo, { force: true, metaPath }); expectFields(dirtyMainForced, { allowed: true, preview: false });
    ok(dirtyMainForced.warnings.some((w) => /dirty working tree/i.test(w)));
    fs.rmSync(join(mainRepo, 'runtime.mjs'), { force: true });
    gitSync(mainRepo, ['checkout', '-b', 'dev']);
    const guardDev = evaluateDeployGuard(mainRepo, { metaPath }); expectFields(guardDev, { allowed: true, preview: false, warnings: [] });
    const devMeta = writeDeployMeta(mainRepo, metaPath); expectFields(devMeta, { branch: 'dev', isLinkedWorktree: false, dirty: false });
    const readDev = readDeployMeta(metaPath); expectFields(readDev, { present: true, nonMainWarning: null });
    fs.writeFileSync(join(mainRepo, 'runtime-dev.mjs'), 'export const y = 2;\n');
    const dirtyDevGuard = evaluateDeployGuard(mainRepo, { metaPath }); equal(dirtyDevGuard.allowed, false); match(dirtyDevGuard.reason || '', /dirty primary/);
    fs.rmSync(join(mainRepo, 'runtime-dev.mjs'), { force: true }); gitSync(mainRepo, ['checkout', 'main']);
    gitSync(mainRepo, ['tag', 'v1.5.1']);
    gitSync(mainRepo, ['checkout', '--detach', 'v1.5.1']);
    const tagInstallGuard = evaluateDeployGuard(mainRepo, { mode: 'install', metaPath }); equal(tagInstallGuard.allowed, true);
    expectFields(tagInstallGuard.provenance, { releaseTag: 'v1.5.1', branch: 'v1.5.1' });
    equal(tagInstallGuard.warnings.some((w) => /^Installing from /.test(w)), false);
    const tagDeployGuard = evaluateDeployGuard(mainRepo, { metaPath }); expectFields(tagDeployGuard, { allowed: true, preview: false });
    writeDeployMeta(mainRepo, metaPath); equal(readDeployMeta(metaPath).nonMainWarning, null);
    gitSync(mainRepo, ['commit', '--allow-empty', '-m', 'untagged detached']);
    const untaggedGuard = evaluateDeployGuard(mainRepo, { metaPath }); expectFields(untaggedGuard.provenance, { releaseTag: '', branch: 'HEAD' });
    equal(untaggedGuard.allowed, false); gitSync(mainRepo, ['checkout', 'main']);
    const listOut = execFileSync(process.execPath, [wtCliPath, 'list', '--repo', mainRepo], { encoding: 'utf8' });
    const listJson = JSON.parse(listOut); equal(listJson.ok, true); equal(listJson.worktrees.length, 2);
    const cleanOut = execFileSync(process.execPath, [wtCliPath, 'clean', 'fix/cli-smoke', '--repo', mainRepo, '--delete-branch'], { encoding: 'utf8' });
    const cleanJson = JSON.parse(cleanOut); expectFields(cleanJson, { ok: true, branchDeleted: true }); equal(fs.existsSync(createdJson.worktreePath), false);
  } finally {
    fs.rmSync(wtParent, { recursive: true, force: true }); fs.rmSync(mainRepo, { recursive: true, force: true });
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('worktree UI (Topbar, #agy-wt-menu, chat badges) & compiled Overview + Sidebar Recents', async () => {
  const { buildUserCustomJs } = await import('../../studio/build.mjs');
  const { createProjectsModule } = await import('../../desktop/modules/projects/index.mjs');
  const built = await buildUserCustomJs({ writeToRepo: false }); ok(built && built.bytes > 0);
  const customCss = readDesktopCssSources();
  const recentBranchCssMatch = customCss.match(/#ag-claude-recent-section\s+\.ag-recent-branch\s*\{[^}]*\}/s);
  ok(recentBranchCssMatch && /flex-shrink:\s*0/.test(recentBranchCssMatch[0]));
  match(customCss, /:is\(#ag-claude-project-modal,\s*#ag-claude-projects-view\)\s+\.ag-pm-tag/);
  const cid = 'conv-ui-11112222', mainPath = '/tmp/maga-ui-repo', wt1Path = '/tmp/maga-ui-repo-wt/wt-1';
  const wt2Path = '/tmp/maga-ui-repo-wt/wt-2', wt3Path = '/tmp/maga-ui-repo-wt/race';
  const domA = new JSDOM(`<!doctype html><html><body>
      <div class="bg-sidebar">
        <div class="sb-grand"><div class="sb-parent">
          <div data-testid="conversation-list-sidebar"><div></div></div>
        </div></div>
        <button data-testid="automations-button">Automations</button>
        <a href="/customizations">Skills</a>
      </div>
      <div class="main-pane">
        <div class="flex w-full min-w-0 items-center justify-between overflow-hidden @container/titlebar">
          <div id="native-tb-left">
            <nav aria-label="Breadcrumb"><ol>
              <li><a href="/?project=proj-maga">MAGA</a></li>
              <li><span>Worktree Task</span></li>
            </ol></nav>
          </div>
        </div>
        <div id="antigravity.agentSidePanelInputBox"><textarea></textarea></div>
      </div>
    </body></html>`, {
    url: `http://127.0.0.1/c/${cid}`, pretendToBeVisual: true });
  const w = domA.window, d = w.document;
  const keys = ['window', 'document', 'location', 'requestAnimationFrame', 'cancelAnimationFrame', 'Node', 'HTMLElement'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = w; globalThis.document = d;
  globalThis.location = w.location; globalThis.requestAnimationFrame = w.requestAnimationFrame.bind(w);
  globalThis.cancelAnimationFrame = w.cancelAnimationFrame.bind(w); globalThis.Node = w.Node; globalThis.HTMLElement = w.HTMLElement;
  try {
    const rpcCalls = [], nowSec = Math.floor(Date.now() / 1000);
    const mockState = { sidebarProjects: { projects: [{ id: 'proj-maga', name: 'MAGA', folderUris: [`file://${mainPath}`] }] }, trajectorySummaries: { summaries: {
      [cid]: { annotations: { title: 'Worktree Task' }, lastModifiedTime: { seconds: nowSec - 10 }, trajectoryMetadata: { projectId: 'proj-maga' }, status: 1 } },
      indexes: { byProject: { 'proj-maga': [cid] } } } };
    const routerLoc = { pathname: `/c/${cid}`, search: {} }, sb = d.querySelector('[data-testid="conversation-list-sidebar"]');
    sb.firstElementChild.__reactFiber$sb = { memoizedProps: { sidebarStore: { getState: () => mockState, dispatch: () => {}, subscribe: () => () => {} },
      sidebarRouter: { state: { location: routerLoc }, navigate: () => {} } } };
    let worktreeList = [{ path: mainPath, realPath: mainPath, branch: 'main', isMain: true, isProtected: true, boundCids: [], collisionCids: [], git: {
      branch: 'main', changedFiles: 0, added: 0, deleted: 0 }, ahead: 0 }, { path: wt1Path, realPath: wt1Path, branch: 'feat/wt-1', isMain: false,
      isProtected: false, boundCids: [{ cid, updatedAt: Date.now() }, { cid: 'peer-cid', updatedAt: Date.now() }], collisionCids: [cid, 'peer-cid'], git: {
      branch: 'feat/wt-1', changedFiles: 2, added: 5, deleted: 1 }, ahead: 1 }, { path: wt2Path, realPath: wt2Path, branch: 'feat/wt-2', isMain: false,
      isProtected: false, boundCids: [], collisionCids: [], git: { branch: 'feat/wt-2', changedFiles: 0, added: 0, deleted: 0 }, ahead: 0 }];
    let convMap = { [cid]: { cid, worktreePath: wt1Path, branch: 'feat/wt-1', repoRoot: mainPath, source: 'hook', updatedAt: Date.now() } };
    let simulateScanFailed = false;
    w.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'git.worktreeBindings.get') return { ok: true, entries: convMap };
      if (action === 'git.worktree.list') return { ok: true, mainDirPath: mainPath, baseBranch: 'main', worktrees: worktreeList };
      if (action === 'git.worktreeBinding.set') {
        if (!payload.worktreePath) {
          delete convMap[payload.cid];
          return { ok: true, cid: payload.cid, mode: 'auto', worktreePath: '' };
        }
        const matched = worktreeList.find((x) => x.realPath === payload.worktreePath);
        convMap[payload.cid] = { cid: payload.cid, worktreePath: matched.realPath, branch: matched.branch, repoRoot: mainPath, source: 'manual',
          updatedAt: Date.now() };
        return { ok: true, cid: payload.cid, mode: 'manual', worktreePath: matched.realPath, branch: matched.branch };
      }
      if (action === 'git.worktree.create') {
        const branch = `${payload.type}/${payload.slug}`;
        const nw = { path: wt3Path, realPath: wt3Path, branch, isMain: false, isProtected: false, boundCids: [], collisionCids: [], git: { branch, changedFiles: 0,
          added: 0, deleted: 0 }, ahead: 0 };
        worktreeList = [...worktreeList, nw];
        return { ok: true, worktreePath: wt3Path, branch, baseBranch: 'main', mainDirPath: mainPath };
      }
      if (action === 'git.worktree.remove') {
        worktreeList = worktreeList.filter((x) => x.realPath !== payload.worktreePath);
        return { ok: true, removedPath: payload.worktreePath, branch: 'feat/wt-2', branchDeleted: false };
      }
      if (action === 'git.landingStatus.get') {
        const isWt1 = payload.worktreePath === wt1Path;
        if (!isWt1 && simulateScanFailed) {
          return { ok: true, cid: payload.cid || '', isLinkedWorktree: true, repoRoot: mainPath, worktreePath: payload.worktreePath || wt2Path,
            branch: 'feat/wt-2', baseBranch: 'main', headSha: 'deadbeef123456', headShortSha: 'deadbee', dirtyCount: 0, ahead: 2, behind: 0, filesChanged: 1,
            added: 10, deleted: 2, verificationState: 'passed', editedAfterLastTest: false, antiCheatAvailable: true, antiCheatPassed: true,
            antiCheatViolations: [], canLand: true, recommendedMode: 'merge', blockReasons: [], collisions: [], collisionScanStatus: 'failed',
            collisionScanFailed: true, collisionScanError: 'git_status_failed' };
        }
        return { ok: true, cid: payload.cid || '', isLinkedWorktree: true, repoRoot: mainPath, worktreePath: payload.worktreePath || wt2Path,
          branch: isWt1 ? 'feat/wt-1' : 'feat/wt-2', baseBranch: 'main', headSha: 'deadbeef123456', headShortSha: 'deadbee', dirtyCount: 0, ahead: isWt1 ? 0 : 2,
          behind: 0, filesChanged: isWt1 ? 0 : 1, added: isWt1 ? 0 : 10, deleted: isWt1 ? 0 : 2, verificationState: isWt1 ? 'unverified_after_edit' : 'passed',
          editedAfterLastTest: isWt1, antiCheatAvailable: true, antiCheatPassed: true, antiCheatViolations: [], canLand: !isWt1, recommendedMode: 'merge',
          blockReasons: isWt1 ? ['nothing_to_land'] : [], collisions: isWt1 ? [] : [{ otherBranch: 'feat/wt-1', worktreePath: wt1Path, files: ['app.mjs'],
          hasMergeConflict: false }] };
      }
      if (action === 'git.receipt.export') { return { ok: true, markdown: '# PR Summary\n- branch: feat/wt-2' }; }
      if (action === 'git.receipt.land') {
        worktreeList = worktreeList.filter((x) => x.realPath !== payload.worktreePath); delete convMap[payload.cid];
        return { ok: true, landedSha: 'cafebabe123', landedShortSha: 'cafebab', baseBranch: 'main', pushed: Boolean(payload.pushOrigin) };
      }
      if (action === 'project.context.read') {
        return { ok: true, dirPath: payload.dirPath, gitBranch: 'main', instructions: '# Rules', files: [], extraFolders: [], scheduledTasks: [] };
      }
      if (action === 'project.context.list') {
        return { ok: true, contexts: { [mainPath]: { ok: true, dirPath: mainPath, gitBranch: 'main', instructions: '# Rules', files: [], extraFolders: [],
          scheduledTasks: [] } }, projectMtimes: {} };
      }
      if (action === 'project.workspace.read') {
        const target = payload.worktreePath || payload.dirPath, wt = worktreeList.find((x) => x.realPath === target) || worktreeList[0];
        return { ok: true, dirPath: payload.dirPath, activeWorktreePath: target, git: wt.git, worktrees: worktreeList, dirtyFiles: [], recentCommits: [{
          hash: '1234abc', fullHash: '1234abc', subject: 'wt commit', relTime: '1m ago' }], scripts: ['test'], fetchedAt: Date.now() };
      }
      return { ok: true };
    };
    const escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    let scheduledSidebars = 0;
    const rt = { FEAT: { projects: true, i18n: false }, L: (_zh, en) => en, state: { disposed: false, projectsViewOpen: false }, frame: (cb) => setTimeout(cb, 0),
      later: (cb, ms) => setTimeout(cb, ms), escapeHtml, setLeafText: (el, txt) => { if (el) el.textContent = txt; }, syncAttrTargetSet: () => {}, inlineUndo: {
      activeReactFiber: () => null }, sidebarRecents: { findSidebarBindings: () => ({ store: { getState: () => mockState, dispatch: () => {},
      subscribe: () => () => {} }, router: { state: { location: routerLoc }, navigate: () => {} } }), isSidebarVisibleSummary: () => true,
      isSummaryPinned: () => false, protoSeconds: (v) => Number(v?.seconds || 0), scheduleSidebarSync: () => { scheduledSidebars += 1; } } };
    const projMod = createProjectsModule(rt, {}); projMod.syncConvProjectTopbar(); await settle(40); projMod.syncConvProjectTopbar(); await settle(20);
    const gitBtn = d.querySelector('#agy-conv-project-bar .ag-cpb-git'); ok(gitBtn); equal(gitBtn.textContent.trim(), 'feat/wt-1');
    equal(gitBtn.getAttribute('data-worktree'), 'true'); equal(gitBtn.getAttribute('data-collision'), 'true');
    equal(projMod.getConversationBranchBadge(cid), 'feat/wt-1');
    gitBtn.getBoundingClientRect = () => ({ left: 520, top: 8, right: 640, bottom: 34, width: 120, height: 26 }); gitBtn.click(); await settle(30);
    const wtMenu = d.getElementById('agy-wt-menu'); ok(wtMenu && wtMenu.parentElement === d.body); equal(wtMenu.getAttribute('data-maga-own'), '1');
    equal(wtMenu.style.left, '520px'); ok(wtMenu.querySelector('.ag-wt-warn')); doesNotMatch(wtMenu.textContent || '', /nothing_to_land|unverified_after_edit/);
    match(wtMenu.querySelector('.ag-wt-v-reasons')?.textContent || '', /No commits ahead to land/); wtMenu.querySelector(`[data-ag-wt-bind="${wt2Path}"]`).click();
    await settle(40);
    const gitBtnAfterBind = d.querySelector('#agy-conv-project-bar .ag-cpb-git'); equal(gitBtnAfterBind.textContent.trim(), 'feat/wt-2');
    equal(gitBtnAfterBind.getAttribute('data-collision'), 'true'); equal(projMod.getConversationBranchBadge(cid), 'feat/wt-2');
    const wtMenu2 = d.getElementById('agy-wt-menu'); ok(wtMenu2); equal(wtMenu2.querySelector('.ag-wt-warn'), null); notEqual(wtMenu2.style.left, '8px');
    equal(wtMenu2.style.left, '520px'); ok(wtMenu2.querySelector('[data-ag-wt-auto]')); ok(wtMenu2.querySelector('.ag-wt-verify[data-state="collision"]'));
    match(wtMenu2.querySelector('.ag-wt-radar')?.textContent || '', /feat\/wt-1.*app\.mjs/);
    equal(wtMenu2.querySelector('[data-ag-wt-land]')?.textContent?.trim(), 'Land → main');
    gitBtnAfterBind.getBoundingClientRect = () => ({ left: 530, top: 8, right: 650, bottom: 34, width: 120, height: 26 });
    gitBtnAfterBind.click(); equal(d.getElementById('agy-wt-menu'), null); simulateScanFailed = true; gitBtnAfterBind.click(); await settle(30);
    const wtMenuFail = d.getElementById('agy-wt-menu'); ok(wtMenuFail?.querySelector('.ag-wt-verify[data-state="blocked"]'));
    match(wtMenuFail.querySelector('.ag-wt-verify')?.textContent || '', /Scan failed/);
    doesNotMatch(wtMenuFail.querySelector('.ag-wt-verify')?.textContent || '', /\bReady\b|Collision Radar: clear/);
    ok(wtMenuFail.querySelector('.ag-wt-radar[data-scan-failed="true"]')); equal(wtMenuFail.querySelector('.ag-wt-radar-clear'), null);
    notEqual(d.querySelector('#agy-conv-project-bar .ag-cpb-git')?.getAttribute('data-ready'), 'true'); simulateScanFailed = false;
    d.querySelector('#agy-conv-project-bar .ag-cpb-git').click(); equal(d.getElementById('agy-wt-menu'), null);
    d.querySelector('#agy-conv-project-bar .ag-cpb-git').getBoundingClientRect = () => ({ left: 530, top: 8, right: 650, bottom: 34, width: 120, height: 26 });
    d.querySelector('#agy-conv-project-bar .ag-cpb-git').click(); await settle(30);
    const wtMenu3 = d.getElementById('agy-wt-menu'); ok(wtMenu3); equal(wtMenu3.style.left, '530px');
    const pushToggle = wtMenu3.querySelector('[data-ag-wt-push-toggle]'); ok(pushToggle); pushToggle.checked = true;
    pushToggle.dispatchEvent(new w.Event('change', { bubbles: true }));
    equal(wtMenu3.querySelector('[data-ag-wt-land]')?.textContent?.trim(), 'Land → main + Push'); wtMenu3.querySelector('[data-ag-wt-pr-summary]')?.click();
    await settle(15); ok(rpcCalls.some((c) => c.action === 'git.receipt.export')); wtMenu3.querySelector('[data-ag-wt-land]')?.click(); await settle(30);
    const landCall = rpcCalls.find((c) => c.action === 'git.receipt.land'); ok(landCall && landCall.payload?.pushOrigin === true);
    equal(d.getElementById('agy-wt-menu'), null);
    convMap[cid] = { cid, worktreePath: wt2Path, branch: 'feat/wt-2', repoRoot: mainPath, source: 'manual', updatedAt: Date.now() };
    worktreeList = [worktreeList[0], worktreeList[1], { path: wt2Path, realPath: wt2Path, branch: 'feat/wt-2', isMain: false, isProtected: false, boundCids: [],
      collisionCids: [], git: { branch: 'feat/wt-2', changedFiles: 0, added: 0, deleted: 0 }, ahead: 0 }];
    projMod.syncConvProjectTopbar(); await settle(25);
    const topGitBtn = d.querySelector('#agy-conv-project-bar .ag-cpb-git');
    topGitBtn.getBoundingClientRect = () => ({ left: 530, top: 8, right: 650, bottom: 34, width: 120, height: 26 });
    topGitBtn.click(); await settle(30);
    const wtMenu4 = d.getElementById('agy-wt-menu'); ok(wtMenu4); wtMenu4.querySelector('[data-ag-wt-create-toggle]').click();
    const createForm = wtMenu4.querySelector('[data-ag-wt-create-form]'); ok(createForm); createForm.querySelector('[data-ag-wt-create-type]').value = 'fix';
    createForm.querySelector('[data-ag-wt-create-slug]').value = 'race'; createForm.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await settle(40);
    ok(rpcCalls.some((c) => c.action === 'git.worktree.create' && c.payload?.type === 'fix' && c.payload?.slug === 'race'));
    convMap[cid] = { cid, worktreePath: wt1Path, branch: 'feat/wt-1', source: 'hook', updatedAt: Date.now() };
    worktreeList = worktreeList.map((x) => (x.realPath === wt2Path ? { ...x, boundCids: [] } : x));
    const menuForDel = d.getElementById('agy-wt-menu'); menuForDel.querySelector(`[data-ag-wt-remove="${wt2Path}"]`).click();
    const confirmDel = menuForDel.querySelector(`[data-ag-wt-remove-confirm="${wt2Path}"]`); ok(confirmDel); confirmDel.click(); await settle(40);
    ok(rpcCalls.some((c) => c.action === 'git.worktree.remove' && c.payload?.worktreePath === wt2Path)); projMod.openProjectsView('proj-maga'); await settle(40);
    const view = d.getElementById('ag-claude-projects-view');
    equal(view.dataset.agProjView, 'hub');
    const room = view.querySelector('.ag-hub-room'); ok(room);
    equal(room.querySelector('.ag-pd-switcher')?.selectedOptions?.[0]?.textContent?.trim(), 'MAGA');
    equal(room.querySelector('.ag-pd-chat-row')?.dataset.cid, cid);
    equal(d.getElementById('agy-wt-menu'), null);
    equal(projMod.getConversationBranchBadge(cid), 'feat/wt-1');
    ok(scheduledSidebars >= 1);
    projMod.dispose();
  } finally {
    domA.window.close();
    for (const [k, desc] of prev) { if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k]; }
  }
  const cidOvA = 'aaaaaaaa-1111-4222-8333-444444444441', cidOvB = 'bbbbbbbb-1111-4222-8333-444444444442';
  const projDir = '/tmp/ov-wt-main', wtDir = '/tmp/ov-wt-main-wt/ov-wt';
  const domB = new JSDOM(`<!doctype html><html><body><div id="root">
      <div class="bg-sidebar">
        <div class="sb-grand flex-1"><div class="sb-parent">
          <div data-testid="conversation-list-sidebar"><div></div></div>
        </div></div>
      </div>
      <div id="antigravity.agentSidePanelInputBox">
        <button type="button" data-testid="model-selector-trigger">Gemini 4 Neon</button>
      </div>
      <div data-testid="overview-panel" class="flex flex-auto w-full min-h-0 flex-col">
        <div class="flex shrink-0 flex-col px-1 pt-1 pb-px"><span>Overview</span></div>
        <div class="flex flex-col overflow-y-auto w-full flex-grow min-h-0">
          <div class="flex flex-col gap-px px-1 pb-1">
            <button type="button" data-testid="overview-panel-row-review"><span>Review</span><span data-testid="overview-panel-row-review-detail"></span></button>
            <button type="button" data-testid="overview-panel-row-files"><span>Files</span></button>
            <button type="button" data-testid="overview-panel-row-terminal"><span>Terminal</span></button>
            <button type="button" data-testid="overview-panel-row-plugins"><span>Plugins</span></button>
          </div>
          <div class="p-1"><span class="agy-hover-label">Artifact</span></div>
        </div>
      </div>
    </div></body></html>`, {
    url: `https://127.0.0.1:62683/c/${cidOvA}`, pretendToBeVisual: true, runScripts: 'outside-only' });
  try {
    const bw = domB.window, bd = bw.document;
    bw.ctx = { modules: { claudeUxHideSidebarProjects: true, claudeUxRecentSection: true, claudeUxOverviewPanel: true } };
    const nowSec = Math.floor(Date.now() / 1000);
    const sbStore = { getState: () => ({ sidebarProjects: { projects: [{ id: 'proj-ov', name: 'DemoProj', folderUris: [`file://${projDir}`], archived: false }] },
      trajectorySummaries: { summaries: { [cidOvA]: { annotations: { title: 'WT Chat A' }, lastModifiedTime: { seconds: nowSec - 10 }, trajectoryMetadata: {
      projectId: 'proj-ov' }, status: 1 }, [cidOvB]: { annotations: { title: 'Main Chat B' }, lastModifiedTime: { seconds: nowSec - 50 }, trajectoryMetadata: {
      projectId: 'proj-ov' }, status: 1 } } } }), subscribe: () => () => {}, dispatch: () => {} };
    bd.querySelector('.bg-sidebar').__reactFiber$s = { memoizedProps: { sidebarStore: sbStore }, return: null };
    bd.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$list = { memoizedProps: { sidebarStore: sbStore, sidebarRouter: {
      state: { location: { pathname: `/c/${cidOvA}` } }, navigate: () => {} } }, return: null };
    const ovCalls = [];
    bw.__agProjectCall = async (action, payload) => {
      ovCalls.push({ action, payload });
      if (action === 'git.worktreeBindings.get') {
        return { ok: true, entries: { [cidOvA]: { cid: cidOvA, worktreePath: wtDir, branch: 'feat/ov-wt', repoRoot: projDir, source: 'hook',
          updatedAt: Date.now() } } };
      }
      if (action === 'studio.overview.get') {
        return { ok: true, workspace: { dirPath: payload.cid === cidOvA ? wtDir : projDir, mainDirPath: projDir,
          worktreePath: payload.cid === cidOvA ? wtDir : projDir, isWorktree: payload.cid === cidOvA, worktreeSource: payload.cid === cidOvA ? 'hook' : 'default',
          worktreeCount: 2, collisionCids: [], name: 'DemoProj', git: { branch: payload.cid === cidOvA ? 'feat/ov-wt' : 'main',
          added: payload.cid === cidOvA ? 7 : 0, deleted: payload.cid === cidOvA ? 2 : 0, changedFiles: payload.cid === cidOvA ? 1 : 0 } }, rules: [{
          label: 'AGENTS.md', path: `${projDir}/AGENTS.md`, scope: 'project', bytes: 64 }], skills: { total: 0, userCount: 0, items: [] }, agents: { total: 0,
          items: [] }, connectors: [] };
      }
      return { ok: true };
    };
    bw.eval(built.code); bw.__agyStudio.renderMetrics({ cascadeId: cidOvA, hasData: false, inlineHtml: '', tooltipHtml: '' }); await settle(60);
    const ovSec = bd.getElementById('ag-claude-ov-sections'); ok(ovSec); equal(ovSec.querySelector('.ag-ov-wt-tag')?.textContent.trim(), 'wt');
    match(ovSec.querySelector('.ag-ov-git-pill')?.textContent || '', /feat\/ov-wt/);
    equal(ovSec.querySelector('[data-ag-ov-action="copy-path"]')?.getAttribute('title'), wtDir);
    equal(ovSec.querySelector('[data-ag-ov-action="edit-rules"]'), null);
    ok(bd.getElementById('ag-ov-quick-bar'));
    bw.history.pushState(null, '', `/c/${cidOvB}`); bw.__agyStudio.renderMetrics({ cascadeId: cidOvB, hasData: false, inlineHtml: '', tooltipHtml: '' });
    await settle(60); ok(ovCalls.some((c) => c.action === 'studio.overview.get' && c.payload?.cid === cidOvA));
    ok(ovCalls.some((c) => c.action === 'studio.overview.get' && c.payload?.cid === cidOvB)); equal(ovSec.querySelector('.ag-ov-wt-tag'), null);
    match(ovSec.querySelector('.ag-ov-git-pill')?.textContent || '', /main/);
    const rowA = bd.querySelector(`#ag-claude-recent-section [data-ag-recent-id="${cidOvA}"]`);
    const rowB = bd.querySelector(`#ag-claude-recent-section [data-ag-recent-id="${cidOvB}"]`); ok(rowA && rowB);
    equal(rowA.querySelector('.ag-recent-branch'), null); equal(rowB.querySelector('.ag-recent-branch'), null);
    match(rowA.getAttribute('title') || '', /Worktree:\s*feat\/ov-wt/); doesNotMatch(rowB.getAttribute('title') || '', /Worktree:/);
    equal(ovCalls.filter((c) => c.action === 'git.worktreeBindings.get').length <= 1, true); bw.__agyStudio?.dispose();
  } finally { domB.window.close(); }
});

test('wt:clean self-bound merged clean-worktree exemption enforces strict safety invariants', async (t) => {
  const { createRepoWorktreeAsync, removeRepoWorktreeAsync } = await import('../../core/daemon/worktrees.mjs');
  const mainRepo = projectRepo(t, 'main'), nmDir = join(mainRepo, 'node_modules', 'demo-pkg'); ensureDir(nmDir);
  fs.writeFileSync(join(nmDir, 'index.js'), 'module.exports = 1;\n');
  const wtParent = `${mainRepo}-wt`, tmpState = fixtureDir('maga-wt-self-bypass-');
  const convWtDir = join(tmpState, 'conv-worktrees'), nativeProjectsDir = join(tmpState, 'native-projects'); ensureDir(convWtDir);
  createNativeProjectFile(nativeProjectsDir, 'self-bypass', mainRepo);
  const writeHookBinding = (cid, wtPath, branch) => {
    writeJson(join(convWtDir, `${cid}.json`), { schema: 1, cid, worktreePath: wtPath, branch, repoRoot: mainRepo, source: 'hook', updatedAt: Date.now() });
  };
  const clearHookBindings = () => {
    for (const name of fs.readdirSync(convWtDir)) {
      if (name.endsWith('.json') && name !== 'pins.json') { fs.rmSync(join(convWtDir, name), { force: true }); }
    }
  };
  const callerCid = 'cid-self-111111', otherCid = 'cid-other-222222', wtCliPath = join(REPO, 'studio', 'wt-cli.mjs');
  try {
    const wt1 = await createRepoWorktreeAsync(mainRepo, { type: 'fix', slug: 'self-unmerged', cid: '', nativeProjectsDir, convWtDir });
    equal(wt1.ok, true); writeHookBinding(callerCid, wt1.worktreePath, wt1.branch); fs.writeFileSync(join(wt1.worktreePath, 'feature.txt'), 'change 1\n');
    gitSync(wt1.worktreePath, ['add', 'feature.txt']); gitSync(wt1.worktreePath, ['commit', '-m', 'work in wt1']);
    const unmergedBlocked = await removeRepoWorktreeAsync(mainRepo, { worktreePath: wt1.worktreePath, deleteBranch: true, callerCid, nativeProjectsDir,
      convWtDir });
    expectFields(unmergedBlocked, { ok: false, error: 'worktree_active_in_conversation' }); gitSync(mainRepo, ['merge', '--no-ff', wt1.branch, '-m', 'merge wt1']);
    fs.writeFileSync(join(wt1.worktreePath, 'scratch.tmp'), 'dirty\n');
    const dirtyBlocked = await removeRepoWorktreeAsync(mainRepo, { worktreePath: wt1.worktreePath, deleteBranch: true, callerCid, nativeProjectsDir, convWtDir });
    expectFields(dirtyBlocked, { ok: false, error: 'worktree_active_in_conversation' }); fs.rmSync(join(wt1.worktreePath, 'scratch.tmp'));
    const emptyCallerBlocked = await removeRepoWorktreeAsync(mainRepo, { worktreePath: wt1.worktreePath, deleteBranch: true, callerCid: '', nativeProjectsDir,
      convWtDir });
    expectFields(emptyCallerBlocked, { ok: false, error: 'worktree_active_in_conversation' }); writeHookBinding(otherCid, wt1.worktreePath, wt1.branch);
    const sharedBlocked = await removeRepoWorktreeAsync(mainRepo, { worktreePath: wt1.worktreePath, deleteBranch: true, callerCid, nativeProjectsDir, convWtDir });
    expectFields(sharedBlocked, { ok: false, error: 'worktree_active_in_conversation' }); fs.rmSync(join(convWtDir, `${callerCid}.json`), { force: true });
    const foreignBlocked = await removeRepoWorktreeAsync(mainRepo, { worktreePath: wt1.worktreePath, deleteBranch: true, callerCid, nativeProjectsDir,
      convWtDir });
    expectFields(foreignBlocked, { ok: false, error: 'worktree_active_in_conversation' }); clearHookBindings();
    writeHookBinding(callerCid, wt1.worktreePath, wt1.branch);
    const okSelf = await removeRepoWorktreeAsync(mainRepo, { worktreePath: wt1.worktreePath, deleteBranch: true, callerCid, nativeProjectsDir, convWtDir });
    equal(okSelf.ok, true, okSelf.detail || okSelf.error); expectFields(okSelf, { selfActiveBypass: true, branchDeleted: true });
    equal(fs.existsSync(wt1.worktreePath), false); clearHookBindings();
    const wt2 = await createRepoWorktreeAsync(mainRepo, { type: 'fix', slug: 'cli-self-bypass', cid: '', nativeProjectsDir, convWtDir });
    equal(wt2.ok, true); writeHookBinding(callerCid, wt2.worktreePath, wt2.branch);
    let unsetErr = null;
    try {
      execFileSync(process.execPath, [wtCliPath, 'clean', wt2.branch, '--repo', mainRepo, '--delete-branch'], { encoding: 'utf8', env: { ...process.env,
        ANTI_CLAUDE_STATE_DIR: tmpState, ANTIGRAVITY_CONVERSATION_ID: '' } });
    } catch (err) { unsetErr = err; }
    ok(unsetErr); equal(JSON.parse(unsetErr.stdout).error, 'worktree_active_in_conversation');
    let mismatchErr = null;
    try {
      execFileSync(process.execPath, [wtCliPath, 'clean', wt2.branch, '--repo', mainRepo, '--delete-branch'], { encoding: 'utf8', env: { ...process.env,
        ANTI_CLAUDE_STATE_DIR: tmpState, ANTIGRAVITY_CONVERSATION_ID: otherCid } });
    } catch (err) { mismatchErr = err; }
    ok(mismatchErr); equal(JSON.parse(mismatchErr.stdout).error, 'worktree_active_in_conversation');
    const cliOkOut = execFileSync(process.execPath, [wtCliPath, 'clean', wt2.branch, '--repo', mainRepo, '--delete-branch'], { encoding: 'utf8', env: {
      ...process.env, ANTI_CLAUDE_STATE_DIR: tmpState, ANTIGRAVITY_CONVERSATION_ID: callerCid } });
    const cliOk = JSON.parse(cliOkOut); expectFields(cliOk, { ok: true, selfActiveBypass: true, branchDeleted: true });
    equal(fs.existsSync(wt2.worktreePath), false);
  } finally {
    fs.rmSync(wtParent, { recursive: true, force: true }); fs.rmSync(mainRepo, { recursive: true, force: true });
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('normalizeNumstatPath preserves directory prefixes and openExternalUrl rejects invalid URLs', async () => {
  const { normalizeNumstatPath } = await import('../../core/daemon/overview-skills.mjs');
  const { openExternalUrl } = await import('../../core/daemon/projects.mjs');
  for (const [input, expected] of [['src/{a.js => b.js}', 'src/b.js'], ['src/{ => sub}/a.js', 'src/sub/a.js'], ['src/{sub => }/a.js', 'src/a.js'], [
    '{old => new}/index.mjs', 'new/index.mjs'], ['old/x.js => new/x.js', 'new/x.js'], ['desktop/core/dom.mjs', 'desktop/core/dom.mjs']]) equal(normalizeNumstatPath(
    input), expected);
  equal(openExternalUrl('javascript:alert(1)').ok, false); equal(openExternalUrl('file:///etc/passwd').ok, false);
  equal(openExternalUrl('http:///missing-host').ok, false); equal(openExternalUrl('').ok, false);
});

test('readGitCommitDetailAsync rejects tree/blob hashes via ^{commit} and parseNumstatZ handles -z renames and special paths', async () => {
  const { readGitCommitDetailAsync, parseNumstatZ } = await import('../../core/daemon/overview-skills.mjs');
  const treeHash = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
  const blobHash = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD:package.json'], { encoding: 'utf8' }).trim();
  const treeRes = await readGitCommitDetailAsync(REPO, treeHash); expectFields(treeRes, { ok: false, error: 'commit_not_found' });
  const blobRes = await readGitCommitDetailAsync(REPO, blobHash); expectFields(blobRes, { ok: false, error: 'commit_not_found' });
  const sampleZ = '\n12\t3\tsrc/中文 file.js\0' + '5\t1\t\0docs/old name.md\0docs/new "quoted" name.md\0' + '\r\n-\t-\tassets/logo final.png\0' + '\0' + '7\t2\t\0src/{old}/a.mjs\0src/new dir/a.mjs\0';
  deepEqual(parseNumstatZ(sampleZ), [{ path: 'src/中文 file.js', added: 12, deleted: 3 }, { path: 'docs/new "quoted" name.md', added: 5, deleted: 1 }, {
    path: 'assets/logo final.png', added: 0, deleted: 0 }, { path: 'src/new dir/a.mjs', added: 7, deleted: 2 }]);
});
