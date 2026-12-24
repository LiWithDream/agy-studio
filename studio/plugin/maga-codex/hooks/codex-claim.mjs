#!/usr/bin/env node
/**
 * PreToolUse claim hook for `maga-codex`: records hashed conversation-to-tool
 * claims so MCP job snapshots bind strictly to the originating conversation.
 * Pure Node built-ins + sibling ../mcp/lib/core.gen.mjs only (I5 plugin isolation).
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const req = createRequire(import.meta.url);
let coreMod = null;
function loadCoreSync() {
  if (!coreMod) coreMod = req('../mcp/lib/core.gen.mjs');
  return coreMod;
}
async function loadCoreAsync() {
  if (!coreMod) coreMod = await import('../mcp/lib/core.gen.mjs');
  return coreMod;
}

const ALLOW = Object.freeze({ decision: 'allow' });
const CODEX_TOOL_RE = /^(?:default_api:)?(?:mcp_maga-codex_(?:maga-codex_)?)?(codex_review|codex_exec|codex_resume)$/;

function parseArgsObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return {};
}

export function extractCodexClaimFromHookPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const tc = payload.toolCall || payload.tool_call || {};
  const rawName = typeof tc.name === 'string' ? tc.name.trim() : '';
  if (!rawName) return null;

  const rawArgs = parseArgsObject(tc.args ?? tc.arguments);
  const isWrapped = rawName === 'call_mcp_tool';
  if (isWrapped) {
    const serverName = typeof rawArgs.ServerName === 'string' ? rawArgs.ServerName.trim() : '';
    if (serverName && !/maga-codex/i.test(serverName)) return null;
  }
  const targetName = isWrapped
    ? (typeof rawArgs.ToolName === 'string' ? rawArgs.ToolName.trim() : '')
    : rawName;
  const match = CODEX_TOOL_RE.exec(targetName);
  if (!match) return null;

  const toolArgs = isWrapped
    ? parseArgsObject(rawArgs.Arguments ?? rawArgs.ToolArguments ?? rawArgs.ToolArgs ?? rawArgs.args)
    : rawArgs;

  const conversationId = String(payload.conversationId || payload.conversation_id || '').trim();
  if (!conversationId) return null;
  const parentConversationId = String(payload.parentConversationId || payload.parent_conversation_id || '').trim();
  const rootConversationId = String(payload.rootConversationId || payload.root_conversation_id || '').trim();
  const cwd = String(toolArgs.cwd || payload.cwd || '').trim();
  const prompt = typeof toolArgs.prompt === 'string' ? toolArgs.prompt : '';
  const sessionId = typeof toolArgs.session_id === 'string'
    ? toolArgs.session_id.trim()
    : (typeof toolArgs.sessionId === 'string' ? toolArgs.sessionId.trim() : '');

  return {
    conversationId,
    parentConversationId,
    rootConversationId,
    tool: match[1],
    cwd,
    prompt,
    sessionId,
  };
}

export function evaluateCodexClaimHook(payload = {}, opts = {}) {
  try {
    const claim = extractCodexClaimFromHookPayload(payload);
    if (claim) loadCoreSync().recordCodexToolClaim(claim, opts);
  } catch {}
  return { ...ALLOW };
}

export async function evaluateCodexClaimHookAsync(payload = {}, opts = {}) {
  try {
    const claim = extractCodexClaimFromHookPayload(payload);
    if (claim) (await loadCoreAsync()).recordCodexToolClaim(claim, opts);
  } catch {}
  return { ...ALLOW };
}

function isDirectCli() {
  if (!process.argv[1]) return false;
  const canon = (p) => {
    try {
      const rp = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p);
      return String(rp).toLowerCase();
    } catch {
      return path.resolve(p).toLowerCase();
    }
  };
  try {
    return canon(fileURLToPath(import.meta.url)) === canon(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

async function evaluateCodexClaimRaw(raw) {
  try {
    const trimmed = String(raw || '').trim();
    const payload = trimmed ? JSON.parse(trimmed) : {};
    await evaluateCodexClaimHookAsync(payload);
  } catch {}
  return `${JSON.stringify(ALLOW)}\n`;
}

if (isDirectCli()) {
  const entryScript = fileURLToPath(import.meta.url);
  if (process.argv.includes('--daemon')) {
    (async () => {
      const { serveHookDaemon } = await loadCoreAsync();
      await serveHookDaemon({
        hookId: 'codex-claim',
        entryScript,
        evaluateRaw: evaluateCodexClaimRaw,
      });
    })();
  } else {
    (async () => {
      let raw = '';
      try { raw = fs.readFileSync(0, 'utf8'); } catch {}
      process.stdout.write(await evaluateCodexClaimRaw(raw));
      if (process.platform === 'darwin' && process.env.AGY_HOOK_DAEMON !== '0') {
        try {
          (await loadCoreAsync()).maybeSpawnHookDaemon({ hookId: 'codex-claim', entryScript });
        } catch {}
      }
    })();
  }
}
