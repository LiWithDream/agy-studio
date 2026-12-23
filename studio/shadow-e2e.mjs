#!/usr/bin/env node
/**
 * Read-Only Real-Corpus Shadow E2E Verifier (`npm run probe:shadow`).
 * Audits `~/.gemini/antigravity/` (or a hermetic `--empty-corpus` / custom dir)
 * without mutating `stateDir`, `brainDir`, `conversationsDir`, or `plugin_data`:
 *   1. `<stateDir>/memory-journal.jsonl` JSONL schema sanity
 *   2. `maga-anchors` `plugin_data/maga-anchors/sessions/*.md` & JSON validity
 *   3. Zero-CoT organic adoption scan across recent transcripts (`parseTranscriptLine`)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDirectEntryExecution } from '../core/daemon/env.mjs';
import { clampInt, isPlainObject, parseJsonObj, readBoundedTailLines, probeFlags, runProbeCli } from '../core/install/cli-utils.mjs';
import { getSafeCid } from '../core/shared/cid.mjs';
import { writeJsonAtomic } from '../core/shared/fs-atomic.mjs';
import { parseTranscriptLine, transcriptPaths } from '../core/shared/transcript.mjs';

const DEFAULT_SAMPLE_SESSIONS = 30;
const MAX_SAMPLE_SESSIONS = 100;
const MAX_SESSIONS_MD_SAMPLE = 60;

function isAnchorsToolCall(tc) {
  if (!isPlainObject(tc)) return false;
  const name = String(tc.name || '').trim();
  if (!name) return false;
  if (/^(?:default_api:)?(?:mcp_maga-anchors_(?:maga-anchors_)?)?(?:anchor|history_search|history_read)$/.test(name)) return true;
  if (name === 'call_mcp_tool') {
    const args = parseJsonObj(tc.args ?? tc.arguments);
    const server = String(args?.ServerName || args?.serverName || '').trim();
    const tool = String(args?.ToolName || args?.toolName || '').trim();
    return server === 'maga-anchors' && /^(?:anchor|history_search|history_read)$/.test(tool);
  }
  return false;
}

function checkMemoryJournal(stateDir) {
  const filePath = path.join(stateDir, 'memory-journal.jsonl'), failures = [], warnings = [];
  if (!fs.existsSync(filePath)) return { present: false, ok: true, count: 0, activeCount: 0, failures, warnings };
  let count = 0, activeCount = 0;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  for (let i = 0; i < lines.length; i += 1) {
    let rec = null;
    try { rec = JSON.parse(lines[i]); } catch { failures.push(`memory_journal_invalid_json(line:${i + 1})`); continue; }
    if (!isPlainObject(rec)) { failures.push(`memory_journal_not_object(line:${i + 1})`); continue; }
    count += 1;
    const topic = String(rec.topic || rec.relPath || '').trim();
    const text = String(rec.text || '').trim();
    if (!topic || topic.includes('..') || !text) failures.push(`memory_journal_malformed_entry(line:${i + 1})`);
    if (rec.undone !== true && rec.status !== 'undone') activeCount += 1;
  }
  return { present: true, ok: failures.length === 0, count, activeCount, failures, warnings };
}

function checkSessionAnchorsMarkdown(stateDir, pluginDataDir) {
  const dirs = [
    stateDir ? path.join(stateDir, 'anchors-data', 'sessions') : '',
    pluginDataDir ? path.join(pluginDataDir, 'maga-anchors', 'sessions') : '',
  ].filter((d) => d && fs.existsSync(d));
  const failures = [];
  const warnings = [];
  if (!dirs.length) {
    return { present: false, ok: true, scannedCount: 0, anchorCount: 0, failures, warnings };
  }
  const seen = new Set();
  const sampled = [];
  for (const dir of dirs) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.md'));
    } catch { continue; }
    for (const ent of entries) {
      if (seen.has(ent.name)) continue;
      seen.add(ent.name);
      sampled.push({ name: ent.name, absPath: path.join(dir, ent.name) });
      if (sampled.length >= MAX_SESSIONS_MD_SAMPLE) break;
    }
    if (sampled.length >= MAX_SESSIONS_MD_SAMPLE) break;
  }
  let anchorCount = 0;
  for (const ent of sampled) {
    const stem = path.basename(ent.name, '.md');
    if (!getSafeCid(stem)) { failures.push(`session_anchors_invalid_cid(${ent.name})`); continue; }
    const raw = fs.readFileSync(ent.absPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.startsWith('<!--')) continue;
      if (/^[-*]\s*\*{0,2}\[(?:veto|user_veto|dead_end|verified_dead_end|quant|quant_anchor)\]\*{0,2}\s*:?\s*\S/i.test(t)) {
        anchorCount += 1;
      } else {
        failures.push(`session_anchors_malformed_line(${ent.name})`);
        break;
      }
    }
  }
  return { present: true, ok: failures.length === 0, scannedCount: sampled.length, anchorCount, failures, warnings };
}

function checkAnchorsAdoption({ brainDir, sampleSessions = DEFAULT_SAMPLE_SESSIONS }) {
  const failures = [], warnings = [], candidates = [];
  try {
    for (const ent of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!ent?.isDirectory()) continue;
      const cid = getSafeCid(ent.name);
      if (!cid) continue;
      const tfPath = transcriptPaths(cid, { brainDir })?.full || '';
      const st = tfPath ? fs.statSync(tfPath, { throwIfNoEntry: false }) : null;
      if (st?.isFile() && st.size > 0) candidates.push({ cid, tfPath, mtimeMs: Number(st.mtimeMs || 0) });
    }
  } catch {}
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.cid.localeCompare(b.cid));

  let sampledSessions = 0, sessionsWithCalls = 0, totalToolCalls = 0;
  for (const cand of candidates) {
    if (sampledSessions >= sampleSessions) break;
    const lines = (readBoundedTailLines(cand.tfPath) || []);
    let sessionCalls = 0, isChild = false;
    for (const line of lines) {
      const step = parseTranscriptLine(line);
      if (!step) continue;
      if (step.type === 'USER_INPUT' && /^\[Message\]\s*timestamp=/i.test(String(step.content || '').trim())) {
        isChild = true;
        break;
      }
      if (step.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) if (isAnchorsToolCall(tc)) sessionCalls += 1;
      }
    }
    if (isChild) continue;
    sampledSessions += 1;
    if (sessionCalls > 0) {
      sessionsWithCalls += 1;
      totalToolCalls += sessionCalls;
    }
  }
  if (sampledSessions > 0 && totalToolCalls === 0) {
    warnings.push(`anchors_zero_organic_adoption_in_sample(0/${sampledSessions})`);
  }
  return {
    ok: true, sampledSessions, sessionsWithCalls, totalToolCalls,
    adoptionRate: sampledSessions > 0 ? Number((sessionsWithCalls / sampledSessions).toFixed(4)) : 0,
    failures, warnings,
  };
}

export function parseShadowArgs(argv = []) {
  let antigravityDir = '', stateDir = '', brainDir = '';
  let pluginDataDir = '', conversationsDir = '', sampleSessions = DEFAULT_SAMPLE_SESSIONS;
  let emptyCorpus = false, outPath = '';

  for (const { flag, takeValue } of probeFlags(argv)) {
    if (flag === '--antigravity-dir') antigravityDir = takeValue().trim();
    else if (flag === '--state-dir') stateDir = takeValue().trim();
    else if (flag === '--brain-dir') brainDir = takeValue().trim();
    else if (flag === '--plugin-data-dir') pluginDataDir = takeValue().trim();
    else if (flag === '--conversations-dir') conversationsDir = takeValue().trim();
    else if (flag === '--sample-sessions') sampleSessions = clampInt(takeValue(), DEFAULT_SAMPLE_SESSIONS, 1, MAX_SAMPLE_SESSIONS);
    else if (flag === '--empty-corpus') emptyCorpus = true;
    else if (flag === '--out') outPath = takeValue().trim();
  }
  return { antigravityDir, stateDir, brainDir, pluginDataDir, conversationsDir, sampleSessions, emptyCorpus, outPath };
}

export function runShadowCorpusE2E(opts = {}) {
  const emptyCorpus = Boolean(opts.emptyCorpus);
  const sampleSessions = clampInt(opts.sampleSessions, DEFAULT_SAMPLE_SESSIONS, 1, MAX_SAMPLE_SESSIONS);
  const outPath = String(opts.outPath || opts.out || '').trim();
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();

  let tempEmptyRoot = '';
  try {
    let antigravityDir, stateDir, brainDir;
    let pluginDataDir;
    if (emptyCorpus) {
      tempEmptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shadow-empty-'));
      antigravityDir = tempEmptyRoot;
      stateDir = path.join(tempEmptyRoot, 'anti-claude');
      brainDir = path.join(tempEmptyRoot, 'brain');
      pluginDataDir = path.join(tempEmptyRoot, 'plugin_data');
    } else {
      antigravityDir = path.resolve(opts.antigravityDir || process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR || path.join(os.homedir(), '.gemini', 'antigravity'));
      stateDir = path.resolve(opts.stateDir || path.join(antigravityDir, 'anti-claude'));
      brainDir = path.resolve(opts.brainDir || path.join(antigravityDir, 'brain'));
      pluginDataDir = path.resolve(opts.pluginDataDir || path.join(antigravityDir, 'plugin_data'));
    }

    const memoryJournal = checkMemoryJournal(stateDir);
    const sessions = checkSessionAnchorsMarkdown(stateDir, pluginDataDir);
    const anchorsAdoption = checkAnchorsAdoption({ brainDir, sampleSessions });
    const failures = [...memoryJournal.failures, ...sessions.failures, ...anchorsAdoption.failures];
    const warnings = [...memoryJournal.warnings, ...sessions.warnings, ...anchorsAdoption.warnings];

    const report = {
      ok: failures.length === 0, mode: emptyCorpus ? 'empty_corpus' : 'real_corpus',
      checkedAt: new Date(now).toISOString(),
      checks: { memoryJournal, sessions, anchorsAdoption },
      failures, warnings,
    };
    if (outPath) {
      const absOut = path.resolve(outPath);
      writeJsonAtomic(absOut, report);
      report.outputPath = absOut;
    }
    return report;
  } finally {
    if (tempEmptyRoot) try { fs.rmSync(tempEmptyRoot, { recursive: true, force: true }); } catch {}
  }
}

if (isDirectEntryExecution(import.meta.url)) await runProbeCli('shadow', parseShadowArgs, runShadowCorpusE2E);
