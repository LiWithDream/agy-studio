import { defineLazyService } from '../registry.mjs';

defineLazyService([
  'opus.quota.save', 'opus.status.get', 'opus.handoff.build',
  'opus.boostHandoff.build', 'opus.plugin.sync',
], () => import('../../services/opus-gate-service.mjs'), 'handleOpusGateRpc');

defineLazyService(['fleet.plugin.sync'], () => import('../../services/fleet-service.mjs'), 'handleFleetRpc');

defineLazyService([
  'codex.plugin.sync', 'codex.status', 'codex.config.save', 'codex.login.start',
  'codex.mcpJobs.list', 'codex.mcpJobs.steer', 'codex.mcpJobs.interrupt', 'codex.mcpJobs.openTui',
], () => import('../../services/codex-service.mjs'), 'handleCodexRpc');

defineLazyService([
  'codex.review.start', 'codex.review.latest',
], () => import('../../services/codex-review-runner.mjs'), 'handleCodexReviewRpc');
