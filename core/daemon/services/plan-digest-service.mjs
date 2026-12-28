/**
 * Daemon-side Stateless Concise Chinese Digest Service for Orchestrator Plan / Hand-back Preview.
 * - Reuses `project-suggestions-config.json` (0o600, never exposed to renderer) + GEMINI_API_KEY env fallback.
 * - Defaults to `gemini-4-hydrogen` with `thinkingLevel: 'LOW'` for sub-second low-cost digests.
 * - Content-addressed persistent disk cache (`plan-digest-cache`) + in-flight request deduplication.
 * - Never mutates the original handoff text delivered between planning and execution models.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PLAN_DIGEST_CACHE_DIR, readJsonOrFallback, writeJsonAtomic } from '../env.mjs';
import {
  DEFAULT_PLAN_DIGEST_MODEL, buildThinkingConfig, loadProjectSuggestionsConfig, sanitizeGeminiErrorDetail,
} from './project-suggestions.mjs';

export { DEFAULT_PLAN_DIGEST_MODEL };
export const PLAN_DIGEST_PROMPT_VERSION = 1;
export const PLAN_DIGEST_TIMEOUT_MS = 22_000;
export const PLAN_DIGEST_MAX_INPUT_CHARS = 32_000;
const CACHE_SOFT_LIMIT = 200;
const CACHE_PRUNE_KEEP = 150;

const inFlightByKey = new Map();

function buildSystemPrompt(kind) {
  if (kind === 'enter') {
    return [
      '你是资深的软件工程助手，负责把 AI 执行器交回给规划器的英文或长文本报告翻译并精简为高信息密度的简体中文摘要。',
      '输出规范（严格遵守）：',
      '1. 只输出简体中文 Markdown，控制在 5-10 秒可读完（总长度尽量不超过 450 字）。',
      '2. 使用以下 3 个三级标题（若某项原文无内容可省略）：',
      '   ### 交回原因',
      '   ### 已完成',
      '   ### 待决策 / 风险',
      '3. 原样保留所有文件路径、代码标识符、分支名、CLI 命令、错误码、具体数字与指标（用反引号包裹），严禁意译或篡改。',
      '4. 压缩背景废话与重复表述，严禁编造原文未提及的事实或步骤。',
    ].join('\n');
  }
  return [
    '你是资深的软件工程助手，负责把 AI 规划器移交给执行器的英文或长文本执行计划翻译并精简为高信息密度的简体中文要点。',
    '输出规范（严格遵守）：',
    '1. 只输出简体中文 Markdown，控制在 5-10 秒可读完（总长度尽量不超过 550 字）。',
    '2. 使用以下 3 个三级标题（若某项原文无内容可省略）：',
    '   ### 目标',
    '   ### 核心改动',
    '   ### 验证与红线',
    '3. 「核心改动」按文件或模块列出 3-8 条最关键动作；原样保留所有文件路径、符号名、配置项、CLI 命令、标志与阈值（用反引号包裹），严禁意译或篡改。',
    '4. 保留原文中的 `Re-plan if` / 避坑条件与验证命令；删除冗长背景解释，严禁编造原文未提及的步骤。',
  ].join('\n');
}

function pruneCacheDirSoft(cacheDir) {
  try {
    const entries = fs.readdirSync(cacheDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => {
        const full = path.join(cacheDir, e.name);
        try {
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    if (entries.length <= CACHE_SOFT_LIMIT) return;
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(CACHE_PRUNE_KEEP)) {
      try { fs.rmSync(stale.full, { force: true }); } catch {}
    }
  } catch {}
}

async function callGeminiDigest({
  text, kind, apiKey, model, baseUrl, fetchImpl = globalThis.fetch, timeoutMs = PLAN_DIGEST_TIMEOUT_MS,
}) {
  if (!apiKey) return { ok: false, error: 'missing_api_key' };
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch_unavailable' };

  const url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const thinkingConfig = buildThinkingConfig(model);
  const generationConfig = {
    temperature: 0.15,
    maxOutputTokens: 1536,
    ...(thinkingConfig ? { thinkingConfig } : {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: buildSystemPrompt(kind) }] },
        contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig,
      }),
      signal: controller.signal,
    });
    const rawBody = await res.text();
    if (!res.ok) {
      let detail = '';
      try {
        const errJson = JSON.parse(rawBody);
        detail = errJson?.error?.message || rawBody;
      } catch {
        detail = rawBody;
      }
      return {
        ok: false,
        error: `http_${res.status}`,
        statusCode: res.status,
        detail: sanitizeGeminiErrorDetail(detail, apiKey, 220),
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return { ok: false, error: 'invalid_json_response' };
    }
    const candidate = parsed?.candidates?.[0];
    const digest = (candidate?.content?.parts || [])
      .filter((p) => p && p.thought !== true && typeof p.text === 'string')
      .map((p) => p.text)
      .join('')
      .trim();
    if (!digest) {
      return { ok: false, error: 'empty_response', detail: String(candidate?.finishReason || '') };
    }
    return { ok: true, digest, usage: parsed?.usageMetadata || null };
  } catch (err) {
    if (err && err.name === 'AbortError') return { ok: false, error: 'timeout' };
    return { ok: false, error: 'network_error', detail: sanitizeGeminiErrorDetail(err?.message || err, apiKey, 220) };
  } finally {
    clearTimeout(timer);
  }
}

export async function getPlanDigest(payload = {}, opts = {}) {
  const rawText = typeof payload?.text === 'string' ? payload.text : '';
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, error: 'empty_text' };

  const cleanText = trimmed.length > PLAN_DIGEST_MAX_INPUT_CHARS ? trimmed.slice(0, PLAN_DIGEST_MAX_INPUT_CHARS) : trimmed;
  const kind = payload?.kind === 'enter' ? 'enter' : 'exit';
  const force = payload?.force === true;

  const cfg = loadProjectSuggestionsConfig(opts);
  const model = cfg.planDigestModel || DEFAULT_PLAN_DIGEST_MODEL;
  if (!cfg.apiKey) {
    return { ok: true, status: 'unconfigured', hasApiKey: false, model, digest: '' };
  }

  const cacheDir = opts.cacheDir || PLAN_DIGEST_CACHE_DIR;
  const hash = crypto
    .createHash('sha256')
    .update(`${PLAN_DIGEST_PROMPT_VERSION}|${kind}|${model}|${cleanText}`)
    .digest('hex')
    .slice(0, 32);
  const cacheFile = path.join(cacheDir, `${hash}.json`);

  if (!force) {
    const cached = readJsonOrFallback(cacheFile, null);
    if (cached && typeof cached.digest === 'string' && cached.digest.trim()) {
      return {
        ok: true,
        status: 'ok',
        fromCache: true,
        model: String(cached.model || model),
        hash,
        digest: cached.digest.trim(),
        origChars: cleanText.length,
        digestChars: cached.digest.trim().length,
      };
    }
  }

  const flightKey = `${cacheDir}|${hash}|${force ? '1' : '0'}`;
  if (inFlightByKey.has(flightKey)) return inFlightByKey.get(flightKey);

  const task = (async () => {
    const res = await callGeminiDigest({
      text: cleanText,
      kind,
      apiKey: cfg.apiKey,
      model,
      baseUrl: cfg.baseUrl,
      fetchImpl: opts.fetchImpl || globalThis.fetch,
      timeoutMs: opts.timeoutMs || PLAN_DIGEST_TIMEOUT_MS,
    });
    if (!res.ok) {
      return {
        ok: false,
        status: 'error',
        error: res.error,
        detail: res.detail || '',
        model,
        hash,
      };
    }
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      writeJsonAtomic(cacheFile, {
        schema: 1,
        promptVersion: PLAN_DIGEST_PROMPT_VERSION,
        kind,
        model,
        hash,
        origChars: cleanText.length,
        digest: res.digest,
        createdAt: Date.now(),
      });
      pruneCacheDirSoft(cacheDir);
    } catch {}
    return {
      ok: true,
      status: 'ok',
      fromCache: false,
      model,
      hash,
      digest: res.digest,
      origChars: cleanText.length,
      digestChars: res.digest.length,
    };
  })().finally(() => {
    inFlightByKey.delete(flightKey);
  });

  inFlightByKey.set(flightKey, task);
  return task;
}
