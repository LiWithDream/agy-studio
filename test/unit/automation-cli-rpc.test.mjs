import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { RPC_CONTRACT } from '../../studio/shared/rpc-contract.mjs';
import {
  DEFAULT_STUDIO_PREFS,
  sanitizeStudioPrefs,
} from '../../studio/shared/prefs-schema.mjs';
import { assertContractParity } from '../../core/daemon/rpc/registry.mjs';
import '../../core/daemon/rpc/dispatch.mjs';
import {
  AUTOMATION_RPC_ACTIONS,
  handleAutomationRpc,
} from '../../core/daemon/rpc/domains/automation.mjs';
import {
  createDefaultInspectPidPort,
  createDefaultSlotCdpClient,
  getDefaultAutomationBroker,
  initDefaultAutomationBroker,
  shutdownDefaultAutomationBroker,
} from '../../core/daemon/services/automation/index.mjs';
import {
  BROWSER_PLUGIN_NAME,
  COMPUTER_USE_PLUGIN_NAME,
  isBrowserPluginInstalled,
  isComputerUsePluginInstalled,
  reconcileAutomationPlugins,
  verifyPluginMcpNodePin,
} from '../../core/daemon/services/automation/plugins.mjs';
import {
  PINNED_CUA_DRIVER_RELEASE,
  PINNED_CUA_DRIVER_VERSION,
  buildMacCuaLaunchAgentPlist,
  buildWinCuaScheduledTaskSpec,
  createCuaRuntimeSupervisor,
  resolveStudioCuaPaths,
} from '../../core/daemon/services/automation/computer/runtime.mjs';
import { setSafeModeState } from '../../core/daemon/services/host-tripwire.mjs';
import {
  handleAutomationCommand,
  handleBrowserCommand,
  handleComputerCommand,
  runBrowserMigration,
  runBrowserSetup,
} from '../../studio/automation-cli.mjs';
import { ERROR_CODES, TASK_STATES } from '../../core/shared/automation-protocol.mjs';

