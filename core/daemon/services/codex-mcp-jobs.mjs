/**
 * AGY Studio Daemon — Local Authenticated IPC Broker & Control Plane for `maga-codex` MCP Jobs.
 * L2 Daemon module: imports only `node:*`, and `core/shared/*` (never `studio/plugin/**`).
 */
import { clampNonNegInt } from '../../shared/sanitize.mjs';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { HOME, STATE_DIR } from '../../shared/state-paths.mjs';
import { isPathWithin } from '../../shared/codex-core.mjs';
import { findGitRootsNoSpawn } from '../../shared/git-paths.mjs';
import {
  MAX_CODEX_IPC_LINE_BYTES, SAFE_CODEX_CID_RE, isCodexWindowsNamedPipe,
  resolveCodexMcpIpcPaths, verifyCodexIpcToken,
} from '../../shared/codex-ipc.mjs';
import { inspectWorktreeLease } from '../../shared/codex-lease.mjs';
import { resolveCodexSpawnSpec, runCodexSessionCliAction } from '../../shared/codex-process.mjs';
import { parseJsonRecord, writeAtomicUtf8 } from '../../shared/fs-atomic.mjs';
import { parseProtoFieldsLast, readUtf8 } from '../../shared/proto-wire.mjs';
import { getDatabaseSync, withReadOnlySqlite } from '../../shared/sqlite.mjs';

export const MAX_BROKER_JOBS = 48;
export const CONTROL_REPLY_TIMEOUT_MS = 6000;
export const OPEN_TUI_THREAD_ID_RE = /^[A-Za-z0-9._-]{4,128}$/;
const INSTANCE_OR_JOB_ID_RE = /^[A-Za-z0-9._:-]{2,128}$/;
const VALID_KINDS = new Set(['review', 'analysis', 'exec', 'resume']);
const VALID_MODES = new Set(['code_review', 'analysis', 'exec']);
const VALID_STATUSES = new Set(['starting', 'running', 'interrupted', 'completed', 'failed', 'timed_out', 'cancelled']);
const VALID_ENGINES = new Set(['warm_app_server', 'fallback_exec']);

let defaultBroker = null;
let defaultBrokerInitPromise = null;

function normalizeUsage(raw) {
  const u = raw && typeof raw === 'object' ? raw : {};
  return {
    input_tokens: clampNonNegInt(u.input_tokens),
    cached_input_tokens: clampNonNegInt(u.cached_input_tokens),
    output_tokens: clampNonNegInt(u.output_tokens),
    reasoning_output_tokens: clampNonNegInt(u.reasoning_output_tokens),
  };
}

function normalizeTouchedFiles(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 256)) {
    if (!item || typeof item !== 'object') continue;
    const p = typeof item.path === 'string' ? item.path.trim() : '';
    if (!p) continue;
    out.push({
      path: p.slice(0, 512), inScope: item.inScope !== false,
      protectedViolation: Boolean(item.protectedViolation),
    });
  }
  return out;
}

