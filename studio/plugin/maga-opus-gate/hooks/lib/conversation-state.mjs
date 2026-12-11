import fs from 'node:fs';
import path from 'node:path';
import { ensureEscalationState, recordFileEditForEscalation } from './escalation.mjs';
import { ensureFleetNudgeState } from './fleet-nudges.mjs';
import { readJsonSafe, sha1Short } from './git-landing.mjs';

const SAFE_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;

export function getSafeCid(raw) {
  const cid = typeof raw === 'string' ? raw.trim() : '';
  return SAFE_CID_RE.test(cid) ? path.basename(cid) : '';
}

function defaultConvState() {
  return {
    consecutiveErrors: 0,
    lastErrorSig: '',
    touchedAbsFiles: [],
    planFiles: [],
    pendingPlanHash: '',
    pendingPlanReason: '',
    lastAuditedPlanHash: '',
    lastSuggestedPlanHash: '',
    blockingPlanHash: '',
    acknowledgedPlanHash: '',
    lastAuditedRiskHash: '',
    lastSuggestedRiskHash: '',
    lastAuditedStopFiles: 0,
    lastAuditedStopLines: 0,
    lastSuggestedStopFiles: 0,
    lastSuggestedStopLines: 0,
    blockingLandingHash: '',
    acknowledgedLandingHash: '',
    lastAuditedLandingHash: '',
    activeReviewWorker: '',
    autoCalls: 0,
    execEpoch: 0,
    planGateDeniedEpoch: -1,
    exitPlanCalls: 0,
    lastPlanFile: '',
    lastAutoSemanticHash: '',
    lastSuggestedSemanticHash: '',
    escalation: {
      errorCounts: {},
      familyEpisodes: {},
      editRunFail: { pendingFile: '', activeFile: '', count: 0, firstAt: 0, lastAt: 0, rung1Injected: false },
      pendingHintSig: '',
      pendingHintKind: '',
      pendingHintMeta: { count: 0, label: '', cmdFamily: '', file: '' },
      lastClearedAt: 0,
      lastTranscriptStepIdx: -1,
    },
    fleetNudges: { ctx200kSent: false, ctx300kSent: false, plannerScoutEpoch: -1 },
  };
}

export function loadConvState(pluginDataDir, cid) {
  if (!cid) {
    return { convFile: '', touchLogFile: '', conv: defaultConvState(), hadLog: false };
  }
  const convFile = path.join(pluginDataDir, `${cid}.json`);
  const touchLogFile = path.join(pluginDataDir, `${cid}.touched.log`);
  const conv = { ...defaultConvState(), ...(readJsonSafe(convFile, null) || {}) };
  if (!Array.isArray(conv.touchedAbsFiles)) conv.touchedAbsFiles = [];
  if (!Array.isArray(conv.planFiles)) conv.planFiles = [];
  if (!Number.isFinite(conv.execEpoch)) conv.execEpoch = 0;
  if (!Number.isFinite(conv.planGateDeniedEpoch)) conv.planGateDeniedEpoch = -1;
  if (!Number.isFinite(conv.exitPlanCalls)) conv.exitPlanCalls = 0;
  ensureEscalationState(conv);
  ensureFleetNudgeState(conv);
  const hadLog = foldTouchLog(conv, touchLogFile);
  return { convFile, touchLogFile, conv, hadLog };
}

function foldTouchLog(conv, touchLogFile) {
  if (!touchLogFile || !fs.existsSync(touchLogFile)) return false;
  let raw = '';
  try {
    raw = fs.readFileSync(touchLogFile, 'utf8');
  } catch {
    return false;
  }
  if (!raw) return false;
  let dirty = false;
  const seen = new Set(conv.touchedAbsFiles);
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (typeof rec.abs === 'string' && rec.abs) {
        if (!seen.has(rec.abs)) {
          seen.add(rec.abs);
          conv.touchedAbsFiles.push(rec.abs);
        }
        dirty = true;
      }
      if (rec.isPlan && rec.planHash) {
        if (rec.abs && !conv.planFiles.includes(rec.abs)) {
          conv.planFiles = conv.planFiles.concat(rec.abs).slice(-10);
        }
        conv.pendingPlanHash = rec.planHash;
        if (rec.planReason) conv.pendingPlanReason = rec.planReason;
        if (rec.suggestedPlanHash) conv.lastSuggestedPlanHash = rec.suggestedPlanHash;
        dirty = true;
      }
      if (rec.hasCodeEdit === true) {
        if (rec.abs) recordFileEditForEscalation(conv, rec.abs, { isPlan: Boolean(rec.isPlan) });
        if (conv.execEpoch <= conv.planGateDeniedEpoch) {
          conv.execEpoch = conv.planGateDeniedEpoch + 1;
        }
        dirty = true;
      }
    } catch {}
  }
  if (conv.touchedAbsFiles.length > 120) {
    conv.touchedAbsFiles = conv.touchedAbsFiles.slice(-120);
  }
  return dirty;
}

