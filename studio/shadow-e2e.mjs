#!/usr/bin/env node
/**
 * Read-Only Real-Corpus Shadow E2E Verifier (`npm run probe:shadow`).
 * Audits `~/.gemini/antigravity/` (or a hermetic `--empty-corpus` / custom dir)
 * without mutating `stateDir`, `brainDir`, `conversationsDir`, or `plugin_data`:
 *   1. `handoff-lineage.json` `{ byTo, byFrom }` integrity & cycle checks
 *   2. Up to 60 recent `lineage-charter/*.json` view-models (staged read-only)
 *   3. `maga-anchors` `plugin_data` JSON validity + zero-CoT organic adoption scan
 *   4. `evolution/maintenance-snapshot.json` schema & count sanity
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getSafeCid } from '../core/shared/cid.mjs';
import { writeJsonAtomic } from '../core/shared/fs-atomic.mjs';
import { parseTranscriptLine, transcriptPaths } from '../core/shared/transcript.mjs';
import { buildCharterViewModel } from './daemon/lineage-charter.mjs';
import { verifyPrimaryParentChat } from './daemon/lineage-anchors-v4.mjs';

const __filename = fileURLToPath(import.meta.url);
const realpathNative = fs.realpathSync.native || fs.realpathSync;
const normExecPath = (p) => (process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || ''));

const DEFAULT_SAMPLE_SESSIONS = 30;
const MAX_SAMPLE_SESSIONS = 100;
const DEFAULT_MAX_CHARTERS = 60;
const MAX_PLUGIN_DATA_SAMPLE = 60;
const TRANSCRIPT_HEAD_BYTES = 128 * 1024;
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const TRANSCRIPT_FULL_LIMIT = TRANSCRIPT_HEAD_BYTES + TRANSCRIPT_TAIL_BYTES;
const MAX_LINEAGE_HOPS = 64;

const SYNTHETIC_WRAPPER_RE = /^(?:The following is a <SYSTEM_MESSAGE>|\[Message\]\s*timestamp=)/i;
const PUNCT_ONLY_RE = /^[*`#:_\-\s]+$/;
const ORPHAN_BOLD_COLON_RE = /^\*\*:\s*/;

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
  if (!st || !st.isFile()) return { exists: false, ok: true, value: null, error: '' };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return { exists: true, ok: true, value: parsed, error: '' };
  } catch (err) {
    return { exists: true, ok: false, value: null, error: String(err?.message || err) };
  }
}

function listRecentJsonFiles(dirPath, limit) {
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const ent of entries) {
    if (!ent?.name || ent.name.startsWith('.') || !ent.name.endsWith('.json') || !ent.isFile()) continue;
    const abs = path.join(dirPath, ent.name);
    let mtimeMs = 0;
    try {
      mtimeMs = Number(fs.statSync(abs).mtimeMs || 0);
    } catch {
      continue;
    }
    files.push({ name: ent.name, abs, mtimeMs });
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return limit > 0 ? files.slice(0, limit) : files;
}

function copyFileIfPresent(src, dst) {
  try {
    const st = fs.statSync(src, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return false;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    return true;
  } catch {
    return false;
  }
}

function readBoundedHeadTailLines(filePath) {
  let st = null;
  try {
    st = filePath ? fs.statSync(filePath, { throwIfNoEntry: false }) : null;
  } catch {
    st = null;
  }
  if (!st || !st.isFile() || st.size <= 0) return [];
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const readSlice = (pos, len) => {
      const buf = Buffer.allocUnsafe(len);
      const n = fs.readSync(fd, buf, 0, len, pos);
      return buf.subarray(0, n).toString('utf8');
    };
    if (st.size <= TRANSCRIPT_FULL_LIMIT) {
      return readSlice(0, st.size).split(/\r?\n/).filter(Boolean);
    }
    const head = readSlice(0, TRANSCRIPT_HEAD_BYTES);
    const tailStart = Math.max(0, st.size - TRANSCRIPT_TAIL_BYTES);
    const tail = readSlice(tailStart, st.size - tailStart);
    const headCut = head.lastIndexOf('\n');
    const tailCut = tail.indexOf('\n');
    const headLines = (headCut > 0 ? head.slice(0, headCut) : head).split(/\r?\n/);
    const tailLines = (tailCut >= 0 ? tail.slice(tailCut + 1) : tail).split(/\r?\n/);
    return [...headLines, ...tailLines].filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function parseJsonObj(raw) {
  let obj = raw;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return null; }
  }
  return isPlainObject(obj) ? obj : null;
}