async function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('automation contracts, prefs schema & 15 canonical RPC handlers', () => {
  it('enforces assertContractParity() and registers all 15 automation.* RPC actions', () => {
    assert.doesNotThrow(() => assertContractParity());
    assert.equal(AUTOMATION_RPC_ACTIONS.length, 15);
    for (const action of AUTOMATION_RPC_ACTIONS) {
      assert.ok(Object.hasOwn(RPC_CONTRACT, action), `Missing RPC_CONTRACT entry: ${action}`);
      assert.ok(Number.isInteger(RPC_CONTRACT[action].timeoutMs) && RPC_CONTRACT[action].timeoutMs > 0);
    }
  });

  it('sanitizes automation prefs defaults and clamps cuaRuntime.mode to bounded', () => {
    assert.equal(DEFAULT_STUDIO_PREFS.browserPluginEnabled, false);
    assert.equal(DEFAULT_STUDIO_PREFS.computerUsePluginEnabled, false);
    assert.deepEqual(DEFAULT_STUDIO_PREFS.browserProfiles, []);
    assert.equal(DEFAULT_STUDIO_PREFS.browserDefaultProfileId, '');
    assert.deepEqual(DEFAULT_STUDIO_PREFS.browserSlots, []);
    assert.deepEqual(DEFAULT_STUDIO_PREFS.cuaRuntime, { mode: 'bounded', allowedApps: [] });

    const sanitized = sanitizeStudioPrefs({
      browserPluginEnabled: true,
      computerUsePluginEnabled: true,
      browserProfiles: [
        { installationId: 'inst-1', alias: 'Work' },
        { installationId: 'inst-1', alias: 'Dup' },
        { installationId: '../bad', alias: 'Bad' },
      ],
      browserDefaultProfileId: 'inst-1',
      browserSlots: [
        { id: 'personal', alias: 'Forbidden' },
        { id: 'research-1', alias: 'Research', proxyServer: 'http://192.0.2.10:3128', proxyRequired: true },
      ],
      cuaRuntime: {
        mode: 'unrestricted',
        allowedApps: [{ bundleId: 'com.apple.TextEdit', displayName: 'TextEdit' }, 'Notes'],
      },
    });

    assert.equal(sanitized.browserPluginEnabled, true);
    assert.equal(sanitized.computerUsePluginEnabled, true);
    assert.equal(sanitized.browserProfiles.length, 1);
    assert.equal(sanitized.browserProfiles[0].installationId, 'inst-1');
    assert.equal(sanitized.browserDefaultProfileId, 'inst-1');
    assert.equal(sanitized.browserSlots.length, 1);
    assert.equal(sanitized.browserSlots[0].id, 'research-1');
    assert.equal(sanitized.cuaRuntime.mode, 'bounded');
    assert.equal(sanitized.cuaRuntime.allowedApps.length, 2);
  });

  it('executes all 13 automation.* RPC handlers hermetically in mkdtemp', async () => {
    await withTempDir('agy-auto-rpc-', async (tmp) => {
      const stateDir = path.join(tmp, 'state');
      const homeDir = path.join(tmp, 'home');
      const pluginsDir = path.join(tmp, 'plugins');
      const studioPrefsFile = path.join(stateDir, 'studio-prefs.json');
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });

      const broker = await initDefaultAutomationBroker({
        stateDir,
        homeDir,
        enableIpc: false,
      });
      try {
        const rpcOpts = {
          broker,
          stateDir,
          homeDir,
          pluginsDir,
          studioPrefsFile,
          platform: 'darwin',
          nodePathResolver: () => '/opt/test-node/bin/node',
          execFileSyncImpl: () => '',
        };

        // 1. automation.status.get
        const statusRes = await handleAutomationRpc('automation.status.get', {}, rpcOpts);
        assert.equal(statusRes.ok, true);
        assert.equal(statusRes.brokerRunning, true);
        assert.equal(statusRes.computer.pinnedDriverVersion, '0.76.3');

        // Create a task, preview frame, and AMBER approval to exercise control RPCs
        const created = broker.createTask({ initialState: TASK_STATES.ACTIVE });
        assert.equal(created.ok, true);
        const taskId = created.task.taskId;
        broker.publishPreviewFrame(taskId, {
          mimeType: 'image/webp',
          width: 640,
          height: 360,
          dataBase64: Buffer.from('fake-frame').toString('base64'),
        });

        // 2. automation.preview.get
        const previewRes = await handleAutomationRpc('automation.preview.get', { taskId }, rpcOpts);
        assert.equal(previewRes.ok, true);
        assert.equal(previewRes.frame.taskId, taskId);
        assert.equal(previewRes.frame.blackout, false);

        // Trigger approval via AMBER browser_click on ungranted origin
        const amber = await broker.executeOperation({
          operation: 'browser_click',
          taskId,
          arguments: { tabId: 1, ref: '@r1:0', url: 'https://example.test/form' },
        });
        assert.equal(amber.outcome, 'approval_required');

        // 3. automation.approval.decide
        const decideRes = await handleAutomationRpc('automation.approval.decide', {
          approvalId: amber.approvalId,
          decision: 'approve',
          allowForTask: true,
        }, rpcOpts);
        assert.equal(decideRes.ok, true);
        assert.equal(decideRes.decision, 'approved');

        // Pause takeover, test remote refusal & local resume
        await broker.pauseTakeover(taskId, 'sensitive_surface');
        const remoteResume = await handleAutomationRpc('automation.takeover.resume', {
          taskId,
          source: 'remote',
        }, rpcOpts);
        assert.equal(remoteResume.ok, false);
        assert.equal(remoteResume.error, 'local_resume_required');

        // 4. automation.takeover.resume (local)
        const localResume = await handleAutomationRpc('automation.takeover.resume', {
          taskId,
          source: 'local',
          localConfirm: true,
        }, rpcOpts);
        assert.equal(localResume.ok, true);
        assert.equal(localResume.state, TASK_STATES.ACTIVE);

        // 5. automation.task.stop
        const stopRes = await handleAutomationRpc('automation.task.stop', { taskId, reason: 'rpc_stop' }, rpcOpts);
        assert.equal(stopRes.ok, true);
        assert.equal(stopRes.authorityRevoked, true);

        // 6. automation.task.stopAll
        const t2 = broker.createTask({ initialState: TASK_STATES.ACTIVE }).task.taskId;
        const stopAllRes = await handleAutomationRpc('automation.task.stopAll', { reason: 'rpc_emergency' }, rpcOpts);
        assert.equal(stopAllRes.ok, true);
        assert.ok(stopAllRes.revokedTaskIds.includes(t2));

        // 7. automation.browser.pair
        const pairRes = await handleAutomationRpc('automation.browser.pair', {
          installationId: 'inst-work-01',
          alias: 'Work Chrome',
          setDefault: true,
        }, rpcOpts);
        assert.equal(pairRes.ok, true);
        assert.equal(pairRes.defaultProfileId, 'inst-work-01');

        // 8. automation.browserSlots.save
        const saveSlotRes = await handleAutomationRpc('automation.browserSlots.save', {
          id: 'slot-clean-1',
          alias: 'Clean Research',
          proxyServer: 'http://192.0.2.20:8080',
          proxyRequired: true,
        }, rpcOpts);
        assert.equal(saveSlotRes.ok, true);
        assert.equal(saveSlotRes.slot.id, 'slot-clean-1');

        // 9. automation.browserSlots.list
        const listSlotsRes = await handleAutomationRpc('automation.browserSlots.list', {}, rpcOpts);
        assert.equal(listSlotsRes.ok, true);
        assert.equal(listSlotsRes.slots.length, 1);
        assert.equal(listSlotsRes.slots[0].id, 'slot-clean-1');

        // 10. automation.browserSlots.delete
        const delSlotRes = await handleAutomationRpc('automation.browserSlots.delete', { id: 'slot-clean-1' }, rpcOpts);
        assert.equal(delSlotRes.ok, true);
        assert.equal(delSlotRes.deleted, true);
        assert.equal(delSlotRes.slots.length, 0);

        // 11. automation.browser.migrate (dry-run)
        const migrateRes = await handleAutomationRpc('automation.browser.migrate', { apply: false }, rpcOpts);
        assert.equal(migrateRes.ok, true);
        assert.equal(migrateRes.mode, 'dry_run');

        // 12. automation.plugins.sync
        const syncRes = await handleAutomationRpc('automation.plugins.sync', {
          prefs: { browserPluginEnabled: true, computerUsePluginEnabled: false },
        }, rpcOpts);
        assert.equal(syncRes.ok, true);
        assert.equal(syncRes.browserPlugin.installed, true);
        assert.equal(syncRes.computerUsePlugin.skipped, true);

        // 13. automation.computer.setup
        const setupRes = await handleAutomationRpc('automation.computer.setup', {
          apply: true,
          mode: 'bounded',
          allowedApps: [{ bundleId: 'com.apple.Notes', displayName: 'Notes' }],
        }, rpcOpts);
        assert.equal(setupRes.ok, true);
        assert.equal(setupRes.pinnedDriverVersion, '0.76.3');
        assert.equal(fs.existsSync(setupRes.paths.manifestPath), true);
      } finally {
        shutdownDefaultAutomationBroker();
      }
    });
  });
});

