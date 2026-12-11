/**
 * AGY Studio Anchors — Pure Node Stdio MCP Server (JSON-RPC 2.0).
 * Pure Node built-ins only (I5 standalone plugin invariant).
 * Exposes a single stateless nomination tool (`anchor_record`); never writes
 * diagnostic logs to stdout and never claims durable commit at MCP return time.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { resolveAnchorPaths } from '../hooks/lib/anchor-paths.mjs';
import { recordAnchorAdoptionCall } from '../hooks/lib/pulse-adoption.mjs';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const VALID_KINDS = Object.freeze(['user_veto', 'verified_dead_end', 'quant_anchor']);
const VALID_KIND_SET = new Set(VALID_KINDS);
const VALID_SCOPES = Object.freeze(['session', 'repo']);
const VALID_SCOPE_SET = new Set(VALID_SCOPES);
const ALLOWED_KEYS = new Set([
  'kind',
  'statement',
  'detail',
  'evidence_ref',
  'tried',
  'why_failed',
  'reopen_if',
  'metric_or_key',
  'value',
  'scope',
]);
const FIELD_LIMITS = Object.freeze({
  statement: 220,
  detail: 480,
  evidence_ref: 120,
  tried: 140,
  why_failed: 160,
  reopen_if: 120,
  metric_or_key: 80,
  value: 80,
});

export const MCP_TOOLS = Object.freeze([
  {
    name: 'anchor_record',
    description:
      'Nominate ONE high-signal session fact NOT already in AGENTS.md so it survives context compaction: a user veto/decision, an empirically falsified dead-end, or a locked quantitative anchor. Dual-layer writing: write statement in the user\'s conversation language as one crisp human-readable sentence (no raw variable names or log fragments) for the UI; put rich anti-drift and /learn evidence (rationale, deltas, constraints, tried/why_failed/reopen_if, evidence_ref) in detail and the structured fields. Do NOT log progress steps or inferences.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'statement', 'evidence_ref'],
      properties: {
        kind: {
          type: 'string',
          enum: ['user_veto', 'verified_dead_end', 'quant_anchor'],
        },
        statement: {
          type: 'string',
          maxLength: 220,
          description:
            'One crisp human-readable sentence in the user\'s conversation language for the UI (<=60 CJK chars or <=120 EN chars, hard cap 220; no raw variable names or log fragments).',
        },
        detail: {
          type: 'string',
          maxLength: 480,
          description:
            'Optional rich anti-drift & /learn detail (<=480 chars): rationale, parameter deltas, exact constraints, or technical nuance kept out of the concise UI statement.',
        },
        evidence_ref: {
          type: 'string',
          maxLength: 120,
          description: 'Prior turn, file:line, command, or metric ref (<=120 chars).',
        },
        tried: {
          type: 'string',
          maxLength: 140,
          description: 'Required for verified_dead_end (<=140 chars).',
        },
        why_failed: {
          type: 'string',
          maxLength: 160,
          description: 'Required for verified_dead_end: observed error/metric/veto (<=160 chars).',
        },
        reopen_if: {
          type: 'string',
          maxLength: 120,
          description: 'Optional condition to revisit a dead-end (<=120 chars).',
        },
        metric_or_key: {
          type: 'string',
          maxLength: 80,
          description: 'Required for quant_anchor (<=80 chars).',
        },
        value: {
          type: 'string',
          maxLength: 80,
          description: 'Required for quant_anchor (<=80 chars).',
        },
        scope: {
          type: 'string',
          enum: ['session', 'repo'],
          description: 'Default session; repo only valid for verified_dead_end.',
        },
      },
    },
  },
]);

function sha1Short(text, n = 12) {
  return crypto.createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, n);
}

function cleanText(raw, maxLen) {
  const collapsed = String(raw || '')
    .replace(/[\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return maxLen > 0 ? collapsed.slice(0, maxLen) : collapsed;
}

function failValidation(error, message) {
  return { ok: false, received: false, error, message };
}

export function handleAnchorRecordCall(rawArgs = {}) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return failValidation('invalid_arguments', 'Arguments must be a JSON object.');
  }

  for (const key of Object.keys(rawArgs)) {
    if (!ALLOWED_KEYS.has(key)) {
      return failValidation('unexpected_parameter', `Unsupported parameter '${key}'.`);
    }
    if (rawArgs[key] !== undefined && typeof rawArgs[key] !== 'string') {
      return failValidation('invalid_type', `Parameter '${key}' must be a string.`);
    }
  }

  const kind = cleanText(rawArgs.kind, 40);
  if (!VALID_KIND_SET.has(kind)) {
    return failValidation('invalid_kind', `kind must be one of: ${VALID_KINDS.join(', ')}.`);
  }

  const statement = cleanText(rawArgs.statement, FIELD_LIMITS.statement);
  if (!statement) {
    return failValidation('missing_statement', 'statement is required and cannot be blank.');
  }

  const evidenceRef = cleanText(rawArgs.evidence_ref, FIELD_LIMITS.evidence_ref);
  if (!evidenceRef) {
    return failValidation('missing_evidence_ref', 'evidence_ref is required and cannot be blank.');
  }

  const rawScope = rawArgs.scope === undefined ? '' : cleanText(rawArgs.scope, 20);
  const scope = rawScope || 'session';
  if (!VALID_SCOPE_SET.has(scope)) {
    return failValidation('invalid_scope', `scope must be one of: ${VALID_SCOPES.join(', ')}.`);
  }
  if (scope === 'repo' && kind !== 'verified_dead_end') {
    return failValidation(
      'invalid_scope_for_kind',
      'scope="repo" is only valid when kind="verified_dead_end".'
    );
  }

  const detail = cleanText(rawArgs.detail, FIELD_LIMITS.detail);
  const tried = cleanText(rawArgs.tried, FIELD_LIMITS.tried);
  const whyFailed = cleanText(rawArgs.why_failed, FIELD_LIMITS.why_failed);
  const reopenIf = cleanText(rawArgs.reopen_if, FIELD_LIMITS.reopen_if);
  const metricOrKey = cleanText(rawArgs.metric_or_key, FIELD_LIMITS.metric_or_key);
  const value = cleanText(rawArgs.value, FIELD_LIMITS.value);

  if (kind === 'verified_dead_end') {
    if (!tried) {
      return failValidation('missing_tried', 'tried is required when kind="verified_dead_end".');
    }
    if (!whyFailed) {
      return failValidation('missing_why_failed', 'why_failed is required when kind="verified_dead_end".');
    }
  }

  if (kind === 'quant_anchor') {
    if (!metricOrKey) {
      return failValidation('missing_metric_or_key', 'metric_or_key is required when kind="quant_anchor".');
    }
    if (!value) {
      return failValidation('missing_value', 'value is required when kind="quant_anchor".');
    }
  }

  const nomination = {
    kind,
    scope,
    statement,
    ...(detail ? { detail } : {}),
    evidence_ref: evidenceRef,
    tried: kind === 'verified_dead_end' ? tried : '',
    why_failed: kind === 'verified_dead_end' ? whyFailed : '',
    reopen_if: kind === 'verified_dead_end' ? reopenIf : '',
    metric_or_key: kind === 'quant_anchor' ? metricOrKey : '',
    value: kind === 'quant_anchor' ? value : '',
  };
  const fingerprint = JSON.stringify(nomination);

  return {
    ok: true,
    received: true,
    nominationId: `nom:${sha1Short(fingerprint, 12)}`,
    kind,
    scope,
    note: 'Nomination received; daemon verifies trajectory authority before durable commit.',
  };
}

function makeJsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function makeJsonRpcError(id, code, message, data = undefined) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id, error: err };
}

function makeToolResultPayload(obj, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj) }],
    isError: Boolean(isError),
  };
}

export function resolveMcpAdoptionPaths(opts = {}) {
  if (opts.adoptionPaths && typeof opts.adoptionPaths === 'object') return opts.adoptionPaths;
  const base = resolveAnchorPaths(opts);
  const hasExplicitAntigravityDir =
    typeof opts.antigravityDir === 'string' && opts.antigravityDir.trim().length > 0;
  // Hooks receive PLUGIN_DATA from the host, while stdio MCP servers may not.
  // Target `<antigravityDir>/plugin_data/maga-anchors` to stay aligned with plugin-pulse.mjs.
  const pluginDataDir =
    opts.pluginDataDir ||
    (!hasExplicitAntigravityDir && process.env.PLUGIN_DATA) ||
    path.join(base.antigravityDir, 'plugin_data', 'maga-anchors');
  return { ...base, pluginDataDir };
}

export async function handleToolCall(name, rawArgs = {}, opts = {}) {
  if (name === 'anchor_record') {
    const res = handleAnchorRecordCall(rawArgs);
    if (res.ok && (opts.recordAdoption === true || opts.adoptionPaths || opts.pluginDataDir)) {
      try {
        const paths = resolveMcpAdoptionPaths(opts);
        recordAnchorAdoptionCall(paths, opts.cid || '', {
          now: opts.now,
          callKey: res.nominationId,
        });
      } catch {}
    }
    return makeToolResultPayload(res, !res.ok);
  }
  return null;
}

export async function dispatchJsonRpcMessage(msg, opts = {}) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return makeJsonRpcError(null, -32600, 'Invalid Request');
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const id = hasId ? msg.id : null;
  const method = typeof msg.method === 'string' ? msg.method : '';

  if (!method) {
    return hasId ? makeJsonRpcError(id, -32600, 'Invalid Request: missing method') : null;
  }

  if (!hasId || method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'initialize') {
    const reqProto = msg.params?.protocolVersion;
    const protocolVersion =
      typeof reqProto === 'string' && reqProto.trim() ? reqProto.trim() : DEFAULT_PROTOCOL_VERSION;
    return makeJsonRpcResult(id, {
      protocolVersion,
      capabilities: {
        tools: {},
      },
      serverInfo: {
        name: 'maga-anchors',
        version: '1.0.0',
      },
    });
  }

  if (method === 'ping') {
    return makeJsonRpcResult(id, {});
  }

  if (method === 'tools/list') {
    return makeJsonRpcResult(id, { tools: MCP_TOOLS });
  }

  if (method === 'tools/call') {
    const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
    if (!toolName) {
      return makeJsonRpcError(id, -32602, 'Invalid params: missing tool name');
    }
    const toolRes = await handleToolCall(toolName, msg.params?.arguments || {}, opts);
    if (!toolRes) {
      return makeJsonRpcError(id, -32602, `Invalid params: unknown tool '${toolName}'`);
    }
    return makeJsonRpcResult(id, toolRes);
  }

  return makeJsonRpcError(id, -32601, `Method not found: ${method}`);
}

export function createMcpServer(opts = {}) {
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  let lineBuf = '';
  const decoder = new StringDecoder('utf8');
  let inputClosed = false;
  let shuttingDown = false;
  let shutdownPromise = null;
  const inFlight = new Set();

  const writeMessage = (payload) => {
    if (!payload || output.destroyed || output.writableEnded) return;
    try {
      output.write(`${JSON.stringify(payload)}\n`);
    } catch {}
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
      const resp = await dispatchJsonRpcMessage(parsed, opts);
      if (resp) writeMessage(resp);
    } catch (err) {
      const hasId = parsed && typeof parsed === 'object' && parsed.id !== undefined;
      if (hasId) {
        writeMessage(makeJsonRpcError(parsed.id, -32603, String(err?.message || err || 'Internal error')));
      }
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
        try {
          await opts.onShutdown(reason);
        } catch {}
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
    shutdown,
    waitIdle: () => Promise.allSettled([...inFlight]),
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
    const realpath = fs.realpathSync.native || fs.realpathSync;
    const selfPath = realpath(fileURLToPath(import.meta.url));
    const entryPath = realpath(path.resolve(process.argv[1]));
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isDirectMain()) {
  const server = createMcpServer({
    recordAdoption: true,
    onShutdown: () => {
      const exitTimer = setTimeout(() => process.exit(0), 25);
      exitTimer.unref?.();
    },
  });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.once(sig, () => {
      void server.shutdown(`signal_${sig}`).then(() => process.exit(0));
    });
  }
}
