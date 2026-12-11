/**
 * Acyclic Leaf Helpers for Lineage Tip Resolution, Text Tokenization/Jaccard,
 * Stable Distilled ID Inheritance & Race-Free Charter Merging
 * (`studio/daemon/charter-evidence.mjs`).
 */
import { transcriptPaths } from '../../core/shared/transcript.mjs';
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonOrFallback, writeAtomicUtf8 } from '../../core/daemon/env.mjs';
import {
  CASE_INSENSITIVE_FS,
  CHARTER_ID_PREFIXES,
  sha1Short,
} from '../../core/shared/anchor-paths.mjs';
import { cleanCharterSnippet, truncateAtNaturalBoundary } from './charter-distill.mjs';
import { resolveHandoffLineageForCid } from './handoff-lineage.mjs';
import { sanitizeUntrustedSummaryBlock } from './handoff-transcript.mjs';

const SAFE_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const MAX_FORWARD_HOPS = 16;
const realpathNative = fs.realpathSync.native || fs.realpathSync;

export const LINEAGE_V4_DIR_NAME = 'lineage-v4';
export const LEGACY_CHARTER_DIR_NAME = 'lineage-charter';

const charterWriteQueues = new Map();

export function normalizeWorktreePathForStorage(rawPath) {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed) return '';
  let resolved = path.resolve(trimmed);
  try {
    if (fs.existsSync(resolved)) {
      resolved = realpathNative(resolved);
    }
  } catch {}
  let norm = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm && resolved.startsWith('/')) norm = '/';
  if (CASE_INSENSITIVE_FS) norm = norm.toLowerCase();
  return norm;
}

export function buildLineageStorageKey(rawCid, worktreePath = '') {
  const cid = getSafeCid(rawCid);
  if (!cid) return '';
  const normWt = normalizeWorktreePathForStorage(worktreePath);
  const wtHash = normWt ? sha1Short(normWt) : 'none';
  return `${cid}--${wtHash}`;
}

export function getLineageV4FilePath(stateDir, storageKey) {
  return path.join(stateDir, LINEAGE_V4_DIR_NAME, `${storageKey}.json`);
}

export function getLegacyCharterFilePath(stateDir, rootCid) {
  return path.join(stateDir, LEGACY_CHARTER_DIR_NAME, `${rootCid}.json`);
}

export function canAdoptLegacyCharterDoc(legacy, { cid, rootCid, hopChainCids = [] } = {}) {
  if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) return false;
  if (legacy.schema !== 1) return false;
  const safeCid = getSafeCid(cid);
  const safeRoot = getSafeCid(rootCid);
  if (!safeCid || !safeRoot) return false;
  if (legacy.rootCid && getSafeCid(legacy.rootCid) && getSafeCid(legacy.rootCid) !== safeRoot) {
    return false;
  }
  if (legacy.mirrorFromV4 === true) {
    return getSafeCid(legacy.mirrorCid) === safeCid;
  }
  if (safeCid === safeRoot) {
    return true;
  }

  const chainSet = new Set(
    (Array.isArray(hopChainCids) ? hopChainCids : [])
      .map((c) => getSafeCid(c))
      .filter(Boolean)
  );
  chainSet.add(safeRoot);
  chainSet.add(safeCid);

  const recordedHops = new Set();
  const addHop = (raw) => {
    const c = getSafeCid(raw);
    if (c) recordedHops.add(c);
  };
  addHop(legacy.cid);
  addHop(legacy.tipCid);
  if (legacy.hopWatermarks && typeof legacy.hopWatermarks === 'object') {
    for (const k of Object.keys(legacy.hopWatermarks)) addHop(k);
  }
  if (legacy.hopEvidenceCache && typeof legacy.hopEvidenceCache === 'object') {
    for (const k of Object.keys(legacy.hopEvidenceCache)) addHop(k);
  }
  for (const arr of [legacy.decisions, legacy.guardrails, legacy.pinnedTargets, legacy.kvAssertions]) {
    if (!Array.isArray(arr)) continue;
    for (const item of arr) addHop(item?.hopCid);
  }

  if (!recordedHops.has(safeCid)) return false;
  for (const h of recordedHops) {
    if (!chainSet.has(h)) return false;
  }
  return true;
}

export function hasForkInLineageChain(cid, lineage, lineageOpts = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid || !lineage || typeof lineage !== 'object') return false;
  if (Array.isArray(lineage.directChildren) && lineage.directChildren.length > 1) return true;
  const ancestors = Array.isArray(lineage.ancestors) ? lineage.ancestors : [];
  for (const anc of ancestors) {
    const aCid = getSafeCid(anc?.cid);
    if (!aCid) continue;
    const ancLin = resolveHandoffLineageForCid(aCid, lineageOpts);
    if (Array.isArray(ancLin?.directChildren) && ancLin.directChildren.length > 1) {
      return true;
    }
  }
  return false;
}

export function runSerializedCharterOp(storageKey, fn) {
  const key = String(storageKey || '').trim() || '__default__';
  const prev = charterWriteQueues.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  charterWriteQueues.set(key, tail);
  return prev.then(async () => {
    try {
      return await fn();
    } finally {
      release();
      if (charterWriteQueues.get(key) === tail) {
        charterWriteQueues.delete(key);
      }
    }
  });
}

export function writeVersionedCharterDocSync(
  charterFile,
  nextDoc,
  { expectedVersion = undefined, expectedRevision = undefined } = {}
) {
  const diskRaw = readJsonOrFallback(charterFile, null);
  const diskValid = Boolean(diskRaw && typeof diskRaw === 'object' && diskRaw.schema === 4);
  const diskVersion =
    diskValid && Number.isFinite(Number(diskRaw.version)) ? Math.max(0, Math.floor(Number(diskRaw.version))) : 0;
  const diskRevision =
    diskValid && Number.isFinite(Number(diskRaw.revision)) ? Math.max(0, Math.floor(Number(diskRaw.revision))) : 0;

  if (expectedVersion !== undefined && expectedVersion !== null && expectedVersion !== '') {
    const expV = Number(expectedVersion);
    if (!Number.isFinite(expV) || Math.floor(expV) !== diskVersion) {
      return { ok: false, error: 'version_conflict', version: diskVersion, revision: diskRevision };
    }
  }
  if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== '') {
    const expR = Number(expectedRevision);
    if (!Number.isFinite(expR) || Math.floor(expR) !== diskRevision) {
      return { ok: false, error: 'version_conflict', version: diskVersion, revision: diskRevision };
    }
  }

  const baseVer = Number.isFinite(Number(nextDoc?.version)) ? Math.max(0, Math.floor(Number(nextDoc.version))) : 0;
  const nextVersion = Math.max(diskVersion, baseVer) + 1;
  const docToWrite = {
    ...nextDoc,
    schema: 4,
    version: nextVersion,
  };
  fs.mkdirSync(path.dirname(charterFile), { recursive: true });
  writeAtomicUtf8(charterFile, `${JSON.stringify(docToWrite, null, 2)}\n`);
  return {
    ok: true,
    doc: docToWrite,
    version: nextVersion,
    revision: Number(docToWrite.revision) || 0,
  };
}

export const CHARTER_SCHEMA_VERSION = 4;
export const LEGACY_CHARTER_SCHEMA_VERSION = 1;

const MAX_STORED_MILESTONES_EVIDENCE = 20;
const MAX_STORED_USER_ITEMS_EVIDENCE = 16;
const MAX_DISMISSED_IDS_EVIDENCE = 64;
const VALID_MILESTONE_STATUSES_EVIDENCE = new Set(['pending', 'active', 'done']);
const VALID_PHASE_OVERRIDES_EVIDENCE = new Set(['', 'DISCUSS_PENDING', 'EXECUTING']);

export function normalizeCharterInlineText(raw, maxLen = 200) {
  return sanitizeUntrustedSummaryBlock(redactSensitiveText(String(raw || '')), maxLen)
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeMilestoneEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : '';
  const text = normalizeCharterInlineText(raw.text, 160);
  if (!id || !text) return null;
  const status = VALID_MILESTONE_STATUSES_EVIDENCE.has(raw.status) ? raw.status : 'pending';
  const stage = typeof raw.stage === 'string' ? raw.stage.trim().slice(0, 16) : '';
  return {
    id,
    ...(stage ? { stage } : {}),
    text,
    status,
    hopIndex: Number.isFinite(Number(raw.hopIndex)) ? Math.max(0, Math.floor(Number(raw.hopIndex))) : 0,
    source: raw.source === 'user' ? 'user' : raw.source === 'distilled' ? 'distilled' : 'auto',
    updatedAtMs: Number(raw.updatedAtMs) > 0 ? Math.floor(Number(raw.updatedAtMs)) : 0,
  };
}