describe('safeMode tripwire immediate revocation', () => {
  it('immediately revokes all automation tasks, invalidates approvals, and blacks out previews on setSafeModeState(true)', async () => {
    await withTempDir('agy-safe-mode-', async (tmp) => {
      const stateDir = path.join(tmp, 'state');
      const homeDir = path.join(tmp, 'home');
      const optionsFile = path.join(stateDir, 'daemon-options.json');
      fs.mkdirSync(stateDir, { recursive: true });

      const broker = await initDefaultAutomationBroker({
        stateDir,
        homeDir,
        enableIpc: false,
      });
      try {
        assert.equal(getDefaultAutomationBroker(), broker);
        const task = broker.createTask({ initialState: TASK_STATES.ACTIVE }).task;
        broker.publishPreviewFrame(task.taskId, {
          mimeType: 'image/webp',
          dataBase64: Buffer.from('live-preview').toString('base64'),
        });
        await broker.executeOperation({
          operation: 'browser_click',
          taskId: task.taskId,
          arguments: { tabId: 3, ref: '@r1:0', url: 'https://example.test' },
        });
        assert.equal(broker.getStatus().pendingApprovals.length, 1);

        const res = setSafeModeState(true, { optionsFile });
        assert.equal(res.ok, true);
        assert.equal(res.safeMode.active, true);

        // Synchronous revocation happens immediately before any await
        const afterTask = broker.getTask(task.taskId);
        assert.equal(afterTask.state, TASK_STATES.REVOKED);
        assert.equal(afterTask.revokedReason, 'safe_mode');
        assert.equal(broker.getStatus().pendingApprovals.length, 0);
        const preview = broker.getLatestPreview(task.taskId);
        assert.equal(preview.blackout, true);
        assert.equal(preview.reason, 'safe_mode');
      } finally {
        shutdownDefaultAutomationBroker();
      }
    });
  });
});

describe('reconcileAutomationPlugins Node pinning & opt-in lifecycle', () => {
  it('pins absolute Node path, expands ${PLUGIN_ROOT}, verifies core.gen.mjs, and prunes when disabled', async () => {
    await withTempDir('agy-auto-plugins-', async (tmp) => {
      const pluginsDir = path.join(tmp, 'plugins');
      const fakeNode = '/opt/pinned-node/bin/node';
      const opts = {
        pluginsDir,
        nodePathResolver: () => fakeNode,
      };

      const skipped = reconcileAutomationPlugins(
        { browserPluginEnabled: false, computerUsePluginEnabled: false },
        opts,
      );
      assert.equal(skipped.ok, true);
      assert.equal(skipped.browserPlugin.skipped, true);
      assert.equal(skipped.computerUsePlugin.skipped, true);
      assert.equal(isBrowserPluginInstalled(opts), false);
      assert.equal(isComputerUsePluginInstalled(opts), false);

      const synced = reconcileAutomationPlugins(
        { browserPluginEnabled: true, computerUsePluginEnabled: true },
        opts,
      );
      assert.equal(synced.ok, true);
      assert.equal(synced.browserPlugin.installed, true);
      assert.equal(synced.browserPlugin.pinned, true);
      assert.equal(synced.computerUsePlugin.installed, true);
      assert.equal(synced.computerUsePlugin.pinned, true);

      const browserPin = verifyPluginMcpNodePin(BROWSER_PLUGIN_NAME, opts);
      assert.equal(browserPin.ok, true);
      assert.equal(browserPin.nodeBin, fakeNode);
      assert.equal(browserPin.hasUnexpandedRoot, false);
      assert.equal(browserPin.entryExists, true);

      const computerPin = verifyPluginMcpNodePin(COMPUTER_USE_PLUGIN_NAME, opts);
      assert.equal(computerPin.ok, true);
      assert.equal(computerPin.nodeBin, fakeNode);
      assert.equal(computerPin.hasUnexpandedRoot, false);
      assert.equal(computerPin.entryExists, true);

      // Verify generated core.gen.mjs was synced into both plugin targets
      assert.equal(fs.existsSync(path.join(pluginsDir, BROWSER_PLUGIN_NAME, 'mcp', 'lib', 'core.gen.mjs')), true);
      assert.equal(fs.existsSync(path.join(pluginsDir, COMPUTER_USE_PLUGIN_NAME, 'mcp', 'lib', 'core.gen.mjs')), true);

      // Disabling prunes both cleanly
      const pruned = reconcileAutomationPlugins(
        { browserPluginEnabled: false, computerUsePluginEnabled: false },
        opts,
      );
      assert.equal(pruned.ok, true);
      assert.equal(pruned.browserPlugin.pruned, true);
      assert.equal(pruned.computerUsePlugin.pruned, true);
      assert.equal(isBrowserPluginInstalled(opts), false);
      assert.equal(isComputerUsePluginInstalled(opts), false);
    });
  });
});

