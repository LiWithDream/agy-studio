import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createHostProject,
  decodeFileUriOrPath,
  isBlockedRemoteDir,
  isBlockedSystemTopDir,
  isUncOrDevicePath,
  listHostDirectories,
  resolveDownloadableFile,
} from '../core/daemon/remote/files-bridge.mjs';
import { createCodexAdapter } from '../remote/gateway/codex-adapter.mjs';
import { createCodexCdpClient } from '../remote/gateway/codex-cdp-client.mjs';
import { createCodexDiskFallback } from '../remote/gateway/codex-disk-fallback.mjs';
import {
  decodeDownloadFilePath,
  isBlockedHostDownloadPath,
  isBlockedSystemDir,
  isSensitiveDownloadPath,
  isUncOrDevicePath as isCodexUncOrDevicePath,
  resolveCodexDownloadScope,
} from '../remote/gateway/codex-normalizer.mjs';
import { evaluateHookEvent } from '../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';

test('files-bridge blocks $HOME root dotfiles, UNC/device paths, and non-C: Windows system dirs', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pr12-files-bridge-')));
  const fakeHome = path.join(root, 'home');
  const projectDir = path.join(fakeHome, 'Developer', 'demo');
  const brainDir = path.join(fakeHome, '.gemini', 'antigravity', 'brain');
  const cid = '11111111-1111-4111-8111-111111111111';
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(path.join(brainDir, cid), { recursive: true });

  try {
    const zshHistory = path.join(fakeHome, '.zsh_history');
    const claudeJson = path.join(fakeHome, '.claude.json');
    const gitConfig = path.join(fakeHome, '.gitconfig');
    const safeHomeFile = path.join(fakeHome, 'Downloads', 'notes.txt');
    const projDotfile = path.join(projectDir, '.editorconfig');
    fs.mkdirSync(path.dirname(safeHomeFile), { recursive: true });
    fs.writeFileSync(zshHistory, 'export TOKEN=secret\n', 'utf8');
    fs.writeFileSync(claudeJson, '{"token":"secret"}\n', 'utf8');
    fs.writeFileSync(gitConfig, '[user]\nname = demo\n', 'utf8');
    fs.writeFileSync(safeHomeFile, 'ok\n', 'utf8');
    fs.writeFileSync(projDotfile, 'root = true\n', 'utf8');

    const opts = { homeDir: fakeHome, brainDir, authorizedDirs: [projectDir] };

    for (const secretDot of [zshHistory, claudeJson, gitConfig]) {
      assert.throws(
        () => resolveDownloadableFile({ cascadeId: cid, filePath: secretDot }, opts),
        (err) => err?.code === 'file_path_forbidden',
        `must block $HOME root dotfile ${path.basename(secretDot)}`
      );
    }

    // Legitimate non-dot host file & non-sensitive project dotfile remain downloadable
    const okHost = resolveDownloadableFile({ cascadeId: cid, filePath: safeHomeFile }, opts);
    assert.equal(okHost.scope, 'host');
    const okProj = resolveDownloadableFile({ cascadeId: cid, filePath: projDotfile }, opts);
    assert.equal(okProj.scope, 'project');

    // UNC & device paths are rejected before touching the filesystem
    for (const unc of [
      '\\\\evil-server\\share\\secret.txt',
      '//evil-server/share/secret.txt',
      '\\/evil-server/share/secret.txt',
      '/\\evil-server\\share\\secret.txt',
      '\\\\?\\UNC\\evil-server\\share\\secret.txt',
      '\\\\.\\PhysicalDrive0',
      'file://evil-server/share/secret.txt',
      'file://localhost//evil-server/share/secret.txt',
      'file:///\\\\evil-server\\share\\secret.txt',
    ]) {
      assert.equal(isUncOrDevicePath(unc), true, `expected UNC detection for ${unc}`);
      assert.equal(decodeFileUriOrPath(unc), '');
      assert.throws(
        () => resolveDownloadableFile({ filePath: unc }, opts),
        (err) => err?.code === 'file_path_forbidden'
      );
      assert.throws(
        () => listHostDirectories({ dirPath: unc }, opts),
        (err) => err?.code === 'invalid_dir_path'
      );
      assert.throws(
        () => createHostProject({ name: 'bad', folderPath: unc }, opts),
        (err) => err?.code === 'invalid_folder_path'
      );
    }

    // Win32 4-slash file:////server/share is rejected as UNC on win32
    assert.equal(isUncOrDevicePath('file:////evil-server/share/secret.txt', { platform: 'win32' }), true);
    // Extended local drive prefix is not misclassified as UNC, and non-C: Windows system dirs are blocked cross-platform
    assert.equal(isUncOrDevicePath('\\\\?\\C:\\Users\\demo\\file.txt'), false);
    assert.equal(isBlockedSystemTopDir('D:\\Windows\\System32'), true);
    assert.equal(isBlockedSystemTopDir('\\\\?\\D:\\Windows\\System32'), true);
    assert.equal(isBlockedSystemTopDir('E:\\Program Files\\Vendor'), true);
    assert.equal(isBlockedSystemTopDir('F:\\ProgramData\\Secrets'), true);
    assert.equal(isBlockedSystemTopDir('D:\\Projects\\Demo'), false);
    assert.equal(isBlockedRemoteDir('D:\\Windows\\System32', opts), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex path guards block UNC paths, thread-referenced $HOME dotpaths, and symlinked browse dirs', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pr12-codex-guards-')));
  const codexHome = path.join(root, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });

  try {
    for (const unc of [
      '\\\\evil\\share\\a.txt',
      '//evil/share/a.txt',
      '\\/evil/share/a.txt',
      '/\\evil\\share\\a.txt',
      '\\\\?\\UNC\\evil\\share\\a.txt',
      'file://evil/share/a.txt',
      'file://localhost//evil/share/a.txt',
      'file:///\\\\evil\\share\\a.txt',
    ]) {
      assert.equal(isCodexUncOrDevicePath(unc), true);
      assert.equal(decodeDownloadFilePath(unc), '');
      assert.equal(isSensitiveDownloadPath(unc), true);
      assert.equal(isBlockedSystemDir(unc), true);
      assert.equal(isBlockedHostDownloadPath(unc, { codexHome }), true);
    }
    assert.equal(isCodexUncOrDevicePath('file:////evil/share/a.txt', { platform: 'win32' }), true);

    // Thread-referenced hidden dotfile under $HOME MUST NOT bypass isBlockedHostDownloadPath
    const homeDot = path.join(os.homedir(), '.zsh_history');
    const refMap = new Map([[homeDot.replace(/\\/g, '/').toLowerCase(), homeDot]]);
    const scope = resolveCodexDownloadScope({
      realPath: homeDot,
      threadId: 'th-1',
      codexHome,
      memoryRefMap: refMap,
    });
    assert.equal(scope, '');

    // listHostDirs rejects UNC paths cleanly
    const fb = createCodexDiskFallback({ codexHome });
    assert.throws(() => fb.listHostDirs('\\\\evil\\share'), (err) => err?.code === 'invalid_dir_path');
    assert.throws(() => fb.listHostDirs('//evil/share'), (err) => err?.code === 'invalid_dir_path');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex CDP client does not enter infinite reconnect storm on cold miss when autoStart is false', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pr12-codex-cold-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let discoverCalls = 0;
  const states = [];
  const client = createCodexCdpClient({
    config: { autoStart: false, autoReconnect: true, reconnectBackoffsMs: [20, 20] },
    remoteDir: root,
    cdpDiscoverer: async () => {
      discoverCalls += 1;
      return null;
    },
    onStateChange: (st) => states.push(st.state),
  });
  t.after(() => client.close());

  const status = await client.ensureConnected();
  assert.equal(status.state, 'offline');
  assert.equal(status.lastError, 'codex_desktop_not_found');
  assert.equal(discoverCalls, 1);

  // Wait >3x backoff interval: must NOT loop discovery when never connected & autoStart: false
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(discoverCalls, 1);
  assert.deepEqual(states, ['connecting', 'offline']);

  // Passive listThreads (used by watcherOnly seed) must not trigger discovery at all
  let adapterDiscovers = 0;
  const adapter = createCodexAdapter({
    remoteDir: path.join(root, 'adapter'),
    codexHome: path.join(root, '.codex'),
    config: { autoStart: false, autoReconnect: true, reconnectBackoffsMs: [20, 20] },
    cdpDiscoverer: async () => {
      adapterDiscovers += 1;
      return null;
    },
  });
  t.after(() => adapter.close());

  const passiveRes = await adapter.listThreads({ limit: 20, passive: true });
  assert.equal(passiveRes.source, 'disk');
  assert.equal(adapterDiscovers, 0);
});

test('Disabling fleetDelegationEnabled clears stale Rung-1 pendingHintSig so re-enabling does not fire old hint', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pr12-fleet-hint-')));
  const stateDir = path.join(root, 'state');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  fs.mkdirSync(stateDir, { recursive: true });

  const opts = { stateDir, proposalsDir, pluginDataDir, studioPrefsFile: prefsFile };
  const cid = 'conv_pr12_stale_hint_1';
  try {
    fs.writeFileSync(prefsFile, JSON.stringify({ opusGateMode: 'semi', fleetDelegationEnabled: false }), 'utf8');
    for (let i = 1; i <= 3; i += 1) {
      evaluateHookEvent(
        {
          hookEventName: 'PostToolUse',
          conversationId: cid,
          toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
          error: `FAIL_SIG: attempt ${i}`,
        },
        opts
      );
    }
    // PreInvocation while disabled suppresses AND clears the pending Rung-1 hint
    assert.deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid }, opts), {});

    // Re-enabling Fleet later in the same session must NOT emit the cleared stale hint
    fs.writeFileSync(prefsFile, JSON.stringify({ opusGateMode: 'semi', fleetDelegationEnabled: true }), 'utf8');
    assert.deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid }, opts), {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