export function normalizeJobSnapshot(raw, forcedInstanceId = '') {
  if (!raw || typeof raw !== 'object') return null;
  const instanceId = forcedInstanceId || (typeof raw.instanceId === 'string' ? raw.instanceId.trim() : '');
  const jobId = typeof raw.jobId === 'string' ? raw.jobId.trim() : '';
  if (!instanceId || !jobId || !INSTANCE_OR_JOB_ID_RE.test(instanceId) || !INSTANCE_OR_JOB_ID_RE.test(jobId)) {
    return null;
  }
  const kind = VALID_KINDS.has(raw.kind) ? raw.kind : 'review';
  const mode = VALID_MODES.has(raw.mode) ? raw.mode : (kind === 'exec' || kind === 'resume' ? 'exec' : kind === 'analysis' ? 'analysis' : 'code_review');
  const status = VALID_STATUSES.has(raw.status) ? raw.status : 'running';
  const engine = VALID_ENGINES.has(raw.engine) ? raw.engine : 'warm_app_server';
  const threadId = typeof raw.threadId === 'string' && raw.threadId.trim() ? raw.threadId.trim().slice(0, 128) : null;
  const turnId = typeof raw.turnId === 'string' && raw.turnId.trim() ? raw.turnId.trim().slice(0, 128) : null;
  const ephemeral = Boolean(raw.ephemeral);
  const nowMs = Date.now();
  const startedAt = Number.isFinite(raw.startedAt) && raw.startedAt > 0 ? Math.round(raw.startedAt) : nowMs;
  const updatedAt = Number.isFinite(raw.updatedAt) && raw.updatedAt > 0 ? Math.round(raw.updatedAt) : startedAt;
  const finishedAt = Number.isFinite(raw.finishedAt) && raw.finishedAt > 0 ? Math.round(raw.finishedAt) : null;
  const ownedFiles = Array.isArray(raw.ownedFiles)
    ? raw.ownedFiles.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim().slice(0, 512)).slice(0, 256)
    : [];
  const touchedFiles = normalizeTouchedFiles(raw.touchedFiles);
  const derivedClean = touchedFiles.every((f) => f.inScope && !f.protectedViolation);
  const scopeClean = raw.scopeClean === false ? false : derivedClean;
  const canInterrupt = status === 'starting' || status === 'running';
  const canSteer = status === 'running' && engine === 'warm_app_server' && Boolean(turnId);

  const normCid = (val) => {
    const s = typeof val === 'string' ? val.trim() : '';
    return SAFE_CODEX_CID_RE.test(s) ? s : '';
  };

  return {
    instanceId, jobId,
    conversationId: normCid(raw.conversationId),
    parentConversationId: normCid(raw.parentConversationId),
    rootConversationId: normCid(raw.rootConversationId),
    kind, mode, status, engine,
    cwd: typeof raw.cwd === 'string' ? raw.cwd.trim().slice(0, 1024) : '',
    branch: typeof raw.branch === 'string' ? raw.branch.trim().slice(0, 256) : '',
    model: typeof raw.model === 'string' ? raw.model.trim().slice(0, 128) : '',
    effort: typeof raw.effort === 'string' ? raw.effort.trim().slice(0, 32) : '',
    threadId, turnId, ephemeral, startedAt, updatedAt, finishedAt, ownedFiles,
    touchedFiles, scopeClean,
    liveViolationReason: typeof raw.liveViolationReason === 'string' ? raw.liveViolationReason.trim().slice(0, 160) : '',
    lastCommand: typeof raw.lastCommand === 'string' ? raw.lastCommand.trim().slice(0, 500) : '',
    commandsCount: clampNonNegInt(raw.commandsCount), steerCount: clampNonNegInt(raw.steerCount),
    lastSteerText: typeof raw.lastSteerText === 'string' ? raw.lastSteerText.trim().slice(0, 160) : '',
    usage: normalizeUsage(raw.usage), canSteer, canInterrupt,
    canOpenTui: !ephemeral && Boolean(threadId) && !canInterrupt,
  };
}

function writeTokenAtomic0600(tokenPath, token, fsImpl, platform) {
  writeAtomicUtf8(tokenPath, `${token}\n`, { fsImpl, platform, mode: 0o600, dirMode: 0o700, enforceMode: true });
}

function safeUnlinkSocketFile(sockPath, fsImpl) {
  if (isCodexWindowsNamedPipe(sockPath)) return;
  try {
    const lst = fsImpl.lstatSync(sockPath);
    if (lst.isSocket()) {
      fsImpl.unlinkSync(sockPath);
    } else {
      throw new Error(`refusing_to_unlink_non_socket:${sockPath}`);
    }
  } catch (err) { if (err?.code !== 'ENOENT') throw err; }
}

function resolveCanonicalDirMaybe(rawPath, fsImpl, platform) {
  const s = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!s) return '';
  if (platform === 'win32' || /^[a-z]:[\\/]/i.test(s)) return path.win32.resolve(s).replace(/\\+$/, '');
  try {
    if (fsImpl.existsSync(s)) {
      return (fsImpl.realpathSync?.(s) || path.resolve(s)).replace(/\/+$/, '') || '/';
    }
  } catch {}
  return path.resolve(s).replace(/\/+$/, '') || '/';
}