describe('browser migrate dry-run, --apply, and --rollback (hermetic fake home)', () => {
  it('verifies exact legacy LaunchAgents/scripts/MCP entries, preserves unrelated files & config.json, and rolls back cleanly', { skip: process.platform !== 'darwin' }, async () => {
    await withTempDir('agy-migrate-', async (tmp) => {
      const homeDir = path.join(tmp, 'home');
      const stateDir = path.join(tmp, 'state');
      const launchDir = path.join(homeDir, 'Library', 'LaunchAgents');
      const binDir = path.join(homeDir, '.local', 'bin');
      const geminiCfgDir = path.join(homeDir, '.gemini', 'config');
      fs.mkdirSync(launchDir, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(geminiCfgDir, { recursive: true });

      const agyPlistPath = path.join(launchDir, 'com.miracleli.chrome-agy.plist');
      const agyPlistContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>com.miracleli.chrome-agy</string>
  <key>ProgramArguments</key><array>
    <string>/Applications/Google Chrome.app/Contents/MacOS/Google Chrome</string>
    <string>--user-data-dir=/Users/test/Library/Application Support/Google/Chrome-AGY</string>
    <string>--remote-debugging-port=9223</string>
  </array>
</dict></plist>\n`;
      const syncPlistPath = path.join(launchDir, 'com.miracleli.chrome-agy-sync.plist');
      const syncPlistContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>com.miracleli.chrome-agy-sync</string>
  <key>ProgramArguments</key><array>
    <string>/Users/test/.local/bin/chrome-agy-sync</string>
  </array>
</dict></plist>\n`;
      const keepPlistPath = path.join(launchDir, 'com.example.keepme.plist');
      const keepPlistContent = '<plist><dict><key>Label</key><string>com.example.keepme</string></dict></plist>\n';

      const syncScriptPath = path.join(binDir, 'chrome-agy-sync');
      const syncScriptContent = '#!/bin/sh\n# legacy chrome-agy sync script for port 9223\n';
      const hasWinScriptPath = path.join(binDir, 'chrome-has-window');
      const hasWinScriptContent = '#!/bin/sh\nosascript -e "tell application \\"Google Chrome\\" to count windows"\n';
      const unrelatedScriptPath = path.join(binDir, 'unrelated-tool');
      const unrelatedScriptContent = '#!/bin/sh\necho keep\n';

      const mcpConfigPath = path.join(geminiCfgDir, 'mcp_config.json');
      const originalMcpConfig = {
        mcpServers: {
          'chrome-devtools': {
            command: 'npx',
            args: ['-y', 'chrome-devtools-mcp@latest', '--browserUrl', 'http://127.0.0.1:9223'],
          },
          'unrelated-server': {
            command: '/usr/local/bin/node',
            args: ['/opt/other/server.mjs'],
          },
        },
        customTopKey: 'preserve-me',
      };
      const agyConfigPath = path.join(geminiCfgDir, 'config.json');
      const agyConfigRaw = '{"userSettings":{"theme":"dark"},"doNotTouch":true}\n';

      fs.writeFileSync(agyPlistPath, agyPlistContent);
      fs.writeFileSync(syncPlistPath, syncPlistContent);
      fs.writeFileSync(keepPlistPath, keepPlistContent);
      fs.writeFileSync(syncScriptPath, syncScriptContent, { mode: 0o755 });
      fs.writeFileSync(hasWinScriptPath, hasWinScriptContent, { mode: 0o755 });
      fs.writeFileSync(unrelatedScriptPath, unrelatedScriptContent, { mode: 0o755 });
      fs.writeFileSync(mcpConfigPath, `${JSON.stringify(originalMcpConfig, null, 2)}\n`);
      fs.writeFileSync(agyConfigPath, agyConfigRaw);

      const launchctlCalls = [];
      const execFileSyncImpl = (cmd, args) => {
        launchctlCalls.push({ cmd, args });
        return '';
      };

      // 1. Default dry-run makes ZERO changes
      const dryRun = await handleBrowserCommand(['migrate'], {
        homeDir,
        stateDir,
        platform: 'darwin',
        uid: 501,
        execFileSyncImpl,
      });
      assert.equal(dryRun.ok, true);
      assert.equal(dryRun.mode, 'dry_run');
      assert.equal(dryRun.actions.length, 5);
      assert.equal(launchctlCalls.length, 0);
      assert.equal(fs.existsSync(agyPlistPath), true);
      assert.equal(fs.existsSync(syncScriptPath), true);

      // 2. --apply backs up, unloads exact labels, removes confirmed targets, preserves unrelated & config.json
      const applied = runBrowserMigration({
        apply: true,
        homeDir,
        stateDir,
        platform: 'darwin',
        uid: 501,
        execFileSyncImpl,
      });
      assert.equal(applied.ok, true);
      assert.equal(applied.mode, 'applied');
      assert.equal(fs.existsSync(applied.manifestPath), true);
      assert.deepEqual(
        launchctlCalls.map((c) => c.args),
        [
          ['bootout', 'gui/501/com.miracleli.chrome-agy'],
          ['bootout', 'gui/501/com.miracleli.chrome-agy-sync'],
        ],
      );
      assert.equal(fs.existsSync(agyPlistPath), false);
      assert.equal(fs.existsSync(syncPlistPath), false);
      assert.equal(fs.existsSync(syncScriptPath), false);
      assert.equal(fs.existsSync(hasWinScriptPath), false);

      // Preserved unrelated items & untouched config.json
      assert.equal(fs.existsSync(keepPlistPath), true);
      assert.equal(fs.existsSync(unrelatedScriptPath), true);
      assert.equal(fs.readFileSync(agyConfigPath, 'utf8'), agyConfigRaw);
      const updatedMcp = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
      assert.equal('chrome-devtools' in updatedMcp.mcpServers, false);
      assert.deepEqual(updatedMcp.mcpServers['unrelated-server'], originalMcpConfig.mcpServers['unrelated-server']);
      assert.equal(updatedMcp.customTopKey, 'preserve-me');

      // 3. --rollback restores all files and reloads the 2 LaunchAgents
      launchctlCalls.length = 0;
      const rolledBack = await handleBrowserCommand(['migrate', '--rollback', applied.backupDir], {
        homeDir,
        stateDir,
        platform: 'darwin',
        uid: 501,
        execFileSyncImpl,
      });
      assert.equal(rolledBack.ok, true);
      assert.equal(rolledBack.mode, 'rollback');
      assert.equal(fs.readFileSync(agyPlistPath, 'utf8'), agyPlistContent);
      assert.equal(fs.readFileSync(syncPlistPath, 'utf8'), syncPlistContent);
      assert.equal(fs.readFileSync(syncScriptPath, 'utf8'), syncScriptContent);
      assert.equal(fs.readFileSync(hasWinScriptPath, 'utf8'), hasWinScriptContent);
      assert.deepEqual(JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8')), originalMcpConfig);
      assert.deepEqual(
        launchctlCalls.map((c) => c.args),
        [
          ['bootstrap', 'gui/501', agyPlistPath],
          ['bootstrap', 'gui/501', syncPlistPath],
        ],
      );
    });
  });

  it('supports browser setup --dry-run and computer setup CLI commands hermetically', async () => {
    await withTempDir('agy-cli-setup-', async (tmp) => {
      const homeDir = path.join(tmp, 'home');
      const stateDir = path.join(tmp, 'state');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(stateDir, { recursive: true });

      const browserDry = await runBrowserSetup({
        dryRun: true,
        homeDir,
        stateDir,
        platform: 'darwin',
        nodePath: '/opt/node/bin/node',
      });
      assert.equal(browserDry.ok, true);
      assert.equal(browserDry.dryRun, true);
      assert.equal(fs.existsSync(browserDry.registration.manifestPath), false);

      const computerBadMode = await handleComputerCommand(['setup', '--mode', 'unrestricted'], {
        homeDir,
        stateDir,
        platform: 'darwin',
      });
      assert.equal(computerBadMode.ok, false);
      assert.equal(computerBadMode.code, ERROR_CODES.POLICY_BLOCKED);

      const computerOk = await handleComputerCommand(['setup', '--apply', '--allow-app', 'com.apple.Notes'], {
        homeDir,
        stateDir,
        platform: 'darwin',
      });
      assert.equal(computerOk.ok, true);
      assert.equal(computerOk.pinnedDriverVersion, '0.76.3');
      assert.equal(fs.existsSync(computerOk.paths.manifestPath), true);
    });
  });

  it('migrates and rolls back legacy chrome-devtools-plugin directory cross-platform', async () => {
    await withTempDir('agy-migrate-plugin-', async (tmp) => {
      const homeDir = path.join(tmp, 'home');
      const stateDir = path.join(tmp, 'state');
      const pluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'chrome-devtools-plugin');
      const skillFile = path.join(pluginDir, 'skills', 'chrome-devtools', 'SKILL.md');
      fs.mkdirSync(path.dirname(skillFile), { recursive: true });
      fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'chrome-devtools-plugin', version: '1.14.0' }));
      fs.writeFileSync(skillFile, '# Chrome DevTools\n');

      const dry = runBrowserMigration({ apply: false, homeDir, stateDir, platform: 'win32' });
      assert.equal(dry.ok, true);
      assert.equal(dry.hasLegacyTargets, true);
      assert.equal(dry.actions.some((a) => a.action === 'remove_legacy_plugin' && a.name === 'chrome-devtools-plugin'), true);
      assert.equal(fs.existsSync(pluginDir), true);

      const applied = runBrowserMigration({ apply: true, homeDir, stateDir, platform: 'win32' });
      assert.equal(applied.ok, true);
      assert.equal(applied.removedPlugins.length, 1);
      assert.equal(fs.existsSync(pluginDir), false);

      const restored = runBrowserMigration({ rollbackDir: applied.backupDir, homeDir, stateDir, platform: 'win32' });
      assert.equal(restored.ok, true);
      assert.equal(fs.existsSync(skillFile), true);
      assert.equal(fs.readFileSync(skillFile, 'utf8'), '# Chrome DevTools\n');

      // Rollback with missing backup plugin dir MUST preserve existing plugin dir
      fs.writeFileSync(skillFile, '# Updated Local Skill\n');
      fs.rmSync(path.join(applied.backupDir, 'files'), { recursive: true, force: true });
      const brokenRollback = runBrowserMigration({ rollbackDir: applied.backupDir, homeDir, stateDir, platform: 'win32' });
      assert.equal(brokenRollback.ok, false);
      assert.equal(brokenRollback.error, 'missing_backup_source');
      assert.equal(fs.readFileSync(skillFile, 'utf8'), '# Updated Local Skill\n');
    });
  });
});

