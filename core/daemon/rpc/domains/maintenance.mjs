import { getAuthorizedProjectDirs } from '../../worktrees.mjs';
import { defineServiceRpc } from '../registry.mjs';

async function handleMaintenance(action, payload, callerEntry) {
  const { handleMaintenanceRpc } = await import('../../../../studio/daemon/maintenance-service.mjs');
  const conversationsDir = callerEntry?.endpoint?.conversationsDir;
  return handleMaintenanceRpc(action, payload, {
    ...(conversationsDir ? { conversationsDir } : {}),
    authorizedDirs: getAuthorizedProjectDirs(),
  });
}

for (const name of [
  'maintenance.digest.get', 'maintenance.digest.refresh', 'maintenance.digest.snooze',
  'maintenance.conversations.archive', 'maintenance.conversations.unarchive',
  'maintenance.worktree.remove', 'maintenance.item.dismiss', 'maintenance.receipt.record',
]) {
  defineServiceRpc(name, handleMaintenance);
}
