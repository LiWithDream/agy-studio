import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { writeAtomicUtf8 } from '../../shared/fs-atomic.mjs';
import { HISTORY_OPS, readHistoryFrame, resolveHistoryIpcPaths } from '../../shared/history-ipc.mjs';

function authenticate(value, token) {
  if (typeof value !== 'string') return false;
  const provided = Buffer.from(value);
  return provided.length === token.length && timingSafeEqual(provided, token);
}

function prepareSocket(sockPath) {
  if (process.platform === 'win32') return;
  const dir = path.dirname(sockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) {
    throw new Error('insecure_history_socket_dir');
  }
  // Only the state directory's exclusive writer reaches this point.
  const stale = fs.lstatSync(sockPath, { throwIfNoEntry: false });
  if (stale?.isSocket() && stale.uid === process.getuid()) fs.unlinkSync(sockPath);
}

export async function startHistoryIpcServer({ stateDir, service }) {
  const { sockPath, tokenPath } = resolveHistoryIpcPaths({ stateDir });
  prepareSocket(sockPath);
  const token = Buffer.from(randomBytes(32).toString('hex'));
  const clients = new Set();
  const server = net.createServer(socket => {
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5500, () => socket.destroy());
    const reply = result => socket.end(JSON.stringify(result) + '\n');
    readHistoryFrame(socket, message => {
      if (!authenticate(message?.token, token)) return reply({ ok: false, error: 'unauthorized' });
      const { op, params, workspaceRoot } = message;
      if (!HISTORY_OPS.includes(op)) return reply({ ok: false, error: 'invalid_request' });
      service.request(op, params, { workspaceRoot }).then(reply, () => reply({ ok: false, error: 'unavailable' }));
    });
  });
  server.maxConnections = 64;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, resolve);
  });
  try {
    if (process.platform !== 'win32') fs.chmodSync(sockPath, 0o600);
    writeAtomicUtf8(tokenPath, token + '\n', { mode: 0o600, dirMode: 0o700 });
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    close() {
      for (const socket of clients) socket.destroy();
      return new Promise(resolve => server.close(resolve));
    },
  };
}
