import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { splitShellSegmentsWithOffsets, tokenizeSegment } from '../lib/core.gen.mjs';
import { jsonRows } from '../lib/git-landing.mjs';
import { readTranscriptTailUtf8 } from '../lib/conversation-state.mjs';

export const MODEL_GUARD_CONFIG = Object.freeze({
  DEFAULT_MAIN_SESSION_MODEL: 'gemini-4-neon-xhigh',
  DEFAULT_EXECUTOR_MODEL: 'gemini-4-neon-high',
  DISALLOWED_CREATE_CONV_ALIASES: new Set(['pro']),
  OPUS_MODEL_RE: /claude[-_\s]?opus|\bopus\b/i,
  INHERITING_SUBAGENT_TYPES: new Set(['worker', 'runner']),
  SESSION_MODEL_STATE_FILENAME: 'session-model-state.json',
  HANDOFF_TAG: 'milestone-handoff',
});

const CREATE_CONV_ENDPOINT_RE = /ConversationService\/CreateConversation\b/;
const CONV_SERVICE_RE = /\bConversationService\b/;
const SCRIPT_MAX_BYTES = 128 * 1024;
const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

function resolveStateDir(opts = {}) {
  return String(
    opts.stateDir || process.env.ANTI_CLAUDE_STATE_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude')
  ).trim();
}

export function readSyncedExecutorModel(opts = {}) {
  const { DEFAULT_EXECUTOR_MODEL, DISALLOWED_CREATE_CONV_ALIASES, OPUS_MODEL_RE, SESSION_MODEL_STATE_FILENAME } = MODEL_GUARD_CONFIG;
  const stateDir = resolveStateDir(opts);
  const filePath = path.join(stateDir, SESSION_MODEL_STATE_FILENAME);
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const cand = typeof raw?.executorModelId === 'string' ? raw.executorModelId.trim() : '';
    if (cand && SAFE_MODEL_ID_RE.test(cand) && !DISALLOWED_CREATE_CONV_ALIASES.has(cand.toLowerCase()) && !OPUS_MODEL_RE.test(cand)) {
      return cand;
    }
  } catch {}
  return DEFAULT_EXECUTOR_MODEL;
}

function readScript(file, cwd) {
  try {
    const resolved = path.resolve(cwd || '.', file);
    const st = fs.statSync(resolved);
    if (st.isFile() && st.size > 0 && st.size <= SCRIPT_MAX_BYTES) return fs.readFileSync(resolved, 'utf8');
  } catch {}
  return '';
}

function jsonRequest(text, inline) {
  try {
    const data = JSON.parse(text);
    const model = typeof data?.model === 'string' ? data.model.trim() : '';
    return {
      models: model ? [model] : [],
      handoff: Boolean(inline && model && Array.isArray(data.tags) &&
        data.tags.length === 1 && data.tags[0] === MODEL_GUARD_CONFIG.HANDOFF_TAG),
    };
  } catch { return null; }
}

const MISSING = { models: [] };
const HTTP_COMMAND = /^(?:curl|wget|irm|iwr|Invoke-RestMethod|Invoke-WebRequest)$/i;
const BODY_FLAG = /^(?:-d|--data(?:-raw|-binary|-ascii)?|--json|--post-data|-Body)$/i;

function shellRequest(args, inline) {
  const bodies = [];
  let endpoints = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const eq = arg.indexOf('=');
    if (BODY_FLAG.test(arg)) bodies.push(args[++i]);
    else if (eq > 0 && BODY_FLAG.test(arg.slice(0, eq))) bodies.push(arg.slice(eq + 1));
    else if (/^-d\{/.test(arg)) bodies.push(arg.slice(2));
    else if (/^(?:-H|--header|-Headers|-o|--output|-UserAgent)$/i.test(arg)) i++;
    else if (CREATE_CONV_ENDPOINT_RE.test(arg)) endpoints++;
  }
  if (!endpoints) return null;
  if (endpoints !== 1 || bodies.length !== 1) return MISSING;
  return jsonRequest(bodies[0], inline) || MISSING;
}

// Tokenize literal strings as units so calls in comments, prompts and quoted
// examples cannot donate a model to another request. Never evaluate source.
const CODE_TOKEN = /#[^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60|[\w$]+(?:\.[\w$]+)*|[^\s]/g;
const CALL = /^(?:rpc|fetch|axios(?:\.post|\.request)?|(?:requests|httpx|https?)\.(?:post|request)|urllib(?:\.request)?\.(?:Request|urlopen))$/i;