describe('cua-driver-rs v0.76.3 CLI flag alignment', () => {
  it('uses Runner 1 verified serve, stop, doctor flags and 0.76.3 archive metadata', async () => {
    assert.equal(PINNED_CUA_DRIVER_VERSION, '0.76.3');
    assert.equal(PINNED_CUA_DRIVER_RELEASE.macArchiveName, 'cua-driver-rs-0.76.3-darwin-universal.tar.gz');

    await withTempDir('agy-cua-flags-', async (tmp) => {
      const stateDir = path.join(tmp, 'state');
      const homeDir = path.join(tmp, 'home');
      const paths = resolveStudioCuaPaths({ stateDir, homeDir, platform: 'darwin' });

      const plist = buildMacCuaLaunchAgentPlist({ stateDir, homeDir });
      assert.deepEqual(plist.config.ProgramArguments, [
        paths.appBinaryPath,
        'serve',
        '--socket',
        paths.sockPath,
        '--pid-file',
        paths.pidFile,
        '--permission-mode',
        'bounded',
        '--capability-manifest',
        paths.manifestPath,
        '--approve-capability-manifest',
      ]);
      assert.equal(plist.config.ProgramArguments.includes('--permissions'), false);

      const win = buildWinCuaScheduledTaskSpec({ stateDir, homeDir });
      assert.ok(win.spec.ServeArgList.includes('serve'));
      assert.ok(win.spec.ServeArgList.includes('--permission-mode'));
      assert.ok(win.spec.ServeArgList.includes('--capability-manifest'));
      assert.ok(win.spec.ServeArgList.includes('--approve-capability-manifest'));
      assert.equal(win.spec.ServeArgList.includes('--permissions'), false);

      fs.mkdirSync(paths.runtimeDir, { recursive: true });
      fs.writeFileSync(paths.pidFile, JSON.stringify({ pid: 31337, processStartTime: 't0' }));
      const calls = [];
      const sup = createCuaRuntimeSupervisor({
        stateDir,
        homeDir,
        platform: 'darwin',
        execFileImpl: async (_bin, args) => {
          calls.push(args);
          return { stdout: '{"ok":true}', stderr: '' };
        },
        readProcessMetaImpl: async (pid) => ({ pid, processStartTime: 't0' }),
      });
      sup.registerRunningProcess({ pid: 31337, processStartTime: 't0' });

      const stopRes = await sup.stopExpectedRuntime();
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.method, 'cua_driver_stop');
      assert.deepEqual(calls[0], ['stop', '--socket', paths.sockPath, '--expected-pid', '31337']);

      const docRes = await sup.runDoctor({ fix: false });
      assert.equal(docRes.ok, true);
      assert.deepEqual(calls[1], ['doctor', '--json']);
    });
  });
});

