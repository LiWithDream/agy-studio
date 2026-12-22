/**
 * AGY Studio Codex Review — Pure Node Stdio MCP Server (JSON-RPC 2.0).
 * Pure Node built-ins + ./lib/* only (I5 standalone plugin invariant).
 * Never writes diagnostic logs to stdout; reaps all active jobs on stdin EOF/signals.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import {
  classifyCodexTransport, evaluateRepoAccess, evaluateWorktreeIsolation, isCodexExecEnabled,
  probeCodexAuthStatus, readCodexConfig,
} from './lib/codex-policy.mjs';
import {
  cancelJob, closeSharedCodexRuntime, createManagedIpcClient, defaultActiveJobs, killAllActiveJobs,
  listActiveJobs, MAX_CONCURRENT_JOBS, probeCodexBinary, reapStaleRecordedPids, runCodexReview, VALID_EFFORTS, isValidDiffBase,
} from './lib/codex-runner.mjs';
import { createCodexAppPool } from './lib/core.gen.mjs';
import { runCodexExec, runCodexResume } from './lib/codex-exec.mjs';
import { probeOfficialCodexQuota, summarizeCodexTelemetry } from './lib/codex-quota.mjs';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

const MCP_DIR = path.dirname(fileURLToPath(import.meta.url));

export function computeMcpModuleFingerprint(mcpDir = MCP_DIR, fsMod = fs) {
  try {
    const files = [];
    function collect(dir) {
      for (const entry of fsMod.readdirSync(path.join(mcpDir, dir), { withFileTypes: true })) {
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) collect(rel);
        else if (entry.isFile() && /\.(?:mjs|json)$/.test(entry.name)) files.push(rel);
      }
    }
    collect('');
    if (!files.length) return '';
    const hash = createHash('sha256');
    for (const rel of files.sort()) {
      const bytes = fsMod.readFileSync(path.join(mcpDir, rel));
      hash.update(rel).update('\0').update(String(bytes.length)).update('\0').update(bytes);
    }
    return hash.digest('hex');
  } catch {
    return '';
  }
}

function serverFreshness({ mcpDir, fsMod, serverStartedAt, startupFingerprint = '' }) {
  const disk = computeMcpModuleFingerprint(mcpDir, fsMod);
  const known = Boolean(startupFingerprint && disk), stale = known && startupFingerprint !== disk;
  return {
    server_started_at: serverStartedAt, startup_fingerprint: startupFingerprint, disk_fingerprint: disk,
    stale_mcp_server: stale, status: !known ? 'unknown' : stale ? 'stale' : 'fresh',
    advice: stale ? 'Reconnect or restart the MCP server to load updated modules.' : '',
  };
}

function pickFields(obj, keys) {
  const out = {};
  for (const k of keys) if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined) out[k] = obj[k];
  return out;
}

const field = (description, type = 'string') => ({ type, description });
const paths = description => ({ type: 'array', minItems: 1, items: { type: 'string' }, description });
function modelFields(description = 'Optional reasoning effort override.') {
  return {
    model: field('Optional Codex model override.'),
    reasoning_effort: { type: 'string', enum: [...VALID_EFFORTS], description },
    timeout_sec: field('Optional wall-clock timeout in seconds (clamped 5..1800, default 900).', 'number'),
  };
}
function tool(name, description, properties, required) {
  const inputSchema = { type: 'object', additionalProperties: false, ...(required ? { required } : {}), properties };
  return { name, description, inputSchema };
}

export const MCP_TOOLS = Object.freeze([
  tool('codex_review',
    'Run a read-only cross-family code review or architecture/design analysis via local OpenAI Codex CLI (--sandbox read-only) with relay repo allowlist enforcement, strict schema output, and optional read-only session resume. ' +
    'Proactively review material non-UI logic diffs authored by another model family (skip trivial edits and UI/style nits).', {
      cwd: field('Absolute repository or worktree directory path.'),
      prompt: field('Focused review or analysis instructions, diff scope, and invariants (no secrets).'),
      diff_base: field('Git ref for the compact code review diff (default HEAD). Set none to disable injection.'),
      files: { type: 'array', items: { type: 'string' }, description: 'Optional list of focus file paths contained within cwd.' },
      mode: { type: 'string', enum: ['code_review', 'analysis'], description: 'Optional mode: code_review (default adversarial findings) or analysis (architecture/design/experiment evaluation with verified_evidence).' },
      ephemeral: field('Pass --ephemeral on new runs. Defaults to false for code_review (persisting a resumable session_id so R2+ Scope Lock activates automatically) and true for analysis; pass true for one-off throwaway reviews.', 'boolean'),
      session_id: field('Optional session_id from an earlier non-ephemeral codex_review run to resume strictly under --sandbox read-only (must match cwd, mode, and provider).'),
      ...modelFields('Optional reasoning effort override (defaults to "high" for review/analysis).'),
    }, ['cwd', 'prompt']),
  tool('codex_exec',
    'Proactively delegate bounded, test-backed non-UI implementation, surgical refactoring, complex bug fixes, or self-contained backend/algorithm/eval scripts in a linked Git worktree when codexExecEnabled is active. ' +
    'Keep UI/CSS, scaffolding, multi-file glue, trivial edits, and host/cluster loops with the parent or Fleet. ' +
    'Requires explicit owned_files; single writer per worktree, never parallel with worker.', {
      cwd: field('Linked Git worktree directory path.'),
      prompt: field('Clear implementation spec and verification instructions (no secrets).'),
      owned_files: paths('Worktree-relative file paths or directory prefixes Codex may edit or create.'),
      ...modelFields('Optional reasoning effort override (defaults to "low" for bounded execution to conserve quota; omit unless escalating).'),
      allow_non_worktree: field('Allow unprotected primary feature branch when true (never overrides protected repos/branches).', 'boolean'),
      ephemeral: field('Pass --ephemeral (default false so session_id can be resumed).', 'boolean'),
    }, ['cwd', 'prompt', 'owned_files']),
  tool('codex_resume',
    'Resume an earlier worktree-isolated Codex write session by session_id under workspace-write config and owned_files audit.', {
      cwd: field('Linked Git worktree directory path.'),
      session_id: field('Thread/session identifier returned by an earlier codex_exec run.'),
      prompt: field('Follow-up instructions (no secrets).'),
      owned_files: paths('Required non-empty list of worktree-relative file paths or directory prefixes permitted for this turn.'),
      ...modelFields('Optional reasoning effort override (defaults to "low" for bounded execution to conserve quota; omit unless escalating).'),
      allow_non_worktree: field('Allow unprotected primary feature branch when true.', 'boolean'),
    }, ['cwd', 'session_id', 'prompt', 'owned_files']),
  tool('codex_status',
    'Inspect local Codex CLI binary, auth configuration boolean, active provider/relay transport, exec opt-in, active jobs, telemetry, and optional repo/worktree verdict.', {
      cwd: field('Optional target repository/worktree path to evaluate against relay and worktree policy.'),
    }),
  tool('codex_quota',
    'Probe official ChatGPT Codex rate limits via app-server (short-circuits on third-party relays) and summarize local Codex telemetry/cost.', {
      window_days: field('Telemetry window in days (default 7).', 'number'),
      probe_official: field('Whether to query app-server for official quota (default true; skipped on relays).', 'boolean'),
    }),
  tool('codex_cancel',
    'Cancel a specific running codex_review/codex_exec/codex_resume job by job_id or cancel all active jobs ("all"), terminating entire process trees.', {
      job_id: field('Target job_id, or "all" / omitted to cancel all active jobs.'),
    }),
]);

// Snapshot the server-owned allowlists before exposing schemas to callers.
const toolFields = new Map(MCP_TOOLS.map(t => [t.name, Object.keys(t.inputSchema.properties)]));

function makeJsonRpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }

function makeJsonRpcError(id, code, message, data = undefined) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id, error: err };
}

function makeToolResultPayload(obj, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], isError: Boolean(isError) };
}

export async function handleToolCall(name, rawArgs = {}, runtimeOpts = {}) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const runnerFn = runtimeOpts.runCodexReviewFn || runCodexReview;
  const execFn = runtimeOpts.runCodexExecFn || runCodexExec;
  const resumeFn = runtimeOpts.runCodexResumeFn || runCodexResume;
  const probeQuotaFn = runtimeOpts.probeOfficialCodexQuotaFn || probeOfficialCodexQuota;
  const summarizeTelemetryFn = runtimeOpts.summarizeCodexTelemetryFn || summarizeCodexTelemetry;
  const cancelJobFn = runtimeOpts.cancelJobFn || cancelJob;
  const killAllFn = runtimeOpts.killAllActiveJobsFn || killAllActiveJobs;
  const listJobsFn = runtimeOpts.listActiveJobsFn || listActiveJobs;
  const registry = runtimeOpts.jobRegistry || defaultActiveJobs;

  const runner = name === 'codex_review' ? runnerFn : name === 'codex_exec' ? execFn : name === 'codex_resume' ? resumeFn : null;
  if (name === 'codex_review' && !isValidDiffBase(args.diff_base)) {
    return makeToolResultPayload({ ok: false, error: 'invalid_diff_base', code: 'invalid_diff_base' }, true);
  }
  if (runner) {
    const res = await runner(pickFields(args, toolFields.get(name)), runtimeOpts);
    return makeToolResultPayload(res, !res?.ok);
  }

  if (name === 'codex_status') {
    const binary = probeCodexBinary(runtimeOpts);
    const { exists, configPath, config } = readCodexConfig(runtimeOpts);
    const transport = classifyCodexTransport(config, runtimeOpts);
    const auth = probeCodexAuthStatus(runtimeOpts), execEnabled = isCodexExecEnabled(runtimeOpts);
    const telemetry = summarizeTelemetryFn(runtimeOpts);
    const activeJobs = listJobsFn(registry, runtimeOpts.now || Date.now);
    const status = {
      ok: true, codex: binary, server_freshness: serverFreshness(runtimeOpts),
      auth: { configured: Boolean(auth.configured), method: auth.method, summary: auth.summary },
      config: {
        exists, config_path: configPath, model: config.model || null,
        reasoning_effort: config.model_reasoning_effort || null,
      },
      transport, exec_enabled: execEnabled, telemetry, active_jobs: activeJobs,
    };
    if (typeof args.cwd === 'string' && args.cwd.trim()) {
      status.repo_access = evaluateRepoAccess(args.cwd, runtimeOpts);
      status.worktree_isolation = evaluateWorktreeIsolation({ ...runtimeOpts, cwd: args.cwd });
    }
    return makeToolResultPayload(status, false);
  }

  if (name === 'codex_quota') {
    const { config } = readCodexConfig(runtimeOpts);
    const transport = classifyCodexTransport(config, runtimeOpts);
    const officialQuota = args.probe_official === false
      ? { available: false, reason: 'probe_skipped', accountType: null, planType: null, primary: null, secondary: null, credits: null }
      : await probeQuotaFn({ ...runtimeOpts, transport });
    const telemetry = summarizeTelemetryFn({ ...runtimeOpts, windowDays: args.window_days });
    return makeToolResultPayload({ ok: true, transport, official_quota: officialQuota, telemetry }, false);
  }

  if (name === 'codex_cancel') {
    const target = typeof args.job_id === 'string' ? args.job_id.trim() : '';
    const res =
      !target || target.toLowerCase() === 'all'
        ? await killAllFn('mcp_cancel', runtimeOpts)
        : await cancelJobFn(target, 'mcp_cancel', runtimeOpts);
    return makeToolResultPayload(res, !res?.ok);
  }

  return null;
}

export async function dispatchJsonRpcMessage(msg, runtimeOpts = {}) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return makeJsonRpcError(null, -32600, 'Invalid Request');
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const id = hasId ? msg.id : null, method = typeof msg.method === 'string' ? msg.method : '';

  if (!method) return hasId ? makeJsonRpcError(id, -32600, 'Invalid Request: missing method') : null;

  // Notifications carry no id and expect no JSON-RPC response.
  if (!hasId || method.startsWith('notifications/')) return null;

  if (method === 'initialize') {
    const reqProto = msg.params?.protocolVersion;
    const protocolVersion =
      typeof reqProto === 'string' && reqProto.trim() ? reqProto.trim() : DEFAULT_PROTOCOL_VERSION;
    return makeJsonRpcResult(id, {
      protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'maga-codex', version: '1.0.0' },
    });
  }

  if (method === 'ping') return makeJsonRpcResult(id, {});

  if (method === 'tools/list') return makeJsonRpcResult(id, { tools: MCP_TOOLS });

  if (method === 'tools/call') {
    const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
    if (!toolName) return makeJsonRpcError(id, -32602, 'Invalid params: missing tool name');
    const progressToken = msg.params?._meta?.progressToken;
    const hasProgressToken =
      (typeof progressToken === 'string' && progressToken.length > 0) ||
      (typeof progressToken === 'number' && Number.isFinite(progressToken));
    const baseOpts = typeof runtimeOpts.prepareToolRuntimeOpts === 'function'
      ? runtimeOpts.prepareToolRuntimeOpts(toolName)
      : runtimeOpts;
    const callOpts = hasProgressToken && typeof baseOpts.emitNotification === 'function'
      ? {
          ...baseOpts,
          onProgress: (info = {}) => {
            try { baseOpts.onProgress?.(info); } catch {}
            try {
              baseOpts.emitNotification('notifications/progress', {
                progressToken, progress: Number.isFinite(info.progress) ? info.progress : 0,
                ...(Number.isFinite(info.total) ? { total: info.total } : {}),
                ...(typeof info.message === 'string' && info.message ? { message: info.message.slice(0, 240) } : {}),
              });
            } catch {}
          },
        }
      : baseOpts;
    const toolRes = await handleToolCall(toolName, msg.params?.arguments || {}, callOpts);
    if (!toolRes) return makeJsonRpcError(id, -32602, `Invalid params: unknown tool '${toolName}'`);
    return makeJsonRpcResult(id, toolRes);
  }

  return makeJsonRpcError(id, -32601, `Method not found: ${method}`);
}

export function createMcpServer(opts = {}) {
  const input = opts.input || process.stdin, output = opts.output || process.stdout;
  const activeQuotaProbes = new Set();
  const baseProbeQuota = opts.probeOfficialCodexQuotaFn || probeOfficialCodexQuota;
  let shuttingDown = false;
  const mcpDir = opts.mcpDir || MCP_DIR;
  let ownedAppPool = null, ownedIpcClient = null;
  const registry = opts.jobRegistry || defaultActiveJobs, fsUse = opts.fsMod || opts.fsImpl || fs;

  const ensureServerWarmRuntime = () => {
    const appPool = opts.appPool || (ownedAppPool ||= (opts.createCodexAppPoolFn || createCodexAppPool)({
      maxWorkers: Math.max(2, Number.isFinite(opts.maxConcurrentJobs) ? Math.floor(opts.maxConcurrentJobs) : MAX_CONCURRENT_JOBS),
      idleTtlMs: opts.idleTtlMs ?? 600_000, codexBin: opts.codexBin || 'codex', codexHome: opts.codexHome,
      env: opts.env || process.env, platform: opts.platform || process.platform,
      spawnFn: opts.spawnFn, killFn: opts.killFn, killGraceMs: opts.killGraceMs,
      handshakeTimeoutMs: opts.handshakeTimeoutMs, interruptGraceMs: opts.interruptGraceMs, fsMod: fsUse,
    }));
    const ipcClient = opts.disableIpc === true
      ? null
      : (opts.ipcClient || (ownedIpcClient ||= createManagedIpcClient({ ...opts, fsImpl: fsUse, jobRegistry: registry })));
    return { appPool, ipcClient };
  };

  const runtimeOpts = {
    ...opts, mcpDir, serverStartedAt: new Date().toISOString(),
    startupFingerprint: computeMcpModuleFingerprint(mcpDir, fsUse), jobRegistry: registry,
    emitNotification: (notifMethod, notifParams) => {
      if (!shuttingDown) writeMessage({ jsonrpc: '2.0', method: notifMethod, params: notifParams });
    },
    prepareToolRuntimeOpts: (toolName) => {
      if (toolName === 'codex_review' || toolName === 'codex_exec' || toolName === 'codex_resume') {
        const { appPool, ipcClient } = ensureServerWarmRuntime();
        return { ...runtimeOpts, appPool, ipcClient };
      }
      return runtimeOpts;
    },
    probeOfficialCodexQuotaFn: (probeOpts = {}) => {
      const ac = new AbortController();
      if (shuttingDown) ac.abort();
      const entry = { controller: ac, promise: null };
      const p = Promise.resolve()
        .then(() => baseProbeQuota({ ...probeOpts, signal: probeOpts.signal || ac.signal }))
        .finally(() => activeQuotaProbes.delete(entry));
      entry.promise = p;
      activeQuotaProbes.add(entry);
      return p;
    },
  };
  const killAllFn = runtimeOpts.killAllActiveJobsFn || killAllActiveJobs;
  if (!runtimeOpts.skipStartupReap) void reapStaleRecordedPids(runtimeOpts).catch(() => {});

  let lineBuf = '';
  const decoder = new StringDecoder('utf8');
  let inputClosed = false, shutdownPromise = null;
  const inFlight = new Set();

  const writeMessage = (payload) => {
    if (!payload || output.destroyed || output.writableEnded) return;
    try { output.write(`${JSON.stringify(payload)}\n`); } catch {}
  };

  const processLine = async (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeMessage(makeJsonRpcError(null, -32700, 'Parse error'));
      return;
    }

    try {
      const resp = await dispatchJsonRpcMessage(parsed, runtimeOpts);
      if (resp) writeMessage(resp);
    } catch (err) {
      const hasId = parsed && typeof parsed === 'object' && parsed.id !== undefined;
      if (hasId) writeMessage(makeJsonRpcError(parsed.id, -32603, String(err?.message || err || 'Internal error')));
    }
  };

  const onData = (chunk) => {
    lineBuf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    const lines = lineBuf.split(/\r?\n/);
    lineBuf = lines.pop() || '';
    for (const line of lines) {
      const p = processLine(line).finally(() => inFlight.delete(p));
      inFlight.add(p);
    }
  };

  const shutdown = (reason = 'mcp_disconnect') => {
    if (shuttingDown) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      for (const entry of activeQuotaProbes) entry.controller.abort();
      const quotaWait = activeQuotaProbes.size > 0
        ? Promise.race([
            Promise.allSettled([...activeQuotaProbes].map((e) => e.promise)),
            new Promise((resolve) => {
              const t = setTimeout(resolve, Math.max(300, (runtimeOpts.killGraceMs ?? 200) + 150));
              t?.unref?.();
            }),
          ])
        : Promise.resolve();
      await Promise.allSettled([Promise.resolve().then(() => killAllFn(reason, runtimeOpts)), quotaWait]);
      await Promise.allSettled([
        ownedAppPool ? ownedAppPool.closeAll() : Promise.resolve(),
        Promise.resolve().then(() => ownedIpcClient?.close()), closeSharedCodexRuntime(),
      ]);
      if (inFlight.size > 0) {
        await Promise.race([
          Promise.allSettled([...inFlight]),
          new Promise((resolve) => {
            const t = setTimeout(resolve, 50);
            t?.unref?.();
          }),
        ]);
      }
      if (typeof opts.onShutdown === 'function') {
        try { await opts.onShutdown(reason); } catch {}
      }
    })();
    return shutdownPromise;
  };

  const onInputClose = () => {
    if (!inputClosed) {
      inputClosed = true;
      lineBuf += decoder.end();
      if (lineBuf.trim()) {
        const p = processLine(lineBuf).finally(() => inFlight.delete(p));
        inFlight.add(p);
        lineBuf = '';
      }
    }
    void shutdown('mcp_disconnect');
  };

  input.on('data', onData);
  input.once('end', onInputClose);
  input.once('close', onInputClose);

  return {
    shutdown, waitIdle: () => Promise.allSettled([...inFlight]),
    destroy: () => {
      input.removeListener('data', onData);
      input.removeListener('end', onInputClose);
      input.removeListener('close', onInputClose);
    },
  };
}

function isDirectMain() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fs.realpathSync.native(fileURLToPath(import.meta.url)).toLowerCase();
    const entryPath = fs.realpathSync.native(path.resolve(process.argv[1])).toLowerCase();
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isDirectMain()) {
  const server = createMcpServer({
    onShutdown: () => {
      // Allow pending stdout flushes briefly before exiting.
      const exitTimer = setTimeout(() => process.exit(0), 25);
      exitTimer.unref?.();
    },
  });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.once(sig, () => { void server.shutdown(`signal_${sig}`).then(() => process.exit(0)); });
  }
}
