/**
 * Automation Broker — Service Entrypoint & Singleton Helpers.
 * Composes real `createBrowserAdapter` + `createComputerAdapter` for daemon use
 * while keeping `createAutomationBroker` fully injectable for unit tests.
 * L2 Daemon module: pure Node built-ins + L1/L2 modules only.
 */
import path from 'node:path';
import { HOME, STATE_DIR } from '../../env.mjs';
import { normalizeCapabilities } from '../../../shared/automation-protocol.mjs';
import { createApprovalStore } from './approvals.mjs';
import { createAutomationBroker as createRawAutomationBroker } from './broker.mjs';
import { createBrowserAdapter, createDefaultSlotCdpClient } from './browser/cdp.mjs';
import { createExtensionRegistry } from './browser/extension.mjs';
import { createDefaultInspectPidPort, createSlotManager } from './browser/slots.mjs';
import { createComputerAdapter } from './computer/actions.mjs';
import { createCuaRuntimeSupervisor, createDefaultCuaDriverClient } from './computer/runtime.mjs';
import { createGrantStore, normalizeAppKey, normalizeOrigin } from './grants.mjs';
import { createAutomationIpcServer } from './ipc.mjs';
import { classifyAction, isPrivateOrAuthenticatedOrigin } from './policy.mjs';
import { createPreviewHub } from './preview.mjs';
import { createStopController } from './stop.mjs';

let defaultBroker = null;
let defaultBrokerInitPromise = null;

export function wireBrowserHostIpc(ipc, { broker, extensionRegistry } = {}) {
  const clientToInstall = new Map();

  const handleDetachOrRevoke = ({ taskId = null, tabId = null, reason = 'extension_revoked' } = {}) => {
    if (!broker) return;
    if (taskId) {
      void broker.stopTask(taskId, reason);
      return;
    }
    if (tabId !== null && tabId !== undefined) {
      const lease = broker.grants?.getTabLease?.(String(tabId));
      if (lease?.taskId) {
        void broker.stopTask(lease.taskId, reason);
        return;
      }
    }
    void broker.stopAll(reason);
  };

  if (typeof extensionRegistry?.setDetachRevokeHandler === 'function') {
    extensionRegistry.setDetachRevokeHandler(handleDetachOrRevoke);
  }

  if (!ipc || typeof ipc.setHandlers !== 'function') {
    return { wired: false, handleDetachOrRevoke };
  }

  ipc.setHandlers({
    onBrowserHostHello(conn, msg) {
      if (!extensionRegistry || !msg || typeof msg !== 'object') return;
      const installationId = typeof msg.installationId === 'string' ? msg.installationId.trim() : '';
      if (!installationId) return;
      const reg = extensionRegistry.registerConnection({
        installationId,
        clientId: conn.clientId,
        transport: {
          send: (envelope) => ipc.sendToClient(conn.clientId, envelope),
        },
        capabilities: msg.capabilities || {},
        tabs: Array.isArray(msg.tabs) ? msg.tabs : [],
        alias: msg.alias || '',
        extensionId: msg.extensionId || '',
      });
      if (reg.ok) {
        clientToInstall.set(conn.clientId, { installationId, connectionGen: reg.connectionGen });
      }
    },
    onClientResult(_conn, msg) {
      extensionRegistry?.handleCommandResult?.(msg);
    },
    onClientEvent(conn, msg) {
      if (!msg || typeof msg !== 'object') return;
      const mapped = clientToInstall.get(conn.clientId);
      const installationId = String(msg.installationId || mapped?.installationId || conn.installationId || '');
      const enriched = installationId ? { ...msg, installationId } : msg;
      if (extensionRegistry?.handleExtensionEvent) {
        extensionRegistry.handleExtensionEvent(enriched);
        return;
      }
      if (enriched.event === 'debugger_detached' || enriched.type === 'revoke' || enriched.event === 'revoke_automation') {
        handleDetachOrRevoke({
          taskId: enriched.taskId || null,
          tabId: enriched.tabId ?? null,
          reason: String(enriched.reason || enriched.event || 'extension_revoked'),
        });
      }
    },
    onClientDisconnect(conn) {
      const mapped = clientToInstall.get(conn.clientId);
      clientToInstall.delete(conn.clientId);
      const installationId = mapped?.installationId || conn.installationId || '';
      if (installationId && extensionRegistry) {
        extensionRegistry.disconnectConnection(
          installationId,
          mapped?.connectionGen
            ? { connectionGen: mapped.connectionGen, reason: 'browser_host_disconnected' }
            : { reason: 'browser_host_disconnected' },
        );
      } else if (conn.clientRole === 'browser_host') {
        handleDetachOrRevoke({ reason: 'browser_host_disconnected' });
      }
    },
  });

  return { wired: true, handleDetachOrRevoke };
}

