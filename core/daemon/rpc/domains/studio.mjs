import fs from 'node:fs';
import { ANTIGRAVITY_BRAIN_DIR, PENDING_HOST_SEED_FILE, UUID_RE } from '../../env.mjs';
import { readTranscriptSnapshot, transcriptPaths } from '../../stores/transcript-store.mjs';
import { collectOverviewSnapshotAsync } from '../../overview-catalog.mjs';
import { loadStudioPrefs, saveStudioPrefsAsync, saveUiPrefsAsync } from '../../prefs-bundle.mjs';
import { conversationOptions, defineRpc, defineLazyService } from '../registry.mjs';

defineRpc('studio.uiPrefs.save', { handler: async (payload) => await saveUiPrefsAsync(payload), effects: ['bundle:reinject'] });
defineRpc('studio.hostSeed.clear', {
  handler: () => {
    try {
      fs.rmSync(PENDING_HOST_SEED_FILE, { force: true });
    } catch {}
    return { ok: true };
  },
  effects: ['bundle'],
});
defineRpc('studio.prefs.get', { handler: () => ({ ok: true, prefs: loadStudioPrefs() }) });
defineRpc('studio.prefs.save', { handler: async (payload) => await saveStudioPrefsAsync(payload), effects: ['bundle:reinject'] });
defineRpc('studio.planDigest.get', {
  handler: async (payload) => {
    const { getPlanDigest } = await import('../../services/plan-digest-service.mjs');
    return getPlanDigest(payload);
  },
});
defineRpc('studio.overview.get', { handler: (payload) => collectOverviewSnapshotAsync(payload) });

function latestReplyBrief(cid, formatBrief) {
  if (typeof cid !== 'string' || !UUID_RE.test(cid)) return '';
  const paths = transcriptPaths(cid, { brainDir: ANTIGRAVITY_BRAIN_DIR });
  for (const file of [paths.compact, paths.full]) {
    const tail = readTranscriptSnapshot(file, { maxBytes: 32 * 1024, maxLines: 32 });
    const reply = tail?.entries.findLast(row =>
      (row.type === 'PLANNER_RESPONSE' || row.type === 'MODEL_RESPONSE') &&
      (!row.source || row.source === 'MODEL' || row.source === 'ASSISTANT') &&
      !row.toolCalls?.length && typeof row.content === 'string' && row.content.trim());
    if (reply) return formatBrief(reply.content);
  }
  return '';
}

function desktopInboxItem(item, isRemote, briefFor) {
  const { id, kind, cid, title, summary, meta } = item;
  const eligible = (action) => !isRemote && item.actions.some(({ id }) => id === action);
  return {
    id, kind, cid, rootCid: meta.rootCid || item.parentCid || cid,
    projectId: isRemote ? '' : meta.projectId || '',
    remoteHostId: isRemote ? item.hostId : '', isRemote, readOnly: isRemote,
    title, summary, waitingStepSha: meta.waitingStepHash || '',
    ...(!isRemote && kind === 'landable' ? {
      updatedAt: item.updatedAt, deliverableSummary: briefFor(cid) || item.deliverableSummary,
    } : {}),
    ...(!isRemote ? { worktreePath: item.worktreePath, branch: item.branch } : {}),
    actionEligibility: {
      jump: eligible('jump'), receipt: eligible('receipt'), review: eligible('review'),
      land: eligible('land'), dismiss: eligible('dismiss'),
    },
  };
}

defineRpc('studio.inbox.get', {
  handler: async (payload, caller) => {
    const { buildDecisionInbox, VALID_INBOX_KINDS } = await import('../../services/inbox-service.mjs');
    const { formatDeliverableBrief } = await import('../../services/inbox-git-scan.mjs');
    const inbox = await buildDecisionInbox({
      force: false, projectId: payload?.projectId, liveConversations: payload?.liveConversations,
    }, { ...conversationOptions(caller), desktop: true });
    if (!inbox.ok) return inbox;

    const briefs = new Map();
    const briefFor = cid => {
      if (!briefs.has(cid)) briefs.set(cid, latestReplyBrief(cid, formatDeliverableBrief));
      return briefs.get(cid);
    };
    const reportCids = Array.isArray(payload?.reportCids) ? payload.reportCids.slice(0, 8) : null;
    const briefByCid = {};
    for (const cid of reportCids || []) {
      const brief = briefFor(cid);
      if (brief) briefByCid[cid] = brief;
    }

    // Remote running indicators belong to the UDS feed only. Local counts retain their original meaning.
    const remote = inbox.remoteItems.filter(item => VALID_INBOX_KINDS.has(item.kind));
    return {
      ok: true, schemaVersion: inbox.schema, generatedAt: inbox.generatedAt,
      ...(reportCids ? { briefByCid } : {}),
      items: [
        ...inbox.items.map(item => desktopInboxItem(item, false, briefFor)),
        ...remote.map(item => desktopInboxItem(item, true)),
      ],
      counts: inbox.counts, coverage: { ...inbox.coverage, remoteCount: remote.length },
    };
  },
});

defineRpc('studio.usage.get', {
  handler: async (payload) => {
    const { collectUsageStatsAsync } = await import('../../services/usage-service.mjs');
    return collectUsageStatsAsync(payload);
  },
});

defineLazyService(
  ['studio.version.get', 'studio.update.check', 'studio.update.start', 'studio.update.get'],
  () => import('../../services/update-service.mjs'), 'handleStudioUpdateRpc'
);

defineLazyService(
  ['studio.appearance.get', 'studio.appearance.upload', 'studio.appearance.clear'],
  () => import('../../services/appearance-service.mjs'), 'handleAppearanceRpc'
);

defineLazyService(['studio.fastIo.sync'], () => import('../../services/fast-io-service.mjs'), 'handleFastIoRpc');

defineLazyService(
  ['studio.guidelines.get', 'studio.guidelines.undo'],
  () => import('../../services/memory-rules-service.mjs'), 'handleWorkingGuidelinesRpc'
);

defineLazyService(
  ['studio.modelState.get', 'studio.modelState.setExecutor', 'studio.modelState.setLock'],
  () => import('../../services/session-model-service.mjs'), 'handleSessionModelRpc'
);