export function resolveCharterWorktreePath(cid, paths, { gitRoots = null, worktreePath = '' } = {}) {
  if (typeof worktreePath === 'string' && worktreePath.trim()) {
    return worktreePath.trim();
  }
  const convWt =
    cid && paths?.stateDir
      ? readJsonOrFallback(path.join(paths.stateDir, 'conv-worktrees', `${cid}.json`), null)
      : null;
  if (typeof convWt?.worktreePath === 'string' && convWt.worktreePath.trim()) return convWt.worktreePath.trim();
  if (typeof gitRoots?.topLevel === 'string' && gitRoots.topLevel.trim()) return gitRoots.topLevel.trim();
  if (typeof gitRoots?.mainRoot === 'string' && gitRoots.mainRoot.trim()) return gitRoots.mainRoot.trim();
  if (typeof convWt?.repoRoot === 'string' && convWt.repoRoot.trim()) return convWt.repoRoot.trim();
  if (typeof convWt?.mainRoot === 'string' && convWt.mainRoot.trim()) return convWt.mainRoot.trim();
  return '';
}

export function resolveCharterStorageContext(cidRaw, paths, { gitRoots = null, worktreePath = '' } = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !paths?.stateDir) {
    return { cid: cid || '', worktreePath: '', storageKey: '', charterFile: '' };
  }
  const rawWt = resolveCharterWorktreePath(cid, paths, { gitRoots, worktreePath });
  const normWt = normalizeWorktreePathForStorage(rawWt);
  const storageKey = buildLineageStorageKey(cid, normWt);
  const charterFile = getLineageV4FilePath(paths.stateDir, storageKey);
  return { cid, worktreePath: normWt, storageKey, charterFile };
}

export function isLearnPivotV4Item(it) {
  return Boolean(it && typeof it === 'object' && (it.source === 'learn_pivot' || (typeof it.id === 'string' && it.id.trim().startsWith('v4:pivot:'))));
}

function listSameCidV4SiblingFiles(stateDir, cidRaw, currentCharterFile = '') {
  const cid = getSafeCid(cidRaw);
  if (!cid || !stateDir) return [];
  const v4Dir = path.join(stateDir, LINEAGE_V4_DIR_NAME);
  let entries;
  try { entries = fs.readdirSync(v4Dir, { withFileTypes: true }); } catch { return []; }
  const prefix = `${cid}--`;
  const cur = currentCharterFile ? path.resolve(currentCharterFile) : '';
  const files = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.startsWith(prefix) || !ent.name.endsWith('.json')) continue;
    const suffix = ent.name.slice(prefix.length, -5);
    if (!suffix || suffix.includes('--')) continue;
    const fp = path.join(v4Dir, ent.name);
    if (!cur || path.resolve(fp) !== cur) files.push(fp);
  }
  return files.sort();
}

export function computeSameCidSiblingStamp(stateDir, cidRaw, currentCharterFile = '') {
  const files = listSameCidV4SiblingFiles(stateDir, cidRaw, currentCharterFile);
  if (files.length === 0) return '';
  return files.map((fp) => {
    try { const st = fs.statSync(fp, { throwIfNoEntry: false }); return st?.isFile() ? `${path.basename(fp)}:${st.size}:${st.mtimeMs}` : ''; }
    catch { return ''; }
  }).filter(Boolean).join(',');
}

function mergeSameCidV4Siblings(doc, stateDir, { cid, rootCid, tipCid, charterFile, existedOnDisk }) {
  const files = listSameCidV4SiblingFiles(stateDir, cid, charterFile);
  if (files.length === 0) return { merged: false, dirty: false };
  const siblings = [];
  for (const filePath of files) {
    const raw = readJsonOrFallback(filePath, null);
    if (!raw || typeof raw !== 'object' || raw.schema !== CHARTER_SCHEMA_VERSION) continue;
    if (raw.cid && getSafeCid(raw.cid) !== cid) continue;
    const updatedAtMs = Number(raw.updatedAtMs) > 0 ? Math.floor(Number(raw.updatedAtMs)) : 0;
    siblings.push({ filePath, updatedAtMs, rankTs: Math.max(updatedAtMs, readMtimeMs(filePath)), doc: normalizeStoredCharterDoc(raw, { cid, rootCid, tipCid }) });
  }
  if (siblings.length === 0) return { merged: false, dirty: false };
  siblings.sort((a, b) => a.rankTs - b.rankTs || a.filePath.localeCompare(b.filePath));
  const snap = () => JSON.stringify([doc.v4Items, doc.dismissedIds, doc.resolvedIds, doc.dismissedTexts, doc.lastAnchorRecordStepIdx, doc.userGoalOverride]);
  const before = snap();
  const dismissedSet = new Set(doc.dismissedIds);
  const resolvedSet = new Set(doc.resolvedIds);
  const seenText = new Set(doc.dismissedTexts.map((t) => t.toLowerCase()));
  const dismissedTexts = [...doc.dismissedTexts];
  let maxStep = Number(doc.lastAnchorRecordStepIdx) || 0;
  for (const s of siblings) {
    for (const id of s.doc.dismissedIds) dismissedSet.add(id);
    for (const id of s.doc.resolvedIds) resolvedSet.add(id);
    for (const txt of s.doc.dismissedTexts) { const low = txt.toLowerCase(); if (!seenText.has(low)) { seenText.add(low); dismissedTexts.push(txt); } }
    maxStep = Math.max(maxStep, Number(s.doc.lastAnchorRecordStepIdx) || 0);
  }
  const byId = new Map();
  const upsert = (it, ownerTs) => {
    if (!it?.id || isLearnPivotV4Item(it) || dismissedSet.has(it.id) || resolvedSet.has(it.id)) return;
    const prev = byId.get(it.id);
    const itTs = Number(it.createdAtMs) || 0;
    if (!prev || itTs > (Number(prev.item.createdAtMs) || 0) || (itTs === (Number(prev.item.createdAtMs) || 0) && ownerTs >= prev.ownerTs)) {
      byId.set(it.id, { item: { ...it }, ownerTs });
    }
  };
  const docTs = Math.max(Number(doc.updatedAtMs) || 0, readMtimeMs(charterFile));
  for (const it of doc.v4Items) upsert(it, docTs);
  for (const s of siblings) for (const it of s.doc.v4Items) upsert(it, s.rankTs);
  doc.dismissedIds = [...dismissedSet].slice(-MAX_DISMISSED_IDS_EVIDENCE);
  doc.resolvedIds = [...resolvedSet].slice(-MAX_DISMISSED_IDS_EVIDENCE);
  doc.dismissedTexts = dismissedTexts.slice(-MAX_DISMISSED_IDS_EVIDENCE);
  doc.v4Items = [...byId.values()].map((e) => e.item).slice(-24);
  doc.lastAnchorRecordStepIdx = maxStep;
  const newest = siblings[siblings.length - 1];
  const newestGoalSib = [...siblings].reverse().find((s) => s.doc.userGoalOverride);
  if (!existedOnDisk) {
    doc.userGoalOverride = newest.doc.userGoalOverride || (newest.doc.revision === 0 ? newestGoalSib?.doc.userGoalOverride || '' : '');
    doc.userGuardrails = newest.doc.userGuardrails.map((g) => ({ ...g }));
    doc.userTombstones = newest.doc.userTombstones.map((t) => ({ ...t }));
    doc.milestones = newest.doc.milestones.filter((m) => m.source === 'user').map((m) => ({ ...m }));
  } else if (newestGoalSib && ((!doc.userGoalOverride && Number(doc.revision || 0) === 0) || newestGoalSib.updatedAtMs > (Number(doc.updatedAtMs) || 0))) {
    doc.userGoalOverride = newestGoalSib.doc.userGoalOverride;
  }
  return { merged: true, dirty: snap() !== before };
}

function dedupeIds(arr) {
  const out = [];
  const seen = new Set();
  for (const id of Array.isArray(arr) ? arr : []) {
    const clean = typeof id === 'string' ? id.trim().slice(0, 120) : '';
    if (clean && !seen.has(clean)) { seen.add(clean); out.push(clean); }
  }
  return { list: out, set: seen };
}