function defaultLaunchCodexTui({ cwd, threadId, platform = process.platform, env = process.env, fsImpl = fs }) {
  if (platform === 'darwin') {
    return new Promise((resolve) => {
      execFile(
        'osascript',
        [
          '-e', 'on run argv',
          '-e', 'tell application "Terminal" to activate',
          '-e', 'tell application "Terminal" to do script ("cd " & quoted form of item 1 of argv & " && codex resume " & quoted form of item 2 of argv)',
          '-e', 'end run',
          '--',
          cwd,
          threadId,
        ],
        { timeout: 6000, windowsHide: false },
        (err) => {
          if (err) {
            resolve({ ok: false, error: 'terminal_launch_failed', message: String(err?.message || err) });
          } else {
            resolve({ ok: true, launched: true, launcher: 'osascript_terminal' });
          }
        },
      );
    });
  }
  if (platform === 'win32') {
    try {
      const spec = resolveCodexSpawnSpec('codex', ['resume', threadId], { platform: 'win32', env, fsMod: fsImpl });
      const comSpec = env?.ComSpec || env?.COMSPEC || 'cmd.exe';
      const args = spec.usedCmdShim
        ? ['/d', '/k', spec.args[spec.args.length - 1]]
        : ['/d', '/k', spec.command, 'resume', threadId];
      const child = spawn(comSpec, args, {
        cwd, env, detached: true, windowsHide: false, stdio: 'ignore',
        ...(spec.usedCmdShim ? { windowsVerbatimArguments: true } : {}),
      });
      child.unref?.();
      return Promise.resolve({ ok: true, launched: true, launcher: 'win32_cmd' });
    } catch (err) {
      return Promise.resolve({ ok: false, error: 'terminal_launch_failed', message: String(err?.message || err) });
    }
  }
  return Promise.resolve({
    ok: false, error: 'unsupported_platform',
    message: `Interactive terminal launch is unsupported on ${platform}.`,
  });
}

export async function openCodexTuiStateless(payload = {}, opts = {}) {
  const fsImpl = opts.fsImpl || opts.fsMod || fs;
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const stateDir = opts.stateDir || STATE_DIR;
  const homeDir = opts.homeDir || HOME;

  const threadId = typeof payload?.threadId === 'string' ? payload.threadId.trim() : '';
  if (!OPEN_TUI_THREAD_ID_RE.test(threadId)) {
    return { ok: false, error: 'invalid_thread_id', message: 'Invalid Codex threadId.' };
  }
  const rawCwd = typeof payload?.cwd === 'string' ? payload.cwd.trim() : '';
  if (!rawCwd || rawCwd.length > 1024 || rawCwd.includes('\0')) {
    return { ok: false, error: 'invalid_cwd', message: 'Invalid target directory.' };
  }
  let resolvedCwd = '';
  try {
    const st = fsImpl.statSync(rawCwd);
    if (!st.isDirectory()) {
      return { ok: false, error: 'invalid_cwd', message: 'Target cwd is not a directory.' };
    }
    resolvedCwd = fsImpl.realpathSync ? fsImpl.realpathSync(rawCwd) : path.resolve(rawCwd);
  } catch {
    return { ok: false, error: 'invalid_cwd', message: 'Target directory does not exist.' };
  }

  let lease;
  try {
    lease = inspectWorktreeLease(resolvedCwd, {
      stateDir, homeDir, locksDir: opts.locksDir, platform, fsImpl,
      ...(opts.isPidAlive ? { isPidAlive: opts.isPidAlive } : {}),
    });
  } catch { lease = { active: false }; }
  if (lease.active) {
    return {
      ok: false, error: 'worktree_busy',
      message: 'Active Codex write lease in worktree; wait or interrupt first.',
      ...(lease.holder ? { holder: lease.holder } : {}),
    };
  }

  if (typeof opts.isThreadBusy === 'function' && opts.isThreadBusy(threadId)) {
    return {
      ok: false, error: 'turn_active',
      message: 'Codex turn is still running on this thread; wait or interrupt first.',
    };
  }

  const launchFn = opts.launchTerminalFn;
  if (typeof opts.execFileFn === 'function' || typeof launchFn !== 'function') {
    await runCodexSessionCliAction('unarchive', threadId, { platform, env, fsMod: fsImpl, execFileFn: opts.execFileFn });
  }
  if (typeof launchFn === 'function') {
    const customRes = await launchFn({ cwd: resolvedCwd, threadId, platform });
    if (customRes && customRes.ok === false) return customRes;
    return { ok: true, cwd: resolvedCwd, threadId, ...(customRes && typeof customRes === 'object' ? customRes : { launched: true }) };
  }

  const launched = await defaultLaunchCodexTui({ cwd: resolvedCwd, threadId, platform, env, fsImpl });
  if (!launched.ok) return launched;
  return { ok: true, cwd: resolvedCwd, threadId, ...launched };
}

