import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_IDLE_MS = 10 * 60 * 1000;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 150;
const FRAME_PREFIX = Buffer.from('AGY1\0', 'utf8');

export function computePluginDirTag(pluginDir) {
  if (!pluginDir) return '';
  let canon = path.resolve(pluginDir);
  try {
    canon = (fs.realpathSync.native || fs.realpathSync)(canon);
  } catch {}
  return crypto.createHash('sha256').update(canon).digest('hex').slice(0, 8);
}

export function resolveHookSocketPaths(hookId, opts = {}) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  const envDir = process.env.AGY_HOOK_SOCK_DIR;
  let dir = envDir;
  if (!dir) {
    const homeDir = process.env.HOME || os.homedir();
    const primary = homeDir ? path.join(homeDir, '.agy-hd') : '';
    dir = primary && Buffer.byteLength(primary, 'utf8') <= 72
      ? primary
      : path.join('/tmp', `agy-hd-${uid}`);
  }
  const pluginDir = opts.pluginDir || (opts.entryScript ? path.resolve(path.dirname(opts.entryScript), '..') : '');
  const tag = computePluginDirTag(pluginDir);
  const baseName = tag ? `${hookId}-${tag}` : hookId;
  return {
    dir,
    sockPath: path.join(dir, `${baseName}.sock`),
    pidPath: path.join(dir, `${baseName}.pid`),
  };
}

export function ensureSecureSocketDir(dir) {
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    let st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o077) !== 0) {
      fs.chmodSync(dir, 0o700);
      st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o077) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function collectPluginFingerprintFiles(pluginDir, extraFiles = []) {
  const found = new Set(extraFiles.filter((f) => f && fs.existsSync(f)));
  if (pluginDir && fs.existsSync(pluginDir)) {
    const hooksJson = path.join(pluginDir, 'hooks.json');
    if (fs.existsSync(hooksJson)) found.add(hooksJson);
    const walk = (absDir, depth = 0) => {
      if (depth > 4) return;
      let entries;
      try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (ent.isSymbolicLink() || ent.name.startsWith('.') || ent.name === 'node_modules') continue;
        const full = path.join(absDir, ent.name);
        if (ent.isDirectory()) walk(full, depth + 1);
        else if (ent.isFile() && ent.name.endsWith('.mjs')) found.add(full);
      }
    };
    walk(pluginDir);
  }
  return [...found].sort();
}

function computeFilesFingerprint(files) {
  const hash = crypto.createHash('sha256');
  const stats = [];
  for (const file of files) {
    try {
      const st = fs.statSync(file);
      stats.push({ file, mtimeMs: st.mtimeMs, size: st.size });
      hash.update(file);
      hash.update('\0');
      hash.update(fs.readFileSync(file));
    } catch {
      stats.push({ file, mtimeMs: -1, size: -1 });
      hash.update(`${file}\0MISSING`);
    }
  }
  return { sha256: hash.digest('hex'), stats };
}

function hasFingerprintChanged(initial, files) {
  let dirty = false;
  for (let i = 0; i < files.length; i += 1) {
    try {
      const st = fs.statSync(files[i]);
      const prev = initial.stats[i];
      if (!prev || st.mtimeMs !== prev.mtimeMs || st.size !== prev.size) {
        dirty = true;
        break;
      }
    } catch {
      dirty = true;
      break;
    }
  }
  if (!dirty) return false;
  return computeFilesFingerprint(files).sha256 !== initial.sha256;
}

export function parseDaemonRequest(buf) {
  const rawBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''), 'utf8');
  if (rawBuf.length >= FRAME_PREFIX.length && rawBuf.subarray(0, FRAME_PREFIX.length).equals(FRAME_PREFIX)) {
    const env = Object.create(null);
    let cwd = '';
    let offset = FRAME_PREFIX.length;
    while (offset < rawBuf.length) {
      const nul = rawBuf.indexOf(0, offset);
      if (nul === -1) break;
      if (nul === offset) {
        return { env, cwd, payload: rawBuf.subarray(nul + 1).toString('utf8') };
      }
      const field = rawBuf.subarray(offset, nul).toString('utf8');
      const eq = field.indexOf('=');
      if (eq > 0) {
        const key = field.slice(0, eq);
        const val = field.slice(eq + 1);
        if (key === 'PWD') cwd = val;
        else env[key] = val;
      }
      offset = nul + 1;
    }
    return { env, cwd, payload: '' };
  }
  return { env: null, cwd: '', payload: rawBuf.toString('utf8') };
}

