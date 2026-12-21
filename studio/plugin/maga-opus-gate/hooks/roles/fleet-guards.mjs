import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

const HTTP_INVOKE_RE = /\b(?:curl|fetch|wget|axios|urllib|requests|httpx|Invoke-RestMethod|Invoke-WebRequest)\b|\bhttps?\.request\b/i;
const CREATE_CONV_ENDPOINT_RE = /ConversationService\/CreateConversation\b/;
const CONV_SERVICE_RE = /\bConversationService\b/;
const CREATE_CONV_METHOD_RE = /["'`]CreateConversation["'`]/;
const UNESCAPED_MODEL_RE = /(?:["']model["']|\bmodel)\s*[:=]\s*(["'])([^"'\r\n\\{},]+)\1/gi;
const ESCAPED_MODEL_RE = /\\"model\\"\s*:\s*\\"([^"\\\r\n{},]+)\\"/gi;
const MODELS_LIST_RE = /\bmodels?(?:_to_try)?\s*=\s*\[([^\]]{1,512})\]/gi;
const QUOTED_STR_RE = /(["'])([^"'\r\n]{1,128})\1/g;
const CREATE_CONV_COUNT_RE = /ConversationService\/CreateConversation\b/g;
const SCRIPT_PATH_RE = /(?:"([^"\r\n]+?\.(?:py|mjs|js|cjs|ps1|sh))"|'([^'\r\n]+?\.(?:py|mjs|js|cjs|ps1|sh))'|([^\s"'`;&|<>]+?\.(?:py|mjs|js|cjs|ps1|sh)))/gi;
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

function extractCreateConvModels(text) {
  const models = [];
  for (const m of text.matchAll(UNESCAPED_MODEL_RE)) {
    const val = String(m[2] || '').trim();
    if (val) models.push(val);
  }
  for (const m of text.matchAll(ESCAPED_MODEL_RE)) {
    const val = String(m[1] || '').trim();
    if (val) models.push(val);
  }
  for (const m of text.matchAll(MODELS_LIST_RE)) {
    const body = String(m[1] || '');
    for (const s of body.matchAll(QUOTED_STR_RE)) {
      const val = String(s[2] || '').trim();
      if (val && SAFE_MODEL_ID_RE.test(val)) models.push(val);
    }
  }
  return models;
}

function hasCreateConversationEndpoint(text) {
  return CREATE_CONV_ENDPOINT_RE.test(text) || (CONV_SERVICE_RE.test(text) && CREATE_CONV_METHOD_RE.test(text));
}

const NON_EXEC_CMD_RE = /^(?:git|rg|grep|egrep|fgrep|ls|dir|cat|type|head|tail|wc|stat|echo|printf|Write-Output|Write-Host|Get-Content|Get-Item|Select-String|Test-Path|Resolve-Path|Copy-Item|Move-Item|Remove-Item|cp|mv|rm|touch|mkdir|cd|Set-Location)\b/i;

function splitCommandSegments(cmdLine) {
  return String(cmdLine || '').split(/(?:\r?\n|&&|\|\||[;|])/);
}

function stripLeadingEnvAndQuotes(seg) {
  return seg.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '');
}

function collectCandidateScriptTexts(cmdLine, cwd = '') {
  const texts = [];
  const seen = new Set();
  for (const rawSeg of splitCommandSegments(cmdLine)) {
    const seg = stripLeadingEnvAndQuotes(rawSeg);
    if (!seg || NON_EXEC_CMD_RE.test(seg)) continue;
    for (const m of seg.matchAll(SCRIPT_PATH_RE)) {
      const rawPath = String(m[1] || m[2] || m[3] || '').trim();
      if (!rawPath || seen.has(rawPath)) continue;
      seen.add(rawPath);
      const resolved = path.isAbsolute(rawPath) ? rawPath : (cwd ? path.resolve(cwd, rawPath) : path.resolve(rawPath));
      let st = null;
      try { st = fs.statSync(resolved); } catch { continue; }
      if (!st.isFile() || st.size <= 0 || st.size > SCRIPT_MAX_BYTES) continue;
      let body = '';
      try { body = fs.readFileSync(resolved, 'utf8'); } catch { continue; }
      if (hasCreateConversationEndpoint(body)) texts.push(body);
      if (texts.length >= 4) return texts;
    }
  }
  return texts;
}

function parseJsonObjectCandidate(rawObj) {
  try {
    const parsed = JSON.parse(rawObj);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  if (/^\{\s*\\"/.test(rawObj)) {
    try {
      const unescaped = rawObj.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      const parsed = JSON.parse(unescaped);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

function hasInlineHandoffPayload(text, models) {
  if (models.length !== 1) return false;
  if (MODELS_LIST_RE.test(text)) { MODELS_LIST_RE.lastIndex = 0; return false; }
  MODELS_LIST_RE.lastIndex = 0;
  const endpointMatches = (text.match(CREATE_CONV_COUNT_RE) || []).length;
  if (endpointMatches !== 1) return false;
  let depth = 0, start = -1, inDbl = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inDbl) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inDbl = false;
      continue;
    }
    if (ch === '"') { inDbl = true; continue; }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        const parsed = parseJsonObjectCandidate(text.slice(start, i + 1));
        start = -1;
        if (!parsed) continue;
        if (typeof parsed.model !== 'string' || !parsed.model.trim()) continue;
        if (Array.isArray(parsed.tags) && parsed.tags.some((t) => typeof t === 'string' && t.trim().toLowerCase() === MODEL_GUARD_CONFIG.HANDOFF_TAG)) {
          return true;
        }
      }
    }
  }
  return false;
}

function evaluateCreateConvPayload(text, expectedExecutor, { allowHandoffExemption = false } = {}) {
  const { DISALLOWED_CREATE_CONV_ALIASES, OPUS_MODEL_RE, HANDOFF_TAG } = MODEL_GUARD_CONFIG;
  const models = extractCreateConvModels(text);
  const isHandoff = allowHandoffExemption && hasInlineHandoffPayload(text, models);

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
  if (isHandoff) return null;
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
  const expectedExecutor = readSyncedExecutorModel(opts);
  const inlineHit = HTTP_INVOKE_RE.test(cmdLine) && hasCreateConversationEndpoint(cmdLine);
  if (inlineHit) {
    return evaluateCreateConvPayload(cmdLine, expectedExecutor, { allowHandoffExemption: true });
  }
  const scriptTexts = collectCandidateScriptTexts(cmdLine, opts.cwd || '');
  for (const body of scriptTexts) {
    const verdict = evaluateCreateConvPayload(body, expectedExecutor, { allowHandoffExemption: false });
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
