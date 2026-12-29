import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildPinnedHooksJsonForPlugin,
  extractPluginHookNodeBin,
  formatDarwinHookThinClientCommand,
  formatPinnedHookCommand,
} from '../../core/daemon/services/plugin-sync.mjs';
import {
  computePluginDirTag,
  ensureSecureSocketDir,
  parseDaemonRequest,
  resolveHookSocketPaths,
} from '../../core/shared/hook-daemon.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const MANAGED_HOOK_PLUGINS = [
  { plugin: 'maga-anchors', hookId: 'anchor-guard', rel: './hooks/anchor-guard.mjs' },
  { plugin: 'maga-git-workflow', hookId: 'git-guard', rel: './hooks/git-guard.mjs' },
  { plugin: 'maga-opus-gate', hookId: 'gate-check', rel: './hooks/gate-check.mjs' },
  { plugin: 'maga-auto-compact', hookId: 'compact-check', rel: './hooks/compact-check.mjs' },
  { plugin: 'maga-codex', hookId: 'codex-claim', rel: './hooks/codex-claim.mjs' },
];

test('formatPinnedHookCommand wraps darwin hooks in NUL-framed POSIX sh thin client with cold-start guard and keeps win32 unchanged', () => {
  const nodeBin = '/opt/homebrew/bin/node';
  for (const { plugin, hookId, rel } of MANAGED_HOOK_PLUGINS) {
    const pluginDir = path.join(REPO_ROOT, 'studio', 'plugin', plugin);
    const tag = computePluginDirTag(pluginDir);
    assert.match(tag, /^[0-9a-f]{8}$/);

    const rawHooksText = fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8');
    const darwinPinned = JSON.parse(buildPinnedHooksJsonForPlugin(plugin, rawHooksText, nodeBin, { platform: 'darwin', uid: 501, pluginDir }));
    assert.equal(extractPluginHookNodeBin(plugin, darwinPinned), nodeBin);

    const darwinCmd = formatPinnedHookCommand(`node ${rel}`, nodeBin, { platform: 'darwin', uid: 501, pluginDir });
    assert.ok(darwinCmd.includes('/usr/bin/nc -U -w 1'), `${plugin} darwin cmd must use /usr/bin/nc -U -w 1`);
    assert.ok(darwinCmd.includes('[ -S "$s" ]'), `${plugin} darwin cmd must have cold-start socket fast-path`);
    assert.ok(darwinCmd.includes('AGY1\\000'), `${plugin} darwin cmd must use NUL-delimited AGY1 framing`);
    assert.ok(darwinCmd.includes('MAGA_ALLOW_PRIMARY_CHECKOUT=%s'), `${plugin} darwin cmd must forward MAGA_ALLOW_PRIMARY_CHECKOUT`);
    assert.ok(darwinCmd.includes('MAGA_ALLOW_LEASE_PUSH=%s'), `${plugin} darwin cmd must forward MAGA_ALLOW_LEASE_PUSH`);
    assert.ok(darwinCmd.includes(`${hookId}-${tag}.sock`), `${plugin} darwin cmd must hash pluginDir into socket name`);
    assert.ok(darwinCmd.includes(`exec '${nodeBin}' ${rel}`), `${plugin} darwin cmd must fall back to pinned node`);
    assert.ok(darwinCmd.includes('AGY_HOOK_DAEMON:-1'), `${plugin} darwin cmd must honor AGY_HOOK_DAEMON=0 escape hatch`);

    const winCmd = formatPinnedHookCommand(`node ${rel}`, 'C:\\nodejs\\node.exe', { platform: 'win32' });
    assert.equal(winCmd, `C:\\nodejs\\node.exe ${rel}`);

    const directDarwin = formatPinnedHookCommand(`node ${rel}`, nodeBin, { platform: 'darwin', daemonThinClient: false });
    assert.equal(directDarwin, `'${nodeBin}' ${rel}`);
  }
});

test('parseDaemonRequest decodes AGY1 NUL-delimited framing and preserves control chars in env values', () => {
  const frame = Buffer.from('AGY1\0PWD=/tmp/repo\0HOME=/tmp/h\0MAGA_ALLOW_LEASE_PUSH=1\0CUSTOM=a\x1eb\x1fc\0\0{"ok":"中文\\n\\"q\\""}\n', 'utf8');
  const parsed = parseDaemonRequest(frame);
  assert.equal(parsed.cwd, '/tmp/repo');
  assert.equal(parsed.env.HOME, '/tmp/h');
  assert.equal(parsed.env.MAGA_ALLOW_LEASE_PUSH, '1');
  assert.equal(parsed.env.CUSTOM, 'a\x1eb\x1fc');
  assert.equal(parsed.payload, '{"ok":"中文\\n\\"q\\""}\n');
});

test('formatDarwinHookThinClientCommand preserves single quotes, resolveHookSocketPaths prefers $HOME/.agy-hd (<=72B) and stays < 100B, and ensureSecureSocketDir rejects symlinks', (t) => {
  const quotedBin = `'/tmp/it'\\''s/node'`;
  const cmd = formatDarwinHookThinClientCommand('anchor-guard', './hooks/anchor-guard.mjs', quotedBin, { uid: 501 });
  assert.equal(
    extractPluginHookNodeBin('maga-anchors', { 'maga-anchors': { Stop: [{ type: 'command', command: cmd }] } }),
    "/tmp/it's/node",
  );

  const savedDir = process.env.AGY_HOOK_SOCK_DIR;
  const savedHome = process.env.HOME;
  try {
    delete process.env.AGY_HOOK_SOCK_DIR;
    process.env.HOME = '/Users/short';
    for (const { plugin, hookId } of MANAGED_HOOK_PLUGINS) {
      const pluginDir = path.join(REPO_ROOT, 'studio', 'plugin', plugin);
      const { dir, sockPath } = resolveHookSocketPaths(hookId, { pluginDir });
      assert.equal(dir, path.join('/Users/short', '.agy-hd'));
      assert.ok(sockPath.length < 100, `Socket path for ${hookId} must be < 100 bytes (got ${sockPath.length})`);
    }
    process.env.HOME = `/Users/${'x'.repeat(80)}`;
    const fallback = resolveHookSocketPaths('compact-check', { pluginDir: path.join(REPO_ROOT, 'studio', 'plugin', 'maga-auto-compact') });
    assert.match(fallback.dir.replace(/\\/g, '/'), /^\/tmp\/agy-hd-/);
    assert.ok(fallback.sockPath.length < 100);
  } finally {
    if (savedDir === undefined) delete process.env.AGY_HOOK_SOCK_DIR;
    else process.env.AGY_HOOK_SOCK_DIR = savedDir;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec-dir-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const realDir = path.join(tmp, 'real');
  const linkDir = path.join(tmp, 'link');
  fs.mkdirSync(realDir, { mode: 0o700 });
  fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  if (process.platform !== 'win32') {
    assert.equal(ensureSecureSocketDir(realDir), true);
  }
  assert.equal(ensureSecureSocketDir(linkDir), false);
});