describe('default broker composition, browser-host IPC wiring & approvalId requestId hashing', () => {
  it('wires default slot CDP & Cua driver clients, browser_host hello/result/detach over IPC, and approvalId forwarding', async () => {
    await withTempDir('agy-default-wiring-', async (tmp) => {
      const stateDir = path.join(tmp, 'state');
      const homeDir = path.join(tmp, 'home');
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });

      let serverConnHandler = null;
      const mockNetImpl = {
        createServer(onConn) {
          serverConnHandler = onConn;
          const srv = new EventEmitter();
          srv.listen = (_sockPath, cb) => { queueMicrotask(() => cb?.()); };
          srv.close = (cb) => { cb?.(); };
          return srv;
        },
      };

      const makeMockSocket = () => {
        const sock = new EventEmitter();
        sock.destroyed = false;
        sock.writable = true;
        sock.written = [];
        sock.write = (data) => {
          sock.written.push(JSON.parse(String(data).trim()));
          return true;
        };
        sock.destroy = () => {
          if (sock.destroyed) return;
          sock.destroyed = true;
          sock.writable = false;
          sock.emit('close');
        };
        return sock;
      };

      const broker = await initDefaultAutomationBroker({
        stateDir,
        homeDir,
        enableIpc: true,
        netImpl: mockNetImpl,
      });

      try {
        // 1. Default composition wires real default slot CDP client, PID/port inspector & Cua driver client factories.
        assert.equal(broker.browserAdapter.slotClientFactory, createDefaultSlotCdpClient);
        assert.equal(typeof broker.slotManager.inspectPidPort, 'function');
        assert.equal(typeof createDefaultInspectPidPort, 'function');
        assert.equal(broker.computerAdapter.driverClient.isDefaultTransport, true);
        assert.equal(broker.computerAdapter.driverClient.sockPath, broker.cuaRuntime.sockPath);
        assert.equal(typeof broker.browserAdapter.onRevokeTask, 'function');
        assert.equal(typeof broker.browserAdapter.onRevokeAll, 'function');
        assert.equal(typeof broker.computerAdapter.onRevokeTask, 'function');
        assert.equal(typeof broker.computerAdapter.onRevokeAll, 'function');

        const ipc = broker.getIpc();
        const token = fs.readFileSync(ipc.paths.tokenPath, 'utf8').trim();

        // 2. Connect a browser_host client, send auth hello, then forwarded extension hello.
        const bhSock = makeMockSocket();
        serverConnHandler(bhSock);
        bhSock.emit('data', `${JSON.stringify({
          type: 'hello',
          version: 'automation/1',
          token,
          clientRole: 'browser_host',
          clientId: 'bh-client-1',
        })}\n`);
        assert.equal(bhSock.written[0].type, 'welcome');

        bhSock.emit('data', `${JSON.stringify({
          type: 'hello',
          version: 'automation/1',
          installationId: 'inst-real-1',
          alias: 'Work Chrome',
          capabilities: { semanticSnapshot: true, backgroundInput: true, fileAssignment: true },
          tabs: [{ tabId: 7, url: 'https://example.test' }],
        })}\n`);

        broker.extensionRegistry.pairProfile('inst-real-1', { alias: 'Work Chrome', setDefault: true });
        assert.equal(broker.extensionRegistry.resolveProfile().ok, true);

        // 3. Broker->extension command dispatches through sendToClient and correlates on incoming result envelope.
        const task = broker.createTask({ grantedOrigins: ['https://example.test'] }).task;
        const obsPromise = broker.executeOperation({
          operation: 'browser_observe',
          taskId: task.taskId,
          arguments: { tabId: 7, url: 'https://example.test' },
        });
        await new Promise((r) => setTimeout(r, 10));
        const forwardedReq = bhSock.written.find((m) => m.type === 'request' && m.operation === 'cdp.send');
        assert.ok(forwardedReq, 'Expected browser_host to receive cdp.send request');

        bhSock.emit('data', `${JSON.stringify({
          type: 'result',
          version: 'automation/1',
          requestId: forwardedReq.requestId,
          ok: true,
          outcome: 'verified',
          result: {
            docRev: '1',
            url: 'https://example.test',
            title: 'Docs',
            nodes: [{ role: 'button', name: 'Continue', backendDOMNodeId: 101 }],
          },
        })}\n`);

        const obsRes = await obsPromise;
        assert.equal(obsRes.ok, true);
        assert.equal(obsRes.data.items[0].ref, '@r1:0');

        // 4. approvalId is included in duplicate-requestId payload hash AND forwarded to broker onRequest.
        const mcpSock = makeMockSocket();
        serverConnHandler(mcpSock);
        mcpSock.emit('data', `${JSON.stringify({
          type: 'hello',
          version: 'automation/1',
          token,
          clientRole: 'mcp',
          clientId: 'mcp-client-1',
        })}\n`);

        mcpSock.emit('data', `${JSON.stringify({
          type: 'request',
          version: 'automation/1',
          requestId: 'req-apr-1',
          brokerEpoch: broker.brokerEpoch,
          operation: 'browser_file',
          taskId: task.taskId,
          taskGen: task.taskGen,
          arguments: { tabId: 7, ref: '@r1:0', url: 'https://example.test', files: ['/tmp/a.txt'] },
        })}\n`);
        await new Promise((r) => setTimeout(r, 15));
        const aprPrompt = mcpSock.written.find((m) => m.requestId === 'req-apr-1');
        assert.equal(aprPrompt.outcome, 'approval_required');
        assert.ok(aprPrompt.approvalId);

        // Same requestId with an added approvalId must be rejected as duplicate_request_id_mismatch.
        mcpSock.emit('data', `${JSON.stringify({
          type: 'request',
          version: 'automation/1',
          requestId: 'req-apr-1',
          brokerEpoch: broker.brokerEpoch,
          operation: 'browser_file',
          taskId: task.taskId,
          taskGen: task.taskGen,
          approvalId: aprPrompt.approvalId,
          arguments: { tabId: 7, ref: '@r1:0', url: 'https://example.test', files: ['/tmp/a.txt'] },
        })}\n`);
        await new Promise((r) => setTimeout(r, 15));
        const dupRes = mcpSock.written.at(-1);
        assert.equal(dupRes.ok, false);
        assert.equal(dupRes.errorCode, 'duplicate_request_id_mismatch');

        // Approving and re-sending with a fresh requestId + top-level approvalId forwards approvalId cleanly.
        const dec = broker.decideApproval({ approvalId: aprPrompt.approvalId, decision: 'allow' });
        assert.equal(dec.ok, true);
        const bhCountBeforeFile = bhSock.written.length;
        mcpSock.emit('data', `${JSON.stringify({
          type: 'request',
          version: 'automation/1',
          requestId: 'req-apr-2',
          brokerEpoch: broker.brokerEpoch,
          operation: 'browser_file',
          taskId: task.taskId,
          taskGen: task.taskGen,
          approvalId: aprPrompt.approvalId,
          arguments: { tabId: 7, ref: '@r1:0', url: 'https://example.test', files: ['/tmp/a.txt'] },
        })}\n`);
        await new Promise((r) => setTimeout(r, 15));
        const fileCdpReq = bhSock.written.slice(bhCountBeforeFile).find((m) => m.type === 'request' && m.arguments?.method === 'DOM.setFileInputFiles');
        assert.ok(fileCdpReq, 'Expected approved browser_file with top-level approvalId to dispatch DOM.setFileInputFiles');
        bhSock.emit('data', `${JSON.stringify({
          type: 'result',
          version: 'automation/1',
          requestId: fileCdpReq.requestId,
          ok: true,
          outcome: 'verified',
          result: {},
        })}\n`);
        await new Promise((r) => setTimeout(r, 15));
        const fileRes = mcpSock.written.find((m) => m.requestId === 'req-apr-2');
        assert.equal(fileRes?.ok, true);

        // 5. debugger_detached event immediately marks profile offline and revokes the affected task.
        broker.acquireTabLease('7', task.taskId);
        bhSock.emit('data', `${JSON.stringify({
          type: 'event',
          version: 'automation/1',
          event: 'debugger_detached',
          installationId: 'inst-real-1',
          tabId: 7,
          reason: 'canceled_by_user',
        })}\n`);
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(broker.extensionRegistry.resolveProfile().code, ERROR_CODES.PROFILE_OFFLINE);
        assert.equal(broker.getTask(task.taskId).state, TASK_STATES.REVOKED);
        assert.equal(broker.getTask(task.taskId).revokedReason, 'canceled_by_user');
      } finally {
        await broker.stop();
        shutdownDefaultAutomationBroker();
      }
    });
  });

  it('wires default createDefaultInspectPidPort through initDefaultAutomationBroker for 4-factor slot verification', async () => {
    await withTempDir('agy-default-slot-inspect-', async (tmp) => {
      const stateDir = path.join(tmp, 'state');
      const homeDir = path.join(tmp, 'home');
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });

      const chromeBin = path.join(tmp, 'chrome-default-bin');
      fs.writeFileSync(chromeBin, '#!/bin/sh\n', { mode: 0o755 });

      let psLine = '';
      const broker = await initDefaultAutomationBroker({
        stateDir,
        homeDir,
        enableIpc: false,
        platform: 'darwin',
        execFileImpl: async (file) => {
          if (file === 'lsof') return { stdout: 'p81234\n', stderr: '' };
          if (file === 'ps') return { stdout: psLine, stderr: '' };
          throw new Error(`Unexpected bin: ${file}`);
        },
      });
      try {
        const slot = broker.slotManager.createSlot({ id: 'daemon-slot-1', alias: 'Daemon Slot' });
        assert.equal(slot.ok, true);
        fs.writeFileSync(path.join(slot.slotDir, 'DevToolsActivePort'), '44411\n/devtools/browser/daemon-guid\n');
        psLine = `${chromeBin} --user-data-dir=${slot.slotDir} --remote-debugging-port=0 about:blank\n`;

        const inspected = await broker.slotManager.inspectPidPort({ pid: 81234, port: 44411 });
        assert.equal(inspected.ownsPort, true);
        assert.equal(inspected.executablePath, chromeBin);
        assert.equal(inspected.userDataDir, fs.realpathSync.native(slot.slotDir));
      } finally {
        await broker.stop();
        shutdownDefaultAutomationBroker();
      }
    });
  });

  it('restricts cli.* control ops to clientRole=cli and wires automation status / browser pair CLI to live broker', async () => {
    await withTempDir('agy-cli-live-pair-', async (tmp) => {
      const stateDir = path.join(tmp, 'state');
      const homeDir = path.join(tmp, 'home');
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });

      let serverConnHandler = null;
      const mockNetImpl = {
        createServer(onConn) {
          serverConnHandler = onConn;
          const srv = new EventEmitter();
          srv.listen = (_sockPath, cb) => { queueMicrotask(() => cb?.()); };
          srv.close = (cb) => { cb?.(); };
          return srv;
        },
      };
      const makeMockSocket = () => {
        const sock = new EventEmitter();
        sock.destroyed = false;
        sock.writable = true;
        sock.written = [];
        sock.write = (data) => { sock.written.push(JSON.parse(String(data).trim())); return true; };
        sock.destroy = () => {
          if (sock.destroyed) return;
          sock.destroyed = true;
          sock.writable = false;
          sock.emit('close');
        };
        return sock;
      };

      const broker = await initDefaultAutomationBroker({
        stateDir,
        homeDir,
        enableIpc: true,
        netImpl: mockNetImpl,
      });

      try {
        const token = fs.readFileSync(broker.getIpc().paths.tokenPath, 'utf8').trim();
        const bhSock = makeMockSocket();
        serverConnHandler(bhSock);
        bhSock.emit('data', `${JSON.stringify({ type: 'hello', version: 'automation/1', token, clientRole: 'browser_host', clientId: 'bh-cli-1' })}\n`);
        bhSock.emit('data', `${JSON.stringify({ type: 'hello', version: 'automation/1', installationId: 'inst-live-1', alias: 'Main Chrome', capabilities: { semanticSnapshot: true }, tabs: [] })}\n`);
        await new Promise((r) => setTimeout(r, 15));

        // 1. MCP roles MUST be refused for cli.* operations.
        for (const role of ['mcp_browser', 'mcp_computer']) {
          const mcpSock = makeMockSocket();
          serverConnHandler(mcpSock);
          mcpSock.emit('data', `${JSON.stringify({ type: 'hello', version: 'automation/1', token, clientRole: role, clientId: `cid-${role}` })}\n`);
          mcpSock.emit('data', `${JSON.stringify({ type: 'request', version: 'automation/1', requestId: `req-deny-${role}`, brokerEpoch: broker.brokerEpoch, operation: 'cli.status', arguments: {} })}\n`);
          await new Promise((r) => setTimeout(r, 15));
          const denied = mcpSock.written.find((m) => m.requestId === `req-deny-${role}`);
          assert.equal(denied?.ok, false);
          assert.equal(denied?.errorCode, ERROR_CODES.POLICY_BLOCKED);
        }

        // 2. Build an in-memory CLI IPC client adapter bridged directly to serverConnHandler.
        const createInMemoryCliClient = ({ clientRole = 'cli' } = {}) => {
          const sock = makeMockSocket();
          let seq = 0;
          const pending = new Map();
          const origWrite = sock.write;
          sock.write = (data) => {
            const parsed = JSON.parse(String(data).trim());
            origWrite(data);
            if (parsed.type === 'result' && pending.has(parsed.requestId)) {
              const res = pending.get(parsed.requestId);
              pending.delete(parsed.requestId);
              res(parsed);
            }
            return true;
          };
          serverConnHandler(sock);
          sock.emit('data', `${JSON.stringify({ type: 'hello', version: 'automation/1', token, clientRole, clientId: `cli-${Date.now()}-${Math.random().toString(16).slice(2, 6)}` })}\n`);
          return {
            async waitReady() { return { brokerEpoch: broker.brokerEpoch }; },
            async request(operation, args = {}) {
              const requestId = `cli-req-${++seq}`;
              return await new Promise((resolve) => {
                pending.set(requestId, resolve);
                sock.emit('data', `${JSON.stringify({ type: 'request', version: 'automation/1', requestId, brokerEpoch: broker.brokerEpoch, operation, arguments: args })}\n`);
              });
            },
            close() { sock.destroy(); },
          };
        };

        // 3. automation status surfaces live connected unpaired profile from broker.
        const statusRes = await handleAutomationCommand(['status'], {
          stateDir,
          homeDir,
          platform: 'darwin',
          createIpcClient: createInMemoryCliClient,
        });
        assert.equal(statusRes.ok, true);
        assert.equal(statusRes.brokerOnline, true);
        assert.equal(statusRes.browser.profiles.length, 1);
        assert.equal(statusRes.browser.profiles[0].installationId, 'inst-live-1');
        assert.equal(statusRes.browser.profiles[0].online, true);
        assert.equal(statusRes.browser.profiles[0].paired, false);

        // 4. browser pair auto-selects the single live profile and persists browser-profiles.json.
        const pairRes = await handleBrowserCommand(['pair', '--alias', 'Personal Chrome', '--default'], {
          stateDir,
          homeDir,
          platform: 'darwin',
          persistPrefs: false,
          createIpcClient: createInMemoryCliClient,
        });
        assert.equal(pairRes.ok, true);
        assert.equal(pairRes.defaultProfileId, 'inst-live-1');
        const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, 'automation', 'browser-profiles.json'), 'utf8'));
        assert.equal(persisted.defaultProfileId, 'inst-live-1');
        assert.equal(persisted.profiles['inst-live-1'].alias, 'Personal Chrome');

        // 5. computer permissions reports binary_missing when binary absent, and parses JSON when present.
        const missingPerm = await handleComputerCommand(['permissions'], { stateDir, homeDir, platform: 'darwin' });
        assert.equal(missingPerm.ok, false);
        assert.equal(missingPerm.error, 'binary_missing');
        const okPerm = await handleComputerCommand(['permissions'], {
          stateDir,
          homeDir,
          platform: 'darwin',
          fsImpl: { existsSync: () => true },
          execFileImpl: async () => ({ stdout: '{"status":"denied","accessibility":false,"screen_recording":false}', stderr: '' }),
        });
        assert.equal(okPerm.ok, true);
        assert.equal(okPerm.permissions.status, 'denied');
      } finally {
        await broker.stop();
        shutdownDefaultAutomationBroker();
      }
    });
  });
});