function resolveLineageRootFromStore(lineage, cid) {
  const safeCid = getSafeCid(cid);
  if (!safeCid || !lineage || typeof lineage !== 'object') {
    return { rootCid: safeCid || cid, edgeMeta: null };
  }
  const byTo = lineage.byTo && typeof lineage.byTo === 'object' ? lineage.byTo : null;
  const byFrom = lineage.byFrom && typeof lineage.byFrom === 'object' ? lineage.byFrom : null;
  let rootCid = safeCid;
  let edgeMeta = null;
  if (byTo || byFrom) {
    const visited = new Set([safeCid]);
    let cur = safeCid;
    for (let hop = 0; hop < 32; hop += 1) {
      const parentEdge = byTo?.[cur];
      const parentCid = getSafeCid(parentEdge?.fromCid);
      if (!parentCid || visited.has(parentCid)) break;
      if (!edgeMeta) edgeMeta = parentEdge;
      visited.add(parentCid);
      cur = parentCid;
    }
    rootCid = cur;
    if (!edgeMeta && Array.isArray(byFrom?.[safeCid]) && byFrom[safeCid].length > 0) {
      edgeMeta = byFrom[safeCid][byFrom[safeCid].length - 1];
    }
  }
  if (rootCid === safeCid && !edgeMeta && Array.isArray(lineage.edges)) {
    const match = lineage.edges.find((e) => e && (e.toCid === safeCid || e.fromCid === safeCid));
    if (match) {
      edgeMeta = match;
      rootCid = getSafeCid(match.rootCid || match.fromCid || '') || safeCid;
    }
  }
  return { rootCid, edgeMeta };
}

function readLatestLineageV4Doc(stateDir, cid, rootCid) {
  const safeCid = getSafeCid(cid);
  const safeRoot = getSafeCid(rootCid);
  const targets =
    safeCid && safeRoot && safeRoot !== safeCid
      ? [safeCid, safeRoot]
      : safeCid
        ? [safeCid]
        : safeRoot
          ? [safeRoot]
          : [];
  if (!stateDir || targets.length === 0) return null;
  const v4Dir = path.join(stateDir, 'lineage-v4');
  let entries;
  try {
    entries = fs.readdirSync(v4Dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const targetId of targets) {
    const exact = `${targetId}.json`;
    const prefix = `${targetId}--`;
    const names = entries
      .filter((ent) => ent.isFile() && (ent.name === exact || (ent.name.startsWith(prefix) && ent.name.endsWith('.json'))))
      .map((ent) => ent.name)
      .slice(0, 32);
    if (names.length === 0) continue;
    const files =
      names.length === 1
        ? [{ fp: path.join(v4Dir, names[0]), mtimeMs: 0 }]
        : names
            .map((name) => {
              const fp = path.join(v4Dir, name);
              return { fp, mtimeMs: fs.statSync(fp, { throwIfNoEntry: false })?.mtimeMs || 0 };
            })
            .sort((a, b) => b.mtimeMs - a.mtimeMs || b.fp.localeCompare(a.fp));
    let best = null;
    for (const { fp, mtimeMs } of files) {
      if (best && mtimeMs < best.mtimeMs) break;
      const doc = readJsonSafe(fp, null);
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
      if (doc.schema !== undefined && doc.schema !== 4) continue;
      const docCid = getSafeCid(doc.cid);
      if (docCid && docCid !== targetId) continue;
      const stamp = Number(doc.updatedAtMs) || 0;
      const rev = Number(doc.revision) || 0;
      const ver = Number(doc.version) || 0;
      if (
        !best ||
        mtimeMs > best.mtimeMs ||
        (mtimeMs === best.mtimeMs && (stamp > best.stamp || (stamp === best.stamp && (rev > best.rev || ver > best.ver))))
      ) {
        best = { doc, mtimeMs, stamp, rev, ver };
      }
    }
    if (best) return best.doc;
  }
  return null;
}

export function detectDiscussPendingMarker(stateDir, cid, conv) {
  const lineage = stateDir ? readJsonSafe(path.join(stateDir, 'handoff-lineage.json'), null) : null;
  const { rootCid, edgeMeta } = resolveLineageRootFromStore(lineage, cid);
  const v4Doc = stateDir ? readLatestLineageV4Doc(stateDir, cid, rootCid) : null;
  const isDiscussPending =
    edgeMeta?.phase === 'DISCUSS_PENDING' ||
    v4Doc?.phaseOverride === 'DISCUSS_PENDING' ||
    v4Doc?.phase === 'DISCUSS_PENDING' ||
    v4Doc?.cachedStatusPreview?.summary?.phase === 'DISCUSS_PENDING';
  if (isDiscussPending) {
    const rev = v4Doc?.revision ?? v4Doc?.version ?? edgeMeta?.ts ?? 1;
    return { hash: sha1Short(`discuss:charter:${rootCid}:${rev}`), reason: 'DISCUSS_PENDING marker in Lineage Charter awaiting confirmation' };
  }
  const latestPlan = conv.lastPlanFile || conv.planFiles?.[conv.planFiles.length - 1] || '';
  if (latestPlan && fs.existsSync(latestPlan)) {
    try {
      const txt = fs.readFileSync(latestPlan, 'utf8').slice(0, 8000);
      if (/\bDISCUSS_PENDING\b/.test(txt)) return { hash: sha1Short(`discuss:plan:${txt}`), reason: 'Plan artifact marked DISCUSS_PENDING awaiting confirmation' };
    } catch {}
  }
  return null;
}
