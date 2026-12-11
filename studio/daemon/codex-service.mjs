/**
 * Managed `maga-codex` Opt-In Antigravity Plugin Service:
 * - Idempotently syncs/removes `maga-codex` (pinned Node & `${PLUGIN_ROOT}`).
 * - Probes local `codex` CLI, `~/.codex/config.toml` transport, official quota (60s TTL cache) & local telemetry.
 * - Manages dual-slot `0600` Codex credentials (`oauth` / `api_key`), `config.toml` updates, and `codex login` OAuth flow.
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HOME, STATE_DIR, STUDIO_PREFS_FILE } from '../../core/daemon/env.mjs';
import { classifyCodexTransport, parseCodexConfigToml, probeOfficialCodexQuota, readCodexConfig, redactMaskedOutput, summarizeCodexTelemetry } from '../../core/shared/codex-core.mjs';
import { killProcessTree, resolveCodexSpawnSpec } from '../../core/shared/codex-process.mjs';
import { readJsonSafe, renameWithWinRetry } from '../../core/shared/fs-atomic.mjs';
import { getPluginTargetDir, isPluginInstalled, syncManagedPlugin } from './plugin-sync.mjs';
import { resolveCanonicalRpcAction } from '../shared/rpc-contract.mjs';

export const CODEX_PLUGIN_NAME = 'maga-codex';

export const CODEX_PLUGIN_FILES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'rules/AGENTS.md',
  'skills/codex-review/SKILL.md',
  'skills/codex-exec/SKILL.md',
  'mcp/codex-mcp-server.mjs',
  'mcp/lib/codex-policy.mjs',
  'mcp/lib/codex-review-modes.mjs',
  'mcp/lib/codex-review-output.mjs',
  'mcp/lib/codex-runner.mjs',
  'mcp/lib/codex-sessions.mjs',
  'mcp/lib/codex-exec.mjs',
  'mcp/lib/codex-quota.mjs',
  'mcp/lib/core.gen.mjs',
  'mcp/lib/review-schema.json',
  'mcp/lib/analysis-schema.json',
  'mcp/lib/exec-schema.json',
]);

const REQUIRED_PLUGIN_FILES = CODEX_PLUGIN_FILES;
const EXECUTABLE_PLUGIN_FILES = new Set(['mcp/codex-mcp-server.mjs']);
const QUOTA_CACHE_TTL_MS = 60_000;
const OAUTH_LOGIN_TIMEOUT_MS = 5 * 60_000;
const AUTH_FILE = 'auth.json';
const OAUTH_SLOT_FILE = 'auth.oauth.slot.json';
const APIKEY_SLOT_FILE = 'auth.apikey.slot.json';
const DEFAULT_CODEX_MODEL = 'gpt-6.2-sol';
const DEFAULT_CODEX_EFFORT = 'high';
const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const MODEL_RE = /^[A-Za-z0-9][\w.:-]{0,127}$/;
const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ANSI_CSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const OAUTH_URL_RE = /https:\/\/auth\.openai\.com\/oauth\/authorize[^\s"'<>\u0000-\u001f\u007f]*/i;
const MANAGED_PROVIDER_KEYS = new Set(['name', 'base_url', 'wire_api', 'requires_openai_auth']);
const TOP_CONFLICT_KEYS = new Set(['model', 'model_reasoning_effort', 'model_provider', 'profile', 'openai_base_url', 'base_url']);

const quotaCache = new Map();
const quotaHomeGen = new Map();
const activeOAuthLogins = new Map();
const homeSaveQueues = new Map();
let nextQuotaGen = 0;

export const CODEX_ACTIONS = new Set([
  'syncCodexPlugin',
  'getCodexStatus',
  'codex.status',
  'codex.quota',
  'codex.config.save',
  'saveCodexConfig',
  'codex.login.start',
  'startCodexOAuthLogin',
]);

function resolveCodexHome(opts = {}) {
  return opts.codexHome || opts.env?.CODEX_HOME || process.env.CODEX_HOME || path.join(HOME, '.codex');
}

function invalidateQuotaCacheForHome(codexHome) {
  const homeKey = String(codexHome);
  const prefix = `${homeKey}|`;
  nextQuotaGen += 1;
  quotaHomeGen.set(homeKey, { gen: nextQuotaGen, tKey: '' });
  for (const key of quotaCache.keys()) {
    if (key.startsWith(prefix)) quotaCache.delete(key);
  }
}

function writeFileAtomicWithMode(filePath, content, mode = 0o600, fsMod = fs, platform = process.platform) {
  fsMod.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    const writeOpts = Buffer.isBuffer(content) ? { mode, flag: 'wx' } : { encoding: 'utf8', mode, flag: 'wx' };
    fsMod.writeFileSync(tmp, content, writeOpts);
    if (platform !== 'win32') {
      try { fsMod.chmodSync?.(tmp, mode); } catch {}
    }
    renameWithWinRetry(tmp, filePath, { platform, renameFn: (src, dst) => fsMod.renameSync(src, dst) });
  } catch (err) {
    try { fsMod.rmSync?.(tmp, { force: true }); } catch {}
    throw err;
  }
}

function writeFileAtomic0600(filePath, content, fsMod = fs, platform = process.platform) {
  writeFileAtomicWithMode(filePath, content, 0o600, fsMod, platform);
}

function enforceFileMode0600(filePath, fsMod = fs, platform = process.platform) {
  if (platform === 'win32') return;
  try {
    if (fsMod.existsSync(filePath)) fsMod.chmodSync?.(filePath, 0o600);
  } catch {}
}

function withCodexHomeLock(codexHome, fn) {
  const key = String(codexHome);
  const prev = homeSaveQueues.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  homeSaveQueues.set(key, tail);
  return run.finally(() => {
    if (homeSaveQueues.get(key) === tail) homeSaveQueues.delete(key);
  });
}