export async function initCodexMcpJobsBroker({
  stateDir = STATE_DIR, homeDir = HOME, locksDir, env = process.env, platform = process.platform,
  fsImpl = fs, netImpl = net, maxJobs = MAX_BROKER_JOBS, controlTimeoutMs = CONTROL_REPLY_TIMEOUT_MS,
  launchTerminalFn = null, isPidAlive = null, onChange = null, conversationsDir,
} = {}) {
  const paths = resolveCodexMcpIpcPaths({ stateDir, homeDir, env, platform });
  const ipcToken = crypto.randomBytes(32).toString('hex');
  writeTokenAtomic0600(paths.tokenPath, ipcToken, fsImpl, platform);

  const isPipe = isCodexWindowsNamedPipe(paths.sockPath);
  if (!isPipe) {
    fsImpl.mkdirSync(path.dirname(paths.sockPath), { recursive: true, mode: 0o700 });
    safeUnlinkSocketFile(paths.sockPath, fsImpl);
  }

  const effectiveConversationsDir = conversationsDir !== undefined
    ? (typeof conversationsDir === 'string' ? conversationsDir.trim() : '')
    : (path.resolve(stateDir) === path.resolve(STATE_DIR)
      ? (env?.ANTI_CLAUDE_CONVERSATIONS_DIR || path.join(homeDir || HOME, '.gemini', 'antigravity', 'conversations'))
      : '');

  const jobsMap = new Map();
  const localInterrupts = new Map();
  const lineageCache = new Map();
  const socketsByInstance = new Map();
  const allSockets = new Set();
  const pendingControls = new Map();
  let controlSeq = 0;
  let closed = false;
  let onChangeTimer = null;

  function clearOnChangeTimer() {
    if (onChangeTimer) {
      clearTimeout(onChangeTimer);
      onChangeTimer = null;
    }
  }

  function scheduleOnChange() {
    if (closed || typeof onChange !== 'function' || onChangeTimer) return;
    onChangeTimer = setTimeout(() => {
      onChangeTimer = null;
      if (closed) return;
      try { onChange(); } catch {}
    }, 30);
    onChangeTimer.unref?.();
  }

  function readConversationLineage(cid) {
    const empty = { parentConversationId: '', rootConversationId: '' };
    if (!cid || !SAFE_CODEX_CID_RE.test(cid) || !effectiveConversationsDir) return empty;
    if (lineageCache.has(cid)) {
      const hit = lineageCache.get(cid);
      lineageCache.delete(cid);
      lineageCache.set(cid, hit);
      return hit;
    }
    const dbCtor = getDatabaseSync();
    if (!dbCtor) return empty;
    const dbPath = path.join(effectiveConversationsDir, `${path.basename(cid)}.db`);
    try {
      if (!fsImpl.existsSync(dbPath)) return empty;
    } catch {
      return empty;
    }
    let result = empty;
    let hasRow = false;
    try {
      const read = withReadOnlySqlite(
        dbPath,
        (db) => {
          const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
          if (!row?.data) return null;
          const fields = parseProtoFieldsLast(row.data);
          const rawParent = readUtf8(fields.get(5)).trim();
          const rawRoot = readUtf8(fields.get(6)).trim();
          return {
            parentConversationId: SAFE_CODEX_CID_RE.test(rawParent) ? rawParent : '',
            rootConversationId: SAFE_CODEX_CID_RE.test(rawRoot) ? rawRoot : '',
          };
        },
        { timeoutMs: 25, platform, DatabaseSyncImpl: dbCtor },
      );
      if (read) {
        result = read;
        hasRow = true;
      }
    } catch {}
    if (hasRow) {
      if (lineageCache.size >= 64) {
        const oldestKey = lineageCache.keys().next().value;
        if (oldestKey !== undefined) lineageCache.delete(oldestKey);
      }
      lineageCache.set(cid, result);
    }
    return result;
  }

  function pruneJobsRing() {
    while (jobsMap.size > maxJobs) {
      let victimKey = null;
      let victimUpdated = Infinity;
      for (const [k, job] of jobsMap.entries()) {
        if (!job.canInterrupt && job.updatedAt < victimUpdated) {
          victimUpdated = job.updatedAt;
          victimKey = k;
        }
      }
      if (!victimKey) {
        for (const [k, job] of jobsMap.entries()) {
          if (job.updatedAt < victimUpdated) {
            victimUpdated = job.updatedAt;
            victimKey = k;
          }
        }
      }
      if (!victimKey) break;
      jobsMap.delete(victimKey);
    }
  }

  function markInstanceDisconnected(instanceId) {
    const nowMs = Date.now();
    for (const [reqId, pending] of pendingControls.entries()) {
      if (pending.instanceId === instanceId) {
        clearTimeout(pending.timer);
        pendingControls.delete(reqId);
        pending.resolve({ ok: false, code: 'mcp_disconnected', message: 'MCP worker disconnected before replying.' });
      }
    }
    let cancelledCount = 0;
    for (const [key, job] of jobsMap.entries()) {
      if (job.instanceId === instanceId && (job.status === 'starting' || job.status === 'running')) {
        jobsMap.set(key, {
          ...job, status: 'cancelled', canSteer: false, canInterrupt: false,
          canOpenTui: !job.ephemeral && Boolean(job.threadId), finishedAt: job.finishedAt || nowMs,
          updatedAt: nowMs,
        });
        cancelledCount += 1;
      }
    }
    if (cancelledCount > 0) scheduleOnChange();
  }

  const server = netImpl.createServer((socket) => {
    if (closed) {
      socket.destroy();
      return;
    }
    allSockets.add(socket);
    let authenticated = false;
    let clientInstanceId = '';
    let buf = '';

    const handleFrame = (line) => {
      const msg = parseJsonRecord(line);
      if (!msg) {
        socket.destroy();
        return;
      }

      if (!authenticated) {
        if (msg.type !== 'hello') {
          socket.destroy();
          return;
        }
        const rawInst = typeof msg.instanceId === 'string' ? msg.instanceId.trim() : '';
        if (!verifyCodexIpcToken(msg.token, ipcToken) || !INSTANCE_OR_JOB_ID_RE.test(rawInst)) {
          socket.destroy();
          return;
        }
        authenticated = true;
        clientInstanceId = rawInst;
        const prev = socketsByInstance.get(clientInstanceId);
        if (prev && prev !== socket && !prev.destroyed) {
          try { prev.destroy(); } catch {}
        }
        socketsByInstance.set(clientInstanceId, socket);
        return;
      }

      if (msg.type === 'hello') return;

      if (msg.type === 'job_update') {
        const snap = normalizeJobSnapshot(msg.job, clientInstanceId);
        if (!snap) return;
        const jobKey = `${clientInstanceId}:${snap.jobId}`;
        const prev = jobsMap.get(jobKey) || null;
        if (!snap.conversationId && prev?.conversationId) {
          snap.conversationId = prev.conversationId;
          snap.parentConversationId = snap.parentConversationId || prev.parentConversationId || '';
          snap.rootConversationId = snap.rootConversationId || prev.rootConversationId || '';
        }
        if (snap.conversationId && !snap.parentConversationId && !snap.rootConversationId) {
          const lineage = readConversationLineage(snap.conversationId);
          if (lineage.parentConversationId) snap.parentConversationId = lineage.parentConversationId;
          if (lineage.rootConversationId) snap.rootConversationId = lineage.rootConversationId;
        }
        jobsMap.set(jobKey, snap);
        pruneJobsRing();
        const materialChanged =
          !prev ||
          prev.status !== snap.status ||
          prev.scopeClean !== snap.scopeClean ||
          prev.conversationId !== snap.conversationId ||
          prev.parentConversationId !== snap.parentConversationId ||
          prev.rootConversationId !== snap.rootConversationId;
        if (materialChanged) scheduleOnChange();
        return;
      }

      if (msg.type === 'control_reply') {
        const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';
        const pending = reqId ? pendingControls.get(reqId) : null;
        if (pending && pending.instanceId === clientInstanceId) {
          clearTimeout(pending.timer);
          pendingControls.delete(reqId);
          pending.resolve(msg);
        }
      }
    };

    socket.on('data', (chunk) => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (Buffer.byteLength(buf, 'utf8') > MAX_CODEX_IPC_LINE_BYTES) {
        buf = '';
        socket.destroy();
        return;
      }
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const l of lines) {
        const trimmed = l.trim();
        if (trimmed) handleFrame(trimmed);
        if (socket.destroyed) return;
      }
    });

    const onDisconnect = () => {
      allSockets.delete(socket);
      if (authenticated && clientInstanceId && socketsByInstance.get(clientInstanceId) === socket) {
        socketsByInstance.delete(clientInstanceId);
        markInstanceDisconnected(clientInstanceId);
      }
    };
    socket.on('close', onDisconnect);
    socket.on('error', onDisconnect);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(paths.sockPath, () => {
      if (!isPipe && platform !== 'win32') {
        try { fsImpl.chmodSync?.(paths.sockPath, 0o600); } catch {}
      }
      server.removeListener('error', reject);
      resolve();
    });
  });

  function inspectLeaseSafe(targetCwd) {
    if (!targetCwd) return false;
    try {
      return inspectWorktreeLease(targetCwd, {
        stateDir: paths.stateDir, homeDir, locksDir, platform, fsImpl,
        ...(isPidAlive ? { isPidAlive } : {}),
      }).active;
    } catch { return false; }
  }

  function list(payload = {}) {
    const filterCid = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
    const strictCid = Boolean(payload?.strictConversation);
    const rawFilter = typeof payload?.cwd === 'string' ? payload.cwd.trim() : '';
    const filterDir = rawFilter ? resolveCanonicalDirMaybe(rawFilter, fsImpl, platform) : '';
    const repoKeyCache = new Map();
    const repoKeyFor = (dir) => {
      if (!dir) return '';
      if (repoKeyCache.has(dir)) return repoKeyCache.get(dir);
      let key = '';
      try { key = findGitRootsNoSpawn(dir, { fsImpl, platform, homeDir })?.commonDirKey || ''; } catch {}
      repoKeyCache.set(dir, key);
      return key;
    };
    const filterRepoKey = filterDir ? repoKeyFor(filterDir) : '';
    const leaseCache = new Map();
    const out = [];

    for (const job of jobsMap.values()) {
      let checkDir = true;
      if (filterCid) {
        const jobHasCid = Boolean(job.conversationId || job.parentConversationId || job.rootConversationId);
        if (jobHasCid) {
          const matchedCid =
            job.conversationId === filterCid ||
            job.parentConversationId === filterCid ||
            job.rootConversationId === filterCid;
          if (!matchedCid) continue;
          checkDir = false;
        } else if (strictCid) {
          continue;
        }
      } else if (strictCid) {
        continue;
      }
      if (checkDir && filterDir) {
        const jobDir = resolveCanonicalDirMaybe(job.cwd, fsImpl, platform);
        const within = jobDir && (isPathWithin(jobDir, filterDir, platform) || isPathWithin(filterDir, jobDir, platform));
        const sameRepo = !within && filterRepoKey && jobDir && repoKeyFor(jobDir) === filterRepoKey;
        if (!within && !sameRepo) continue;
      }
      const canInterrupt = job.status === 'starting' || job.status === 'running';
      const canSteer = job.status === 'running' && job.engine === 'warm_app_server' && Boolean(job.turnId);
      let canOpenTui = false;
      if (!job.ephemeral && Boolean(job.threadId) && !canInterrupt) {
        let leaseActive = leaseCache.get(job.cwd);
        if (leaseActive === undefined) {
          leaseActive = inspectLeaseSafe(job.cwd);
          leaseCache.set(job.cwd, leaseActive);
        }
        canOpenTui = !leaseActive;
      }
      out.push({ ...job, canSteer, canInterrupt, canOpenTui });
    }

    out.sort((a, b) => {
      const aActive = a.canInterrupt ? 1 : 0;
      const bActive = b.canInterrupt ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return b.startedAt - a.startedAt;
    });

    const activeCount = out.reduce((acc, j) => acc + (j.canInterrupt ? 1 : 0), 0);
    return { ok: true, jobs: out, activeCount };
  }

  function sendControl(instanceId, frame, timeoutMs = controlTimeoutMs) {
    const sock = socketsByInstance.get(instanceId);
    if (!sock || sock.destroyed || !sock.writable) {
      return Promise.resolve({
        ok: false, code: 'instance_not_connected', message: 'Target MCP worker is not connected.',
      });
    }
    const reqId = `ctl-${++controlSeq}-${crypto.randomBytes(3).toString('hex')}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingControls.delete(reqId);
        resolve({ ok: false, code: 'control_timeout', message: 'Timed out waiting for MCP worker control reply.' });
      }, timeoutMs);
      timer.unref?.();
      pendingControls.set(reqId, { instanceId, resolve, timer });
      try {
        sock.write(`${JSON.stringify({ ...frame, type: 'control', reqId })}\n`);
      } catch (err) {
        clearTimeout(timer);
        pendingControls.delete(reqId);
        resolve({ ok: false, code: 'control_write_failed', message: String(err?.message || err) });
      }
    });
  }

  function controlTarget(payload) {
    const instanceId = typeof payload?.instanceId === 'string' ? payload.instanceId.trim() : '';
    const jobId = typeof payload?.jobId === 'string' ? payload.jobId.trim() : '';
    if (!INSTANCE_OR_JOB_ID_RE.test(instanceId)) {
      return { ok: false, error: 'invalid_instance_id', message: 'Missing or invalid instanceId.' };
    }
    if (!INSTANCE_OR_JOB_ID_RE.test(jobId)) {
      return { ok: false, error: 'invalid_job_id', message: 'Missing or invalid jobId.' };
    }
    return { ok: true, instanceId, jobId };
  }

  async function steer(payload = {}) {
    const target = controlTarget(payload);
    if (!target.ok) return target;
    const { instanceId, jobId } = target;
    const expectedTurnId = typeof payload?.expectedTurnId === 'string' ? payload.expectedTurnId.trim() : '';
    const rawText = typeof payload?.text === 'string' ? payload.text : '';
    const trimmedText = rawText.trim();

    if (!expectedTurnId || expectedTurnId.length > 128) {
      return { ok: false, error: 'invalid_turn_id', message: 'Missing or invalid expectedTurnId.' };
    }
    if (!trimmedText || rawText.length > 4000) {
      return { ok: false, error: 'invalid_steer_text', message: 'Steer text must be between 1 and 4000 characters.' };
    }

    const job = jobsMap.get(`${instanceId}:${jobId}`) || null;
    const reply = await sendControl(instanceId, {
      cmd: 'steer', jobId,
      threadId: (typeof payload?.threadId === 'string' && payload.threadId.trim()) || job?.threadId || null,
      expectedTurnId, text: trimmedText,
    });
    if (reply?.ok === true) return { ok: true, turnId: reply.turnId || expectedTurnId };
    return {
      ok: false,
      error: reply?.code || reply?.error || 'steer_failed',
      ...(reply?.activeTurnId !== undefined ? { activeTurnId: reply.activeTurnId } : {}),
      message: reply?.message || 'Steer command failed.',
    };
  }

  async function interrupt(payload = {}) {
    const target = controlTarget(payload);
    if (!target.ok) return target;
    const { instanceId, jobId } = target;
    const reason =
      typeof payload?.reason === 'string' && payload.reason.trim()
        ? payload.reason.trim().slice(0, 120)
        : 'user_interrupt';

    const localKey = `${instanceId}:${jobId}`;
    const localFn = localInterrupts.get(localKey);
    if (typeof localFn === 'function') {
      localInterrupts.delete(localKey);
      try { await Promise.resolve(localFn(reason)); } catch {}
      const cur = jobsMap.get(localKey);
      if (cur && (cur.status === 'starting' || cur.status === 'running')) {
        const nowMs = Date.now();
        jobsMap.set(localKey, {
          ...cur, status: 'interrupted', canSteer: false, canInterrupt: false,
          finishedAt: cur.finishedAt || nowMs, updatedAt: nowMs,
        });
        scheduleOnChange();
      }
      return { ok: true, jobId, status: 'interrupted' };
    }

    const reply = await sendControl(instanceId, { cmd: 'interrupt', jobId, reason });
    if (reply?.ok === true) return { ok: true, jobId, status: reply.status || 'interrupted' };
    return {
      ok: false,
      error: reply?.code || reply?.error || 'interrupt_failed',
      message: reply?.message || 'Interrupt command failed.',
    };
  }

  function isThreadBusy(threadId) {
    for (const job of jobsMap.values()) {
      if (job.threadId === threadId && (job.status === 'starting' || job.status === 'running')) {
        return true;
      }
    }
    return false;
  }

  function openTui(payload = {}, callOpts = {}) {
    return openCodexTuiStateless(payload, {
      stateDir: paths.stateDir, homeDir, locksDir, env, platform, fsImpl, isPidAlive,
      launchTerminalFn: callOpts.launchTerminalFn || launchTerminalFn, isThreadBusy,
    });
  }

  function registerLocalJob(snapshot = {}, onInterrupt = null) {
    const inst = typeof snapshot?.instanceId === 'string' && snapshot.instanceId.trim()
      ? snapshot.instanceId.trim()
      : 'daemon-local';
    const rawId = typeof snapshot?.jobId === 'string' && snapshot.jobId.trim()
      ? snapshot.jobId.trim()
      : `local-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const snap = normalizeJobSnapshot({ ...snapshot, jobId: rawId }, inst);
    if (!snap) return null;
    const jobKey = `${snap.instanceId}:${snap.jobId}`;
    if (snap.conversationId && !snap.parentConversationId && !snap.rootConversationId) {
      const lineage = readConversationLineage(snap.conversationId);
      if (lineage.parentConversationId) snap.parentConversationId = lineage.parentConversationId;
      if (lineage.rootConversationId) snap.rootConversationId = lineage.rootConversationId;
    }
    jobsMap.set(jobKey, snap);
    if (typeof onInterrupt === 'function') localInterrupts.set(jobKey, onInterrupt);
    else localInterrupts.delete(jobKey);
    pruneJobsRing();
    scheduleOnChange();
    return snap;
  }

  function updateLocalJob(jobId, patch = {}, instanceId = 'daemon-local') {
    const cleanId = typeof jobId === 'string' ? jobId.trim() : '';
    const inst = typeof instanceId === 'string' && instanceId.trim() ? instanceId.trim() : 'daemon-local';
    const jobKey = `${inst}:${cleanId}`;
    const prev = jobsMap.get(jobKey);
    if (!prev) return null;
    const next = normalizeJobSnapshot({ ...prev, ...patch, jobId: prev.jobId, updatedAt: Date.now() }, prev.instanceId);
    if (!next) return null;
    jobsMap.set(jobKey, next);
    scheduleOnChange();
    return next;
  }

  function finishLocalJob(jobId, patch = {}, instanceId = 'daemon-local') {
    const cleanId = typeof jobId === 'string' ? jobId.trim() : '';
    const inst = typeof instanceId === 'string' && instanceId.trim() ? instanceId.trim() : 'daemon-local';
    const jobKey = `${inst}:${cleanId}`;
    localInterrupts.delete(jobKey);
    const prev = jobsMap.get(jobKey);
    if (!prev) return null;
    const nowMs = Date.now();
    const next = normalizeJobSnapshot({
      ...prev,
      ...patch,
      jobId: prev.jobId,
      status: patch?.status || 'completed',
      finishedAt: patch?.finishedAt || nowMs,
      updatedAt: nowMs,
    }, prev.instanceId);
    if (!next) return null;
    jobsMap.set(jobKey, next);
    scheduleOnChange();
    return next;
  }

  function disconnectClients() {
    closed = true;
    clearOnChangeTimer();
    localInterrupts.clear();
    for (const [, pending] of pendingControls.entries()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, code: 'broker_closed', message: 'Broker closed.' });
    }
    pendingControls.clear();
    for (const sock of allSockets) {
      try { sock.destroy(); } catch {}
    }
    allSockets.clear();
    socketsByInstance.clear();
  }

  function removeIpcFiles() {
    try { safeUnlinkSocketFile(paths.sockPath, fsImpl); } catch {}
    try { fsImpl.rmSync?.(paths.tokenPath, { force: true }); } catch {}
  }

  function closeSync() {
    if (closed) return;
    disconnectClients();
    try { server.close(); } catch {}
    removeIpcFiles();
  }

  async function close() {
    if (closed) return;
    disconnectClients();
    await new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch { resolve(); }
    });
    removeIpcFiles();
  }

  return {
    paths, list, steer, interrupt, openTui, close, closeSync,
    registerLocalJob, updateLocalJob, finishLocalJob,
  };
}