export function normalizeStoredCharterDoc(
  stored,
  { cid = '', rootCid = '', tipCid = '', storageKey = '', worktreePath = '', allowLegacySchema = false } = {}
) {
  const valid = Boolean(stored && typeof stored === 'object' && (stored.schema === CHARTER_SCHEMA_VERSION || (allowLegacySchema && stored.schema === LEGACY_CHARTER_SCHEMA_VERSION)));
  const isV4 = Boolean(valid && stored.schema === CHARTER_SCHEMA_VERSION);
  const { list: dismissedIds, set: seenDismissed } = dedupeIds(valid ? stored.dismissedIds : []);
  const { list: resolvedIds, set: seenResolved } = dedupeIds(isV4 ? stored.resolvedIds : []);
  const milestones = (valid && Array.isArray(stored.milestones) ? stored.milestones : []).map(normalizeMilestoneEntry).filter(Boolean).slice(-MAX_STORED_MILESTONES_EVIDENCE);
  const userGuardrails = (valid && Array.isArray(stored.userGuardrails) ? stored.userGuardrails : [])
    .filter((g) => g && typeof g === 'object' && typeof g.id === 'string' && g.id.trim())
    .map((g) => ({ id: g.id.trim().slice(0, 120), rule: normalizeCharterInlineText(g.rule, 200), createdAtMs: Number(g.createdAtMs) > 0 ? Math.floor(Number(g.createdAtMs)) : 0 }))
    .filter((g) => g.rule).slice(-MAX_STORED_USER_ITEMS_EVIDENCE);
  const userTombstones = (valid && Array.isArray(stored.userTombstones) ? stored.userTombstones : [])
    .filter((t) => t && typeof t === 'object' && typeof t.id === 'string' && t.id.trim())
    .map((t) => ({ id: t.id.trim().slice(0, 120), text: normalizeCharterInlineText(t.text, 200), createdAtMs: Number(t.createdAtMs) > 0 ? Math.floor(Number(t.createdAtMs)) : 0 }))
    .filter((t) => t.text).slice(-MAX_STORED_USER_ITEMS_EVIDENCE);
  const dismissedTexts = [];
  const seenDismissedText = new Set();
  for (const item of valid && Array.isArray(stored.dismissedTexts) ? stored.dismissedTexts : []) {
    const rawTxt = typeof item === 'string' ? item : item && typeof item === 'object' ? item.text || item.rule || '' : '';
    const clean = normalizeCharterInlineText(rawTxt, 200);
    if (!clean) continue;
    const norm = clean.toLowerCase();
    if (!seenDismissedText.has(norm)) { seenDismissedText.add(norm); dismissedTexts.push(clean); }
  }
  const pinnedTargets = (valid && Array.isArray(stored.pinnedTargets) ? stored.pinnedTargets : [])
    .filter((t) => t && typeof t === 'object' && typeof t.id === 'string' && t.id.startsWith(PINNED_TARGET_ID_PREFIX) && typeof t.key === 'string' && t.key.trim())
    .map((t) => ({ id: t.id.trim().slice(0, 64), key: t.key.trim().slice(0, 80), text: cleanCharterSnippet(t.text, 80, { stripUuid: true }), stepIdx: Number.isFinite(Number(t.stepIdx)) ? Math.max(0, Math.floor(Number(t.stepIdx))) : 0, hopCid: typeof t.hopCid === 'string' ? t.hopCid.trim().slice(0, 128) : '', ts: Number(t.ts) > 0 ? Math.floor(Number(t.ts)) : 0 }))
    .filter((t) => t.text && !seenDismissed.has(t.id)).slice(-4);
  const rawEvidenceCache = valid && stored.hopEvidenceCache && typeof stored.hopEvidenceCache === 'object' && !Array.isArray(stored.hopEvidenceCache) ? stored.hopEvidenceCache : {};
  const hopEvidenceCache = {};
  for (const [k, v] of Object.entries(rawEvidenceCache)) {
    const hCid = getSafeCid(k);
    if (hCid && v && typeof v === 'object' && v.evidence && typeof v.evidence === 'object') {
      hopEvidenceCache[hCid] = { size: Number(v.size) >= 0 ? Math.floor(Number(v.size)) : 0, evidence: v.evidence };
    }
  }
  const v4Items = (isV4 && Array.isArray(stored.v4Items) ? stored.v4Items : [])
    .filter((it) => it && typeof it === 'object' && typeof it.id === 'string' && it.id.trim() && typeof it.kind === 'string' && !isLearnPivotV4Item(it) && !seenDismissed.has(it.id) && !seenResolved.has(it.id))
    .map((it) => ({ ...it })).slice(-24);
  return {
    schema: CHARTER_SCHEMA_VERSION,
    storageKey: storageKey || (isV4 && typeof stored.storageKey === 'string' ? stored.storageKey : ''),
    cid: cid || (isV4 && typeof stored.cid === 'string' ? stored.cid : rootCid),
    rootCid,
    tipCid: tipCid || (valid && typeof stored.tipCid === 'string' ? stored.tipCid : cid || rootCid),
    worktreePath: worktreePath || (isV4 && typeof stored.worktreePath === 'string' ? stored.worktreePath : ''),
    version: isV4 && Number.isFinite(Number(stored.version)) ? Math.max(0, Math.floor(Number(stored.version))) : 0,
    revision: valid && Number.isFinite(Number(stored.revision)) ? Math.max(0, Math.floor(Number(stored.revision))) : 0,
    rootUserGoal: valid && typeof stored.rootUserGoal === 'string' ? stored.rootUserGoal : '',
    userGoalOverride: valid && typeof stored.userGoalOverride === 'string' ? stored.userGoalOverride : '',
    hopWatermarks: valid && stored.hopWatermarks && typeof stored.hopWatermarks === 'object' ? { ...stored.hopWatermarks } : {},
    hopEvidenceCache,
    decisions: valid && Array.isArray(stored.decisions) ? stored.decisions.map((d) => ({ ...d })) : [],
    guardrails: valid && Array.isArray(stored.guardrails) ? stored.guardrails.map((g) => ({ ...g })) : [],
    pinnedTargets,
    kvAssertions: valid && Array.isArray(stored.kvAssertions) ? stored.kvAssertions.slice(-24) : [],
    derivedSummary: valid && stored.derivedSummary && typeof stored.derivedSummary === 'object' ? stored.derivedSummary : null,
    milestones, userGuardrails, userTombstones,
    dismissedIds: dismissedIds.slice(-MAX_DISMISSED_IDS_EVIDENCE),
    resolvedIds: resolvedIds.slice(-MAX_DISMISSED_IDS_EVIDENCE),
    v4Items,
    lastAnchorRecordStepIdx: isV4 && Number.isFinite(Number(stored.lastAnchorRecordStepIdx)) ? Math.max(0, Math.floor(Number(stored.lastAnchorRecordStepIdx))) : 0,
    dismissedTexts: dismissedTexts.slice(-MAX_DISMISSED_IDS_EVIDENCE),
    phaseOverride: valid && VALID_PHASE_OVERRIDES_EVIDENCE.has(stored.phaseOverride) ? stored.phaseOverride : '',
    lastUserEditSummary: valid && typeof stored.lastUserEditSummary === 'string' ? stored.lastUserEditSummary.slice(0, 240) : '',
    cachedStatusPreview: isV4 && stored.cachedStatusPreview && typeof stored.cachedStatusPreview === 'object' ? stored.cachedStatusPreview : null,
    updatedAtMs: valid && Number(stored.updatedAtMs) > 0 ? Math.floor(Number(stored.updatedAtMs)) : 0,
  };
}

export function loadStoredCharterDoc(paths, { cid, rootCid, tipCid, hopChainCids, storageKey, charterFile, worktreePath, lineage }) {
  const v4Raw = readJsonOrFallback(charterFile, null);
  if (v4Raw && typeof v4Raw === 'object' && v4Raw.schema === CHARTER_SCHEMA_VERSION) {
    const rawHadPivot = Array.isArray(v4Raw.v4Items) && v4Raw.v4Items.some(isLearnPivotV4Item);
    const doc = normalizeStoredCharterDoc(v4Raw, { cid, rootCid, tipCid, storageKey, worktreePath });
    const sib = mergeSameCidV4Siblings(doc, paths?.stateDir, { cid, rootCid, tipCid, charterFile, existedOnDisk: true });
    return { doc, source: 'v4', existedOnDisk: true, needsTargetBackfill: !Array.isArray(v4Raw.pinnedTargets), dirty: rawHadPivot || sib.dirty };
  }
  const freshSibDoc = normalizeStoredCharterDoc(null, { cid, rootCid, tipCid, storageKey, worktreePath });
  if (mergeSameCidV4Siblings(freshSibDoc, paths?.stateDir, { cid, rootCid, tipCid, charterFile, existedOnDisk: false }).merged) {
    return { doc: freshSibDoc, source: 'v4-sibling', existedOnDisk: false, needsTargetBackfill: false, dirty: true };
  }
  const legacyRaw = readJsonOrFallback(getLegacyCharterFilePath(paths.stateDir, rootCid), null);
  if (canAdoptLegacyCharterDoc(legacyRaw, { cid, rootCid, hopChainCids })) {
    return {
      doc: normalizeStoredCharterDoc(legacyRaw, { cid, rootCid, tipCid, storageKey, worktreePath, allowLegacySchema: true }),
      source: 'legacy', existedOnDisk: false, needsTargetBackfill: !Array.isArray(legacyRaw.pinnedTargets), dirty: false,
    };
  }
  const freshDoc = normalizeStoredCharterDoc(null, { cid, rootCid, tipCid, storageKey, worktreePath });
  const parentCid = getSafeCid(lineage?.handedOffFrom?.fromCid);
  if (parentCid && parentCid !== cid) {
    const parentKey = buildLineageStorageKey(parentCid, worktreePath);
    const parentRaw = readJsonOrFallback(getLineageV4FilePath(paths.stateDir, parentKey), null);
    if (parentRaw && typeof parentRaw === 'object' && parentRaw.schema === CHARTER_SCHEMA_VERSION) {
      const parentDoc = normalizeStoredCharterDoc(parentRaw, { cid: parentCid, rootCid, tipCid: parentCid, storageKey: parentKey, worktreePath });
      freshDoc.userGoalOverride = parentDoc.userGoalOverride;
      freshDoc.userGuardrails = parentDoc.userGuardrails.map((g) => ({ ...g }));
      freshDoc.userTombstones = parentDoc.userTombstones.map((t) => ({ ...t }));
      freshDoc.dismissedIds = [...parentDoc.dismissedIds];
      freshDoc.resolvedIds = [...parentDoc.resolvedIds];
      freshDoc.v4Items = parentDoc.v4Items.map((it) => ({ ...it }));
      freshDoc.dismissedTexts = [...parentDoc.dismissedTexts];
      freshDoc.milestones = parentDoc.milestones.filter((m) => m.source === 'user').map((m) => ({ ...m }));
    }
  }
  return { doc: freshDoc, source: 'fresh', existedOnDisk: false, needsTargetBackfill: false, dirty: false };
}

