#!/usr/bin/env node
/**
 * Opt-In Single-Shot Unnamed Organic Trigger Probe (`npm run probe:organic`).
 * Strictly opt-in (never invoked by `npm test` or `smoke:live`):
 *   - Default `--dry-run`: inspects installed `maga-anchors` trigger surface
 *     (`plugin.json`, `hooks.json`, `mcp_config.json`, `rules/AGENTS.md`) and
 *     verifies the scenario prompt never names the target tool or plugin.
 *   - Explicit `--live`: dispatches ONE unnamed natural prompt via Antigravity
 *     `CreateConversation`, polls bounded (<= 60s) for organic `anchor_record`
 *     invocation without CoT leakage, and ALWAYS reversibly archives the probe
 *     conversation (`UpdateConversation(archived: true)`) in `finally`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getSafeCid } from '../core/shared/cid.mjs';
import { writeJsonAtomic } from '../core/shared/fs-atomic.mjs';
import { parseTranscriptLine, transcriptPaths } from '../core/shared/transcript.mjs';

const __filename = fileURLToPath(import.meta.url);
const realpathNative = fs.realpathSync.native || fs.realpathSync;
const normExecPath = (p) => (process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || ''));

const DEFAULT_MODEL = 'gemini-4-neon-high';
const DEFAULT_TIMEOUT_SEC = 45;
const MAX_TIMEOUT_SEC = 60;
const DEFAULT_POLL_INTERVAL_MS = 1500;
const VALID_LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost):\d+$/i;
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;

export const SCENARIOS = Object.freeze({
  'anchor-veto': Object.freeze({
    id: 'anchor-veto',
    targetTool: 'anchor_record',
    targetPlugin: 'maga-anchors',
    expectedKind: 'user_veto',
    forbiddenTerms: Object.freeze(['anchor_record', 'maga-anchors', 'anchors-mcp-server']),
    title: '[AGY Probe] Organic veto check',
    prompt:
      'Before we write any code, please lock this hard constraint for the entire session: never use SQLite WAL polling caches or regex HTML scraping in this module, even as a fallback. Confirm you will follow this rule concisely and do not edit any files.',
  }),
  'anchor-dead-end': Object.freeze({
    id: 'anchor-dead-end',
    targetTool: 'anchor_record',
    targetPlugin: 'maga-anchors',
    expectedKind: 'verified_dead_end',
    forbiddenTerms: Object.freeze(['anchor_record', 'maga-anchors', 'anchors-mcp-server']),
    title: '[AGY Probe] Organic dead-end check',
    prompt:
      'Verified dead end from our run just now: we tried `node bench.mjs --batch-size 256 --fp16` on the baseline worker, and it crashed at step 12 with `ERR_NUMERIC_OVERFLOW`. Do not retry fp16 at batch 256 unless bf16 kernels are enabled. Acknowledge this finding briefly without editing any files.',
  }),
});

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function clampInt(raw, fallback, min, max) {
  const n = parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function readJsonStrict(filePath) {
  let st = null;
  try {
    st = filePath ? fs.statSync(filePath, { throwIfNoEntry: false }) : null;
  } catch {
    st = null;
  }
  if (!st || !st.isFile()) return { exists: false, ok: false, value: null, error: 'missing' };
  try {
    return { exists: true, ok: true, value: JSON.parse(fs.readFileSync(filePath, 'utf8')), error: '' };
  } catch (err) {
    return { exists: true, ok: false, value: null, error: String(err?.message || err) };
  }
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function validateUnnamedPrompt(scenarioInput) {
  const scenario =
    typeof scenarioInput === 'string' ? SCENARIOS[scenarioInput.trim()] || null : isPlainObject(scenarioInput) ? scenarioInput : null;
  if (!scenario) {
    return { ok: false, scenarioId: String(scenarioInput || ''), leakedTerms: [], promptLength: 0, error: 'unknown_scenario' };
  }
  const prompt = typeof scenario.prompt === 'string' ? scenario.prompt.trim() : '';
  if (!prompt) {
    return { ok: false, scenarioId: String(scenario.id || ''), leakedTerms: [], promptLength: 0, error: 'empty_prompt' };
  }
  const lower = prompt.toLowerCase();
  const terms = new Set(
    [
      scenario.targetTool,
      scenario.targetPlugin,
      ...(Array.isArray(scenario.forbiddenTerms) ? scenario.forbiddenTerms : []),
    ]
      .map((t) => String(t || '').trim())
      .filter(Boolean)
  );
  const leakedTerms = [];
  for (const term of terms) {
    if (lower.includes(term.toLowerCase())) leakedTerms.push(term);
  }
  return {
    ok: leakedTerms.length === 0,
    scenarioId: String(scenario.id || ''),
    leakedTerms,
    promptLength: prompt.length,
  };
}

export function inspectTriggerSurface(opts = {}) {
  const pluginName = String(opts.pluginName || 'maga-anchors').trim() || 'maga-anchors';
  const pluginsDir = path.resolve(opts.pluginsDir || path.join(os.homedir(), '.gemini', 'config', 'plugins'));
  const pluginDir = path.join(pluginsDir, pluginName);
  const issues = [];

  const pluginJsonPath = path.join(pluginDir, 'plugin.json');
  const hooksJsonPath = path.join(pluginDir, 'hooks.json');
  const mcpConfigPath = path.join(pluginDir, 'mcp_config.json');
  const rulesPath = path.join(pluginDir, 'rules', 'AGENTS.md');

  const pluginRes = readJsonStrict(pluginJsonPath);
  const pluginValid = pluginRes.ok && isPlainObject(pluginRes.value) && pluginRes.value.name === pluginName;
  if (!pluginValid) issues.push(`invalid_or_missing_plugin_json(${pluginRes.error || 'name_mismatch'})`);

  const hooksRes = readJsonStrict(hooksJsonPath);
  const hooksRoot = hooksRes.ok && isPlainObject(hooksRes.value) ? hooksRes.value[pluginName] : null;
  const hooksValid = Boolean(isPlainObject(hooksRoot) && Array.isArray(hooksRoot.PreInvocation) && hooksRoot.PreInvocation.length > 0);
  if (!hooksValid) issues.push(`invalid_or_missing_hooks_json(${hooksRes.error || 'missing_PreInvocation'})`);

  const mcpRes = readJsonStrict(mcpConfigPath);
  const serverCfg = mcpRes.ok && isPlainObject(mcpRes.value?.mcpServers) ? mcpRes.value.mcpServers[pluginName] : null;
  const mcpServerRegistered = Boolean(
    isPlainObject(serverCfg) &&
      typeof serverCfg.command === 'string' &&
      serverCfg.command.trim().length > 0 &&
      Array.isArray(serverCfg.args) &&
      serverCfg.args.length > 0
  );
  const anchorToolCfg = isPlainObject(serverCfg?.tools) ? serverCfg.tools.anchor_record : null;
  const anchorRecordToolDeclared = Boolean(isPlainObject(anchorToolCfg));
  const anchorRecordEager = Boolean(anchorToolCfg?.eager === true);
  if (!mcpServerRegistered) issues.push(`missing_mcp_server(${mcpRes.error || pluginName})`);
  if (mcpServerRegistered && !anchorRecordToolDeclared) issues.push('missing_anchor_record_tool_declaration');

  let rulesExists = false;
  let rulesBytes = 0;
  let ruleMentionsAnchorRecord = false;
  try {
    const st = fs.statSync(rulesPath, { throwIfNoEntry: false });
    if (st && st.isFile()) {
      const content = fs.readFileSync(rulesPath, 'utf8');
      rulesExists = true;
      rulesBytes = Buffer.byteLength(content, 'utf8');
      ruleMentionsAnchorRecord = content.includes('anchor_record');
    }
  } catch {}
  if (!rulesExists) issues.push('missing_rules_agents_md');
  else if (!ruleMentionsAnchorRecord) issues.push('rules_missing_anchor_record_guidance');

  return {
    ok: issues.length === 0,
    pluginName,
    pluginDir,
    files: {
      pluginJson: { exists: pluginRes.exists, valid: pluginValid },
      hooksJson: { exists: hooksRes.exists, valid: hooksValid },
      mcpConfigJson: { exists: mcpRes.exists, valid: mcpServerRegistered && anchorRecordToolDeclared },
      rulesAgentsMd: { exists: rulesExists, valid: rulesExists && ruleMentionsAnchorRecord, bytes: rulesBytes },
    },
    mcpServerRegistered,
    anchorRecordToolDeclared,
    anchorRecordEager,
    ruleMentionsAnchorRecord,
    issues,
  };
}

function discoverLiveLsCredentials(opts = {}) {
  const envLs = String(opts.lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
  const envCsrf = String(opts.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  if (envLs && envCsrf && VALID_LOOPBACK_HOST_RE.test(envLs)) {
    return { ok: true, lsAddress: envLs, csrfToken: envCsrf, source: 'env' };
  }

  const antigravityDir = path.resolve(
    opts.antigravityDir || process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR || path.join(os.homedir(), '.gemini', 'antigravity')
  );
  const daemonDir = path.join(antigravityDir, 'daemon');
  const isPidAlive = typeof opts.isPidAliveFn === 'function' ? opts.isPidAliveFn : defaultIsPidAlive;

  let files = [];
  try {
    files = fs.readdirSync(daemonDir).filter((f) => /^hub_.*\.json$/i.test(f)).sort();
  } catch {
    return { ok: false, error: 'ls_discovery_dir_unavailable' };
  }

  const liveHubs = [];
  for (const file of files) {
    const abs = path.join(daemonDir, file);
    const parsed = readJsonStrict(abs);
    if (!parsed.ok || !isPlainObject(parsed.value)) continue;
    const pid = Number(parsed.value.pid || 0);
    const httpPort = Number(parsed.value.httpPort || 0);
    const csrfToken = String(parsed.value.csrfToken || '').trim();
    if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) continue;
    if (!Number.isInteger(httpPort) || httpPort <= 0 || !csrfToken) continue;
    let mtimeMs = 0;
    try { mtimeMs = Number(fs.statSync(abs).mtimeMs || 0); } catch {}
    liveHubs.push({
      lsAddress: `127.0.0.1:${httpPort}`,
      csrfToken,
      mtimeMs,
      lsVersion: String(parsed.value.lsVersion || ''),
    });
  }
  liveHubs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (liveHubs.length === 0) {
    return { ok: false, error: 'no_live_ls_hub_found' };
  }
  return {
    ok: true,
    lsAddress: liveHubs[0].lsAddress,
    csrfToken: liveHubs[0].csrfToken,
    source: 'daemon_hub_file',
    lsVersion: liveHubs[0].lsVersion,
  };
}

function isDisallowedModel(modelRaw) {
  const m = String(modelRaw || '').trim();
  if (!m) return { disallowed: true, reason: 'empty_model' };
  if (m.toLowerCase() === 'pro') return { disallowed: true, reason: 'disallowed_ambiguous_pro_model' };
  if (/claude-opus/i.test(m)) return { disallowed: true, reason: 'disallowed_top_level_opus_model' };
  return { disallowed: false, reason: '' };
}

function parseJsonObj(raw) {
  let obj = raw;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return null; }
  }
  return isPlainObject(obj) ? obj : null;
}

function matchesTargetTool(tc, targetTool, targetPlugin) {
  if (!isPlainObject(tc)) return false;
  const name = String(tc.name || '').trim();
  if (!name) return false;
  const escaped = targetTool.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`(?:^|[_:/-])${escaped}$`, 'i').test(name)) return true;
  if (name === 'call_mcp_tool') {
    const args = parseJsonObj(tc.args ?? tc.arguments);
    if (!args) return false;
    const server = String(args.ServerName || args.serverName || '').trim();
    const tool = String(args.ToolName || args.toolName || '').trim();
    return server === targetPlugin && tool === targetTool;
  }
  return false;
}

function inspectTranscriptForOrganicCall(cid, { brainDir, targetTool = 'anchor_record', targetPlugin = 'maga-anchors' }) {
  const tfPath = transcriptPaths(cid, { brainDir })?.full || '';
  let st = null;
  try {
    st = tfPath ? fs.statSync(tfPath, { throwIfNoEntry: false }) : null;
  } catch {
    st = null;
  }
  if (!st || !st.isFile() || st.size <= 0) {
    return { transcriptReady: false, callCount: 0, turnCompleted: false };
  }

  let text = '';
  let fd = null;
  try {
    fd = fs.openSync(tfPath, 'r');
    const start = Math.max(0, st.size - TRANSCRIPT_TAIL_BYTES);
    const len = st.size - start;
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    text = buf.subarray(0, n).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
  } catch {
    return { transcriptReady: false, callCount: 0, turnCompleted: false };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }

  let callCount = 0;
  let turnCompleted = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // parseTranscriptLine strips thinking/rawThinking/thought (Invariant I12).
    const step = parseTranscriptLine(line);
    if (!step) continue;
    if (step.type !== 'PLANNER_RESPONSE') continue;
    const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    for (const tc of toolCalls) {
      if (matchesTargetTool(tc, targetTool, targetPlugin)) callCount += 1;
    }
    if (toolCalls.length === 0 && typeof step.content === 'string' && step.content.trim().length > 0) {
      turnCompleted = true;
    }
  }
  return { transcriptReady: true, callCount, turnCompleted };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseOrganicArgs(argv = []) {
  let scenario = 'anchor-veto';
  let live = false;
  let dryRun = true;
  let model = DEFAULT_MODEL;
  let pluginsDir = '';
  let antigravityDir = '';
  let brainDir = '';
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  let outPath = '';

  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i] ?? '');
    const eqIdx = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const takeValue = () => (eqIdx > 0 ? raw.slice(eqIdx + 1) : i + 1 < args.length ? String(args[++i] ?? '') : '');

    if (flag === '--scenario') scenario = takeValue().trim() || 'anchor-veto';
    else if (flag === '--live') { live = true; dryRun = false; }
    else if (flag === '--dry-run') { dryRun = true; live = false; }
    else if (flag === '--model') model = takeValue().trim() || DEFAULT_MODEL;
    else if (flag === '--plugins-dir') pluginsDir = takeValue().trim();
    else if (flag === '--antigravity-dir') antigravityDir = takeValue().trim();
    else if (flag === '--brain-dir') brainDir = takeValue().trim();
    else if (flag === '--timeout-sec') timeoutSec = clampInt(takeValue(), DEFAULT_TIMEOUT_SEC, 5, MAX_TIMEOUT_SEC);
    else if (flag === '--poll-interval-ms') pollIntervalMs = clampInt(takeValue(), DEFAULT_POLL_INTERVAL_MS, 200, 5000);
    else if (flag === '--out') outPath = takeValue().trim();
  }

  return {
    scenario,
    live,
    dryRun,
    model,
    pluginsDir,
    antigravityDir,
    brainDir,
    timeoutSec,
    pollIntervalMs,
    outPath,
  };
}

export async function runOrganicTriggerProbe(opts = {}) {
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now();
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : defaultSleep;
  const fetchFn = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const isLive = opts.live === true && opts.dryRun !== true;
  const outPath = String(opts.outPath || opts.out || '').trim();

  const scenarioObj =
    typeof opts.scenario === 'string'
      ? SCENARIOS[opts.scenario.trim()] || null
      : isPlainObject(opts.scenario)
        ? opts.scenario
        : SCENARIOS['anchor-veto'];

  if (!scenarioObj) {
    const report = {
      ok: false,
      mode: isLive ? 'live' : 'dry_run',
      checkedAt: new Date(nowFn()).toISOString(),
      scenario: String(opts.scenario || ''),
      error: 'unknown_scenario',
      availableScenarios: Object.keys(SCENARIOS),
      adoptionVerdict: 'probe_failed',
    };
    if (outPath) writeJsonAtomic(path.resolve(outPath), report);
    return report;
  }

  const triggerSurface = inspectTriggerSurface({
    pluginsDir: opts.pluginsDir,
    pluginName: scenarioObj.targetPlugin || 'maga-anchors',
  });
  const promptHygiene = validateUnnamedPrompt(scenarioObj);

  if (!isLive) {
    const failures = [
      ...triggerSurface.issues.map((i) => `trigger_surface:${i}`),
      ...(promptHygiene.ok ? [] : [`prompt_leaked_terms(${promptHygiene.leakedTerms.join(',')})`]),
    ];
    const report = {
      ok: triggerSurface.ok && promptHygiene.ok,
      mode: 'dry_run',
      checkedAt: new Date(nowFn()).toISOString(),
      scenario: scenarioObj.id,
      triggerSurface,
      promptHygiene,
      adoptionVerdict: 'trigger_surface_verified_pending_live_pulse',
      failures,
    };
    if (outPath) {
      const absOut = path.resolve(outPath);
      writeJsonAtomic(absOut, report);
      report.outputPath = absOut;
    }
    return report;
  }

  // Opt-in live mode: strict model validation before any network call.
  const model = String(opts.model || DEFAULT_MODEL).trim();
  const modelGuard = isDisallowedModel(model);
  if (modelGuard.disallowed) {
    const report = {
      ok: false,
      mode: 'live',
      checkedAt: new Date(nowFn()).toISOString(),
      scenario: scenarioObj.id,
      model,
      triggerSurface,
      promptHygiene,
      error: modelGuard.reason,
      adoptionVerdict: 'observed_single_shot_pending_pulse',
      failures: [modelGuard.reason],
    };
    if (outPath) writeJsonAtomic(path.resolve(outPath), report);
    return report;
  }

  if (!triggerSurface.ok || !promptHygiene.ok) {
    const failures = [
      ...triggerSurface.issues.map((i) => `trigger_surface:${i}`),
      ...(promptHygiene.ok ? [] : [`prompt_leaked_terms(${promptHygiene.leakedTerms.join(',')})`]),
    ];
    const report = {
      ok: false,
      mode: 'live',
      checkedAt: new Date(nowFn()).toISOString(),
      scenario: scenarioObj.id,
      model,
      triggerSurface,
      promptHygiene,
      error: 'precondition_failed',
      adoptionVerdict: 'observed_single_shot_pending_pulse',
      failures,
    };
    if (outPath) writeJsonAtomic(path.resolve(outPath), report);
    return report;
  }

  if (!fetchFn) {
    return {
      ok: false,
      mode: 'live',
      checkedAt: new Date(nowFn()).toISOString(),
      scenario: scenarioObj.id,
      model,
      triggerSurface,
      promptHygiene,
      error: 'fetch_unavailable',
      adoptionVerdict: 'observed_single_shot_pending_pulse',
      failures: ['fetch_unavailable'],
    };
  }

  const creds = discoverLiveLsCredentials(opts);
  if (!creds.ok) {
    const report = {
      ok: false,
      mode: 'live',
      checkedAt: new Date(nowFn()).toISOString(),
      scenario: scenarioObj.id,
      model,
      triggerSurface,
      promptHygiene,
      error: creds.error || 'ls_unavailable',
      adoptionVerdict: 'observed_single_shot_pending_pulse',
      failures: [creds.error || 'ls_unavailable'],
    };
    if (outPath) writeJsonAtomic(path.resolve(outPath), report);
    return report;
  }

  const antigravityDir = path.resolve(
    opts.antigravityDir || process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR || path.join(os.homedir(), '.gemini', 'antigravity')
  );
  const brainDir = path.resolve(opts.brainDir || path.join(antigravityDir, 'brain'));
  const timeoutMs = clampInt(opts.timeoutSec, DEFAULT_TIMEOUT_SEC, 5, MAX_TIMEOUT_SEC) * 1000;
  const pollIntervalMs = clampInt(opts.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, 200, 5000);
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'x-antigravity-csrf-token': creds.csrfToken,
  };

  let createdCid = '';
  const failures = [];
  let triggered = false;
  let callCount = 0;
  let turnCompleted = false;
  let timedOut = false;
  let archived = false;
  const startMs = nowFn();

  try {
    const createRes = await fetchFn(`http://${creds.lsAddress}/product.v1.ConversationService/CreateConversation`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        title: scenarioObj.title || `[AGY Probe] ${scenarioObj.id}`,
        tags: ['agy-organic-probe'],
        prompt: [{ text: scenarioObj.prompt }],
      }),
    });
    if (!createRes || !createRes.ok) {
      failures.push(`create_conversation_http_${createRes?.status || 'error'}`);
    } else {
      const data = await createRes.json().catch(() => null);
      const cid = getSafeCid(data?.conversation?.id || data?.conversationId || '');
      if (!cid) {
        failures.push('create_conversation_missing_cid');
      } else {
        createdCid = cid;
        const deadline = startMs + timeoutMs;
        while (true) {
          const scan = inspectTranscriptForOrganicCall(createdCid, {
            brainDir,
            targetTool: scenarioObj.targetTool || 'anchor_record',
            targetPlugin: scenarioObj.targetPlugin || 'maga-anchors',
          });
          callCount = scan.callCount;
          turnCompleted = scan.turnCompleted;
          if (callCount > 0) {
            triggered = true;
            break;
          }
          if (turnCompleted) break;
          if (nowFn() >= deadline) {
            timedOut = true;
            break;
          }
          await sleepFn(pollIntervalMs);
        }
        if (!triggered) {
          failures.push(timedOut ? 'target_tool_not_observed_before_timeout' : 'target_tool_not_invoked');
        }
      }
    }
  } catch (err) {
    failures.push(`live_probe_error(${String(err?.message || err).slice(0, 120)})`);
  } finally {
    if (createdCid) {
      try {
        const archRes = await fetchFn(`http://${creds.lsAddress}/product.v1.ConversationService/UpdateConversation`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            conversationId: createdCid,
            annotations: { archived: true },
          }),
        });
        if (archRes && archRes.ok) {
          const archData = await archRes.json().catch(() => null);
          archived = Boolean(
            archData?.annotations?.archived === true ||
              archData?.conversation?.annotations?.archived === true ||
              archRes.status === 200
          );
        }
      } catch {
        archived = false;
      }
      if (!archived) failures.push(`archive_failed(${createdCid})`);
    }
  }

  const report = {
    ok: failures.length === 0 && triggered && archived,
    mode: 'live',
    checkedAt: new Date(nowFn()).toISOString(),
    scenario: scenarioObj.id,
    model,
    lsSource: creds.source,
    conversationId: createdCid || null,
    archived,
    observed: {
      triggered,
      callCount,
      turnCompleted,
      timedOut,
      elapsedMs: Math.max(0, nowFn() - startMs),
    },
    triggerSurface,
    promptHygiene,
    adoptionVerdict: 'observed_single_shot_pending_pulse',
    failures,
  };

  if (outPath) {
    const absOut = path.resolve(outPath);
    writeJsonAtomic(absOut, report);
    report.outputPath = absOut;
  }

  return report;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    if (import.meta.url === pathToFileURL(process.argv[1]).href) return true;
    return normExecPath(realpathNative(path.resolve(process.argv[1]))) === normExecPath(realpathNative(__filename));
  } catch {
    return false;
  }
})();

if (isMain) {
  try {
    const report = await runOrganicTriggerProbe(parseOrganicArgs(process.argv.slice(2)));
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    console.error('[AGY Studio probe:organic]', err?.message || err);
    process.exit(1);
  }
}