function isAnchorRecordToolCall(tc) {
  if (!isPlainObject(tc)) return false;
  const name = String(tc.name || '').trim();
  if (!name) return false;
  if (/(?:^|[_:/-])anchor_record$/i.test(name)) return true;
  if (name === 'call_mcp_tool') {
    const args = parseJsonObj(tc.args ?? tc.arguments);
    if (!args) return false;
    const server = String(args.ServerName || args.serverName || '').trim();
    const tool = String(args.ToolName || args.toolName || '').trim();
    return server === 'maga-anchors' && tool === 'anchor_record';
  }
  return false;
}

function isGarbageHeaderText(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return false;
  if (SYNTHETIC_WRAPPER_RE.test(s)) return true;
  if (PUNCT_ONLY_RE.test(s)) return true;
  if (ORPHAN_BOLD_COLON_RE.test(s)) return true;
  const backticks = (s.match(/`/g) || []).length;
  if (backticks % 2 === 1 && s.endsWith('…')) return true;
  return false;
}

function normalizeHeaderKey(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function checkLineageStore(stateDir) {
  const filePath = path.join(stateDir, 'handoff-lineage.json');
  const read = readJsonStrict(filePath);
  const failures = [];
  const warnings = [];
  if (!read.exists) {
    return {
      present: false,
      ok: true,
      schema: null,
      byFromCount: 0,
      byToCount: 0,
      edgeCount: 0,
      legacyEdgesPresent: false,
      selfLoopCount: 0,
      cycleCount: 0,
      failures,
      warnings,
    };
  }
  if (!read.ok || !isPlainObject(read.value)) {
    failures.push(`lineage_invalid_json(${read.error || 'not_an_object'})`);
    return {
      present: true,
      ok: false,
      schema: null,
      byFromCount: 0,
      byToCount: 0,
      edgeCount: 0,
      legacyEdgesPresent: false,
      selfLoopCount: 0,
      cycleCount: 0,
      failures,
      warnings,
    };
  }

  const raw = read.value;
  const legacyEdgesPresent = Object.prototype.hasOwnProperty.call(raw, 'edges');
  if (legacyEdgesPresent) {
    failures.push('lineage_legacy_edges_field');
  }
  const hasByTo = isPlainObject(raw.byTo);
  const hasByFrom = isPlainObject(raw.byFrom);
  if (!hasByTo || !hasByFrom) {
    failures.push('lineage_invalid_shape_missing_byTo_byFrom');
  }

  const byTo = hasByTo ? raw.byTo : {};
  const byFrom = hasByFrom ? raw.byFrom : {};
  let edgeCount = 0;
  let selfLoopCount = 0;
  let cycleCount = 0;
  const reportedCycles = new Set();

  for (const [toKey, rec] of Object.entries(byTo)) {
    const toCid = getSafeCid(toKey);
    const fromCid = getSafeCid(rec?.fromCid);
    if (!toCid || !isPlainObject(rec) || !fromCid) {
      failures.push(`lineage_malformed_byTo_entry(${toKey.slice(0, 40)})`);
      continue;
    }
    if (toCid === fromCid) {
      selfLoopCount += 1;
      failures.push(`lineage_self_loop(byTo:${toCid})`);
      continue;
    }
    const visited = new Set([toCid]);
    let cur = fromCid;
    for (let hop = 0; hop < MAX_LINEAGE_HOPS; hop += 1) {
      if (visited.has(cur)) {
        if (!reportedCycles.has(cur)) {
          reportedCycles.add(cur);
          cycleCount += 1;
          failures.push(`lineage_cycle_detected(${cur})`);
        }
        break;
      }
      visited.add(cur);
      const next = byTo[cur];
      const nextFrom = getSafeCid(next?.fromCid);
      if (!nextFrom) break;
      cur = nextFrom;
    }
    const fromList = Array.isArray(byFrom[fromCid]) ? byFrom[fromCid] : null;
    if (!fromList || !fromList.some((e) => getSafeCid(e?.toCid) === toCid)) {
      warnings.push(`lineage_asymmetric_byTo(${fromCid}->${toCid})`);
    }
  }

  for (const [fromKey, list] of Object.entries(byFrom)) {
    const fromCid = getSafeCid(fromKey);
    if (!fromCid || !Array.isArray(list)) {
      failures.push(`lineage_malformed_byFrom_entry(${fromKey.slice(0, 40)})`);
      continue;
    }
    for (const entry of list) {
      const toCid = getSafeCid(entry?.toCid);
      if (!isPlainObject(entry) || !toCid) {
        failures.push(`lineage_malformed_byFrom_edge(${fromCid})`);
        continue;
      }
      edgeCount += 1;
      if (toCid === fromCid) {
        selfLoopCount += 1;
        failures.push(`lineage_self_loop(byFrom:${fromCid})`);
      }
    }
  }

  return {
    present: true,
    ok: failures.length === 0,
    schema: Number.isFinite(Number(raw.schema)) ? Number(raw.schema) : null,
    byFromCount: Object.keys(byFrom).length,
    byToCount: Object.keys(byTo).length,
    edgeCount,
    legacyEdgesPresent,
    selfLoopCount,
    cycleCount,
    failures,
    warnings,
  };
}

function stageReadOnlyShadowState(realStateDir, sampledFiles, parsedDocs) {
  const shadowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shadow-state-'));
  copyFileIfPresent(path.join(realStateDir, 'handoff-lineage.json'), path.join(shadowDir, 'handoff-lineage.json'));

  const cidsToStage = new Set();
  for (const item of sampledFiles) {
    copyFileIfPresent(item.abs, path.join(shadowDir, 'lineage-charter', item.name));
    const baseCid = getSafeCid(path.basename(item.name, '.json'));
    if (baseCid) cidsToStage.add(baseCid);
  }
  for (const doc of parsedDocs) {
    if (!isPlainObject(doc)) continue;
    for (const candidate of [doc.cid, doc.tipCid, doc.rootCid]) {
      const safe = getSafeCid(candidate);
      if (safe) {
        cidsToStage.add(safe);
        copyFileIfPresent(
          path.join(realStateDir, 'lineage-charter', `${safe}.json`),
          path.join(shadowDir, 'lineage-charter', `${safe}.json`)
        );
      }
    }
  }

  for (const cid of cidsToStage) {
    copyFileIfPresent(
      path.join(realStateDir, 'conv-worktrees', `${cid}.json`),
      path.join(shadowDir, 'conv-worktrees', `${cid}.json`)
    );
    copyFileIfPresent(
      path.join(realStateDir, 'lineage-v4', 'escort', `${cid}.json`),
      path.join(shadowDir, 'lineage-v4', 'escort', `${cid}.json`)
    );
  }

  // Stage matching lineage-v4 storage docs and repo-pitfalls so buildCharterViewModel
  // can read real data while any internal prune/write stays strictly inside shadowDir.
  const v4Dir = path.join(realStateDir, 'lineage-v4');
  try {
    for (const ent of fs.readdirSync(v4Dir, { withFileTypes: true })) {
      if (!ent?.isFile() || !ent.name.endsWith('.json')) continue;
      const prefix = ent.name.split('--')[0];
      if (cidsToStage.has(prefix)) {
        copyFileIfPresent(path.join(v4Dir, ent.name), path.join(shadowDir, 'lineage-v4', ent.name));
      }
    }
  } catch {}

  const pitfallsDir = path.join(v4Dir, 'repo-pitfalls');
  for (const f of listRecentJsonFiles(pitfallsDir, 32)) {
    copyFileIfPresent(f.abs, path.join(shadowDir, 'lineage-v4', 'repo-pitfalls', f.name));
  }
  return shadowDir;
}

function checkCharters(stateDir, { brainDir, conversationsDir, maxCharters = DEFAULT_MAX_CHARTERS }) {
  const charterDir = path.join(stateDir, 'lineage-charter');
  const sampled = listRecentJsonFiles(charterDir, maxCharters);
  const failures = [];
  const warnings = [];
  if (sampled.length === 0) {
    return {
      present: fs.existsSync(charterDir),
      ok: true,
      scannedCount: 0,
      validJsonCount: 0,
      viewModelOkCount: 0,
      crashCount: 0,
      garbageHeaderCount: 0,
      duplicateHeaderCount: 0,
      failures,
      warnings,
    };
  }

  const parsedEntries = [];
  let validJsonCount = 0;
  for (const file of sampled) {
    const read = readJsonStrict(file.abs);
    if (!read.ok || !isPlainObject(read.value)) {
      failures.push(`charter_invalid_json(${file.name})`);
      continue;
    }
    validJsonCount += 1;
    parsedEntries.push({ file, doc: read.value });
  }

  let viewModelOkCount = 0;
  let crashCount = 0;
  let garbageHeaderCount = 0;
  let duplicateHeaderCount = 0;

  let shadowStateDir = '';
  try {
    shadowStateDir = stageReadOnlyShadowState(stateDir, sampled, parsedEntries.map((e) => e.doc));
    const shadowPaths = {
      stateDir: shadowStateDir,
      pluginDataDir: path.join(shadowStateDir, 'plugin-data'),
      brainDir,
      conversationsDir,
    };

    for (const { file, doc } of parsedEntries) {
      const cid =
        getSafeCid(doc.cid) ||
        getSafeCid(doc.tipCid) ||
        getSafeCid(doc.rootCid) ||
        getSafeCid(path.basename(file.name, '.json'));
      if (!cid) {
        failures.push(`charter_invalid_cid(${file.name})`);
        continue;
      }

      let result;
      try {
        result = buildCharterViewModel(cid, shadowPaths, { opts: { persist: false } });
      } catch (err) {
        crashCount += 1;
        failures.push(`charter_viewmodel_crash(${cid}:${String(err?.message || err).slice(0, 80)})`);
        continue;
      }

      const summary = result?.summary;
      const view = result?.view;
      if (!isPlainObject(summary) || !isPlainObject(view)) {
        crashCount += 1;
        failures.push(`charter_viewmodel_invalid_shape(${cid})`);
        continue;
      }
      viewModelOkCount += 1;

      for (const [field, val] of [
        ['rootGoal', summary.rootGoal],
        ['effectiveGoal', view.effectiveGoal],
        ['currentState', view.currentState],
      ]) {
        if (isGarbageHeaderText(val)) {
          garbageHeaderCount += 1;
          failures.push(`charter_garbage_header(${cid}:${field})`);
        }
      }

      const hopSeen = new Set();
      for (const hop of Array.isArray(view.hopNodes) ? view.hopNodes : []) {
        const hCid = getSafeCid(hop?.cid);
        if (!hCid) continue;
        if (hopSeen.has(hCid)) {
          duplicateHeaderCount += 1;
          failures.push(`charter_duplicate_hop(${cid}:${hCid})`);
        }
        hopSeen.add(hCid);
      }

      const msIds = new Set();
      const msTexts = new Set();
      for (const ms of Array.isArray(view.milestones) ? view.milestones : []) {
        const id = String(ms?.id || '').trim();
        const text = String(ms?.text || '').trim();
        if (!text) {
          garbageHeaderCount += 1;
          failures.push(`charter_empty_milestone(${cid})`);
          continue;
        }
        if (id) {
          if (msIds.has(id)) {
            duplicateHeaderCount += 1;
            failures.push(`charter_duplicate_milestone_id(${cid}:${id})`);
          }
          msIds.add(id);
        }
        const norm = normalizeHeaderKey(text);
        if (msTexts.has(norm)) {
          duplicateHeaderCount += 1;
          warnings.push(`charter_duplicate_milestone_text(${cid})`);
        }
        msTexts.add(norm);
      }

      const grdIds = new Set();
      const grdTexts = new Set();
      for (const grd of Array.isArray(view.guardrails) ? view.guardrails : []) {
        const id = String(grd?.id || '').trim();
        const text = String(typeof grd === 'string' ? grd : grd?.rule || grd?.text || '').trim();
        if (!text) {
          garbageHeaderCount += 1;
          failures.push(`charter_empty_guardrail(${cid})`);
          continue;
        }
        if (id) {
          if (grdIds.has(id)) {
            duplicateHeaderCount += 1;
            failures.push(`charter_duplicate_guardrail_id(${cid}:${id})`);
          }
          grdIds.add(id);
        }
        const norm = normalizeHeaderKey(text);
        if (grdTexts.has(norm)) {
          duplicateHeaderCount += 1;
          warnings.push(`charter_duplicate_guardrail_text(${cid})`);
        }
        grdTexts.add(norm);
      }

      const v4Ids = new Set();
      for (const item of Array.isArray(view.v4Items) ? view.v4Items : []) {
        const id = String(item?.id || '').trim();
        const stmt = String(item?.statement || '').trim();
        if (!stmt) {
          garbageHeaderCount += 1;
          failures.push(`charter_empty_v4_item(${cid})`);
          continue;
        }
        if (id && v4Ids.has(id)) {
          duplicateHeaderCount += 1;
          failures.push(`charter_duplicate_v4_id(${cid}:${id})`);
        }
        if (id) v4Ids.add(id);
      }
    }
  } finally {
    if (shadowStateDir) {
      try { fs.rmSync(shadowStateDir, { recursive: true, force: true }); } catch {}
    }
  }

  return {
    present: true,
    ok: failures.length === 0,
    scannedCount: sampled.length,
    validJsonCount,
    viewModelOkCount,
    crashCount,
    garbageHeaderCount,
    duplicateHeaderCount,
    failures,
    warnings,
  };
}

function summarizeAdoptionTelemetry(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string' && v.length <= 80 && !/token|secret|key|auth/i.test(k)) out[k] = v;
  }
  return out;
}

function checkAnchorsAdoption({ pluginDataDir, brainDir, conversationsDir, sampleSessions = DEFAULT_SAMPLE_SESSIONS }) {
  const anchorsDir = path.join(pluginDataDir, 'maga-anchors');
  const adoptionFile = path.join(anchorsDir, '_adoption.json');
  const failures = [];
  const warnings = [];

  const adoptionRead = readJsonStrict(adoptionFile);
  let adoptionTelemetry = { present: false, ok: true, summary: null };
  if (adoptionRead.exists) {
    if (!adoptionRead.ok || !isPlainObject(adoptionRead.value)) {
      failures.push(`anchors_adoption_invalid_json(${adoptionRead.error || 'not_an_object'})`);
      adoptionTelemetry = { present: true, ok: false, summary: null };
    } else {
      adoptionTelemetry = {
        present: true,
        ok: true,
        summary: summarizeAdoptionTelemetry(adoptionRead.value),
      };
    }
  }

  const pluginJsonFiles = listRecentJsonFiles(anchorsDir, MAX_PLUGIN_DATA_SAMPLE)
    .filter((f) => f.name !== '_adoption.json');
  let pluginDataInvalidCount = 0;
  for (const f of pluginJsonFiles) {
    const r = readJsonStrict(f.abs);
    if (!r.ok || !isPlainObject(r.value)) {
      pluginDataInvalidCount += 1;
      failures.push(`anchors_plugin_data_invalid_json(${f.name})`);
    }
  }

  // Discover recent candidate transcripts from brainDir via canonical transcriptPaths().
  const candidates = [];
  try {
    for (const ent of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!ent?.isDirectory()) continue;
      const cid = getSafeCid(ent.name);
      if (!cid) continue;
      const tfPath = transcriptPaths(cid, { brainDir })?.full || '';
      let st = null;
      try {
        st = tfPath ? fs.statSync(tfPath, { throwIfNoEntry: false }) : null;
      } catch {
        st = null;
      }
      if (!st || !st.isFile() || st.size <= 0) continue;
      candidates.push({ cid, tfPath, mtimeMs: Number(st.mtimeMs || 0) });
    }
  } catch {}

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.cid.localeCompare(b.cid));

  let sampledSessions = 0;
  let skippedChildSessions = 0;
  let sessionsWithAnchorRecord = 0;
  let totalAnchorRecordCalls = 0;

  for (const cand of candidates) {
    if (sampledSessions >= sampleSessions) break;
    const primary = verifyPrimaryParentChat(cand.cid, { conversationsDir });
    if (!primary.isPrimary && primary.reason === 'child_subagent') {
      skippedChildSessions += 1;
      continue;
    }

    const lines = readBoundedHeadTailLines(cand.tfPath);
    let sawFirstUser = false;
    let looksLikeChildFallback = false;
    let sessionCalls = 0;

    for (const line of lines) {
      // parseTranscriptLine strictly strips thinking/rawThinking/thought (Invariant I12).
      const step = parseTranscriptLine(line);
      if (!step) continue;
      if (!sawFirstUser && step.type === 'USER_INPUT' && typeof step.content === 'string') {
        sawFirstUser = true;
        if (primary.reason === 'db_missing' && /^\[Message\]\s*timestamp=/i.test(step.content.trim())) {
          looksLikeChildFallback = true;
          break;
        }
      }
      if (step.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls)) continue;
      for (const tc of step.tool_calls) {
        if (isAnchorRecordToolCall(tc)) sessionCalls += 1;
      }
    }

    if (looksLikeChildFallback) {
      skippedChildSessions += 1;
      continue;
    }

    sampledSessions += 1;
    if (sessionCalls > 0) {
      sessionsWithAnchorRecord += 1;
      totalAnchorRecordCalls += sessionCalls;
    }
  }

  if (sampledSessions > 0 && totalAnchorRecordCalls === 0) {
    warnings.push(`anchors_zero_organic_adoption_in_sample(0/${sampledSessions})`);
  }

  return {
    ok: failures.length === 0,
    adoptionFile: adoptionTelemetry,
    pluginDataFilesScanned: pluginJsonFiles.length,
    pluginDataInvalidCount,
    sampledSessions,
    skippedChildSessions,
    sessionsWithAnchorRecord,
    totalAnchorRecordCalls,
    adoptionRate: sampledSessions > 0 ? Number((sessionsWithAnchorRecord / sampledSessions).toFixed(4)) : 0,
    failures,
    warnings,
  };
}

function checkMaintenanceSnapshot(stateDir) {
  const snapshotPath = path.join(stateDir, 'evolution', 'maintenance-snapshot.json');
  const read = readJsonStrict(snapshotPath);
  const failures = [];
  const warnings = [];
  if (!read.exists) {
    return {
      present: false,
      ok: true,
      schema: null,
      staleChatsCount: 0,
      orphanWorktreesCount: 0,
      correctionPairsCount: 0,
      structuralRotCount: 0,
      actionableCount: 0,
      missingFields: [],
      malformedFields: [],
      failures,
      warnings,
    };
  }
  if (!read.ok || !isPlainObject(read.value)) {
    failures.push(`maintenance_snapshot_invalid_json(${read.error || 'not_an_object'})`);
    return {
      present: true,
      ok: false,
      schema: null,
      staleChatsCount: 0,
      orphanWorktreesCount: 0,
      correctionPairsCount: 0,
      structuralRotCount: 0,
      actionableCount: 0,
      missingFields: [],
      malformedFields: ['root'],
      failures,
      warnings,
    };
  }

  const snap = read.value;
  const missingFields = [];
  const malformedFields = [];

  const requiredSpecs = [
    ['schema', (v) => Number.isInteger(v) && v >= 1],
    ['generatedAtMs', (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0],
    ['staleChats', (v) => Array.isArray(v)],
    ['orphanWorktrees', (v) => Array.isArray(v)],
    ['releaseRadar', (v) => Array.isArray(v)],
    ['guardFriction', (v) => isPlainObject(v)],
    ['learnRadar', (v) => Array.isArray(v)],
    ['actionableCount', (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0],
  ];

  for (const [key, check] of requiredSpecs) {
    if (!Object.prototype.hasOwnProperty.call(snap, key)) {
      missingFields.push(key);
      failures.push(`maintenance_snapshot_missing_field(${key})`);
    } else if (!check(snap[key])) {
      malformedFields.push(key);
      failures.push(`maintenance_snapshot_malformed_field(${key})`);
    }
  }

  const staleChats = Array.isArray(snap.staleChats) ? snap.staleChats : [];
  for (let i = 0; i < staleChats.length; i += 1) {
    const item = staleChats[i];
    if (!isPlainObject(item) || typeof item.cid !== 'string' || !item.cid.trim()) {
      malformedFields.push(`staleChats[${i}]`);
      failures.push(`maintenance_snapshot_malformed_field(staleChats[${i}])`);
    }
  }

  const orphanWorktrees = Array.isArray(snap.orphanWorktrees) ? snap.orphanWorktrees : [];
  for (let i = 0; i < orphanWorktrees.length; i += 1) {
    const item = orphanWorktrees[i];
    if (!isPlainObject(item) || typeof item.worktreePath !== 'string' || !item.worktreePath.trim()) {
      malformedFields.push(`orphanWorktrees[${i}]`);
      failures.push(`maintenance_snapshot_malformed_field(orphanWorktrees[${i}])`);
    }
  }

  const learnRadar = Array.isArray(snap.learnRadar) ? snap.learnRadar : [];
  let correctionPairsCount = 0;
  let structuralRotCount = 0;
  for (let i = 0; i < learnRadar.length; i += 1) {
    const item = learnRadar[i];
    if (!isPlainObject(item)) {
      malformedFields.push(`learnRadar[${i}]`);
      failures.push(`maintenance_snapshot_malformed_field(learnRadar[${i}])`);
      continue;
    }
    correctionPairsCount += Math.max(0, Number(item.correctionPairCount || 0) || 0);
    structuralRotCount += Math.max(0, Number(item.structuralRotCount || 0) || 0);
  }

  return {
    present: true,
    ok: failures.length === 0,
    schema: Number.isInteger(snap.schema) ? snap.schema : null,
    staleChatsCount: staleChats.length,
    orphanWorktreesCount: orphanWorktrees.length,
    correctionPairsCount,
    structuralRotCount,
    actionableCount: Number.isFinite(Number(snap.actionableCount)) ? Number(snap.actionableCount) : 0,
    missingFields,
    malformedFields,
    failures,
    warnings,
  };
}

export function parseShadowArgs(argv = []) {
  let antigravityDir = '';
  let stateDir = '';
  let brainDir = '';
  let pluginDataDir = '';
  let conversationsDir = '';
  let sampleSessions = DEFAULT_SAMPLE_SESSIONS;
  let maxCharters = DEFAULT_MAX_CHARTERS;
  let emptyCorpus = false;
  let outPath = '';

  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i] ?? '');
    const eqIdx = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const takeValue = () => (eqIdx > 0 ? raw.slice(eqIdx + 1) : i + 1 < args.length ? String(args[++i] ?? '') : '');

    if (flag === '--antigravity-dir') antigravityDir = takeValue().trim();
    else if (flag === '--state-dir') stateDir = takeValue().trim();
    else if (flag === '--brain-dir') brainDir = takeValue().trim();
    else if (flag === '--plugin-data-dir') pluginDataDir = takeValue().trim();
    else if (flag === '--conversations-dir') conversationsDir = takeValue().trim();
    else if (flag === '--sample-sessions') sampleSessions = clampInt(takeValue(), DEFAULT_SAMPLE_SESSIONS, 1, MAX_SAMPLE_SESSIONS);
    else if (flag === '--max-charters') maxCharters = clampInt(takeValue(), DEFAULT_MAX_CHARTERS, 1, 200);
    else if (flag === '--empty-corpus') emptyCorpus = true;
    else if (flag === '--out') outPath = takeValue().trim();
  }

  return {
    antigravityDir,
    stateDir,
    brainDir,
    pluginDataDir,
    conversationsDir,
    sampleSessions,
    maxCharters,
    emptyCorpus,
    outPath,
  };
}

export function runShadowCorpusE2E(opts = {}) {
  const emptyCorpus = Boolean(opts.emptyCorpus);
  const sampleSessions = clampInt(opts.sampleSessions, DEFAULT_SAMPLE_SESSIONS, 1, MAX_SAMPLE_SESSIONS);
  const maxCharters = clampInt(opts.maxCharters, DEFAULT_MAX_CHARTERS, 1, 200);
  const outPath = String(opts.outPath || opts.out || '').trim();
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();

  let tempEmptyRoot = '';
  try {
    let antigravityDir;
    let stateDir;
    let brainDir;
    let pluginDataDir;
    let conversationsDir;

    if (emptyCorpus) {
      tempEmptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shadow-empty-'));
      antigravityDir = tempEmptyRoot;
      stateDir = path.join(tempEmptyRoot, 'anti-claude');
      brainDir = path.join(tempEmptyRoot, 'brain');
      pluginDataDir = path.join(tempEmptyRoot, 'plugin_data');
      conversationsDir = path.join(tempEmptyRoot, 'conversations');
    } else {
      antigravityDir = path.resolve(
        opts.antigravityDir || process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR || path.join(os.homedir(), '.gemini', 'antigravity')
      );
      stateDir = path.resolve(opts.stateDir || path.join(antigravityDir, 'anti-claude'));
      brainDir = path.resolve(opts.brainDir || path.join(antigravityDir, 'brain'));
      pluginDataDir = path.resolve(opts.pluginDataDir || path.join(antigravityDir, 'plugin_data'));
      conversationsDir = path.resolve(opts.conversationsDir || path.join(antigravityDir, 'conversations'));
    }

    const lineage = checkLineageStore(stateDir);
    const charters = checkCharters(stateDir, { brainDir, conversationsDir, maxCharters });
    const anchorsAdoption = checkAnchorsAdoption({ pluginDataDir, brainDir, conversationsDir, sampleSessions });
    const maintenance = checkMaintenanceSnapshot(stateDir);

    const failures = [
      ...lineage.failures,
      ...charters.failures,
      ...anchorsAdoption.failures,
      ...maintenance.failures,
    ];
    const warnings = [
      ...lineage.warnings,
      ...charters.warnings,
      ...anchorsAdoption.warnings,
      ...maintenance.warnings,
    ];

    const report = {
      ok: failures.length === 0,
      mode: emptyCorpus ? 'empty_corpus' : 'real_corpus',
      checkedAt: new Date(now).toISOString(),
      checks: {
        lineage,
        charters,
        anchorsAdoption,
        maintenance,
      },
      failures,
      warnings,
    };

    if (outPath) {
      const absOut = path.resolve(outPath);
      writeJsonAtomic(absOut, report);
      report.outputPath = absOut;
    }

    return report;
  } finally {
    if (tempEmptyRoot) {
      try { fs.rmSync(tempEmptyRoot, { recursive: true, force: true }); } catch {}
    }
  }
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
    const report = runShadowCorpusE2E(parseShadowArgs(process.argv.slice(2)));
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    console.error('[AGY Studio probe:shadow]', err?.message || err);
    process.exit(1);
  }
}