export function writePreInvocationLegacyMirrorIfSafe({ stateDir, cid, rootCid, storageKey, doc, lineage, lineageOpts }) {
  if (!stateDir || !cid || !rootCid || Number(doc?.revision || 0) <= 0) return;
  if (hasForkInLineageChain(cid, lineage, lineageOpts)) return;
  const legacyFile = getLegacyCharterFilePath(stateDir, rootCid);
  const existingLegacy = readJsonOrFallback(legacyFile, null);
  if (existingLegacy && !(existingLegacy.mirrorFromV4 === true && existingLegacy.mirrorCid === cid)) return;
  try {
    fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
    const mirror = {
      schema: LEGACY_CHARTER_SCHEMA_VERSION, mirrorFromV4: true, mirrorCid: cid, storageKey, rootCid,
      version: doc.version, revision: doc.revision, rootUserGoal: doc.rootUserGoal, userGoalOverride: doc.userGoalOverride,
      milestones: doc.milestones, guardrails: doc.guardrails, userGuardrails: doc.userGuardrails,
      userTombstones: doc.userTombstones, decisions: doc.decisions, dismissedIds: doc.dismissedIds,
      dismissedTexts: doc.dismissedTexts, derivedSummary: doc.derivedSummary, phaseOverride: doc.phaseOverride,
      lastUserEditSummary: doc.lastUserEditSummary, updatedAtMs: doc.updatedAtMs,
    };
    writeAtomicUtf8(legacyFile, `${JSON.stringify(mirror, null, 2)}\n`);
  } catch {}
}

function getSafeCid(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return SAFE_CID_RE.test(s) ? path.basename(s) : '';
}

function readMtimeMs(filePath) {
  if (!filePath) return 0;
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    return st && st.isFile() ? Number(st.mtimeMs) || 0 : 0;
  } catch {
    return 0;
  }
}

function normalizeInline(raw, maxLen = 200) {
  return redactSensitiveText(String(raw || ''))
    .replace(/[\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function pickNewestForkedChild(children, visited, { brainDir = '', conversationsDir = '' } = {}) {
  const valid = [];
  for (const edge of Array.isArray(children) ? children : []) {
    const childCid = getSafeCid(edge?.toCid);
    if (!childCid || visited.has(childCid)) continue;
    valid.push({ ...edge, toCid: childCid });
  }
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0];

  let best = null;
  let bestFileMtime = -1;
  let bestEdgeTs = -1;
  for (const edge of valid) {
    const fileMtime = Math.max(
      conversationsDir ? readMtimeMs(path.join(conversationsDir, `${edge.toCid}.db`)) : 0,
      conversationsDir ? readMtimeMs(path.join(conversationsDir, `${edge.toCid}.db-wal`)) : 0,
      brainDir ? readMtimeMs(transcriptPaths(edge.toCid, { brainDir }).full) : 0
    );
    const edgeTs = Number(edge.ts) > 0 ? Number(edge.ts) : 0;
    if (
      !best ||
      fileMtime > bestFileMtime ||
      (fileMtime === bestFileMtime && edgeTs >= bestEdgeTs)
    ) {
      best = edge;
      bestFileMtime = fileMtime;
      bestEdgeTs = edgeTs;
    }
  }
  return best;
}

/**
 * Walks backward & forward across `handoff-lineage.json` from `cid` to resolve the
 * full `rootCid -> ... -> tipCid` lineage chain, selecting the most recently active
 * branch on forks via `.db`/`.db-wal`/full transcript mtime with `edge.ts` fallback.
 */
export function resolveLineageChainTip(
  rawCid,
  lineage,
  { brainDir = '', conversationsDir = '', currentTitle = '', opts = {} } = {}
) {
  const cid = getSafeCid(rawCid);
  const cleanCurrentTitle = typeof currentTitle === 'string' ? currentTitle.trim() : '';
  if (!cid) {
    return {
      rootCid: '',
      tipCid: '',
      isAncestorView: false,
      tipHopChainCids: [],
      tipHopNodes: [],
      lineage: null,
    };
  }

  const effOpts = opts && typeof opts === 'object' ? opts : {};
  const effBrainDir = brainDir || effOpts.brainDir || '';
  const effConversationsDir = conversationsDir || effOpts.conversationsDir || '';
  const effLineage = lineage === undefined ? resolveHandoffLineageForCid(cid, effOpts) : lineage;

  if (!effLineage || typeof effLineage !== 'object') {
    return {
      rootCid: cid,
      tipCid: cid,
      isAncestorView: false,
      tipHopChainCids: [cid],
      tipHopNodes: [
        {
          hopIndex: 0,
          cid,
          title: cleanCurrentTitle || cid.slice(0, 8),
          isCurrent: true,
        },
      ],
      lineage: null,
    };
  }

  const nodes = [];
  const visited = new Set();

  for (const anc of Array.isArray(effLineage.ancestors) ? effLineage.ancestors : []) {
    const aCid = getSafeCid(anc?.cid);
    if (!aCid || visited.has(aCid)) continue;
    visited.add(aCid);
    const title = typeof anc?.title === 'string' && anc.title.trim() ? anc.title.trim() : aCid.slice(0, 8);
    nodes.push({ hopIndex: nodes.length, cid: aCid, title, isCurrent: false });
  }

  if (!visited.has(cid)) {
    let selfTitle = cleanCurrentTitle;
    if (!selfTitle && effLineage.handedOffFrom?.fromCid) {
      const parentLin = resolveHandoffLineageForCid(effLineage.handedOffFrom.fromCid, effOpts);
      const parentEdge = parentLin?.directChildren?.find?.((e) => e?.toCid === cid);
      if (parentEdge?.title) selfTitle = String(parentEdge.title).trim();
    }
    visited.add(cid);
    nodes.push({
      hopIndex: nodes.length,
      cid,
      title: selfTitle || cid.slice(0, 8),
      isCurrent: false,
    });
  }

  const syntheticChain = Array.isArray(effLineage.chain) ? effLineage.chain : [];
  let cursor = cid;
  for (let hop = 0; hop < MAX_FORWARD_HOPS; hop += 1) {
    let children =
      cursor === cid && Array.isArray(effLineage.directChildren)
        ? effLineage.directChildren
        : resolveHandoffLineageForCid(cursor, effOpts)?.directChildren;

    if ((!Array.isArray(children) || children.length === 0) && syntheticChain.length > 0) {
      const seq = [cid, ...syntheticChain.map((c) => getSafeCid(c?.cid)).filter(Boolean)];
      const curIdx = seq.indexOf(cursor);
      if (curIdx >= 0 && curIdx + 1 < seq.length) {
        const nextSynthetic = syntheticChain[curIdx];
        if (nextSynthetic?.cid) {
          children = [{ toCid: nextSynthetic.cid, title: nextSynthetic.title || '', ts: nextSynthetic.ts || 0 }];
        }
      }
    }

    const winner = pickNewestForkedChild(children, visited, {
      brainDir: effBrainDir,
      conversationsDir: effConversationsDir,
    });
    if (!winner) break;
    visited.add(winner.toCid);
    const title = typeof winner.title === 'string' && winner.title.trim() ? winner.title.trim() : winner.toCid.slice(0, 8);
    nodes.push({ hopIndex: nodes.length, cid: winner.toCid, title, isCurrent: false });
    cursor = winner.toCid;
  }

  if (nodes.length === 0) {
    nodes.push({ hopIndex: 0, cid, title: cleanCurrentTitle || cid.slice(0, 8), isCurrent: true });
  } else {
    nodes[nodes.length - 1].isCurrent = true;
  }

  const rootCid = nodes[0].cid;
  const tipCid = nodes[nodes.length - 1].cid;
  return {
    rootCid,
    tipCid,
    isAncestorView: cid !== tipCid,
    tipHopChainCids: nodes.map((n) => n.cid),
    tipHopNodes: nodes,
    lineage: effLineage,
  };
}

/**
 * Extracts normalized ASCII word tokens (`>=2` chars) and CJK 2-grams (or 1-char for
 * single-char CJK runs) after lowercasing and stripping punctuation & UUID placeholders.
 */
export function computeTextTokenSet(rawText) {
  const tokens = new Set();
  const s = String(rawText || '')
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
    .replace(/\[chat\]/gi, ' ');
  if (!s.trim()) return tokens;

  const asciiMatches = s.match(/[a-z0-9]{2,}/g);
  if (asciiMatches) {
    for (const tok of asciiMatches) tokens.add(tok);
  }

  const cjkRuns = s.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.add(run);
      } else {
        for (let i = 0; i < run.length - 1; i += 1) {
          tokens.add(run.slice(i, i + 2));
        }
      }
    }
  }
  return tokens;
}

