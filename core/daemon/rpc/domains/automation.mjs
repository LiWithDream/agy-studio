/**
 * Canonical Automation Broker RPC Domain (`automation.*`, 15 actions).
 * Registered in `core/daemon/rpc/dispatch.mjs` with full `assertContractParity()` compliance.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HOME, STATE_DIR } from '../../env.mjs';
import { loadStudioPrefs, saveStudioPrefsAsync } from '../../prefs-bundle.mjs';
import { isSafeAutomationId } from '../../../shared/automation-protocol.mjs';
import { isPathInsideDir } from '../../../shared/platform-paths.mjs';
import { getDefaultAutomationBroker } from '../../services/automation/index.mjs';
import { createExtensionRegistry } from '../../services/automation/browser/extension.mjs';
import { createSlotManager } from '../../services/automation/browser/slots.mjs';
import {
  getRuntimeStatus,
  installRuntimeBinary,
} from '../../services/automation/browser/runtime-binaries.mjs';
import {
  PINNED_CUA_DRIVER_VERSION,
  resolveStudioCuaPaths,
} from '../../services/automation/computer/runtime.mjs';
import {
  isBrowserPluginInstalled,
  isComputerUsePluginInstalled,
  reconcileAutomationPlugins,
  syncBrowserPlugin,
  syncComputerUsePlugin,
} from '../../services/automation/plugins.mjs';
import { runBrowserMigration, runComputerSetup } from '../../../../studio/automation-cli.mjs';
import { defineServiceRpc } from '../registry.mjs';

export const AUTOMATION_RPC_ACTIONS = Object.freeze([
  'automation.status.get',
  'automation.task.stop',
  'automation.task.stopAll',
  'automation.approval.decide',
  'automation.takeover.resume',
  'automation.preview.get',
  'automation.browser.pair',
  'automation.browserSlots.list',
  'automation.browserSlots.save',
  'automation.browserSlots.delete',
  'automation.browserRuntime.status',
  'automation.browserRuntime.install',
  'automation.browser.migrate',
  'automation.plugins.sync',
  'automation.computer.setup',
]);

const RESERVED_SLOT_IDS = new Set(['personal', 'default', 'system']);

function resolveContext(opts = {}) {
  const stateDir = opts.stateDir || STATE_DIR;
  const homeDir = opts.homeDir || HOME;
  const platform = opts.platform || process.platform;
  const fsImpl = opts.fsImpl || fs;
  const broker = opts.broker !== undefined ? opts.broker : getDefaultAutomationBroker();
  const pluginOpts = {
    ...(opts.pluginsDir ? { pluginsDir: opts.pluginsDir } : {}),
    ...(opts.pluginSrcDir ? { pluginSrcDir: opts.pluginSrcDir } : {}),
    ...(opts.nodePathResolver ? { nodePathResolver: opts.nodePathResolver } : {}),
    ...(opts.nodeExecPath ? { nodeExecPath: opts.nodeExecPath } : {}),
  };
  const prefsOpts = opts.studioPrefsFile ? { studioPrefsFile: opts.studioPrefsFile } : { stateDir };
  return { stateDir, homeDir, platform, fsImpl, broker, pluginOpts, prefsOpts };
}

function getExtensionRegistry(ctx) {
  if (ctx.broker?.extensionRegistry) return ctx.broker.extensionRegistry;
  return createExtensionRegistry({
    stateFile: path.join(ctx.stateDir, 'automation', 'browser-profiles.json'),
    fsImpl: ctx.fsImpl,
  });
}

function getSlotManager(ctx) {
  if (ctx.broker?.slotManager) return ctx.broker.slotManager;
  return createSlotManager({
    appDataDir: ctx.stateDir,
    fsImpl: ctx.fsImpl,
    platform: ctx.platform,
  });
}

function toPersistedSlot(s) {
  return {
    id: s.id,
    alias: s.alias,
    proxyServer: s.proxyServer,
    proxyRequired: s.proxyRequired,
    ...(s.mode !== undefined ? { mode: s.mode } : {}),
    ...(s.engine !== undefined ? { engine: s.engine } : {}),
    ...(s.idleTimeoutMs !== undefined ? { idleTimeoutMs: s.idleTimeoutMs } : {}),
  };
}

async function persistPrefsPatch(ctx, patch, opts = {}) {
  if (opts.persistPrefs === false) return null;
  try {
    return await saveStudioPrefsAsync(patch, ctx.prefsOpts);
  } catch {
    return null;
  }
}

export async function handleAutomationRpc(action, payload = {}, opts = {}) {
  const ctx = resolveContext(opts);
  const input = payload && typeof payload === 'object' ? payload : {};

  switch (action) {
    case 'automation.status.get': {
      const prefs = opts.studioPrefs || loadStudioPrefs(ctx.prefsOpts);
      const extReg = getExtensionRegistry(ctx);
      const slotMgr = getSlotManager(ctx);
      return {
        ok: true,
        brokerRunning: Boolean(ctx.broker),
        status: ctx.broker ? ctx.broker.getStatus() : null,
        plugins: {
          browser: {
            enabled: Boolean(prefs.browserPluginEnabled),
            installed: isBrowserPluginInstalled(ctx.pluginOpts),
          },
          computerUse: {
            enabled: Boolean(prefs.computerUsePluginEnabled),
            installed: isComputerUsePluginInstalled(ctx.pluginOpts),
          },
        },
        browser: {
          profiles: extReg.listProfiles(),
          defaultProfileId: extReg.getDefaultProfileId(),
          slots: slotMgr.listSlots(),
        },
        computer: {
          mode: prefs.cuaRuntime?.mode || 'bounded',
          pinnedDriverVersion: PINNED_CUA_DRIVER_VERSION,
          paths: resolveStudioCuaPaths({ stateDir: ctx.stateDir, homeDir: ctx.homeDir, platform: ctx.platform }),
        },
      };
    }

    case 'automation.task.stop': {
      if (!ctx.broker) return { ok: false, error: 'broker_not_running' };
      if (!input.taskId || typeof input.taskId !== 'string') {
        return { ok: false, error: 'invalid_task_id', message: 'taskId is required' };
      }
      return ctx.broker.stopTask(input.taskId, input.reason || 'user_stop');
    }

    case 'automation.task.stopAll': {
      if (!ctx.broker) return { ok: false, error: 'broker_not_running' };
      return ctx.broker.stopAll(input.reason || 'emergency_stop');
    }

    case 'automation.approval.decide': {
      if (!ctx.broker) return { ok: false, error: 'broker_not_running' };
      return ctx.broker.decideApproval({
        approvalId: input.approvalId,
        decision: input.decision,
        allowForTask: Boolean(input.allowForTask),
      });
    }

    case 'automation.takeover.resume': {
      if (!ctx.broker) return { ok: false, error: 'broker_not_running' };
      if (!input.taskId || typeof input.taskId !== 'string') {
        return { ok: false, error: 'invalid_task_id', message: 'taskId is required' };
      }
      return ctx.broker.resumeTakeover(input.taskId, {
        localConfirm: input.localConfirm,
        source: input.source || 'local',
        local: input.local,
      });
    }

    case 'automation.preview.get': {
      if (!ctx.broker) return { ok: false, error: 'broker_not_running' };
      const taskId = typeof input.taskId === 'string' ? input.taskId : '';
      return {
        ok: true,
        taskId: taskId || null,
        frame: taskId ? ctx.broker.getLatestPreview(taskId) : null,
      };
    }

    case 'automation.browser.pair': {
      const extReg = getExtensionRegistry(ctx);
      const op = input.action || 'pair';
      const installationId = input.installationId ?? input.profileId;
      let res;
      if (op === 'unpair') {
        const removed = extReg.unpairProfile(installationId);
        res = { ok: true, unpaired: removed, installationId };
      } else if (op === 'setDefault') {
        res = extReg.setDefaultProfile(installationId ?? null);
      } else {
        res = extReg.pairProfile(installationId, {
          alias: input.alias || '',
          setDefault: Boolean(input.setDefault),
        });
      }
      if (!res?.ok) return res;
      const profiles = extReg.listProfiles();
      const defaultProfileId = extReg.getDefaultProfileId() || '';
      await persistPrefsPatch(
        ctx,
        {
          browserProfiles: profiles.filter((p) => p.paired).map((p) => ({
            installationId: p.installationId,
            alias: p.alias,
            paired: true,
          })),
          browserDefaultProfileId: defaultProfileId,
        },
        opts,
      );
      return { ...res, profiles, defaultProfileId };
    }

    case 'automation.browserSlots.list': {
      const slotMgr = getSlotManager(ctx);
      return { ok: true, slots: slotMgr.listSlots(), slotsRoot: slotMgr.slotsRoot };
    }

    case 'automation.browserSlots.save': {
      const slotMgr = getSlotManager(ctx);
      const res = slotMgr.createSlot({
        id: input.id,
        alias: input.alias,
        proxyServer: input.proxyServer,
        proxyRequired: Boolean(input.proxyRequired),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(input.engine !== undefined ? { engine: input.engine } : {}),
        ...(input.idleTimeoutMs !== undefined ? { idleTimeoutMs: input.idleTimeoutMs } : {}),
      });
      if (!res?.ok) return res;
      const slots = slotMgr.listSlots();
      await persistPrefsPatch(
        ctx,
        { browserSlots: slots.map(toPersistedSlot) },
        opts,
      );
      return { ...res, slots };
    }

    case 'automation.browserSlots.delete': {
      const id = String(input.id || '').trim();
      if (!isSafeAutomationId(id) || RESERVED_SLOT_IDS.has(id.toLowerCase())) {
        return { ok: false, code: 'invalid_slot_id', message: `Invalid or reserved slot ID: ${id}` };
      }
      const slotMgr = getSlotManager(ctx);
      const targetDir = path.resolve(slotMgr.slotsRoot, id);
      if (!isPathInsideDir(slotMgr.slotsRoot, targetDir, { platform: ctx.platform })) {
        return { ok: false, code: 'invalid_slot_id', message: 'Slot path escapes slotsRoot' };
      }
      slotMgr.stopSlot(id);
      await slotMgr.waitForSlotStopped?.(id);
      const existed = ctx.fsImpl.existsSync(targetDir);
      if (existed) {
        ctx.fsImpl.rmSync(targetDir, { recursive: true, force: true });
      }
      const slots = slotMgr.listSlots();
      await persistPrefsPatch(
        ctx,
        { browserSlots: slots.map(toPersistedSlot) },
        opts,
      );
      return { ok: true, id, deleted: existed, slots };
    }

    case 'automation.browserRuntime.status': {
      return getRuntimeStatus({
        stateDir: ctx.stateDir,
        platform: ctx.platform,
        fsImpl: ctx.fsImpl,
      });
    }

    case 'automation.browserRuntime.install': {
      const engine = typeof input.engine === 'string'
        ? input.engine.trim()
        : (typeof input.runtime === 'string' ? input.runtime.trim() : '');
      return installRuntimeBinary({
        engine,
        stateDir: ctx.stateDir,
        platform: ctx.platform,
        fsImpl: ctx.fsImpl,
        force: Boolean(input.force),
      });
    }

    case 'automation.browser.migrate': {
      return runBrowserMigration({
        apply: Boolean(input.apply),
        rollbackDir: typeof input.rollbackDir === 'string' ? input.rollbackDir : '',
        homeDir: ctx.homeDir,
        stateDir: ctx.stateDir,
        platform: ctx.platform,
        fsImpl: ctx.fsImpl,
        execFileSyncImpl: opts.execFileSyncImpl,
      });
    }

    case 'automation.plugins.sync': {
      if (input.target === 'browser') {
        return syncBrowserPlugin({ remove: Boolean(input.remove) }, ctx.pluginOpts);
      }
      if (input.target === 'computer' || input.target === 'computer-use') {
        return syncComputerUsePlugin({ remove: Boolean(input.remove) }, ctx.pluginOpts);
      }
      const prefs = input.prefs && typeof input.prefs === 'object'
        ? input.prefs
        : (opts.studioPrefs || loadStudioPrefs(ctx.prefsOpts));
      return reconcileAutomationPlugins(prefs, ctx.pluginOpts);
    }

    case 'automation.computer.setup': {
      return runComputerSetup({
        apply: Boolean(input.apply),
        mode: input.mode || 'bounded',
        allowedApps: Array.isArray(input.allowedApps) ? input.allowedApps : [],
        doctor: Boolean(input.doctor),
        homeDir: ctx.homeDir,
        stateDir: ctx.stateDir,
        platform: ctx.platform,
        sessionContext: input.sessionContext,
        userId: input.userId || '',
        fsImpl: ctx.fsImpl,
        execFileImpl: opts.execFileImpl,
      });
    }

    default:
      return { ok: false, error: `unsupported_automation_action:${action}` };
  }
}

for (const action of AUTOMATION_RPC_ACTIONS) {
  defineServiceRpc(action, (canonicalName, payload) => handleAutomationRpc(canonicalName, payload));
}
