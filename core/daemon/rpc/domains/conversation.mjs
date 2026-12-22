import { isCascadeWriteActiveOrRecent } from '../../remote/cascade-lock.mjs';
import { conversationOptions, defineRpc } from '../registry.mjs';

defineRpc('conversation.subagentMetrics.get', {
  handler: async (payload) => {
    const { collectSubagentMetrics } = await import('../../services/subagent-metrics.mjs');
    return collectSubagentMetrics(payload);
  },
});
defineRpc('conversation.resumeState.get', {
  handler: async (payload) => {
    const cid = typeof payload.cascadeId === 'string' ? payload.cascadeId.trim() : '';
    if (cid && isCascadeWriteActiveOrRecent(cid)) {
      return { ok: true, cascadeId: cid, interrupted: false, active: true, reason: 'remote_write_active' };
    }
    const { collectResumeState } = await import('../../services/resume-detector.mjs');
    return collectResumeState(payload);
  },
});
defineRpc('conversation.backgroundTasks.get', {
  handler: async (payload, callerEntry) => {
    const { collectBackgroundTaskStates } = await import('../../services/bg-task-status.mjs');
    return collectBackgroundTaskStates(payload, conversationOptions(callerEntry));
  },
});
defineRpc('conversation.subchat.list', {
  handler: async (payload, callerEntry) => {
    const { listSubchatRelations } = await import('../../services/subchat-service.mjs');
    return listSubchatRelations(payload, conversationOptions(callerEntry));
  },
});
defineRpc('conversation.subchat.link', {
  handler: async (payload, callerEntry) => {
    const { linkSubchatRelations } = await import('../../services/subchat-service.mjs');
    return linkSubchatRelations(payload, conversationOptions(callerEntry));
  },
});
defineRpc('conversation.subchat.collect', {
  handler: async (payload, callerEntry) => {
    const { collectSubchatBriefs } = await import('../../services/subchat-service.mjs');
    return collectSubchatBriefs(payload, conversationOptions(callerEntry));
  },
});
defineRpc('conversation.maintOutcome.get', {
  handler: async (payload, callerEntry) => {
    const { getMaintenanceChatOutcome } = await import('../../services/git-remote-pr-service.mjs');
    return getMaintenanceChatOutcome(payload, conversationOptions(callerEntry));
  },
});