export function classifyAuthFile(authPath, fsMod = fs) {
  const j = readJsonSafe(authPath, null, fsMod);
  if (!j || typeof j !== 'object' || Array.isArray(j)) return 'none';
  if (j.auth_mode === 'chatgpt' || (j.tokens && typeof j.tokens === 'object')) return 'oauth';
  if (j.auth_mode === 'apikey' || (typeof j.OPENAI_API_KEY === 'string' && j.OPENAI_API_KEY.trim().length > 0)) {
    return 'api_key';
  }
  return 'none';
}

export function backupActiveAuthToSlot(codexHome, fsMod = fs, platform = process.platform) {
  const authPath = path.join(codexHome, AUTH_FILE);
  const kind = classifyAuthFile(authPath, fsMod);
  if (kind !== 'oauth' && kind !== 'api_key') return kind;
  const slotPath = path.join(codexHome, kind === 'oauth' ? OAUTH_SLOT_FILE : APIKEY_SLOT_FILE);
  writeFileAtomic0600(slotPath, fsMod.readFileSync(authPath, 'utf8'), fsMod, platform);
  return kind;
}

function validateCodexBaseUrl(rawUrl) {
  if (rawUrl === undefined || rawUrl === null) return { ok: true, baseUrl: '' };
  if (typeof rawUrl !== 'string' || /[\r\n"'\u0000-\u001f\u007f]/.test(rawUrl)) return { ok: false, error: 'invalid_base_url' };
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: true, baseUrl: '' };
  if (/[\s"'\\]/.test(trimmed)) return { ok: false, error: 'invalid_base_url' };
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const isLocalHttp = parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]');
    if ((parsed.protocol !== 'https:' && !isLocalHttp) || !host || parsed.username || parsed.password) {
      return { ok: false, error: 'invalid_base_url' };
    }
    return { ok: true, baseUrl: trimmed };
  } catch {
    return { ok: false, error: 'invalid_base_url' };
  }
}

function splitLineComment(line) {
  let quote = '', escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') quote = '';
    } else if (quote === "'") {
      if (ch === "'") quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return { code: line.slice(0, i), comment: line.slice(i) };
  }
  return { code: line, comment: '' };
}

function stripLineComment(line) {
  return splitLineComment(line).code;
}

function parseSimpleTomlString(raw) {
  const s = String(raw || '').trim();
  if (s.startsWith("'") && s.endsWith("'") && !s.startsWith("'''")) return s.slice(1, -1);
  if (s.startsWith('"') && s.endsWith('"') && !s.startsWith('"""')) {
    try { return JSON.parse(s); } catch {}
  }
  return null;
}

function formatTomlKeyPart(part) {
  return /^[A-Za-z0-9_-]+$/.test(part) ? part : JSON.stringify(part);
}

function splitDottedParts(raw) {
  const parts = [];
  let cur = '', quote = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) { cur += raw[++i]; continue; }
      if (ch === quote) quote = ''; else cur += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '.') { if (cur.trim()) parts.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function advanceTomlDepth(line, state) {
  for (let i = 0; i < line.length; i += 1) {
    if (state.mlQuote) {
      if (line.startsWith(state.mlQuote, i)) { state.mlQuote = ''; i += 2; }
      else if (state.mlQuote === '"""' && line[i] === '\\') i += 1;
      continue;
    }
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) { state.mlQuote = line.slice(i, i + 3); i += 2; continue; }
    const ch = line[i];
    if (ch === '#') break;
    if (ch === '"' || ch === "'") {
      const q = ch;
      for (i += 1; i < line.length; i += 1) {
        if (q === '"' && line[i] === '\\') { i += 1; continue; }
        if (line[i] === q) break;
      }
      continue;
    }
    if (ch === '[' || ch === '{') state.depth += 1;
    else if (ch === ']' || ch === '}') state.depth = Math.max(0, state.depth - 1);
  }
}

function parseTopKeyName(line) {
  const clean = stripLineComment(line).trim();
  const eq = clean.indexOf('=');
  if (eq <= 0) return null;
  return splitDottedParts(clean.slice(0, eq).trim());
}

function trimBlankEdges(lines) {
  let start = 0, end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  return lines.slice(start, end);
}

function filterTomlLines(lines, shouldDrop) {
  const kept = [];
  const state = { mlQuote: '', depth: 0 };
  let skipping = false;
  for (const line of lines) {
    const atTop = !state.mlQuote && state.depth === 0;
    if (skipping) {
      advanceTomlDepth(line, state);
      if (!state.mlQuote && state.depth === 0) skipping = false;
      continue;
    }
    const keyParts = atTop ? parseTopKeyName(line) : null;
    const drop = Boolean(keyParts && shouldDrop(keyParts, line));
    advanceTomlDepth(line, state);
    if (drop) {
      if (state.mlQuote || state.depth > 0) skipping = true;
      continue;
    }
    kept.push(line);
  }
  return kept;
}

function splitTopLevelInlineEntries(inner) {
  const items = [];
  let cur = '', quote = '', escaped = false, depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote === '"') {
      cur += ch;
      if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') quote = '';
    } else if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = '';
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') { depth -= 1; if (depth < 0) return null; }
      else if (ch === ',' && depth === 0) { if (cur.trim()) items.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
  }
  if (quote || depth !== 0) return null;
  if (cur.trim()) items.push(cur.trim());
  return items;
}

function parseInlineTableEntries(rawInline) {
  const s = String(rawInline || '').trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return null;
  const rawItems = splitTopLevelInlineEntries(s.slice(1, -1));
  if (!rawItems) return null;
  const entries = [];
  for (const item of rawItems) {
    const eq = item.indexOf('=');
    if (eq <= 0) return null;
    const keyParts = splitDottedParts(item.slice(0, eq).trim());
    const rawVal = item.slice(eq + 1).trim();
    if (!keyParts.length || !rawVal) return null;
    entries.push({ keyParts, rawVal, rawEntry: item });
  }
  return entries;
}

