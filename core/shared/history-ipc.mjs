import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const HISTORY_OPS = Object.freeze(['list', 'search', 'read', 'brief']);
export const HISTORY_FRAME_BYTES = 64 * 1024;

// TODO(parity:darwin): verify live UDS/launchd history-index indexing, MCP round-trip, and post-compaction brief on macOS.
export function resolveHistoryIpcPaths({ stateDir, homeDir, env = process.env, platform = process.platform } = {}) {
  const dir = path.resolve(stateDir || env.AGY_STUDIO_STATE_DIR || env.ANTI_CLAUDE_STATE_DIR
    || path.join(homeDir || os.homedir(), '.gemini', 'antigravity', 'anti-claude'));
  const hash = createHash('sha256').update(platform === 'win32' ? dir.toLowerCase() : dir).digest('hex').slice(0, 16);
  let sockPath = path.join(dir, 'history-index.sock');
  if (platform === 'win32') sockPath = '\\\\.\\pipe\\agy-history-' + hash;
  else if (Buffer.byteLength(sockPath) > 95) {
    const short = path.join('agy-history-' + hash, 'h.sock');
    sockPath = path.join(os.tmpdir(), short);
    if (Buffer.byteLength(sockPath) > 95) sockPath = path.join('/tmp', short);
  }
  return { stateDir: dir, sockPath, tokenPath: path.join(dir, 'history-index.token') };
}

// One bounded JSON line in each direction. Keep UTF-8 decoding across chunks.
export function readHistoryFrame(socket, onFrame) {
  let buffer = '';
  socket.setEncoding('utf8');
  function receive(chunk) {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > HISTORY_FRAME_BYTES) return socket.destroy();
    const end = buffer.indexOf('\n');
    if (end < 0) return;
    socket.off('data', receive);
    try { onFrame(JSON.parse(buffer.slice(0, end))); }
    catch { socket.destroy(); }
  }
  socket.on('data', receive);
}

export async function requestHistory(op, params = {}, { workspaceRoot, timeoutMs = 2500, ...options } = {}) {
  const unavailable = { ok: false, error: 'unavailable' };
  try {
    const { tokenPath, sockPath } = resolveHistoryIpcPaths(options);
    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    if (!token) return unavailable;
    const line = JSON.stringify({ token, op, params, workspaceRoot }) + '\n';
    if (Buffer.byteLength(line) > HISTORY_FRAME_BYTES) return { ok: false, error: 'invalid_request' };
    return await new Promise(resolve => {
      const socket = net.createConnection(sockPath);
      const timer = setTimeout(() => finish(unavailable), Math.max(1, Math.min(5000, timeoutMs)));
      function finish(result) {
        clearTimeout(timer);
        socket.destroy();
        resolve(result);
      }
      socket.once('connect', () => socket.write(line));
      socket.once('error', () => finish(unavailable));
      socket.once('close', () => finish(unavailable));
      readHistoryFrame(socket, result => finish(typeof result?.ok === 'boolean' ? result : unavailable));
    });
  } catch { return unavailable; }
}