async function applyRequestContext(reqEnv, reqCwd, fn) {
  if (!reqEnv && !reqCwd) return await fn();
  let prevCwd = '';
  try { prevCwd = process.cwd(); } catch {}
  const saved = [];
  if (reqEnv) {
    for (const [key, val] of Object.entries(reqEnv)) {
      saved.push([key, Object.hasOwn(process.env, key) ? process.env[key] : undefined]);
      if (key === 'PATH') process.env[key] = val;
      else if (val !== '') process.env[key] = val;
      else delete process.env[key];
    }
  }
  if (reqCwd) {
    try { process.chdir(reqCwd); } catch {}
  }
  try {
    return await fn();
  } finally {
    for (const [key, prev] of saved) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    if (prevCwd) {
      try { process.chdir(prevCwd); } catch {}
    }
  }
}

function isPidAlive(pidPath) {
  try {
    const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function buildScrubbedSpawnEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('MAGA_ALLOW_') || key.startsWith('MAGA_SKIP_') || key === 'ANTIGRAVITY_CONVERSATION_ID') {
      delete env[key];
    }
  }
  return env;
}

function probeUnixSocket(sockPath, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (alive) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve(alive);
    };
    const sock = net.createConnection(sockPath);
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

export function maybeSpawnHookDaemon({ hookId, entryScript }) {
  // TODO(parity:win32): spawn Windows named-pipe hook daemon
  if (process.platform !== 'darwin') return false;
  if (process.env.AGY_HOOK_DAEMON === '0') return false;
  if (process.argv.includes('--daemon')) return false;
  const { dir, sockPath, pidPath } = resolveHookSocketPaths(hookId, { entryScript });
  if (fs.existsSync(sockPath) && isPidAlive(pidPath)) return false;
  if (!ensureSecureSocketDir(dir)) return false;
  try {
    const child = spawn(process.execPath, [entryScript, '--daemon'], {
      detached: true,
      stdio: 'ignore',
      env: buildScrubbedSpawnEnv(),
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function serveHookDaemon({ hookId, entryScript, fingerprintFiles = [], evaluateRaw }) {
  const pluginDir = entryScript ? path.resolve(path.dirname(entryScript), '..') : '';
  const { dir, sockPath, pidPath } = resolveHookSocketPaths(hookId, { entryScript, pluginDir });
  if (!ensureSecureSocketDir(dir)) {
    process.exit(1);
  }

  if (fs.existsSync(sockPath)) {
    const live = await probeUnixSocket(sockPath, PROBE_TIMEOUT_MS);
    if (live) {
      process.exit(0);
    }
    try { fs.rmSync(sockPath, { force: true }); } catch {}
  }

  const watchedFiles = collectPluginFingerprintFiles(pluginDir, [entryScript, ...fingerprintFiles]);
  const initialFp = computeFilesFingerprint(watchedFiles);
  const idleMs = Math.max(1000, Number(process.env.AGY_HOOK_DAEMON_IDLE_MS) || DEFAULT_IDLE_MS);

  let shuttingDown = false;
  let idleTimer = null;
  let queue = Promise.resolve();

  const cleanupFiles = () => {
    try {
      const recorded = fs.readFileSync(pidPath, 'utf8').trim();
      if (recorded && recorded !== String(process.pid)) return;
    } catch {}
    try { fs.rmSync(sockPath, { force: true }); } catch {}
    try { fs.rmSync(pidPath, { force: true }); } catch {}
  };

  const server = net.createServer({ allowHalfOpen: true }, (conn) => {
    const chunks = [];
    let total = 0;
    let oversized = false;
    conn.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_PAYLOAD_BYTES) {
        oversized = true;
        conn.destroy();
        return;
      }
      chunks.push(chunk);
    });
    conn.on('end', () => {
      if (oversized) return;
      resetIdle();
      queue = queue.then(async () => {
        if (shuttingDown || hasFingerprintChanged(initialFp, watchedFiles)) {
          try { conn.end(); } catch {}
          shutdown();
          return;
        }
        try {
          const req = parseDaemonRequest(Buffer.concat(chunks));
          const out = await applyRequestContext(req.env, req.cwd, () => evaluateRaw(req.payload));
          const body = typeof out === 'string' ? out : `${JSON.stringify(out ?? {})}\n`;
          conn.end(body);
        } catch {
          try { conn.end(); } catch {}
        }
      });
    });
    conn.on('error', () => {});
  });

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) clearTimeout(idleTimer);
    cleanupFiles();
    try { server.close(() => process.exit(0)); } catch { process.exit(0); }
    setTimeout(() => process.exit(0), 200).unref();
  };

  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(shutdown, idleMs);
  };

  server.on('error', (err) => {
    if (err?.code === 'EADDRINUSE') process.exit(0);
    shutdown();
  });

  server.listen(sockPath, () => {
    try { fs.chmodSync(sockPath, 0o600); } catch {}
    try { fs.writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600 }); } catch {}
    resetIdle();
  });

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
