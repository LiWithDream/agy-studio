import fs from 'node:fs';
import { PENDING_HOST_SEED_FILE } from '../../env.mjs';
import { collectOverviewSnapshotAsync } from '../../overview-skills.mjs';
import { loadStudioPrefs, saveStudioPrefsAsync, saveUiPrefsAsync } from '../../prefs-bundle.mjs';
import { defineRpc, defineServiceRpc } from '../registry.mjs';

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
defineRpc('studio.overview.get', { handler: (payload) => collectOverviewSnapshotAsync(payload) });
defineRpc('studio.usage.get', {
  handler: async (payload) => {
    const { collectUsageStatsAsync } = await import('../../../../studio/daemon/usage-service.mjs');
    return collectUsageStatsAsync(payload);
  },
});

async function handleUpdate(action, payload) {
  const { handleStudioUpdateRpc } = await import('../../../../studio/daemon/update-service.mjs');
  return handleStudioUpdateRpc(action, payload);
}

for (const name of ['studio.version.get', 'studio.update.check', 'studio.update.start', 'studio.update.get']) {
  defineServiceRpc(name, handleUpdate);
}

async function handleAppearance(action, payload) {
  const { handleAppearanceRpc } = await import('../../../../studio/daemon/appearance-service.mjs');
  return handleAppearanceRpc(action, payload);
}

for (const name of ['studio.appearance.get', 'studio.appearance.upload', 'studio.appearance.clear']) {
  defineServiceRpc(name, handleAppearance);
}