function patchProviderInlineTable(rawInline, providerId, baseUrl) {
  const entries = parseInlineTableEntries(rawInline);
  if (!entries) return { ok: false, error: 'unsupported_inline_provider_toml' };
  let preservedName = providerId;
  const unmanaged = [];
  for (const entry of entries) {
    if (entry.keyParts.length === 1 && MANAGED_PROVIDER_KEYS.has(entry.keyParts[0])) {
      if (entry.keyParts[0] === 'name') {
        const parsed = parseSimpleTomlString(entry.rawVal);
        if (parsed && parsed.trim()) preservedName = parsed.trim();
      }
      continue;
    }
    unmanaged.push(entry.rawEntry);
  }
  const managed = [
    `name = ${JSON.stringify(preservedName)}`,
    `base_url = ${JSON.stringify(baseUrl)}`,
    'wire_api = "responses"',
    'requires_openai_auth = true',
  ];
  return { ok: true, text: `{ ${[...managed, ...unmanaged].join(', ')} }` };
}

function buildProviderInlineTable(providerId, baseUrl) {
  return `{ name = ${JSON.stringify(providerId)}, base_url = ${JSON.stringify(baseUrl)}, wire_api = "responses", requires_openai_auth = true }`;
}

function patchOuterModelProvidersInline(rawInline, providerId, baseUrl) {
  const entries = parseInlineTableEntries(rawInline);
  if (!entries) return { ok: false, error: 'unsupported_inline_provider_toml' };
  let matched = false;
  const outEntries = [];
  for (const entry of entries) {
    if (entry.keyParts.length === 1 && entry.keyParts[0] === providerId) {
      matched = true;
      const patched = patchProviderInlineTable(entry.rawVal, providerId, baseUrl);
      if (!patched.ok) return patched;
      outEntries.push(`${formatTomlKeyPart(providerId)} = ${patched.text}`);
    } else {
      outEntries.push(entry.rawEntry);
    }
  }
  if (!matched) outEntries.push(`${formatTomlKeyPart(providerId)} = ${buildProviderInlineTable(providerId, baseUrl)}`);
  return { ok: true, text: `{ ${outEntries.join(', ')} }` };
}

function findAssignmentSpan(lines, matchFn) {
  const state = { mlQuote: '', depth: 0 };
  for (let i = 0; i < lines.length; i += 1) {
    const atTop = !state.mlQuote && state.depth === 0;
    const keyParts = atTop ? parseTopKeyName(lines[i]) : null;
    if (keyParts && matchFn(keyParts)) {
      const start = i;
      const cleanLine = stripLineComment(lines[i]);
      const eq = cleanLine.indexOf('=');
      const lhs = cleanLine.slice(0, eq).trim();
      const firstVal = cleanLine.slice(eq + 1).trim();
      const chunks = [firstVal];
      const comment = splitLineComment(lines[i]).comment;
      advanceTomlDepth(lines[i], state);
      while (i + 1 < lines.length && (state.mlQuote || state.depth > 0)) {
        i += 1;
        chunks.push(stripLineComment(lines[i]).trim());
        advanceTomlDepth(lines[i], state);
      }
      if (state.mlQuote || state.depth !== 0) return { start, end: i, lhs, rawVal: '', comment, unclosed: true };
      return { start, end: i, lhs, rawVal: chunks.filter(Boolean).join(' '), comment, unclosed: false };
    }
    advanceTomlDepth(lines[i], state);
  }
  return null;
}

function hasDottedMatch(lines, prefixParts) {
  const state = { mlQuote: '', depth: 0 };
  for (const line of lines) {
    const atTop = !state.mlQuote && state.depth === 0;
    const keyParts = atTop ? parseTopKeyName(line) : null;
    if (keyParts && keyParts.length === prefixParts.length + 1 && prefixParts.every((p, idx) => keyParts[idx] === p)) {
      return true;
    }
    advanceTomlDepth(line, state);
  }
  return false;
}

function patchDottedProviderLines(lines, prefixParts, providerId, baseUrl) {
  const prefixText = prefixParts.map(formatTomlKeyPart).join('.');
  const fullKey = (k) => (prefixText ? `${prefixText}.${k}` : k);
  const managedVals = {
    base_url: JSON.stringify(baseUrl),
    wire_api: '"responses"',
    requires_openai_auth: 'true',
  };
  const seen = new Set();
  const out = [];
  const state = { mlQuote: '', depth: 0 };
  let skipping = false;
  let lastGroupIdx = -1;

  for (const line of lines) {
    const atTop = !state.mlQuote && state.depth === 0;
    if (skipping) {
      advanceTomlDepth(line, state);
      if (!state.mlQuote && state.depth === 0) skipping = false;
      continue;
    }
    const keyParts = atTop ? parseTopKeyName(line) : null;
    const matchesPrefix = Boolean(keyParts && keyParts.length > prefixParts.length && prefixParts.every((p, idx) => keyParts[idx] === p));
    const subKey = matchesPrefix && keyParts.length === prefixParts.length + 1 ? keyParts[prefixParts.length] : null;
    const comment = splitLineComment(line).comment;
    advanceTomlDepth(line, state);

    if (subKey && MANAGED_PROVIDER_KEYS.has(subKey)) {
      seen.add(subKey);
      if (subKey === 'name') {
        const eq = stripLineComment(line).indexOf('=');
        const existingName = eq > 0 ? parseSimpleTomlString(stripLineComment(line).slice(eq + 1)) : null;
        if (existingName && existingName.trim()) {
          out.push(line);
        } else {
          out.push(`${fullKey('name')} = ${JSON.stringify(providerId)}${comment ? ` ${comment}` : ''}`);
        }
      } else {
        out.push(`${fullKey(subKey)} = ${managedVals[subKey]}${comment ? ` ${comment}` : ''}`);
      }
      if (state.mlQuote || state.depth > 0) skipping = true;
      lastGroupIdx = out.length - 1;
      continue;
    }
    out.push(line);
    if (matchesPrefix) lastGroupIdx = out.length - 1;
  }

  const missing = [];
  if (!seen.has('name')) missing.push(`${fullKey('name')} = ${JSON.stringify(providerId)}`);
  if (!seen.has('base_url')) missing.push(`${fullKey('base_url')} = ${managedVals.base_url}`);
  if (!seen.has('wire_api')) missing.push(`${fullKey('wire_api')} = ${managedVals.wire_api}`);
  if (!seen.has('requires_openai_auth')) missing.push(`${fullKey('requires_openai_auth')} = ${managedVals.requires_openai_auth}`);
  if (missing.length) {
    const insertAt = lastGroupIdx >= 0 ? lastGroupIdx + 1 : out.length;
    out.splice(insertAt, 0, ...missing);
  }
  return out;
}

