import { defineRpc } from '../registry.mjs';
import { HISTORY_OPS } from '../../../shared/history-ipc.mjs';

for (const op of HISTORY_OPS) {
  defineRpc('history.' + op, {
    handler: async (payload, caller) => {
      const { handleHistoryRpc } = await import('../../services/history-index-service.mjs');
      return handleHistoryRpc(op, payload, caller);
    },
  });
}
