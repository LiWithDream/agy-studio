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
export const PLAN_DIGEST_PROMPT_VERSION = 2;
export const PLAN_DIGEST_TIMEOUT_MS = 22_000;
export const PLAN_DIGEST_MAX_INPUT_CHARS = 32_000;
const CACHE_SOFT_LIMIT = 1000;
const CACHE_PRUNE_KEEP = 800;

const inFlightByKey = new Map();

function buildSystemPrompt(kind) {
  if (kind === 'enter') {
    return [
      '你是资深的软件工程助手，负责把 AI 执行器交回给规划器的英文或长文本报告提炼为结构清晰、一眼可读完的简体中文摘要。',
      '输出规范（严格遵守）：',
      '1. 只输出简体中文 Markdown，总长度尽量控制在 400 字以内，追求 5-10 秒扫完。',
      '2. 按以下结构分层输出（若某项原文无内容可省略，勿输出空标题）：',
      '   ## 交回原因',
      '   用 1 句话点明为什么暂停或交回规划器。',
      '',
      '   ## 已完成',
      '   使用无序列表 `-`（2-6 条），每条格式为 `**模块/动作** — 1 句结果`。',
      '',
      '   > **待决策 / 阻塞风险**：点明需要规划器裁决的分支、失败点或约束红线（多条时用 `；` 或分行 `>` 列出）。',
      '3. 原样保留所有文件路径、符号名、分支名、CLI 命令、错误码与具体指标（用反引号包裹），严禁意译、篡改或编造原文未提及的事实。',
    ].join('\n');
  }
  return [
    '你是资深的软件工程助手，负责把 AI 规划器移交给执行器的英文或长文本执行计划提炼为结构清晰、一眼可读完的简体中文要点。',
    '输出规范（严格遵守）：',
    '1. 只输出简体中文 Markdown，总长度尽量控制在 450 字以内，追求 5-10 秒扫完。',
    '2. 按以下结构分层输出（若某项原文无内容可省略，勿输出空标题）：',
    '   ## 目标',
    '   用 1 句话概括核心交付物与关键约束。',
    '',
    '   ## 执行步骤',
    '   使用有序列表 `1.` `2.` `3.`（3-7 步），每条格式为 `**短动词标题** — 1 句核心动作`；不要把多条或长串命令塞在中文句子中间。',
    '',
    '   ## 验证命令',
    '   若原文含需执行的命令，收拢到一个简短的 ```sh 代码块（或每行一条），不要夹杂解释废话。',
    '',
    '   > **红线 / 重规划条件**：汇总原文的禁止项、避坑点与 `Re-plan if` 触发条件（多条时用 `；` 或分行 `>` 列出）。',
    '3. 原样保留所有文件路径、符号名、分支名、配置项、CLI 命令、标志与具体数字（用反引号包裹），严禁意译、篡改或编造原文未提及的步骤。',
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
    maxOutputTokens: 8192,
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