export async function initDefaultCodexMcpJobsBroker(opts = {}) {
  if (defaultBroker) return defaultBroker;
  if (defaultBrokerInitPromise) return defaultBrokerInitPromise;
  defaultBrokerInitPromise = initCodexMcpJobsBroker(opts)
    .then((broker) => {
      defaultBroker = broker;
      defaultBrokerInitPromise = null;
      return broker;
    })
    .catch((err) => {
      defaultBrokerInitPromise = null;
      throw err;
    });
  return defaultBrokerInitPromise;
}

export function getDefaultCodexMcpJobsBroker() {
  return defaultBroker;
}

export function shutdownDefaultCodexMcpJobsBroker() {
  const cur = defaultBroker;
  defaultBroker = null;
  defaultBrokerInitPromise = null;
  cur?.closeSync();
}

export async function handleCodexMcpJobsList(payload = {}, opts = {}) {
  const broker = opts.broker || defaultBroker;
  if (!broker) return { ok: true, jobs: [], activeCount: 0 };
  return broker.list(payload);
}

export async function handleCodexMcpJobsSteer(payload = {}, opts = {}) {
  const broker = opts.broker || defaultBroker;
  if (!broker) {
    return { ok: false, error: 'broker_unavailable', message: 'Codex MCP jobs broker is not active.' };
  }
  return broker.steer(payload);
}

export async function handleCodexMcpJobsInterrupt(payload = {}, opts = {}) {
  const broker = opts.broker || defaultBroker;
  if (!broker) {
    return { ok: false, error: 'broker_unavailable', message: 'Codex MCP jobs broker is not active.' };
  }
  return broker.interrupt(payload);
}

export async function handleCodexMcpJobsOpenTui(payload = {}, opts = {}) {
  const broker = opts.broker || defaultBroker;
  if (broker) return broker.openTui(payload, opts);
  return openCodexTuiStateless(payload, opts);
}
