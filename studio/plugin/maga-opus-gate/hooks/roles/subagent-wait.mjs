import { checkCreateConversationGuard } from './fleet-guards.mjs';

export const MAX_CHILD_SEND_MESSAGE_CHARS = 6144;

export function evaluate(event, ctx) {
  if (event !== 'PreToolUse' || !ctx.fleetActive) return null;
  const { toolName, args } = ctx;
  const tool = String(toolName || '').trim().toLowerCase();

  if (tool === 'invoke_subagent') {
    return {
      decision: 'deny',
      reason: '[MAGA Fleet · Depth Limit] max_depth = 1. Subagents cannot spawn nested subagents.',
    };
  }

  if (tool === 'send_message') {
    const message = String(args?.Message ?? args?.message ?? '');
    if (message.length > MAX_CHILD_SEND_MESSAGE_CHARS) {
      return {
        decision: 'deny',
        reason: '[MAGA Fleet · Receipt Cap] Subagent send_message is ' +
          message.length + '/' + MAX_CHILD_SEND_MESSAGE_CHARS + ' chars.',
      };
    }
  }

  if (tool === 'run_command') {
    const cwd = String(args?.Cwd || args?.cwd || ctx.payload?.cwd || '').trim();
    return checkCreateConversationGuard(String(args?.CommandLine || args?.command || '').trim(), {
      stateDir: ctx.stateDir || ctx.opts?.stateDir,
      cwd,
    });
  }
  return null;
}