export function textJaccard(a, b) {
  if (a === b) return String(a || '').trim() ? 1 : 0;
  const setA = a instanceof Set ? a : computeTextTokenSet(a);
  const setB = b instanceof Set ? b : computeTextTokenSet(b);
  if (setA.size === 0 || setB.size === 0) {
    const na = String(a || '').toLowerCase().trim();
    const nb = String(b || '').toLowerCase().trim();
    return na && na === nb ? 1 : 0;
  }
  let intersection = 0;
  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const tok of smaller) {
    if (larger.has(tok)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function buildPriorMilestoneCandidates(prevDoc) {
  const byId = new Map();
  const add = (m) => {
    if (!m || typeof m !== 'object' || !m.id || !m.text) return;
    const prev = byId.get(m.id);
    if (!prev) {
      byId.set(m.id, { ...m });
    } else {
      byId.set(m.id, {
        ...prev,
        ...m,
        updatedAtMs: Math.max(Number(prev.updatedAtMs) || 0, Number(m.updatedAtMs) || 0),
      });
    }
  };
  for (const m of Array.isArray(prevDoc?.derivedSummary?.sealedMilestones) ? prevDoc.derivedSummary.sealedMilestones : []) {
    add(m);
  }
  for (const m of Array.isArray(prevDoc?.derivedSummary?.milestones) ? prevDoc.derivedSummary.milestones : []) {
    add(m);
  }
  for (const m of Array.isArray(prevDoc?.milestones) ? prevDoc.milestones : []) {
    add(m);
  }
  return Array.from(byId.values());
}

/**
 * Matches newly distilled milestones, guardrails, and tombstones against prior `prevDoc`
 * items + `dismissedTexts` via token Jaccard similarity (`>= jaccardThreshold`), preserving
 * stable IDs (`dms:` / `dgrd:` / `dtomb:`) and preventing dismissed items from resurrecting.
 */
export function inheritStableDistilledIds(nextDistilled, prevDoc, { jaccardThreshold = 0.6 } = {}) {
  if (!nextDistilled || typeof nextDistilled !== 'object') return nextDistilled;

  const prev = prevDoc && typeof prevDoc === 'object' ? prevDoc : {};
  const dismissedIds = new Set(Array.isArray(prev.dismissedIds) ? prev.dismissedIds : []);
  const dismissedEntries = (Array.isArray(prev.dismissedTexts) ? prev.dismissedTexts : [])
    .map((entry) => {
      if (typeof entry === 'string') {
        const text = normalizeInline(entry, 200);
        return text ? { id: '', text, tokens: computeTextTokenSet(text) } : null;
      }
      if (entry && typeof entry === 'object') {
        const text = normalizeInline(entry.text || entry.rule || '', 200);
        if (!text) return null;
        return {
          id: typeof entry.id === 'string' ? entry.id.trim() : '',
          text,
          tokens: computeTextTokenSet(text),
        };
      }
      return null;
    })
    .filter(Boolean);

  const matchesDismissedText = (text) => {
    if (dismissedEntries.length === 0) return null;
    const tokSet = computeTextTokenSet(text);
    let best = null;
    let bestScore = -1;
    for (const entry of dismissedEntries) {
      const score = textJaccard(tokSet, entry.tokens);
      if (score >= jaccardThreshold && score > bestScore) {
        best = entry;
        bestScore = score;
      }
    }
    return best;
  };

  // 1. Milestones (inheriting across `derivedSummary.milestones`, `sealedMilestones`, and `prevDoc.milestones`)
  const priorMs = buildPriorMilestoneCandidates(prev);
  const priorMsTokens = priorMs.map((c) => ({ cand: c, tokens: computeTextTokenSet(c.text) }));
  const priorMsById = new Map(priorMs.map((c) => [c.id, c]));
  const usedMsIds = new Set();

  const resolveMilestone = (m) => {
    if (!m || typeof m !== 'object' || !m.text) return null;
    if (matchesDismissedText(m.text)) return null;

    const exactCand = m.id ? priorMsById.get(m.id) : null;
    if (exactCand && !usedMsIds.has(exactCand.id)) {
      usedMsIds.add(exactCand.id);
      if (dismissedIds.has(exactCand.id)) return null;
      return {
        ...m,
        id: exactCand.id,
        updatedAtMs: Math.max(Number(exactCand.updatedAtMs) || 0, Number(m.updatedAtMs) || 0),
      };
    }

    const mTokens = computeTextTokenSet(m.text);
    let bestCand = null;
    let bestRank = -1;
    for (const { cand, tokens } of priorMsTokens) {
      if (usedMsIds.has(cand.id)) continue;
      const score = textJaccard(mTokens, tokens);
      if (score < jaccardThreshold) continue;
      const sameScope =
        (cand.stage && m.stage && cand.stage === m.stage) ||
        (Number.isFinite(Number(cand.hopIndex)) && Number(cand.hopIndex) === Number(m.hopIndex));
      const rank = (sameScope ? 10 : 0) + score;
      if (rank > bestRank) {
        bestRank = rank;
        bestCand = cand;
      }
    }

    if (bestCand) {
      usedMsIds.add(bestCand.id);
      if (dismissedIds.has(bestCand.id)) return null;
      return {
        ...m,
        id: bestCand.id,
        updatedAtMs: Math.max(Number(bestCand.updatedAtMs) || 0, Number(m.updatedAtMs) || 0),
      };
    }

    if (m.id && dismissedIds.has(m.id)) return null;
    if (m.id) usedMsIds.add(m.id);
    return {
      ...m,
      updatedAtMs: Number(m.updatedAtMs) || 0,
    };
  };

  const sealedInput = Array.isArray(nextDistilled.sealedMilestones) ? nextDistilled.sealedMilestones : null;
  const sealedResolvedByKey = new Map();
  let nextSealedMilestones;
  if (sealedInput) {
    nextSealedMilestones = [];
    for (const sm of sealedInput) {
      const resolved = resolveMilestone(sm);
      const key = `${sm?.stage || ''}|${sm?.hopIndex ?? ''}|${sm?.text || ''}`;
      sealedResolvedByKey.set(key, resolved);
      if (resolved) nextSealedMilestones.push(resolved);
    }
  }

  const nextMilestones = [];
  for (const m of Array.isArray(nextDistilled.milestones) ? nextDistilled.milestones : []) {
    const key = `${m?.stage || ''}|${m?.hopIndex ?? ''}|${m?.text || ''}`;
    if (sealedResolvedByKey.has(key)) {
      const cached = sealedResolvedByKey.get(key);
      if (cached) nextMilestones.push({ ...cached });
      continue;
    }
    const resolved = resolveMilestone(m);
    if (resolved) nextMilestones.push(resolved);
  }

  // 2. Guardrails & Tombstones stable `dgrd:` / `dtomb:` ID inheritance + anti-resurrection
  const resolveStringListWithIds = (items, prevItems, prevIdMap, nextIdMap, prefix, legacyPrefix = '') => {
    const prevPool = [];
    const seenPrev = new Set();
    for (const raw of Array.isArray(prevItems) ? prevItems : []) {
      const clean = normalizeInline(raw, 160);
      if (!clean || seenPrev.has(clean.toLowerCase())) continue;
      seenPrev.add(clean.toLowerCase());
      const storedId =
        prevIdMap?.[clean] ||
        prevIdMap?.[raw] ||
        `${prefix}${sha1Short(clean)}`;
      prevPool.push({
        raw,
        clean,
        id: storedId,
        legacyId: legacyPrefix ? `${legacyPrefix}${sha1Short(raw)}` : '',
        tokens: computeTextTokenSet(clean),
      });
    }

    const usedIds = new Set();
    const outItems = [];
    const outIds = {};
    for (const rawItem of Array.isArray(items) ? items : []) {
      const clean = normalizeInline(rawItem, 160);
      if (!clean) continue;
      if (matchesDismissedText(clean)) continue;

      const curTokens = computeTextTokenSet(clean);
      let matchedPrev = null;
      let bestScore = -1;
      for (const p of prevPool) {
        if (usedIds.has(p.id)) continue;
        if (p.clean === clean) {
          matchedPrev = p;
          bestScore = 2;
          break;
        }
        const score = textJaccard(curTokens, p.tokens);
        if (score >= jaccardThreshold && score > bestScore) {
          matchedPrev = p;
          bestScore = score;
        }
      }

      const candidateId = matchedPrev
        ? matchedPrev.id
        : nextIdMap?.[clean] || nextIdMap?.[rawItem] || `${prefix}${sha1Short(clean)}`;
      const candidateLegacy = matchedPrev?.legacyId || (legacyPrefix ? `${legacyPrefix}${sha1Short(rawItem)}` : '');
      if (dismissedIds.has(candidateId) || (candidateLegacy && dismissedIds.has(candidateLegacy))) {
        usedIds.add(candidateId);
        continue;
      }

      usedIds.add(candidateId);
      outItems.push(clean);
      outIds[clean] = candidateId;
    }
    return { items: outItems, ids: outIds };
  };

  const prevGuards = [
    ...(Array.isArray(prev.derivedSummary?.guardrails) ? prev.derivedSummary.guardrails : []),
    ...(Array.isArray(prev.derivedSummary?.activeInvariants) ? prev.derivedSummary.activeInvariants : []),
  ];
  const grdRes = resolveStringListWithIds(
    nextDistilled.guardrails,
    prevGuards,
    prev.derivedSummary?.guardrailIds,
    nextDistilled.guardrailIds,
    CHARTER_ID_PREFIXES.distilledGuardrail,
    CHARTER_ID_PREFIXES.legacyInvariant
  );

  const tombRes = resolveStringListWithIds(
    nextDistilled.tombstones,
    prev.derivedSummary?.tombstones,
    prev.derivedSummary?.tombstoneIds,
    nextDistilled.tombstoneIds,
    CHARTER_ID_PREFIXES.distilledTombstone
  );

  return {
    ...nextDistilled,
    ...(nextSealedMilestones !== undefined ? { sealedMilestones: nextSealedMilestones } : {}),
    milestones: nextMilestones,
    guardrails: grdRes.items,
    guardrailIds: grdRes.ids,
    tombstones: tombRes.items,
    tombstoneIds: tombRes.ids,
    activeInvariants: grdRes.items.slice(0, 5),
  };
}

/**
 * Race-free disk merge helper: inherits stable IDs against `latestDoc`, writes ONLY
 * `derivedSummary`, fills `rootUserGoal` only when empty, updates `updatedAtMs`, and
 * never overwrites watermarks, caches, user edits, or dismissals.
 */
export function mergeDistilledSummaryIntoDoc(
  latestDoc,
  { distilled, rootUserGoal = '', now = Date.now() } = {}
) {
  const base = latestDoc && typeof latestDoc === 'object' ? { ...latestDoc } : {};
  const inheritedDistilled = distilled ? inheritStableDistilledIds(distilled, base) : base.derivedSummary;
  if (!base.rootUserGoal && rootUserGoal) {
    base.rootUserGoal = rootUserGoal;
  }
  base.derivedSummary = inheritedDistilled || null;
  base.updatedAtMs = Number(now) > 0 ? Math.floor(Number(now)) : Date.now();
  return base;
}

export const PINNED_TARGET_ID_PREFIX = 'ptgt:';
const MAX_PINNED_TARGETS = 4;

const SYNTHETIC_TARGET_SYSTEM_RE =
  /^(?:\[(?:Message|board|plan review|MAGA\b|AGY Studio\b)|The following is a <SYSTEM_MESSAGE>|<SYSTEM_MESSAGE>)/i;
const SYNTHETIC_TARGET_HANDOFF_RE =
  /^#\s*(?:Milestone Continuation|Fork\s*&\s*Race Contender Assignment)\b/i;
const TARGET_PROGRESS_SKIP_RE =
  /(?:进度|已完成|完成度|占比|(?<![A-Za-z])(?:progress|done)(?![A-Za-z]))/i;
const TARGET_METRIC_KEYWORD_RE =
  /(?:目标|提升|增益|增长|下降|低于|高于|不少于|超过|达到|指标|精度|成绩|视频|图像|图片|视觉|基准|(?<![A-Za-z])(?:baseline|target|score|accuracy|acc|map|ap|pp|bench(?:mark)?|latency|tok\/s|loc|ms|fps|loss|bleu|rouge|gain|video|image|vision|metric|throughput)(?![A-Za-z]))/i;
const TARGET_COMPARATOR_RE =
  /(?:>=|<=|≥|≤|(?<![-=<>])>|(?<![-=<>])<)\s*-?\d+(?:\.\d+)?(?!\.\s)(?:\s*(?:pp|x|ms|s|fps|tok\/s|%|分|倍)(?![A-Za-z0-9_]))?/i;
const TARGET_PLUS_UNIT_RE =
  /(?<!\d)(?<!\d\s)(?<![+.-])\+\d+(?:\.\d+)?(?:\s*(?:pp|x|ms|s|fps|tok\/s|%|分|倍))(?![A-Za-z0-9_+])/i;
const TARGET_PLUS_ATTACHED_RE =
  /(?<=(?:baseline|target|相对|提升|增益|增长|视频|图像|图片)\s*)\+\d+(?:\.\d+)?(?![A-Za-z0-9_+])/i;

const TARGET_DOMAIN_RE =
  /(视频|图像|图片|视觉|文本|语音|音频|代码|多模态|(?<![A-Za-z])(?:video|image|vision|text|audio|speech|code|multimodal)(?![A-Za-z]))/i;
const TARGET_HYPHEN_BENCH_RE =
  /(?<![A-Za-z0-9-])([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+)(?![A-Za-z0-9-])/;
const TARGET_NAMED_BENCH_CTX_RE =
  /(?<![A-Za-z0-9-])([A-Za-z][A-Za-z0-9_-]{1,24})\s*(?:基准|bench(?:mark)?|评测|数据集)/i;

const NON_BENCH_TOKENS = new Set([
  'tok-s',
  'utf-8',
  'x-goog-api-key',
  'user-explicit',
  'user-input',
]);

function unwrapUserTurnTextForTargets(rawContent) {
  let s = String(rawContent || '');
  if (!s.trim()) return '';
  if (SYNTHETIC_TARGET_SYSTEM_RE.test(s.trim())) return '';
  s = s
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?(?:<\/SYSTEM_MESSAGE>|$)/gi, '\n')
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?(?:<\/CONTEXT_SUMMARY>|$)/gi, '\n')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi, '\n')
    .replace(/<untrusted_reference\b[^>]*>[\s\S]*?(?:<\/untrusted_reference>|$)/gi, '\n');
  const reqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) s = reqMatch[1];
  s = s.trim();
  if (!s || SYNTHETIC_TARGET_SYSTEM_RE.test(s)) return '';
  if (SYNTHETIC_TARGET_HANDOFF_RE.test(s)) {
    const hdrMatches = [...s.matchAll(/^##\s+Next Instruction\b[^\n]*(?:\n|$)/gim)];
    if (hdrMatches.length === 0) return '';
    const lastHdr = hdrMatches[hdrMatches.length - 1];
    const afterHdr = s.slice((lastHdr.index || 0) + lastHdr[0].length).trim();
    if (
      !afterHdr ||
      /continue directly with the unfinished next step/i.test(afterHdr) ||
      /wait for my next instruction/i.test(afterHdr) ||
      /Summarize the pending options/i.test(afterHdr)
    ) {
      return '';
    }
    s = afterHdr.replace(/^Verify repository ground truth[^\n]*\n?/i, '').trim();
  }
  s = s
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/^\s*\|.*\|\s*$/gm, '\n')
    .replace(/<\/?[a-zA-Z][^>\n]{0,60}>/g, ' ');
  return s.trim();
}

function findTargetConstraintMatch(clause) {
  const cmpMatch = TARGET_COMPARATOR_RE.exec(clause);
  const plusUnitMatch = TARGET_PLUS_UNIT_RE.exec(clause);
  const plusAttachedMatch = TARGET_PLUS_ATTACHED_RE.exec(clause);
  const plusMatch =
    plusUnitMatch && plusAttachedMatch
      ? plusUnitMatch.index <= plusAttachedMatch.index
        ? plusUnitMatch
        : plusAttachedMatch
      : plusUnitMatch || plusAttachedMatch;
  let picked = null;
  if (cmpMatch && plusMatch) {
    picked = cmpMatch.index <= plusMatch.index
      ? { match: cmpMatch, kind: 'cmp' }
      : { match: plusMatch, kind: 'plus' };
  } else if (cmpMatch) {
    picked = { match: cmpMatch, kind: 'cmp' };
  } else if (plusMatch) {
    picked = { match: plusMatch, kind: 'plus' };
  }
  if (!picked) return null;

  const rawSpan = picked.match[0];
  const opMatch = rawSpan.match(/^(>=|<=|≥|≤|>|<|\+)/);
  const op = opMatch ? opMatch[1] : '';
  const numMatch = rawSpan.match(/-?\d+(?:\.\d+)?/);
  const num = numMatch ? numMatch[0] : '';
  const unitMatch = rawSpan.match(/(pp|x|ms|s|fps|tok\/s|%|分|倍)\s*$/i);
  const unit = unitMatch ? unitMatch[1].toLowerCase() : '';
  const dir = op === '>=' || op === '≥' || op === '>'
    ? 'ge'
    : op === '<=' || op === '≤' || op === '<'
      ? 'le'
      : 'delta';
  return {
    index: picked.match.index,
    end: picked.match.index + rawSpan.length,
    rawSpan,
    op,
    dir,
    num,
    unit,
  };
}

function splitClauseIntoTargetUnits(rawText) {
  const cleanedLines = String(rawText || '')
    .split(/\r?\n+/)
    .map((l) => l.replace(/^\s*(?:[-*•]+|>(?=\s*\d+\.\s)|\+(?=\s))\s*/, '').trim())
    .filter(Boolean);
  const initialClauses = [];
  for (const line of cleanedLines) {
    for (const part of line.split(/[。！？!?；;，,、()（）]+/)) {
      const trimmed = part.trim();
      if (trimmed) initialClauses.push(trimmed);
    }
  }

  // Split compound clauses joined by `and` / `&&` / `且` when both halves have a constraint
  const conjClauses = [];
  for (const c of initialClauses) {
    const parts = c.split(/\s+(?:and|&&)\s+|(?:并且|而且|同时|以及|(?<=[\d%x分倍s])\s*且\s*)/i);
    if (parts.length > 1 && parts.filter((p) => findTargetConstraintMatch(p)).length >= 2) {
      for (const p of parts) {
        if (p.trim()) conjClauses.push(p.trim());
      }
    } else {
      conjClauses.push(c);
    }
  }

  // Split space-flattened multi-target turns (e.g., `"视频>=2.0 图像提升>=1.5"`)
  const out = [];
  for (let cur of conjClauses) {
    let guard = 0;
    while (cur && guard < 8) {
      guard += 1;
      const first = findTargetConstraintMatch(cur);
      if (!first) {
        out.push(cur);
        cur = '';
        break;
      }
      const tail = cur.slice(first.end);
      const second = tail ? findTargetConstraintMatch(tail) : null;
      if (second && /^\s+/.test(tail)) {
        out.push(cur.slice(0, first.end).trim());
        cur = tail.trim();
      } else {
        out.push(cur);
        cur = '';
        break;
      }
    }
  }
  return out;
}

function extractCanonicalMetricNoun(clause) {
  if (/(?<![A-Za-z])latency(?![A-Za-z])/i.test(clause)) return 'latency';
  if (/延迟/.test(clause)) return '延迟';
  if (/(?<![A-Za-z])tok\/s(?![A-Za-z])/i.test(clause)) return 'tok/s';
  if (/(?<![A-Za-z])fps(?![A-Za-z])/i.test(clause)) return 'fps';
  if (/(?<![A-Za-z])loss(?![A-Za-z])/i.test(clause)) return 'loss';
  if (/(?<![A-Za-z])bleu(?![A-Za-z])/i.test(clause)) return 'bleu';
  if (/(?<![A-Za-z])rouge(?![A-Za-z])/i.test(clause)) return 'rouge';
  if (/(?<![A-Za-z])(?:accuracy|acc)(?![A-Za-z])/i.test(clause)) return 'acc';
  if (/(?<![A-Za-z])map(?![A-Za-z])/i.test(clause)) return 'map';
  if (/(?<![A-Za-z])ap(?![A-Za-z])/i.test(clause)) return 'ap';
  if (/(?<![A-Za-z])score(?![A-Za-z])/i.test(clause)) return 'score';
  if (/(?<![A-Za-z])loc(?![A-Za-z])/i.test(clause)) return 'loc';
  if (/提升|增益|增长|(?<![A-Za-z])gain(?![A-Za-z])/i.test(clause)) return '提升';
  if (/下降/.test(clause)) return '下降';
  if (/精度/.test(clause)) return '精度';
  if (/成绩/.test(clause)) return '成绩';
  if (/指标/.test(clause)) return '指标';
  if (/基准|(?<![A-Za-z])bench(?:mark)?(?![A-Za-z])/i.test(clause)) return '基准';
  return '';
}

function extractCanonicalBenchmarkNoun(clause) {
  const parts = [];
  const ctxBench = clause.match(TARGET_NAMED_BENCH_CTX_RE);
  if (ctxBench?.[1] && !NON_BENCH_TOKENS.has(ctxBench[1].toLowerCase())) {
    parts.push(ctxBench[1].toLowerCase());
  } else {
    const hyphBench = clause.match(TARGET_HYPHEN_BENCH_RE);
    if (hyphBench?.[1] && !NON_BENCH_TOKENS.has(hyphBench[1].toLowerCase())) {
      parts.push(hyphBench[1].toLowerCase());
    }
  }

  const dom = clause.match(TARGET_DOMAIN_RE);
  if (dom?.[1]) {
    const normDom = dom[1] === '图片' ? '图像' : dom[1].toLowerCase();
    if (!parts.includes(normDom)) parts.push(normDom);
  }
  return parts.join(':');
}

function parseClauseQuantitativeTarget(clause) {
  if (!clause || TARGET_PROGRESS_SKIP_RE.test(clause)) return null;
  if (!TARGET_METRIC_KEYWORD_RE.test(clause)) return null;
  const constraint = findTargetConstraintMatch(clause);
  if (!constraint || !constraint.num) return null;

  const benchKey = extractCanonicalBenchmarkNoun(clause);
  const metricKey = extractCanonicalMetricNoun(clause);
  let key = '';
  if (benchKey && metricKey) {
    key = benchKey === metricKey ? `${metricKey}:${constraint.unit || constraint.dir}` : `${benchKey}:${metricKey}`;
  } else if (benchKey) {
    key = `${benchKey}:${constraint.unit || constraint.dir}`;
  } else if (metricKey) {
    key = `${metricKey}:${constraint.unit || constraint.dir}`;
  } else {
    key = `target:${constraint.unit || constraint.dir}`;
  }

  let focused = clause;
  if (clause.length > 80) {
    const winStart = Math.max(0, Math.min(constraint.index, Math.max(0, constraint.end - 72)));
    focused = clause.slice(winStart, Math.min(clause.length, winStart + 80));
  }
  const text = cleanCharterSnippet(focused, 80, { stripUuid: true });
  if (!text || !text.includes(constraint.num)) return null;

  return {
    id: `${PINNED_TARGET_ID_PREFIX}${sha1Short(key)}`,
    key,
    text,
    constraint,
  };
}

/**
 * Extracts up to 4 deduplicated quantitative targets strictly from `USER_EXPLICIT` turns.
 * Newer turns with the same normalized `(benchmark, metric)` key replace older entries in-place.
 */
export function extractPinnedQuantitativeTargets(userTurns) {
  const turns = Array.isArray(userTurns) ? userTurns : [];
  const entries = [];
  const indexByKey = new Map();
  let seqCounter = 0;

  for (let i = 0; i < turns.length; i += 1) {
    const item = turns[i];
    if (item === null || item === undefined) continue;

    let rawContent = '';
    let stepIdx = i;
    let hopCid = '';
    let ts = 0;

    if (typeof item === 'string') {
      rawContent = item;
    } else if (typeof item === 'object') {
      // Strictly USER_EXPLICIT only (never assistant text, SYSTEM, or thinking)
      if ('source' in item && item.source !== undefined && item.source !== 'USER_EXPLICIT') continue;
      if ('type' in item && item.type !== undefined && item.type !== 'USER_INPUT') continue;
      rawContent = typeof item.text === 'string' ? item.text : typeof item.content === 'string' ? item.content : '';
      if (Number.isFinite(Number(item.stepIdx))) stepIdx = Math.max(0, Math.floor(Number(item.stepIdx)));
      else if (Number.isFinite(Number(item.step_index))) stepIdx = Math.max(0, Math.floor(Number(item.step_index)));
      hopCid = getSafeCid(item.hopCid || item.cid) || (typeof item.hopCid === 'string' ? item.hopCid.trim().slice(0, 128) : '');
      if (Number(item.ts) > 0) ts = Math.floor(Number(item.ts));
      else if (item.created_at) {
        const parsedTs = Date.parse(item.created_at);
        if (Number.isFinite(parsedTs) && parsedTs > 0) ts = Math.floor(parsedTs);
      }
    } else {
      continue;
    }

    const unwrapped = unwrapUserTurnTextForTargets(rawContent);
    if (!unwrapped) continue;

    const clauses = splitClauseIntoTargetUnits(unwrapped);
    for (const clause of clauses) {
      const parsed = parseClauseQuantitativeTarget(clause);
      if (!parsed) continue;
      seqCounter += 1;
      const rec = {
        id: parsed.id,
        key: parsed.key,
        text: parsed.text,
        stepIdx,
        hopCid,
        ts,
        _seq: seqCounter,
      };
      if (indexByKey.has(parsed.key)) {
        entries[indexByKey.get(parsed.key)] = rec;
      } else {
        indexByKey.set(parsed.key, entries.length);
        entries.push(rec);
      }
    }
  }

  let finalList = entries;
  if (entries.length > MAX_PINNED_TARGETS) {
    const keepSeqs = new Set(
      [...entries]
        .sort((a, b) => b._seq - a._seq)
        .slice(0, MAX_PINNED_TARGETS)
        .map((e) => e._seq)
    );
    finalList = entries.filter((e) => keepSeqs.has(e._seq));
  }

  return finalList.map(({ _seq, ...publicFields }) => publicFields);
}

/**
 * Merges newly scanned `pinnedTargets` into `existingTargets` across hops without letting
 * older ancestor hops overwrite newer tip updates, while enforcing `dismissedSet` and max 4 cap.
 */
export function mergePinnedTargets(
  existingTargets = [],
  newTargets = [],
  { dismissedSet = new Set(), hopOrderMap = null, maxTargets = MAX_PINNED_TARGETS } = {}
) {
  const out = [];
  const idxByKey = new Map();
  let seq = 0;

  const rankOf = (t) => {
    const hopRank =
      hopOrderMap && t?.hopCid && hopOrderMap.has(t.hopCid)
        ? hopOrderMap.get(t.hopCid)
        : Number.MAX_SAFE_INTEGER;
    const step = Number.isFinite(Number(t?.stepIdx)) ? Number(t.stepIdx) : 0;
    return { hopRank, step };
  };

  const isNewerOrEqual = (cand, prev) => {
    if (!prev) return true;
    const a = rankOf(cand);
    const b = rankOf(prev);
    if (a.hopRank !== Number.MAX_SAFE_INTEGER && b.hopRank !== Number.MAX_SAFE_INTEGER) {
      if (a.hopRank !== b.hopRank) return a.hopRank > b.hopRank;
      return a.step >= b.step;
    }
    if (cand.hopCid && prev.hopCid && cand.hopCid === prev.hopCid) {
      return a.step >= b.step;
    }
    return true;
  };

  const upsert = (raw, isIncoming) => {
    if (!raw || typeof raw !== 'object' || !raw.id || !raw.key || !raw.text) return;
    if (dismissedSet.has(raw.id)) return;
    const cleanText = cleanCharterSnippet(raw.text, 80, { stripUuid: true });
    if (!cleanText) return;
    seq += 1;
    const rec = {
      id: String(raw.id).trim().slice(0, 64),
      key: String(raw.key).trim().slice(0, 80),
      text: cleanText,
      stepIdx: Number.isFinite(Number(raw.stepIdx)) ? Math.max(0, Math.floor(Number(raw.stepIdx))) : 0,
      hopCid: typeof raw.hopCid === 'string' ? raw.hopCid.trim().slice(0, 128) : '',
      ts: Number(raw.ts) > 0 ? Math.floor(Number(raw.ts)) : 0,
      _seq: seq,
    };
    if (idxByKey.has(rec.key)) {
      const idx = idxByKey.get(rec.key);
      if (!isIncoming || isNewerOrEqual(rec, out[idx])) {
        out[idx] = rec;
      }
    } else {
      idxByKey.set(rec.key, out.length);
      out.push(rec);
    }
  };

  for (const t of Array.isArray(existingTargets) ? existingTargets : []) upsert(t, false);
  for (const t of Array.isArray(newTargets) ? newTargets : []) upsert(t, true);

  let capped = out;
  if (out.length > maxTargets) {
    const keepSeqs = new Set(
      [...out]
        .sort((a, b) => b._seq - a._seq)
        .slice(0, maxTargets)
        .map((e) => e._seq)
    );
    capped = out.filter((e) => keepSeqs.has(e._seq));
  }

  return capped.map(({ _seq, ...publicFields }) => publicFields);
}

function isSameComparatorGroup(opA, opB) {
  const norm = (op) => (op === '≥' ? '>=' : op === '≤' ? '<=' : op);
  return norm(opA) === norm(opB);
}

function goalContainsTargetConstraint(goal, target) {
  if (!goal || !target?.text) return false;
  const normGoal = String(goal).replace(/\s+/g, '');
  const normText = String(target.text).replace(/\s+/g, '');
  if (normText && normGoal.includes(normText)) return true;

  const targetConstraint = findTargetConstraintMatch(target.text);
  if (!targetConstraint || !targetConstraint.num) return false;

  const parsedUnits = splitClauseIntoTargetUnits(goal)
    .map(parseClauseQuantitativeTarget)
    .filter(Boolean);
  return parsedUnits.some(
    (pg) =>
      pg.key === target.key &&
      pg.constraint.num === targetConstraint.num &&
      isSameComparatorGroup(pg.constraint.op, targetConstraint.op) &&
      pg.constraint.unit === targetConstraint.unit
  );
}

/**
 * Updates stale numeric constraints matching active `pinnedTargets` keys inside `baseGoal`
 * and appends any missing quantitative constraints within `maxLen` without truncating targets.
 */
export function applyPinnedTargetsToGoal(baseGoal, activeTargets = [], { maxLen = 260 } = {}) {
  const targets = Array.isArray(activeTargets) ? activeTargets.filter((t) => t && t.text) : [];
  let working = String(baseGoal || '').trim();
  if (targets.length === 0) return working;

  const byKey = new Map(targets.map((t) => [t.key, t]));
  // Replace stale constraints inside baseGoal clauses that share the same normalized key
  if (working) {
    const parts = working.split(/([。！？!?；;，,、\n]+)/);
    for (let i = 0; i < parts.length; i += 2) {
      let seg = parts[i];
      if (!seg) continue;
      const units = splitClauseIntoTargetUnits(seg);
      for (const unit of units) {
        const parsed = parseClauseQuantitativeTarget(unit);
        if (!parsed) continue;
        const active = byKey.get(parsed.key);
        if (!active) continue;
        const activeC = findTargetConstraintMatch(active.text);
        if (!activeC) continue;
        if (parsed.constraint.num !== activeC.num || parsed.constraint.op !== activeC.op) {
          const updatedUnit = `${unit.slice(0, parsed.constraint.index)}${activeC.rawSpan}${unit.slice(parsed.constraint.end)}`;
          seg = seg.replace(unit, updatedUnit);
        }
      }
      parts[i] = seg;
    }
    working = parts.join('').trim();
  }

  const missing = [];
  for (const t of targets) {
    if (!goalContainsTargetConstraint(working, t)) {
      missing.push(t.text);
    }
  }
  if (missing.length === 0) {
    return sanitizeUntrustedSummaryBlock(redactSensitiveText(working), maxLen);
  }

  const suffixText = missing.join('; ');
  if (!working) {
    return sanitizeUntrustedSummaryBlock(redactSensitiveText(suffixText), maxLen);
  }

  const bracketed = ` [${suffixText}]`;
  const maxBaseLen = Math.max(32, maxLen - bracketed.length);
  const trimmedBase =
    working.length > maxBaseLen ? truncateAtNaturalBoundary(working, maxBaseLen) : working;
  return sanitizeUntrustedSummaryBlock(redactSensitiveText(`${trimmedBase}${bracketed}`), maxLen);
}
