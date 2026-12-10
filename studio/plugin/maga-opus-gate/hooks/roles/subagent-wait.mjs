import { evaluateChildBudget } from '../lib/child-budget.mjs';
import { checkSubagentClusterGuard, checkSubagentRunCommandWaitGuard } from '../lib/fleet-nudges.mjs';
import { checkCreateConversationGuard } from './fleet-guards.mjs';

const MAX_CHILD_SEND_MESSAGE_CHARS = 4096;

export function evaluate(event, ctx) {
  if (!ctx.fleetActive || (event !== 'PreToolUse' && event !== 'PreInvocation')) return null;
  if (event === 'PreToolUse') {
    const { toolName, args, repoPolicy } = ctx;
    const lowerTool = String(toolName || '').trim().toLowerCase();
    if (lowerTool === 'invoke_subagent') {
      return {
        decision: 'deny',
        reason:
          '[MAGA Fleet · Depth Limit] Subagents and swarm workers cannot spawn nested subagents (max_depth = 1). ' +
          'Complete the scoped task directly or report back to the parent.',
      };
    }
    if (lowerTool === 'send_message') {
      const msg = String(args?.Message ?? args?.message ?? '');
      if (msg.length > MAX_CHILD_SEND_MESSAGE_CHARS) {
        return {
          decision: 'deny',
          reason:
            '[MAGA Fleet · Receipt Cap] Subagent send_message exceeds 4096 chars. ' +
            'Write raw logs/JSON to a scratch file and send only a <=180-word structured summary with the artifact path.',
        };
      }
    }
    if (lowerTool === 'run_command') {
      const ccDeny = checkCreateConversationGuard(String(args?.CommandLine || args?.command || '').trim());
      if (ccDeny) return ccDeny;
    }
    const waitDeny = checkSubagentRunCommandWaitGuard(toolName, args);
    if (waitDeny) return waitDeny;
    const clusterAsk = checkSubagentClusterGuard(toolName, args, repoPolicy);
    const budgetRes = evaluateChildBudget(event, ctx);
    return budgetRes || clusterAsk;
  }
  return evaluateChildBudget(event, ctx);
}
