import { readGitCommitDetailAsync } from '../../project-workspace.mjs';
import { handleWorktreeRpc } from '../../worktrees.mjs';
import { handleGitWorkflowRpc } from '../../services/git-workflow-service.mjs';
import { conversationOptions, defineLazyService, defineRpc, defineServiceRpc } from '../registry.mjs';

defineRpc('git.commit.read', { handler: ({ dirPath, hash }) => readGitCommitDetailAsync(dirPath, hash) });

const handleGitWorkflow = (action, payload) => handleGitWorkflowRpc(action, payload);
const workspaceForProject = {
  name: 'cache:projectWorkspace',
  when: ({ result, payload }) => result?.ok && Boolean(payload.dirPath),
};
defineServiceRpc('git.repo.init', handleGitWorkflow, [workspaceForProject, 'cache:worktrees']);
defineServiceRpc('git.policy.get', handleGitWorkflow);
defineServiceRpc('git.policy.set', handleGitWorkflow, [workspaceForProject]);
defineServiceRpc('git.plugin.sync', handleGitWorkflow);

const handleWorktree = (action, payload) => handleWorktreeRpc(action, payload);
defineServiceRpc('git.worktree.list', handleWorktree);
defineServiceRpc('git.worktree.create', handleWorktree, ['cache:projectWorkspace']);
defineServiceRpc('git.worktree.remove', handleWorktree, ['cache:projectWorkspace']);
defineServiceRpc('git.worktreeBindings.get', handleWorktree);
defineServiceRpc('git.worktreeBinding.set', handleWorktree);

async function handleReceipt(action, payload, callerEntry) {
  const { handleReceiptRpc } = await import('../../services/receipt-service.mjs');
  return handleReceiptRpc(action, payload, conversationOptions(callerEntry));
}

defineServiceRpc('git.receipt.export', handleReceipt);
defineServiceRpc('git.receipt.land', handleReceipt, [
  'cache:projectWorkspace', 'cache:inboxGit', 'cache:verifyLand',
].map((name) => ({ name, when: ({ result }) => result?.ok && Boolean(result.repoRoot) })));

defineRpc('git.landingStatus.get', {
  handler: async (payload, callerEntry) => {
    const { getTopbarVerifyLandStatus } = await import('../../services/verify-land-service.mjs');
    return getTopbarVerifyLandStatus(payload, conversationOptions(callerEntry));
  },
});

defineLazyService(['git.remoteStatus.get'], () => import('../../services/git-remote-pr-service.mjs'), 'handleGitRemotePrRpc');