export function createComposedBrowserAdapter({
  stateDir = STATE_DIR,
  extensionRegistry = null,
  slotManager = null,
  createSlotCdpClient = createDefaultSlotCdpClient,
  inspectPidPort = null,
  execFileImpl,
  fsImpl,
  platform = process.platform,
  now = () => Date.now(),
} = {}) {
  const effectiveSlotClientFactory = typeof createSlotCdpClient === 'function'
    ? createSlotCdpClient
    : createDefaultSlotCdpClient;
  const extReg = extensionRegistry || createExtensionRegistry({
    stateFile: path.join(stateDir, 'automation', 'browser-profiles.json'),
    ...(fsImpl ? { fsImpl } : {}),
    now,
  });
  const slots = slotManager || createSlotManager({
    appDataDir: stateDir,
    ...(inspectPidPort ? { inspectPidPort } : {}),
    ...(execFileImpl ? { execFileImpl } : {}),
    ...(fsImpl ? { fsImpl } : {}),
    platform,
    now,
  });
  const raw = createBrowserAdapter({
    extensionRegistry: extReg,
    slotManager: slots,
    createSlotCdpClient: effectiveSlotClientFactory,
    now,
  });

  return {
    extensionRegistry: extReg,
    slotManager: slots,
    diagnosticsStore: raw.diagnosticsStore,
    slotClientFactory: raw.slotClientFactory,
    execute(operation, args = {}, ctx = {}) {
      const op = typeof operation === 'string' && operation.startsWith('browser_')
        ? operation.slice('browser_'.length)
        : operation;
      return raw.execute(op, args, ctx);
    },
    inspectTarget(operation, args = {}, ctx = {}) {
      return raw.inspectTarget ? raw.inspectTarget(operation, args, ctx) : null;
    },
    getCapabilities() {
      const onlineProfiles = extReg.listProfiles().filter((p) => p.online && p.paired);
      if (onlineProfiles.length > 0) {
        return normalizeCapabilities(onlineProfiles[0].capabilities || {});
      }
      return normalizeCapabilities({
        semanticSnapshot: true,
        fullAX: true,
        trustedInput: true,
        backgroundInput: true,
        backgroundCapture: true,
        fileAssignment: true,
        console: true,
        network: true,
        foregroundRequired: false,
      });
    },
    async onRevokeTask(revokedTaskIds, reason) {
      return await raw.onRevokeTask(revokedTaskIds, reason);
    },
    async onRevokeAll(reason, revokedTaskIds) {
      const res = await raw.onRevokeAll(reason, revokedTaskIds);
      for (const s of slots.listSlots()) {
        if (s.running) slots.stopSlot(s.id);
      }
      return res;
    },
  };
}

export function createComposedComputerAdapter({
  stateDir = STATE_DIR,
  homeDir = HOME,
  env = process.env,
  platform = process.platform,
  cuaRuntime = null,
  driverClient = null,
  fsImpl,
  netImpl,
} = {}) {
  const runtime = cuaRuntime || createCuaRuntimeSupervisor({
    stateDir,
    homeDir,
    env,
    platform,
    ...(fsImpl ? { fsImpl } : {}),
  });
  const effectiveDriverClient = driverClient || createDefaultCuaDriverClient({
    sockPath: runtime.sockPath || runtime.getState().sockPath,
    pinnedVersion: runtime.pinnedVersion,
    ...(netImpl ? { netImpl } : {}),
  });
  const raw = createComputerAdapter({
    runtime,
    driverClient: effectiveDriverClient,
  });

  return {
    runtime,
    driverClient: effectiveDriverClient,
    identity: raw.identity,
    capturePreviewFrame: raw.capturePreviewFrame,
    execute(operation, args = {}) {
      return raw.dispatch(operation, args);
    },
    getCapabilities() {
      const active = Boolean(driverClient || runtime.getState().expectedPid || runtime.readRecordedPid());
      return {
        fullAX: active,
        trustedInput: active,
        foregroundRequired: false,
      };
    },
    async onRevokeTask() {
      effectiveDriverClient.abortAll?.();
      if (runtime.getState().expectedPid || runtime.readRecordedPid()) {
        await runtime.revokeAll({ fallbackStopOnFailure: true });
      }
    },
    async onRevokeAll() {
      effectiveDriverClient.abortAll?.();
      if (runtime.getState().expectedPid || runtime.readRecordedPid()) {
        await runtime.revokeAll({ fallbackStopOnFailure: true });
      }
    },
  };
}

