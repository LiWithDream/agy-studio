/**
 * Hermetic unit-test preload (`node --import ./test/hermetic-preload.mjs --test ...`).
 * Strips live Antigravity Language Server credentials inherited from an agent shell
 * so unit tests can never accidentally create, archive, or mutate real user conversations.
 */
for (const key of [
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_PROJECT_ID',
]) {
  delete process.env[key];
}
process.env.AGY_HOOK_DAEMON ??= '0';
