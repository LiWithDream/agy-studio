import { assertContractParity, resolveRpc } from './registry.mjs';
import { runRpcEffects } from './effects.mjs';
import './domains/studio.mjs';
import './domains/project.mjs';
import './domains/host.mjs';
import './domains/git.mjs';
import './domains/conversation.mjs';
import './domains/opus.mjs';
import './domains/compact.mjs';
import './domains/anchors.mjs';
import './domains/history.mjs';
import './domains/remote.mjs';
import './domains/automation.mjs';

assertContractParity();

export function createRpcDispatcher({ resolve = resolveRpc, runEffects = runRpcEffects } = {}) {
  return async function dispatchRpc({ reqId, action, payload }, callerEntry = null) {
    const entry = typeof action === 'string' ? resolve(action) : undefined;
    if (!entry) {
      return { reqId, result: { ok: false, error: 'unknown_action', action } };
    }
    try {
      const input = payload || {};
      const result = await entry.handler(input, callerEntry);
      await runEffects(entry.effects, { payload: input, callerEntry, result });
      return { reqId, result };
    } catch (err) {
      return {
        reqId,
        result: { ok: false, error: err?.code || 'rpc_error', message: String(err?.message || err) },
      };
    }
  };
}

export const dispatchRpc = createRpcDispatcher();