export function createAutomationBroker(opts = {}) {
  const broker = createRawAutomationBroker(opts);
  const extReg = opts.browserAdapter?.extensionRegistry || opts.extensionRegistry || null;
  const slotMgr = opts.browserAdapter?.slotManager || opts.slotManager || null;
  if (extReg) {
    wireBrowserHostIpc(null, { broker, extensionRegistry: extReg });
  }
  if (!opts.onCliRequest && typeof broker.setCliRequestHandler === 'function') {
    broker.setCliRequestHandler((msg) => {
      const reg = broker.extensionRegistry || extReg;
      const slots = broker.slotManager || slotMgr;
      const op = String(msg?.operation || '');
      const args = msg?.arguments && typeof msg.arguments === 'object' ? msg.arguments : {};
      if (op === 'cli.status') {
        return {
          ok: true,
          outcome: 'verified',
          status: broker.getStatus(),
          browser: {
            profiles: reg ? reg.listProfiles() : [],
            defaultProfileId: reg ? reg.getDefaultProfileId() : null,
            slots: slots ? slots.listSlots() : [],
          },
        };
      }
      if (op === 'cli.browser.pair') {
        if (!reg) {
          return { ok: false, outcome: 'refused', errorCode: 'extension_registry_unavailable', code: 'extension_registry_unavailable' };
        }
        const action = String(args.action || 'pair');
        const installationId = args.installationId ?? args.profileId;
        let res;
        if (action === 'unpair') {
          res = { ok: true, unpaired: reg.unpairProfile(installationId), installationId };
        } else if (action === 'setDefault') {
          res = reg.setDefaultProfile(installationId ?? null);
        } else {
          res = reg.pairProfile(installationId, {
            alias: String(args.alias || ''),
            setDefault: Boolean(args.setDefault),
          });
        }
        return {
          ...res,
          ok: Boolean(res?.ok),
          outcome: res?.ok ? 'verified' : 'refused',
          profiles: reg.listProfiles(),
          defaultProfileId: reg.getDefaultProfileId(),
        };
      }
      return {
        ok: false,
        outcome: 'refused',
        errorCode: 'unknown_operation',
        code: 'unknown_operation',
        message: `Unsupported CLI automation operation: ${op}`,
      };
    });
  }
  const rawStart = broker.start;
  broker.start = async () => {
    const res = await rawStart();
    const ipc = broker.getIpc();
    if (ipc) {
      wireBrowserHostIpc(ipc, {
        broker,
        extensionRegistry: broker.extensionRegistry || extReg,
      });
    }
    return res;
  };
  return broker;
}

export async function initDefaultAutomationBroker(opts = {}) {
  if (defaultBroker) return defaultBroker;
  if (defaultBrokerInitPromise) return defaultBrokerInitPromise;
  defaultBrokerInitPromise = (async () => {
    const stateDir = opts.stateDir || STATE_DIR;
    const homeDir = opts.homeDir || HOME;
    const browserAdapter = opts.browserAdapter !== undefined
      ? opts.browserAdapter
      : createComposedBrowserAdapter({
        stateDir,
        extensionRegistry: opts.extensionRegistry,
        slotManager: opts.slotManager,
        createSlotCdpClient: opts.createSlotCdpClient,
        inspectPidPort: opts.inspectPidPort,
        execFileImpl: opts.execFileImpl,
        fsImpl: opts.fsImpl,
        platform: opts.platform,
        now: opts.now,
      });
    const computerAdapter = opts.computerAdapter !== undefined
      ? opts.computerAdapter
      : createComposedComputerAdapter({
        stateDir,
        homeDir,
        env: opts.env,
        platform: opts.platform,
        cuaRuntime: opts.cuaRuntime,
        driverClient: opts.computerDriverClient,
        fsImpl: opts.fsImpl,
        netImpl: opts.netImpl,
      });
    const broker = createAutomationBroker({
      ...opts,
      stateDir,
      homeDir,
      browserAdapter,
      computerAdapter,
    });
    broker.browserAdapter = browserAdapter;
    broker.computerAdapter = computerAdapter;
    broker.extensionRegistry = browserAdapter?.extensionRegistry || opts.extensionRegistry || null;
    broker.slotManager = browserAdapter?.slotManager || opts.slotManager || null;
    broker.cuaRuntime = computerAdapter?.runtime || opts.cuaRuntime || null;

    if (browserAdapter) broker.stopController.registerAdapter('browser', browserAdapter);
    if (computerAdapter) broker.stopController.registerAdapter('computer', computerAdapter);

    await broker.start();
    defaultBroker = broker;
    defaultBrokerInitPromise = null;
    return broker;
  })().catch((err) => {
    defaultBrokerInitPromise = null;
    throw err;
  });
  return defaultBrokerInitPromise;
}

export function getDefaultAutomationBroker() {
  return defaultBroker;
}

export function shutdownDefaultAutomationBroker() {
  const cur = defaultBroker;
  defaultBroker = null;
  defaultBrokerInitPromise = null;
  cur?.stopSync?.();
}

export {
  createApprovalStore,
  createAutomationIpcServer,
  createBrowserAdapter,
  createComputerAdapter,
  createCuaRuntimeSupervisor,
  createDefaultCuaDriverClient,
  createDefaultInspectPidPort,
  createDefaultSlotCdpClient,
  createExtensionRegistry,
  createGrantStore,
  createPreviewHub,
  createSlotManager,
  createStopController,
  classifyAction,
  isPrivateOrAuthenticatedOrigin,
  normalizeAppKey,
  normalizeOrigin,
};