function literal(token) {
  if (!token || !/^["'\x60]/.test(token)) return '';
  return token.slice(1, -1).replace(/\\(["'\\])/g, '$1');
}

// Split only the immediate children of a call, object or array.
function parts(tokens, start) {
  const result = [];
  let depth = 0, from = start + 1;
  for (let i = from; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '(' || t === '{' || t === '[') depth++;
    else if (t === ')' || t === '}' || t === ']') {
      if (depth-- === 0) {
        if (i > from) result.push(tokens.slice(from, i));
        return result;
      }
    } else if (t === ',' && depth === 0) {
      result.push(tokens.slice(from, i));
      from = i + 1;
    }
  }
  return [];
}

function field(tokens, key) {
  if (tokens[0] !== '{') return [];
  const pairs = parts(tokens, 0).filter(([k, sep]) => (literal(k) || k) === key && sep === ':');
  return pairs.length === 1 ? pairs[0].slice(2) : [];
}

function assignment(tokens, pos) {
  if (tokens[pos] === 'f') pos++;
  const start = pos;
  if (['JSON.stringify', 'json.dumps', 'dict'].includes(tokens[pos])) pos++;
  if (!['{', '[', '('].includes(tokens[pos])) return tokens.slice(start, start + 1);
  let depth = 0;
  for (let i = pos; i < tokens.length; i++) {
    const token = tokens[i];
    if (['{', '[', '('].includes(token)) depth++;
    else if (['}', ']', ')'].includes(token) && --depth === 0) return tokens.slice(start, i + 1);
  }
  return [];
}

function codeRequests(source, inline) {
  const tokens = (source.match(CODE_TOKEN) || []).filter((t) => !/^(?:#|\/\/|\/\*)/.test(t));
  const vars = new Map(), requests = [];
  const service = tokens.some((t) => CONV_SERVICE_RE.test(t));
  let endpoints = 0;
  const valueOf = (expr) => vars.get(expr[0]) || expr;
  function payload(expr, depth = 0) {
    if (depth > 8) return MISSING;
    const raw = valueOf(expr);
    if (!raw.length) return MISSING;
    if (/^(?:JSON\.stringify|json\.dumps|dict)$/.test(raw[0])) {
      const args = parts(raw, 1);
      if (raw[0] !== 'dict') return payload(args[0] || [], depth + 1);
      const model = args.find(([k, sep]) => k === 'model' && sep === '=')?.[2];
      return literal(model) ? { models: [literal(model)] } : MISSING;
    }
    if (literal(raw[0])) return jsonRequest(literal(raw[0]), inline && expr === raw) || MISSING;
    if (raw[0] !== '{') return MISSING;
    const modelExpr = field(raw, 'model');
    if (modelExpr.length === 1 && literal(modelExpr[0])) return { models: [literal(modelExpr[0])] };
    const ref = valueOf(modelExpr);
    if (ref[0] === '[') return { models: parts(ref, 0).map(([t]) => literal(t)).filter(Boolean) };
    return literal(ref[0]) ? { models: [literal(ref[0])] } : MISSING;
  }
  for (let i = 0; i < tokens.length; i++) {
    const name = tokens[i];
    if (CREATE_CONV_ENDPOINT_RE.test(literal(name))) endpoints++;
    if (tokens[i + 1] === '=' && /^[\w$]+$/.test(name)) {
      vars.set(name, assignment(tokens, i + 2));
    }
    if (tokens[i + 1] !== '(' || !CALL.test(name)) continue;
    const args = parts(tokens, i + 1);
    const rpc = name.toLowerCase() === 'rpc';
    const urlIndex = /\.(?:request)$/i.test(name) && /^(?:requests|httpx)\./i.test(name) ? 1 : 0;
    const url = args[urlIndex] || [];
    const address = valueOf(url).map(literal).join('');
    if (rpc ? !(service && address === 'CreateConversation') : !CREATE_CONV_ENDPOINT_RE.test(address)) continue;
    let data = args[urlIndex + 1] || [];
    const named = args.find(([k, sep]) => /^(?:json|data|body)$/.test(k) && sep === '=');
    if (named) data = named.slice(2);
    else if (/^(?:fetch|https?\.request)$/i.test(name)) data = field(valueOf(data), 'body');
    requests.push(payload(data));
  }
  if (!requests.length && endpoints && (vars.has('url') || vars.has('payload') || vars.has('models') || vars.has('models_to_try'))) {
    // Simple launch scripts may only declare the endpoint and a payload/list.
    const list = vars.get('models') || vars.get('models_to_try');
    if (endpoints > 1) return [MISSING];
    if (list) return [{ models: parts(list, 0).map(([t]) => literal(t)).filter(Boolean) }];
    return [payload(['payload'])];
  }
  return requests;
}

function subchatRequest(args) {
  let model;
  for (let i = 1; i < args.length; i++) {
    const token = args[i];
    if (token !== '--model' && !token.startsWith('--model=')) continue;
    if (model !== undefined) return MISSING;
    model = (token === '--model' ? args[++i] : token.slice(8))?.trim();
    if (!model || !SAFE_MODEL_ID_RE.test(model)) return MISSING;
  }
  return model ? { models: [model] } : { syncedExecutor: true };
}

function collectRequests(cmdLine, cwd, inline = true, depth = 0) {
  if (depth > 6) return [MISSING];
  const requests = [];
  const platform = /\\"/.test(cmdLine) ? 'linux' : process.platform;
  for (const { text } of splitShellSegmentsWithOffsets(cmdLine, platform)) {
    const tokens = tokenizeSegment(text, null, platform);
    if (/^\$[\w:]+$/.test(tokens[0]) && tokens[1] === '=') tokens.splice(0, 2);
    while (/^(?:[A-Za-z_]\w*=|(?:env|sudo|command)$)/.test(tokens[0])) tokens.shift();
    const entry = tokens.shift() || '';
    const name = entry.split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
    if (HTTP_COMMAND.test(name)) {
      let start = 0;
      for (let i = 0; i <= tokens.length; i++) {
        if (i !== tokens.length && tokens[i] !== '--next') continue;
        const request = shellRequest(tokens.slice(start, i), inline);
        if (request) requests.push(request);
        start = i + 1;
      }
      continue;
    }
    const node = /^(?:node|nodejs)$/.test(name);
    const python = /^(?:py|python(?:\d+(?:\.\d+)?)?)$/.test(name);
    const shell = /^(?:pwsh|powershell|sh|bash|zsh)$/.test(name);
    let file = entry, code = '';
    if (node || python || shell) {
      file = '';
      while (tokens.length) {
        const arg = tokens.shift();
        if (node && /^(?:--test|--check|-c)(?:=|$)/.test(arg)) break;
        if (python && arg === '-m') break;
        if (node ? /^(?:-e|--eval|-p|--print)$/.test(arg) : /^-(?:c|command)$/i.test(arg)) {
          code = (shell && tokens.length > 1) ? tokens.join(' ') : tokens[0] || '';
          break;
        }
        if (/^(?:-X|-W|-r|--require|--import|--loader|--input-type|-ExecutionPolicy|-WindowStyle)$/i.test(arg)) tokens.shift();
        else if (!arg.startsWith('-')) { file = arg; break; }
      }
    }
    if (file && tokens[0] === 'spawn' && (node || file === entry) &&
        /(?:^|[\\/])maga-(?:fleet|anchors)[\\/]bin[\\/]subchat\.mjs$/i.test(path.resolve(cwd || '.', file))) {
      requests.push(subchatRequest(tokens));
      continue;
    }
    if (!code && /\.(?:py|mjs|js|cjs|ps1|sh)$/i.test(file)) {
      code = readScript(file, cwd);
    }
    if (!code) continue;
    const isInline = inline && !file;
    if (shell || /\.(?:ps1|sh)$/i.test(file)) {
      requests.push(...collectRequests(code, cwd, isInline, depth + 1));
    } else if (CONV_SERVICE_RE.test(code)) {
      requests.push(...codeRequests(code, isInline));
    }
  }
  return requests;
}

function evaluateCreateConvPayload({ models, handoff }, expectedExecutor, singleRequest) {
  const { DISALLOWED_CREATE_CONV_ALIASES, OPUS_MODEL_RE, HANDOFF_TAG } = MODEL_GUARD_CONFIG;
  if (models.some((m) => OPUS_MODEL_RE.test(m))) {
    return {
      decision: 'deny',
      reason:
        '[MAGA Fleet · CreateConversation Guard] Creating a top-level Opus conversation is disallowed to protect Opus quota. ' +
        `Pass \`"model": "${expectedExecutor}"\` and summon \`review-opus\` via \`swarm\` (\`opus-gate\`) inside the session instead.`,
    };
  }
  if (models.some((m) => DISALLOWED_CREATE_CONV_ALIASES.has(m.toLowerCase()))) {
    return {
      decision: 'deny',
      reason:
        '[MAGA Fleet · CreateConversation Guard] `"model": "pro"` silently routes to Hydrogen. ' +
        `Pass explicit \`"model": "${expectedExecutor}"\` (or \`"${HANDOFF_TAG}"\` tag for manual handoff inheriting the parent model).`,
    };
  }
  if (singleRequest && handoff) return null;
  if (!models.length) {
    return {
      decision: 'deny',
      reason:
        '[MAGA Fleet · CreateConversation Guard] Missing explicit `"model"` (defaults to `"flash"`). ' +
        `Pass \`"model": "${expectedExecutor}"\` (the synced Orchestrator executor model), or tag manual handoffs with \`"${HANDOFF_TAG}"\`.`,
    };
  }
  const expectedLower = expectedExecutor.toLowerCase();
  const mismatched = models.filter((m) => m.toLowerCase() !== expectedLower);
  if (mismatched.length) {
    return {
      decision: 'deny',
      reason:
        `[MAGA Fleet · CreateConversation Guard] Non-handoff CreateConversation must use the synced Orchestrator executor model \`"${expectedExecutor}"\` ` +
        `(got ${mismatched.map((m) => `\`"${m}"\``).join(', ')}). ` +
        `Update the request to \`"model": "${expectedExecutor}"\`, or tag manual handoffs with \`"${HANDOFF_TAG}"\`.`,
    };
  }
  return null;
}

export function checkCreateConversationGuard(cmdLine, opts = {}) {
  if (!cmdLine) return null;
  const requests = collectRequests(cmdLine, opts.cwd);
  if (!requests.length) return null;
  const expectedExecutor = readSyncedExecutorModel(opts);
  for (const request of requests) {
    const payload = request.syncedExecutor ? { models: [expectedExecutor] } : request;
    const verdict = evaluateCreateConvPayload(payload, expectedExecutor, requests.length === 1);
    if (verdict) return verdict;
  }
  return null;
}

function readLatestPlannerModel(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return '';
  try {
    const lines = readTranscriptTailUtf8(transcriptPath).split(/\r?\n/);
    for (const row of jsonRows(lines.reverse())) {
      if (row.type !== 'PLANNER_RESPONSE') continue;
      const model = String(row.model || row.modelName || row.model_name || '').trim();
      if (model) return model;
    }
  } catch {}
  return '';
}

export function evaluate(event, ctx) {
  if (event !== 'PreToolUse') return null;
  const { toolName, args, payload } = ctx;
  const lowerTool = String(toolName || '').trim().toLowerCase();

  if (lowerTool === 'run_command') {
    const cmdLine = String(args?.CommandLine || args?.command || '').trim();
    const cwd = String(args?.Cwd || args?.cwd || payload?.cwd || '').trim();
    return checkCreateConversationGuard(cmdLine, {
      stateDir: ctx.stateDir || ctx.opts?.stateDir,
      cwd,
    });
  }

  if (!ctx.fleetActive || lowerTool !== 'invoke_subagent') return null;
  const typeName = String(args?.TypeName ?? args?.typeName ?? '').trim();
  if (!MODEL_GUARD_CONFIG.INHERITING_SUBAGENT_TYPES.has(typeName.toLowerCase())) return null;
  const parentModel = readLatestPlannerModel(payload?.transcriptPath) || String(payload?.modelName || '').trim();
  if (!MODEL_GUARD_CONFIG.OPUS_MODEL_RE.test(parentModel)) return null;
  return {
    decision: 'ask',
    reason:
      `[MAGA Fleet · Opus Subagent Guard] Active parent runs on Claude Opus and \`${typeName}\` uses \`model: inherit\`, which will burn Opus quota. ` +
      'Confirm only if intentional, or switch parent to Gemini Neon before delegating.',
  };
}