function tryRewriteCodexConfigToml(rawToml, { authMode, model, reasoningEffort, providerId, baseUrl }) {
  const lines = String(rawToml || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines.length === 1 && !lines[0]) lines.length = 0;

  let preamble = [];
  const sections = [];
  let curSec = null;
  const tomlState = { mlQuote: '', depth: 0 };

  for (const line of lines) {
    const canInspect = !tomlState.mlQuote && tomlState.depth === 0;
    const clean = canInspect ? stripLineComment(line).trim() : '';
    const isTable = canInspect && clean.startsWith('[') && clean.endsWith(']') && !clean.startsWith('[[');
    if (isTable) {
      curSec = { headerLine: line, headerParts: splitDottedParts(clean.slice(1, -1).trim()), bodyLines: [] };
      sections.push(curSec);
    } else if (curSec) {
      curSec.bodyLines.push(line);
    } else {
      preamble.push(line);
    }
    advanceTomlDepth(line, tomlState);
  }

  const manageRelayProvider = authMode === 'api_key' && Boolean(baseUrl) && Boolean(providerId);
  preamble = filterTomlLines(preamble, (keyParts) => keyParts.length === 1 && TOP_CONFLICT_KEYS.has(keyParts[0]));

  if (manageRelayProvider) {
    const targetSec = sections.find((s) => s.headerParts.length === 2 && s.headerParts[0] === 'model_providers' && s.headerParts[1] === providerId);
    const rootProvidersSec = sections.find((s) => s.headerParts.length === 1 && s.headerParts[0] === 'model_providers');
    const inlineRootSpan = findAssignmentSpan(preamble, (k) => k.length === 1 && k[0] === 'model_providers');
    const inlinePreambleEntry = findAssignmentSpan(preamble, (k) => k.length === 2 && k[0] === 'model_providers' && k[1] === providerId);
    const dottedPreamble = hasDottedMatch(preamble, ['model_providers', providerId]);

    if (inlineRootSpan) {
      if (inlineRootSpan.unclosed || sections.some((s) => s.headerParts[0] === 'model_providers') || inlinePreambleEntry || dottedPreamble) {
        return { ok: false, error: 'unsupported_inline_provider_toml' };
      }
      const patched = patchOuterModelProvidersInline(inlineRootSpan.rawVal, providerId, baseUrl);
      if (!patched.ok) return patched;
      preamble.splice(inlineRootSpan.start, inlineRootSpan.end - inlineRootSpan.start + 1, `model_providers = ${patched.text}${inlineRootSpan.comment ? ` ${inlineRootSpan.comment}` : ''}`);
    } else if (inlinePreambleEntry) {
      if (inlinePreambleEntry.unclosed || targetSec || rootProvidersSec || dottedPreamble) {
        return { ok: false, error: 'unsupported_inline_provider_toml' };
      }
      const patched = patchProviderInlineTable(inlinePreambleEntry.rawVal, providerId, baseUrl);
      if (!patched.ok) return patched;
      preamble.splice(inlinePreambleEntry.start, inlinePreambleEntry.end - inlinePreambleEntry.start + 1, `${inlinePreambleEntry.lhs} = ${patched.text}${inlinePreambleEntry.comment ? ` ${inlinePreambleEntry.comment}` : ''}`);
    } else if (dottedPreamble) {
      if (targetSec || rootProvidersSec) return { ok: false, error: 'unsupported_inline_provider_toml' };
      preamble = patchDottedProviderLines(preamble, ['model_providers', providerId], providerId, baseUrl);
    } else if (rootProvidersSec && findAssignmentSpan(rootProvidersSec.bodyLines, (k) => k.length === 1 && k[0] === providerId)) {
      if (targetSec) return { ok: false, error: 'unsupported_inline_provider_toml' };
      const span = findAssignmentSpan(rootProvidersSec.bodyLines, (k) => k.length === 1 && k[0] === providerId);
      if (span.unclosed) return { ok: false, error: 'unsupported_inline_provider_toml' };
      const patched = patchProviderInlineTable(span.rawVal, providerId, baseUrl);
      if (!patched.ok) return patched;
      rootProvidersSec.bodyLines.splice(span.start, span.end - span.start + 1, `${span.lhs} = ${patched.text}${span.comment ? ` ${span.comment}` : ''}`);
    } else if (rootProvidersSec && hasDottedMatch(rootProvidersSec.bodyLines, [providerId])) {
      if (targetSec) return { ok: false, error: 'unsupported_inline_provider_toml' };
      rootProvidersSec.bodyLines = patchDottedProviderLines(rootProvidersSec.bodyLines, [providerId], providerId, baseUrl);
    } else if (targetSec) {
      targetSec.bodyLines = trimBlankEdges(patchDottedProviderLines(targetSec.bodyLines, [], providerId, baseUrl));
    } else {
      sections.push({
        headerLine: `[model_providers.${formatTomlKeyPart(providerId)}]`,
        headerParts: ['model_providers', providerId],
        bodyLines: patchDottedProviderLines([], [], providerId, baseUrl),
      });
    }
  }

  let leadIdx = 0;
  while (leadIdx < preamble.length && (/^\s*#/.test(preamble[leadIdx]) || !preamble[leadIdx].trim())) {
    leadIdx += 1;
  }
  const leadingComments = trimBlankEdges(preamble.slice(0, leadIdx));
  const restPreamble = trimBlankEdges(preamble.slice(leadIdx));
  const managedTop = [
    `model = ${JSON.stringify(model)}`,
    `model_reasoning_effort = ${JSON.stringify(reasoningEffort)}`,
    ...(manageRelayProvider ? [`model_provider = ${JSON.stringify(providerId)}`] : []),
  ];
  const nextPreamble = [...leadingComments, ...managedTop, ...restPreamble];

  const blocks = [];
  if (nextPreamble.length) blocks.push(nextPreamble.join('\n'));
  for (const sec of sections) {
    blocks.push([sec.headerLine.trim(), ...trimBlankEdges(sec.bodyLines)].join('\n'));
  }
  return { ok: true, toml: `${blocks.join('\n\n')}\n` };
}

export function rewriteCodexConfigToml(rawToml, spec) {
  const res = tryRewriteCodexConfigToml(rawToml, spec);
  if (!res.ok) throw new Error(res.error);
  return res.toml;
}

export function buildCodexChannelSummary({ codexHome, config, transport, fsMod = fs } = {}) {
  const authKind = classifyAuthFile(path.join(codexHome, AUTH_FILE), fsMod);
  const hasOauthSlot = authKind === 'oauth' || fsMod.existsSync(path.join(codexHome, OAUTH_SLOT_FILE));
  const hasApiKeySlot = authKind === 'api_key' || fsMod.existsSync(path.join(codexHome, APIKEY_SLOT_FILE));
  const providers = config?.model_providers && typeof config.model_providers === 'object' ? config.model_providers : {};
  const activeProvider = String(config?.model_provider || '').trim();
  const customKeys = Object.keys(providers).filter((k) => k && k.toLowerCase() !== 'openai');
  const savedRelayProviderId =
    activeProvider && activeProvider.toLowerCase() !== 'openai' ? activeProvider : customKeys[0] || '';
  const savedRelayBaseUrl = savedRelayProviderId
    ? String(
        providers[savedRelayProviderId]?.base_url ||
          (savedRelayProviderId === activeProvider ? transport?.baseUrl : '') ||
          ''
      ).trim()
    : '';
  const authMode = transport?.isThirdPartyRelay || authKind === 'api_key' ? 'api_key' : 'oauth';
  return {
    authMode,
    activeAuthKind: authKind,
    model: config?.model || DEFAULT_CODEX_MODEL,
    reasoningEffort: config?.model_reasoning_effort || DEFAULT_CODEX_EFFORT,
    providerId: transport?.providerId || 'openai',
    baseUrl: transport?.baseUrl || '',
    savedRelayProviderId,
    savedRelayBaseUrl,
    hasOauthCredential: hasOauthSlot,
    hasApiKeyCredential: hasApiKeySlot,
  };
}

async function cancelInFlightOAuthLogin(codexHome, opts = {}) {
  const homeKey = String(codexHome);
  const active = activeOAuthLogins.get(homeKey);
  if (!active) return;
  active.cancelled = true;
  if (activeOAuthLogins.get(homeKey) === active) activeOAuthLogins.delete(homeKey);
  active.finishInitial({ ok: false, error: 'login_cancelled', authUrl: active.authUrl || null });
  if (!active.exited) {
    const platform = opts.platform || process.platform;
    let killRes = null;
    if (Number.isInteger(active.child?.pid) && active.child.pid > 0) {
      killRes = await killProcessTree(active.child.pid, {
        platform,
        spawnFn: opts.spawnFn,
        killFn: opts.killFn,
        killGraceMs: 250,
        child: active.child,
      });
    }
    if (!active.exited && (!killRes || killRes.method === 'already_exited' || killRes.reason === 'invalid_pid')) {
      try { active.child?.kill?.('SIGTERM'); } catch {}
    }
    const waitMs = Number.isFinite(opts.cancelWaitMs) ? Math.max(20, opts.cancelWaitMs) : 2000;
    await Promise.race([active.exitPromise, new Promise((r) => setTimeout(r, waitMs))]);
  }
}

function captureFileSnapshots(paths, fsMod) {
  return paths.map((filePath) => {
    if (!fsMod.existsSync(filePath)) return { path: filePath, exists: false, buf: null, mode: 0o600 };
    let mode = 0o600;
    try {
      const st = fsMod.statSync?.(filePath);
      if (st && typeof st.mode === 'number') mode = st.mode & 0o777;
    } catch {}
    return { path: filePath, exists: true, buf: fsMod.readFileSync(filePath), mode };
  });
}

function restoreFileSnapshots(snapshots, fsMod, platform) {
  for (const snap of snapshots) {
    try {
      if (snap.exists && snap.buf !== null) {
        writeFileAtomicWithMode(snap.path, snap.buf, snap.mode || 0o600, fsMod, platform);
      } else if (fsMod.existsSync(snap.path)) {
        fsMod.rmSync?.(snap.path, { force: true });
      }
    } catch {}
  }
}

export async function saveCodexConfig(payload = {}, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const codexHome = resolveCodexHome(opts);
  const authMode = payload?.authMode;
  if (authMode !== 'oauth' && authMode !== 'api_key') return { ok: false, error: 'invalid_auth_mode' };

  const rawModel = payload?.model === undefined || payload?.model === null ? '' : String(payload.model).trim();
  const model = rawModel || DEFAULT_CODEX_MODEL;
  if (!MODEL_RE.test(model)) return { ok: false, error: 'invalid_model' };

  const rawEffort = payload?.reasoningEffort === undefined || payload?.reasoningEffort === null ? '' : String(payload.reasoningEffort).trim().toLowerCase();
  const reasoningEffort = rawEffort || DEFAULT_CODEX_EFFORT;
  if (!VALID_EFFORTS.has(reasoningEffort)) return { ok: false, error: 'invalid_reasoning_effort' };

  if (payload?.apiKey !== undefined && payload?.apiKey !== null && typeof payload.apiKey !== 'string') {
    return { ok: false, error: 'invalid_api_key' };
  }
  const rawApiKey = typeof payload?.apiKey === 'string' ? payload.apiKey : '';
  if (/[\u0000-\u001f\u007f]/.test(rawApiKey)) return { ok: false, error: 'invalid_api_key' };
  const apiKey = rawApiKey.trim();
  if (apiKey && /\s/.test(apiKey)) return { ok: false, error: 'invalid_api_key' };

  let baseUrl = '';
  let providerId = '';
  if (authMode === 'api_key') {
    const urlCheck = validateCodexBaseUrl(payload?.baseUrl);
    if (!urlCheck.ok) return urlCheck;
    baseUrl = urlCheck.baseUrl;
    const rawPid = payload?.providerId === undefined || payload?.providerId === null ? '' : String(payload.providerId).trim();
    if (rawPid && (!PROVIDER_ID_RE.test(rawPid) || rawPid.toLowerCase() === 'openai')) {
      return { ok: false, error: 'invalid_provider_id' };
    }
    providerId = rawPid;
  }

  return withCodexHomeLock(codexHome, async () => {
    await cancelInFlightOAuthLogin(codexHome, opts);

    const { config } = readCodexConfig({ fsMod, codexHome, env });
    const existingChannel = buildCodexChannelSummary({
      codexHome,
      config,
      transport: classifyCodexTransport(config, { env }),
      fsMod,
    });
    if (authMode === 'api_key' && !providerId) {
      const saved = existingChannel.savedRelayProviderId;
      providerId = saved && PROVIDER_ID_RE.test(saved) && saved.toLowerCase() !== 'openai' ? saved : 'custom_relay';
    }

    const authPath = path.join(codexHome, AUTH_FILE);
    const oauthSlotPath = path.join(codexHome, OAUTH_SLOT_FILE);
    const apiKeySlotPath = path.join(codexHome, APIKEY_SLOT_FILE);
    const configPath = path.join(codexHome, 'config.toml');
    const curAuthKind = classifyAuthFile(authPath, fsMod);
    const hasApiKeySlot = curAuthKind === 'api_key' || classifyAuthFile(apiKeySlotPath, fsMod) === 'api_key';
    if (authMode === 'api_key' && !apiKey && !hasApiKeySlot) {
      return { ok: false, error: 'api_key_required' };
    }

    const prevToml = fsMod.existsSync(configPath) ? fsMod.readFileSync(configPath, 'utf8') : '';
    const rewritten = tryRewriteCodexConfigToml(prevToml, { authMode, model, reasoningEffort, providerId, baseUrl });
    if (!rewritten.ok) return rewritten;
    const nextToml = rewritten.toml;

    const parsedNext = parseCodexConfigToml(nextToml);
    const nextTransport = classifyCodexTransport(parsedNext, { env });
    const expectDirect = authMode === 'oauth' || (authMode === 'api_key' && !baseUrl);
    if (expectDirect && nextTransport.isThirdPartyRelay) {
      const hasEnvBase = Boolean(String(env?.OPENAI_BASE_URL || '').trim());
      return hasEnvBase
        ? {
            ok: false,
            error: 'env_base_url_override',
            message: 'Environment variable OPENAI_BASE_URL overrides Codex transport to a third-party endpoint; unset it to use official OpenAI.',
          }
        : { ok: false, error: 'relay_override_persisted', message: 'Conflicting third-party relay setting persisted in config.toml.' };
    }

    const snapshots = captureFileSnapshots([authPath, oauthSlotPath, apiKeySlotPath, configPath], fsMod);
    try {
      backupActiveAuthToSlot(codexHome, fsMod, platform);
      if (authMode === 'oauth') {
        if (curAuthKind !== 'oauth') {
          if (classifyAuthFile(oauthSlotPath, fsMod) === 'oauth') {
            writeFileAtomic0600(authPath, fsMod.readFileSync(oauthSlotPath, 'utf8'), fsMod, platform);
          } else if (curAuthKind === 'api_key') {
            try { fsMod.rmSync?.(authPath, { force: true }); } catch {}
          }
        }
      } else if (apiKey) {
        const jsonText = `${JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: apiKey }, null, 2)}\n`;
        writeFileAtomic0600(apiKeySlotPath, jsonText, fsMod, platform);
        writeFileAtomic0600(authPath, jsonText, fsMod, platform);
      } else if (curAuthKind !== 'api_key') {
        writeFileAtomic0600(authPath, fsMod.readFileSync(apiKeySlotPath, 'utf8'), fsMod, platform);
      }
      enforceFileMode0600(authPath, fsMod, platform);
      writeFileAtomic0600(configPath, nextToml, fsMod, platform);
    } catch (err) {
      restoreFileSnapshots(snapshots, fsMod, platform);
      return {
        ok: false,
        error: err?.code ? `config_write_failed:${err.code}` : 'config_write_failed',
        message: redactMaskedOutput(String(err?.message || err)),
      };
    }

    invalidateQuotaCacheForHome(codexHome);
    const status = await probeLocalCodexStatus({ ...opts, codexHome, env, includeQuota: false });
    return {
      ok: true,
      status,
      needsOauthLogin: authMode === 'oauth' && classifyAuthFile(authPath, fsMod) !== 'oauth',
    };
  });
}

export async function startCodexOAuthLogin(_payload = {}, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const env = opts.env ? { ...opts.env } : { ...process.env };
  const codexHome = resolveCodexHome(opts);
  const homeKey = String(codexHome);

  await (homeSaveQueues.get(homeKey) || Promise.resolve());
  backupActiveAuthToSlot(codexHome, fsMod, platform);
  const existing = activeOAuthLogins.get(homeKey);
  if (existing && !existing.cancelled) {
    const authUrl = existing.authUrl || (await existing.urlReadyPromise);
    return { ok: true, alreadyRunning: true, launched: false, authUrl: authUrl || null };
  }

  const spawnFn = opts.spawnFn || spawn;
  const spawnSpec = resolveCodexSpawnSpec(opts.codexBin || 'codex', ['login'], { env, platform, fsMod });
  let child;
  try {
    child = spawnFn(spawnSpec.command, spawnSpec.args, {
      env: { ...env, CODEX_HOME: codexHome },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: platform !== 'win32',
      windowsHide: true,
      ...spawnSpec.spawnOptsPatch,
    });
  } catch (err) {
    return { ok: false, error: err?.code === 'ENOENT' ? 'binary_missing' : 'login_spawn_failed' };
  }
  try { child?.unref?.(); } catch {}

  let resolveInitial, resolveUrlReady, resolveExit;
  const initialPromise = new Promise((r) => { resolveInitial = r; });
  const urlReadyPromise = new Promise((r) => { resolveUrlReady = r; });
  const exitPromise = new Promise((r) => { resolveExit = r; });

  let settled = false, rawOutBuf = '';
  const waitMs = Number.isFinite(opts.urlWaitMs) ? Math.max(20, opts.urlWaitMs) : 2500;
  const loginTimeoutMs = Number.isFinite(opts.loginTimeoutMs) ? Math.max(100, opts.loginTimeoutMs) : OAUTH_LOGIN_TIMEOUT_MS;
  let waitTimer = null, loginTimer = null;

  const finishInitial = (res) => {
    if (settled) return;
    settled = true;
    if (waitTimer) clearTimeout(waitTimer);
    resolveUrlReady(entry.authUrl || null);
    resolveInitial(res);
  };
  const entry = { child, authUrl: null, cancelled: false, exited: false, urlReadyPromise, exitPromise, finishInitial };
  activeOAuthLogins.set(homeKey, entry);

  const cleanupEntry = () => {
    entry.exited = true;
    if (loginTimer) clearTimeout(loginTimer);
    if (activeOAuthLogins.get(homeKey) === entry) activeOAuthLogins.delete(homeKey);
    resolveExit();
  };
  const inspectChunk = (chunk) => {
    if (entry.cancelled || entry.authUrl || rawOutBuf.length > 65536) return;
    rawOutBuf += typeof chunk === 'string' ? chunk : chunk?.toString?.('utf8') || '';
    const cleanOut = rawOutBuf.replace(ANSI_CSI_RE, '');
    const match = cleanOut.match(OAUTH_URL_RE);
    if (match?.[0]) {
      entry.authUrl = match[0];
      finishInitial({ ok: true, launched: true, authUrl: entry.authUrl });
    }
  };

  child?.stdout?.on?.('data', inspectChunk);
  child?.stderr?.on?.('data', inspectChunk);
  child?.once?.('error', (err) => {
    cleanupEntry();
    if (entry.cancelled) {
      finishInitial({ ok: false, error: 'login_cancelled', authUrl: entry.authUrl || null });
      return;
    }
    finishInitial({ ok: false, error: err?.code === 'ENOENT' ? 'binary_missing' : 'login_spawn_failed', authUrl: null });
  });
  child?.once?.('close', (code) => {
    cleanupEntry();
    if (entry.cancelled) {
      finishInitial({ ok: false, error: 'login_cancelled', authUrl: entry.authUrl || null });
      return;
    }
    if (code === 0) {
      try { backupActiveAuthToSlot(codexHome, fsMod, platform); } catch {}
      invalidateQuotaCacheForHome(codexHome);
      finishInitial({ ok: true, launched: true, completed: true, authUrl: entry.authUrl || null });
    } else {
      finishInitial({ ok: false, error: 'login_failed', exitCode: code ?? null, authUrl: entry.authUrl || null });
    }
  });

  waitTimer = setTimeout(() => finishInitial({ ok: true, launched: true, authUrl: entry.authUrl || null }), waitMs);
  waitTimer.unref?.();
  loginTimer = setTimeout(() => {
    entry.cancelled = true;
    cleanupEntry();
    if (Number.isInteger(child?.pid) && child.pid > 0) void killProcessTree(child.pid, { platform, spawnFn, child });
  }, loginTimeoutMs);
  loginTimer.unref?.();

  return initialPromise;
}

export function isCodexPluginInstalled(opts = {}) {
  return isPluginInstalled(CODEX_PLUGIN_NAME, REQUIRED_PLUGIN_FILES, opts);
}

export function syncCodexPlugin({ remove = false } = {}, opts = {}) {
  return syncManagedPlugin(
    {
      pluginName: CODEX_PLUGIN_NAME,
      pluginFiles: CODEX_PLUGIN_FILES,
      requiredFiles: REQUIRED_PLUGIN_FILES,
      executableFiles: EXECUTABLE_PLUGIN_FILES,
      remove,
    },
    opts
  );
}

export function reconcileCodexPlugin(studioPrefs = {}, opts = {}) {
  const syncFn = typeof opts.syncCodexFn === 'function' ? opts.syncCodexFn : syncCodexPlugin;
  if (studioPrefs?.codexPluginEnabled === true) {
    return syncFn({ remove: false }, opts);
  }
  const targetDir = getPluginTargetDir(CODEX_PLUGIN_NAME, opts);
  if (isCodexPluginInstalled(opts) || fs.existsSync(targetDir)) {
    const removed = syncFn({ remove: true }, opts);
    return { ...removed, pruned: Boolean(removed?.ok), reason: 'opt_in_disabled' };
  }
  return { ok: true, skipped: true, reason: 'opt_in_disabled', installed: false };
}

function readStudioCodexPrefs(fsMod, opts = {}) {
  let prefs = opts.studioPrefs || null;
  if (!prefs) {
    const prefsFile =
      opts.studioPrefsFile || (opts.stateDir ? path.join(opts.stateDir, 'studio-prefs.json') : STUDIO_PREFS_FILE);
    try {
      if (fsMod.existsSync(prefsFile)) {
        prefs = JSON.parse(fsMod.readFileSync(prefsFile, 'utf8'));
      }
    } catch {}
  }
  return {
    pluginEnabled: Boolean(prefs?.codexPluginEnabled),
    execEnabled: Boolean(prefs?.codexExecEnabled),
  };
}

async function cachedProbeOfficialCodexQuota(opts = {}) {
  const transport = opts.transport ?? null;
  if (transport?.isThirdPartyRelay === true) {
    return { available: false, reason: 'third_party_relay', accountType: 'apiKey', planType: null, primary: null, secondary: null, credits: null };
  }
  const fsMod = opts.fsImpl || opts.fsMod || fs;
  const codexHome = resolveCodexHome(opts);
  const homeKey = String(codexHome);
  const tKey = `${homeKey}|${transport?.providerId || ''}|${transport?.baseUrl || ''}|${transport?.wireApi || ''}|${Boolean(transport?.isThirdPartyRelay)}`;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const forceRefresh = Boolean(opts.forceRefresh);
  const tag = opts.probeQuotaFn || opts.spawnFn || null;

  const prevHome = quotaHomeGen.get(homeKey);
  if (prevHome && prevHome.tKey !== tKey) {
    nextQuotaGen += 1;
    quotaHomeGen.set(homeKey, { gen: nextQuotaGen, tKey });
  }
  const hit = quotaCache.get(tKey);
  if (!forceRefresh && hit && hit.tag === tag) {
    if (hit.value && nowMs - hit.ts < QUOTA_CACHE_TTL_MS) return hit.value;
    if (hit.inFlight) return hit.inFlight;
  }

  const gen = ++nextQuotaGen;
  quotaHomeGen.set(homeKey, { gen, tKey });
  const probeFn = opts.probeQuotaFn || probeOfficialCodexQuota;
  const env = opts.env ? { ...opts.env } : { ...process.env };
  if (codexHome && !env.CODEX_HOME) env.CODEX_HOME = codexHome;

  const probePromise = (async () => {
    try {
      const res = await probeFn({
        timeoutMs: opts.timeoutMs ?? 10000,
        transport,
        spawnFn: opts.spawnFn,
        env,
        codexBin: opts.codexBin,
        platform: opts.platform,
        fsImpl: fsMod,
      });
      if (res && typeof res === 'object') {
        if (quotaHomeGen.get(homeKey)?.gen === gen && quotaCache.get(tKey)?.gen === gen) {
          quotaCache.set(tKey, { gen, ts: nowMs, value: res, inFlight: null, tag });
        }
        return res;
      }
    } catch {}
    const cur = quotaCache.get(tKey);
    if (cur && cur.gen === gen) quotaCache.set(tKey, { ...cur, inFlight: null });
    return { available: false, reason: 'probe_failed', accountType: null, planType: null, primary: null, secondary: null, credits: null };
  })();

  quotaCache.set(tKey, { gen, ts: !forceRefresh && hit?.tag === tag ? hit.ts : 0, value: !forceRefresh && hit?.tag === tag ? hit.value : null, inFlight: probePromise, tag });
  return probePromise;
}

export function probeLocalCodexStatus(opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs;
  const execFn = opts.execFileSyncFn || execFileSync;
  const codexHome = resolveCodexHome(opts);
  const stateDir = opts.stateDir || STATE_DIR;
  const pluginInstalled = isCodexPluginInstalled(opts);
  const { pluginEnabled, execEnabled } = readStudioCodexPrefs(fsMod, opts);

  let codexAvailable = false;
  let codexVersion = '';
  const runVersion = (bin) =>
    String(
      execFn(bin, ['--version'], {
        encoding: 'utf8',
        timeout: 2000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }) || ''
    ).trim();

  try {
    const out = runVersion('codex');
    codexAvailable = true;
    codexVersion = out.split(/\r?\n/)[0]?.trim().slice(0, 80) || 'codex';
  } catch (err) {
    if (process.platform === 'win32' && !opts.execFileSyncFn && err?.code === 'ENOENT') {
      try {
        const out = runVersion('codex.cmd');
        codexAvailable = true;
        codexVersion = out.split(/\r?\n/)[0]?.trim().slice(0, 80) || 'codex';
      } catch {}
    }
  }

  const { exists: configPresent, config } = readCodexConfig({ fsMod, codexHome, env: opts.env });
  const transport = classifyCodexTransport(config, { env: opts.env });
  const provider = configPresent ? String(config.model_provider || transport.providerName || '') : '';
  const isThirdPartyRelay = Boolean(transport.isThirdPartyRelay);
  const channel = buildCodexChannelSummary({ codexHome, config, transport, fsMod });

  let telemetry = {
    ok: true, totalRuns: 0, last7dRuns: 0, reviewRuns: 0, execRuns: 0, resumeRuns: 0,
    totalEstimatedUsd: 0, last7dEstimatedUsd: 0, todayEstimatedUsd: 0, lastRunAt: null, lastModel: null, lastProvider: null,
  };
  try {
    const tel = summarizeCodexTelemetry({ stateDir, nowMs: opts.nowMs, fsImpl: fsMod });
    if (tel && typeof tel === 'object') telemetry = tel;
  } catch {}

  const base = {
    ok: true,
    pluginInstalled,
    pluginEnabled,
    execEnabled,
    codexAvailable,
    codexVersion,
    configPresent,
    provider,
    isThirdPartyRelay,
    transport,
    channel,
    telemetry,
  };
  if (opts.includeQuota !== true) return base;
  return cachedProbeOfficialCodexQuota({ ...opts, codexHome, transport }).then((officialQuota) => ({
    ...base,
    officialQuota,
  }));
}

export async function handleCodexRpc(action, payload = {}, opts = {}) {
  switch (resolveCanonicalRpcAction(action)) {
    case 'codex.plugin.sync':
      return syncCodexPlugin(payload, opts);
    case 'codex.status': {
      const status = await probeLocalCodexStatus({
        ...opts,
        includeQuota: Boolean(payload?.includeQuota),
        forceRefresh: Boolean(payload?.forceRefresh),
      });
      return {
        ...status,
        pluginDir: getPluginTargetDir(CODEX_PLUGIN_NAME, opts),
      };
    }
    case 'codex.quota': {
      const status = await probeLocalCodexStatus({
        ...opts,
        includeQuota: true,
        forceRefresh: Boolean(payload?.forceRefresh),
      });
      return {
        ok: true,
        available: Boolean(status.officialQuota?.available),
        officialQuota: status.officialQuota,
        telemetry: status.telemetry,
        transport: status.transport,
        execEnabled: status.execEnabled,
        pluginEnabled: status.pluginEnabled,
      };
    }
    case 'codex.config.save':
      return saveCodexConfig(payload, opts);
    case 'codex.login.start':
      return startCodexOAuthLogin(payload, opts);
    default:
      return { ok: false, error: `unsupported_codex_action:${action}` };
  }
}
