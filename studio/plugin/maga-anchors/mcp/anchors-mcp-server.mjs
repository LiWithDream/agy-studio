/**
 * AGY Studio Anchors — Pure Node Stdio MCP Server (JSON-RPC 2.0).
 * Pure Node built-ins only (I5 standalone plugin invariant).
 * Exposes stateless nomination tools (`anchor_record`, `milestone_record`); never writes
 * diagnostic logs to stdout and never claims durable commit at MCP return time.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { isZhUiConfigured, resolveAnchorPaths } from '../hooks/lib/anchor-paths.mjs';
import { recordAnchorAdoptionCall } from '../hooks/lib/pulse-adoption.mjs';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const VALID_KINDS = Object.freeze(['user_veto', 'verified_dead_end', 'quant_anchor']);
const VALID_KIND_SET = new Set(VALID_KINDS);
const VALID_SCOPES = Object.freeze(['session', 'repo']);
const VALID_SCOPE_SET = new Set(VALID_SCOPES);
const VALID_MILESTONE_STATUSES = Object.freeze(['pending', 'active', 'done', 'failed']);
const VALID_MILESTONE_STATUS_SET = new Set(VALID_MILESTONE_STATUSES);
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
const MILESTONE_ALLOWED_KEYS = new Set(['stage_key', 'title', 'status', 'detail', 'evidence_ref']);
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
const MILESTONE_FIELD_LIMITS = Object.freeze({
  stage_key: 64,
  title: 120,
  detail: 480,
  evidence_ref: 120,
});
const STAGE_KEY_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const CJK_CHAR_RE = /[\u3400-\u9fff]/;
const BARE_WORKFLOW_ZH_RE =
  /(?:创建|新建|清理)(?:隔离)?工作树|(?:补齐|跑通|运行|执行)?(?:全量|回归)?(?:单元测试|单测|回归(?:校验|测试)|不变量(?:检查|验证))|(?:补齐|跑通|运行)(?:全量|回归)?测试|提交(?:改动|增量|代码)?(?:给)?(?:独立)?(?:审计|复审|终审|审查)|独立(?:差异)?(?:审计|复审|终审)(?:改动)?|合并(?:主干|主分支|分支)?|推送(?:主干|主分支|远端|代码)?|部署(?:重启)?|重启(?:服务|守护进程)?|执行(?:上线|实机)?烟测|实机(?:截屏)?验图|(?:继续)?推进(?:当前)?(?:阶段|任务|工作)?|核查(?:环境|状态|边界)|检查(?:状态|环境)|同步进度|验证结果|更新文档|(?:第\s*\d+\s*阶段|阶段\s*\d+)/g;
const BARE_WORKFLOW_EN_RE =
  /\b(?:(?:create|new|clean\s*up|cleanup)\s+(?:an?\s+|isolated\s+)?worktree|worktree|(?:run|add)\s+(?:all\s+|full\s+|unit\s+|regression\s+)?tests?|unit\s+tests?|regression\s+tests?|code\s+review|review\s+changes|merge(?:\s+(?:branch|into\s+main|to\s+main|main))?|push(?:\s+(?:to\s+)?(?:origin\s+)?(?:main|remote|branch))?|deploy(?:\s+(?:and\s+)?restart)?|restart\s+(?:service|daemon)|smoke\s+tests?|advance(?:\s+(?:current\s+)?(?:stage|phase|task))?|update\s+docs?(?:umentation)?|verify\s+(?:results?|build|changes?)|check\s+status|sync\s+progress|(?:stage|phase)\s*\d+)\b/gi;
const BARE_WORKFLOW_CONNECTORS_ZH_RE = /(?:完成|通过|进行|然后|以及|并且|并|与|和|及|后|再|的|了)/g;
const BARE_WORKFLOW_CONNECTORS_EN_RE =
  /\b(?:and|then|with|to|the|for|in|of|into|on|a|an|all|full|current|next|step|stage|phase|task)\b/gi;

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
  {
    name: 'milestone_record',
    description:
      'Upsert ONE coarse cross-turn stage milestone for the Task Lineage panel (3–8 stages per session; call ONLY on major stage kickoff, phase completion, or before compaction — NEVER per micro-step). Use a stable stage_key to update a stage in-place (active -> done). The title MUST name the concrete subject/module/task + outcome in the user\'s conversation language (NEVER bare workflow verbs like "create worktree / run tests / merge"). Put deliverables, metrics, commits, or handoff boundaries in detail.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['stage_key', 'title', 'status'],
      properties: {
        stage_key: {
          type: 'string',
          maxLength: 64,
          description:
            'Stable semantic slug (a-z0-9._-, 2–64 chars) identifying a coarse stage for in-place upsert.',
        },
        title: {
          type: 'string',
          maxLength: 120,
          description:
            'Concrete subject + outcome in the user\'s conversation language (<=45 CJK chars or <=90 EN chars; NEVER bare workflow verbs).',
        },
        status: {
          type: 'string',
          enum: ['pending', 'active', 'done', 'failed'],
          description: 'Current coarse stage status.',
        },
        detail: {
          type: 'string',
          maxLength: 480,
          description:
            'Optional rich backend stage summary (<=480 chars): deliverables, metrics, commits, or next handoff boundary.',
        },
        evidence_ref: {
          type: 'string',
          maxLength: 120,
          description: 'Optional commit, artifact, run_id, or turn ref (<=120 chars).',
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

export function shouldEnforceZhUi(opts = {}) {
  if (typeof opts?.isZhUi === 'boolean') return opts.isZhUi;
  if (opts?.lang === 'zh') return true;
  if (opts?.lang === 'en') return false;
  const shouldCheckDisk =
    opts?.enforceUiLanguage === true ||
    Boolean(opts?.studioPrefsFile || opts?.userConfigFile || opts?.stateDir || opts?.antigravityDir);
  if (!shouldCheckDisk) return false;
  const effectiveOpts =
    opts?.studioPrefsFile && !opts?.stateDir && !opts?.antigravityDir
      ? { ...opts, stateDir: path.dirname(opts.studioPrefsFile) }
      : opts;
  const paths = resolveAnchorPaths(effectiveOpts);
  const prefsFile =
    opts?.studioPrefsFile || paths.prefsFile || (paths.stateDir ? path.join(paths.stateDir, 'studio-prefs.json') : '');
  const userConfigFile =
    opts?.userConfigFile || paths.userConfigFile || (paths.stateDir ? path.join(paths.stateDir, 'user', 'config.json') : '');
  if ((prefsFile && fs.existsSync(prefsFile)) || (userConfigFile && fs.existsSync(userConfigFile))) {
    return Boolean(isZhUiConfigured({ ...paths, prefsFile, userConfigFile }, effectiveOpts));
  }
  return false;
}

export function isBareWorkflowTitle(title) {
  const stripped = String(title || '')
    .replace(BARE_WORKFLOW_ZH_RE, ' ')
    .replace(BARE_WORKFLOW_EN_RE, ' ')
    .replace(BARE_WORKFLOW_CONNECTORS_ZH_RE, ' ')
    .replace(BARE_WORKFLOW_CONNECTORS_EN_RE, ' ')
    .replace(/[^a-zA-Z0-9\u3400-\u9fff]+/g, '');
  return stripped.length < 2;
}

export function handleAnchorRecordCall(rawArgs = {}, opts = {}) {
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
  if (shouldEnforceZhUi(opts) && !CJK_CHAR_RE.test(statement)) {
    return failValidation(
      'statement_requires_zh',
      'AGY Studio is in Chinese UI mode: rewrite `statement` as one crisp Chinese sentence (<=60 CJK chars) for the Task Lineage UI; keep English identifiers, paths, errors, and metrics in `detail`, `tried`, `why_failed`, or `evidence_ref`.'
    );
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

export function handleMilestoneRecordCall(rawArgs = {}, opts = {}) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return failValidation('invalid_arguments', 'Arguments must be a JSON object.');
  }

  for (const key of Object.keys(rawArgs)) {
    if (!MILESTONE_ALLOWED_KEYS.has(key)) {
      return failValidation('unexpected_parameter', `Unsupported parameter '${key}'.`);
    }
    if (rawArgs[key] !== undefined && typeof rawArgs[key] !== 'string') {
      return failValidation('invalid_type', `Parameter '${key}' must be a string.`);
    }
  }

  const stageKey = cleanText(rawArgs.stage_key, MILESTONE_FIELD_LIMITS.stage_key).toLowerCase();
  if (!STAGE_KEY_RE.test(stageKey)) {
    return failValidation(
      'invalid_stage_key',
      'stage_key must be a 2-64 char semantic slug matching ^[a-z0-9][a-z0-9._-]{1,63}$.'
    );
  }

  const title = cleanText(rawArgs.title, MILESTONE_FIELD_LIMITS.title);
  if (!title) {
    return failValidation('missing_title', 'title is required and cannot be blank.');
  }

  const status = cleanText(rawArgs.status, 20);
  if (!VALID_MILESTONE_STATUS_SET.has(status)) {
    return failValidation('invalid_status', `status must be one of: ${VALID_MILESTONE_STATUSES.join(', ')}.`);
  }

  if (isBareWorkflowTitle(title)) {
    return failValidation(
      'milestone_missing_subject',
      'title looks like a generic workflow action without a concrete subject; name WHICH module, feature, bug, or goal this stage advances or delivers.'
    );
  }

  if (shouldEnforceZhUi(opts) && !CJK_CHAR_RE.test(title)) {
    return failValidation(
      'title_requires_zh',
      'AGY Studio is in Chinese UI mode: rewrite `title` as one concise Chinese stage headline with concrete subject + outcome (<=45 CJK chars); put technical specifics in `detail` or `evidence_ref`.'
    );
  }

  return {
    ok: true,
    received: true,
    milestoneId: `ms:exp:${sha1Short(stageKey, 12)}`,
    stageKey,
    status,
    note: 'Stage milestone received; daemon verifies trajectory authority before durable commit.',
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
    const res = handleAnchorRecordCall(rawArgs, opts);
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
  if (name === 'milestone_record') {
    const res = handleMilestoneRecordCall(rawArgs, opts);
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
    enforceUiLanguage: true,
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
