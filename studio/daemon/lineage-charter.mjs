/**
 * Pure-v4 Lineage Anchor Store, Fork-Tip Topology & Handoff Context Engine
 * (`studio/daemon/lineage-charter.mjs`):
 * - Maintains fork-safe `<stateDir>/lineage-v4/<cid>--<wtHash>.json` (schema v4 only)
 *   with monotonic CAS versioned single-writer serialization and same-cid sibling merging.
 * - Resolves multi-hop `handoff-lineage.json` chains (`rootCid -> ... -> tipCid`) and
 *   collects chain-wide `brain/<hopCid>/*.md` artifacts.
 * - Performs bounded tail scanning (never reading CoT / `thinking` — Invariant I12) for
 *   `DISCUSS_PENDING` vs `EXECUTING` handoff phase classification and linked sub-worktree discovery.
 * - Coordinates v4 verified anchors (`user_veto`, `verified_dead_end`, `quant_anchor`),
 *   72h Repo Pitfall Radar, and post-compaction re-anchor receipts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJsonOrFallback, writeAtomicUtf8 } from '../../core/daemon/env.mjs';
import { findGitRootsNoSpawn, resolveGitWorktreeRootFromPath } from '../../core/shared/git-paths.mjs';
import { getSafeCid } from '../../core/shared/proto-wire.mjs';
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import { parseTranscriptLine, transcriptPaths } from '../../core/shared/transcript.mjs';
import { stripHallucinatedSystemTail } from '../shared/eos-leak-guard.mjs';
import { resolveHandoffLineageForCid } from './handoff-lineage.mjs';
import { sanitizeUntrustedSummaryBlock, unwrapHandoffUserRequestLines } from './handoff-transcript.mjs';
import {
  CHARTER_SCHEMA_VERSION,
  LINEAGE_V4_DIR_NAME,
  applyPerKindStorageQuotas,
  buildLineageStorageKey,
  buildWorkspaceTruthFast,
  dismissRepoPitfall,
  dismissRepoPitfalls,
  escortRepoPitfallsForChat,
  formatV4WorkingMemoryLines,
  getEscortReceiptsFilePath,
  getLineageV4FilePath,
  listActiveRepoPitfalls,
  normalizeCharterInlineText,
  normalizeWorktreePathForStorage,
  publishPostCompactionReanchorPacket,
  readEscortReceipts,
  readRepoPitfallsSnapshotReadOnly,
  reduceV4ItemsWithRevisions,
  resolveCharterStorageContext,
  syncRepoPitfalls,
  syncV4AnchorsForCharter,
} from './lineage-anchors-v4.mjs';
import {
  MAX_EXPLICIT_MILESTONES,
  MAX_PASSIVE_MILESTONES,
  extractExplicitMilestones,
  extractPassiveMilestones,
  isExplicitMilestone,
  mergeMilestones,
} from './lineage-milestones.mjs';

export {
  CHARTER_SCHEMA_VERSION,
  LINEAGE_V4_DIR_NAME,
  buildLineageStorageKey,
  getLineageV4FilePath,
  normalizeWorktreePathForStorage,
  resolveCharterStorageContext,
} from './lineage-anchors-v4.mjs';

const MAX_FORWARD_HOPS = 16;
const MAX_DISMISSED_IDS = 128;
const MAX_DISMISSED_STATEMENTS = 24;
const MAX_CHAIN_ARTIFACTS = 12;
const CHARTER_PREVIEW_CACHE_MAX = 64;
const HEAD_GOAL_SCAN_BYTES = 96 * 1024;
const TAIL_HANDOFF_SCAN_BYTES = 256 * 1024;
const VALID_PHASE_OVERRIDES = new Set(['', 'DISCUSS_PENDING', 'EXECUTING']);

const EDIT_AND_PATH_TOOLS = new Set([
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content',
  'multi_replace_file_content', 'read_file', 'run_command',
]);
const SYNTHETIC_HANDOFF_HEADER_RE = /^#\s*(?:Milestone Continuation|Fork\s*&\s*Race Contender Assignment)\b/i;
const SYNTHETIC_SYSTEM_INPUT_RE = /^(?:\[(?:Message|board|plan review|MAGA\b|AGY Studio\b)|The following is a <SYSTEM_MESSAGE>)/i;
const STATUS_POLL_NOISE_RE = /^(?:\/compact\b|查询进度[。！!？?]*|看下进度[。！!？?]*|看看进度[。！!？?]*|检查进度[。！!？?]*|现在什么进度[？?]*|跑完了吗[？?]*|check\s+(?:progress|status)\.?|status\s*\??)$/i;
const EXPLICIT_EXEC_APPROVAL_RE =
  /(?:同意|按推荐|选择推荐|开始(?:落地|执行|做|跑|实现)?|直接(?:做|改|跑|合入|部署|落地)|先做|继续(?:执行|推进)?|照这个来|按方案\s*[A-D1-4]|选\s*[A-D1-4]|go ahead|proceed|ship it|approved|let['’]?s do|implement)/i;
const ASSISTANT_PENDING_PROPOSAL_RE =
  /(?:需要你(?:拍板|确认|决定|选择)|请(?:确认|选择|拍板|告知)|是否同意|你更倾向于|等待你(?:确认|拍板|回复)|待(?:你)?拍板|(?:方案|选项)\s*[A-C1-3]\s*[：:·(（]|Wave\s*1[AB]\b|Option\s+[A-C1-3]\b|Which\s+(?:option|approach)|Would\s+you\s+like\s+me\s+to|Please\s+confirm\s+whether)/i;

const charterWriteQueues = new Map();
const charterPreviewCache = new Map(); // charterFile -> { charterFileStamp, sourceStamp, preview }

function readFileStampSync(filePath) {
  if (!filePath) return '';
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    return st && st.isFile() ? `${st.size}:${st.mtimeMs}` : '';
  } catch {
    return '';
  }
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

function isLearnPivotV4Item(it) {
  return Boolean(
    it && typeof it === 'object' && (it.source === 'learn_pivot' || (typeof it.id === 'string' && it.id.trim().startsWith('v4:pivot:')))
  );
}

/* ---------- Serialization & Versioned CAS Persistence ---------- */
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
      if (charterWriteQueues.get(key) === tail) charterWriteQueues.delete(key);
    }
  });
}

export function writeVersionedCharterDocSync(
  charterFile,
  nextDoc,
  { expectedVersion = undefined, expectedRevision = undefined } = {}
) {
  const diskRaw = readJsonOrFallback(charterFile, null);
  const diskValid = Boolean(diskRaw && typeof diskRaw === 'object' && diskRaw.schema === CHARTER_SCHEMA_VERSION);
  const diskVersion = diskValid && Number.isFinite(Number(diskRaw.version)) ? Math.max(0, Math.floor(Number(diskRaw.version))) : 0;
  const diskRevision = diskValid && Number.isFinite(Number(diskRaw.revision)) ? Math.max(0, Math.floor(Number(diskRaw.revision))) : 0;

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

  const nextVersion = diskVersion + 1;
  const toPersist = { ...nextDoc, schema: CHARTER_SCHEMA_VERSION, version: nextVersion };
  fs.mkdirSync(path.dirname(charterFile), { recursive: true });
  writeAtomicUtf8(charterFile, `${JSON.stringify(toPersist, null, 2)}\n`);
  return { ok: true, version: nextVersion, revision: Number(toPersist.revision) || 0, doc: toPersist };
}

/* ---------- Pure-v4 Document Normalization & Same-CID Sibling Merge ---------- */
function dedupeIds(arr) {
  const out = [];
  const seen = new Set();
  for (const id of Array.isArray(arr) ? arr : []) {
    const clean = typeof id === 'string' ? id.trim().slice(0, 120) : '';
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return { list: out, set: seen };
}

function listSameCidV4SiblingFiles(stateDir, cidRaw, currentCharterFile = '') {
  const cid = getSafeCid(cidRaw);
  if (!cid || !stateDir) return [];
  const v4Dir = path.join(stateDir, LINEAGE_V4_DIR_NAME);
  let entries;
  try {
    entries = fs.readdirSync(v4Dir, { withFileTypes: true });
  } catch {
    return [];
  }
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

function computeSameCidSiblingStamp(stateDir, cidRaw, currentCharterFile = '') {
  const files = listSameCidV4SiblingFiles(stateDir, cidRaw, currentCharterFile);
  if (files.length === 0) return '';
  return files
    .map((fp) => {
      const stamp = readFileStampSync(fp);
      return stamp ? `${path.basename(fp)}:${stamp}` : '';
    })
    .filter(Boolean)
    .join(',');
}

function normalizeDismissedStatements(rawMap) {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return {};
  const entries = [];
  for (const [k, v] of Object.entries(rawMap)) {
    const id = typeof k === 'string' ? k.trim().slice(0, 120) : '';
    const stmt = normalizeCharterInlineText(v, 240);
    if (id && stmt && !id.startsWith('ms:')) entries.push([id, stmt]);
  }
  return Object.fromEntries(entries.slice(-MAX_DISMISSED_STATEMENTS));
}

function recordDismissedStatement(doc, item) {
  if (!doc || !item || typeof item !== 'object') return;
  const id = typeof item.id === 'string' ? item.id.trim().slice(0, 120) : '';
  const stmt = normalizeCharterInlineText(item.statement, 240);
  if (!id || !stmt || id.startsWith('ms:')) return;
  const cur = doc.dismissedStatements && typeof doc.dismissedStatements === 'object' ? { ...doc.dismissedStatements } : {};
  cur[id] = stmt;
  doc.dismissedStatements = normalizeDismissedStatements(cur);
}

function itemMatchesAnyId(item, idSet) {
  if (!item || typeof item !== 'object') return false;
  if (typeof item.id === 'string' && idSet.has(item.id)) return true;
  if (Array.isArray(item.supersededIds) && item.supersededIds.some((sid) => idSet.has(sid))) return true;
  return false;
}

function splitMilestonesByTrack(list) {
  const explicit = [];
  const passive = [];
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || typeof m !== 'object') continue;
    if (isExplicitMilestone(m)) explicit.push(m);
    else passive.push(m);
  }
  return { explicit, passive };
}

function normalizeStoredV4Doc(stored, { cid = '', rootCid = '', tipCid = '', storageKey = '', worktreePath = '' } = {}) {
  const valid = Boolean(stored && typeof stored === 'object' && stored.schema === CHARTER_SCHEMA_VERSION);
  const { list: dismissedIds, set: seenDismissed } = dedupeIds(valid ? stored.dismissedIds : []);
  const { list: resolvedIds, set: seenResolved } = dedupeIds(valid ? stored.resolvedIds : []);
  const blocked = new Set([...seenDismissed, ...seenResolved]);
  const rawV4Items = (valid && Array.isArray(stored.v4Items) ? stored.v4Items : [])
    .filter(
      (it) =>
        it &&
        typeof it === 'object' &&
        typeof it.id === 'string' &&
        it.id.trim() &&
        typeof it.kind === 'string' &&
        !isLearnPivotV4Item(it) &&
        !itemMatchesAnyId(it, blocked)
    )
    .map((it) => ({ ...it }));
  const v4Items = applyPerKindStorageQuotas(rawV4Items);
  const milestones = mergeMilestones(
    [],
    splitMilestonesByTrack(valid && Array.isArray(stored.milestones) ? stored.milestones : []),
    seenDismissed,
    { explicitLimit: MAX_EXPLICIT_MILESTONES, passiveLimit: MAX_PASSIVE_MILESTONES }
  );

  return {
    schema: CHARTER_SCHEMA_VERSION,
    storageKey: storageKey || (valid && typeof stored.storageKey === 'string' ? stored.storageKey : ''),
    cid: cid || (valid && typeof stored.cid === 'string' ? stored.cid : rootCid),
    rootCid,
    tipCid: tipCid || (valid && typeof stored.tipCid === 'string' ? stored.tipCid : cid || rootCid),
    worktreePath: worktreePath || (valid && typeof stored.worktreePath === 'string' ? stored.worktreePath : ''),
    verifiedRepoRoot: valid && typeof stored.verifiedRepoRoot === 'string' ? stored.verifiedRepoRoot : '',
    version: valid && Number.isFinite(Number(stored.version)) ? Math.max(0, Math.floor(Number(stored.version))) : 0,
    revision: valid && Number.isFinite(Number(stored.revision)) ? Math.max(0, Math.floor(Number(stored.revision))) : 0,
    rootUserGoal: valid && typeof stored.rootUserGoal === 'string' ? stored.rootUserGoal : '',
    userGoalOverride: valid && typeof stored.userGoalOverride === 'string' ? stored.userGoalOverride : '',
    userGoalClearedAt: valid && Number(stored.userGoalClearedAt) > 0 ? Math.floor(Number(stored.userGoalClearedAt)) : 0,
    dismissedIds: dismissedIds.slice(-MAX_DISMISSED_IDS),
    resolvedIds: resolvedIds.slice(-MAX_DISMISSED_IDS),
    dismissedStatements: valid ? normalizeDismissedStatements(stored.dismissedStatements) : {},
    v4Items,
    milestones,
    lastAnchorRecordStepIdx:
      valid && Number.isFinite(Number(stored.lastAnchorRecordStepIdx))
        ? Math.max(0, Math.floor(Number(stored.lastAnchorRecordStepIdx)))
        : 0,
    phaseOverride: valid && VALID_PHASE_OVERRIDES.has(stored.phaseOverride) ? stored.phaseOverride : '',
    lastUserEditSummary: valid && typeof stored.lastUserEditSummary === 'string' ? stored.lastUserEditSummary.slice(0, 240) : '',
    cachedStatusPreview: valid && stored.cachedStatusPreview && typeof stored.cachedStatusPreview === 'object' ? stored.cachedStatusPreview : null,
    updatedAtMs: valid && Number(stored.updatedAtMs) > 0 ? Math.floor(Number(stored.updatedAtMs)) : 0,
  };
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
    siblings.push({
      filePath,
      updatedAtMs,
      rankTs: Math.max(updatedAtMs, readMtimeMs(filePath)),
      doc: normalizeStoredV4Doc(raw, { cid, rootCid, tipCid }),
    });
  }
  if (siblings.length === 0) return { merged: false, dirty: false };
  siblings.sort((a, b) => a.rankTs - b.rankTs || a.filePath.localeCompare(b.filePath));
  const snap = () => JSON.stringify([
    doc.v4Items, doc.milestones, doc.dismissedIds, doc.resolvedIds, doc.dismissedStatements,
    doc.lastAnchorRecordStepIdx, doc.userGoalOverride, doc.userGoalClearedAt,
  ]);
  const before = snap();
  const dismissedSet = new Set(doc.dismissedIds);
  const resolvedSet = new Set(doc.resolvedIds);
  const mergedDismissedStatements = { ...(doc.dismissedStatements || {}) };
  let maxStep = Number(doc.lastAnchorRecordStepIdx) || 0;
  const prevDocClearedAt = Number(doc.userGoalClearedAt) || 0;
  let maxClearedAt = prevDocClearedAt;
  const siblingMilestones = [];
  for (const s of siblings) {
    for (const id of s.doc.dismissedIds) dismissedSet.add(id);
    for (const id of s.doc.resolvedIds) resolvedSet.add(id);
    Object.assign(mergedDismissedStatements, s.doc.dismissedStatements || {});
    maxStep = Math.max(maxStep, Number(s.doc.lastAnchorRecordStepIdx) || 0);
    maxClearedAt = Math.max(maxClearedAt, Number(s.doc.userGoalClearedAt) || 0);
    if (Array.isArray(s.doc.milestones)) siblingMilestones.push(...s.doc.milestones);
  }
  const blocked = new Set([...dismissedSet, ...resolvedSet]);
  const combinedV4 = [...doc.v4Items];
  for (const s of siblings) combinedV4.push(...s.doc.v4Items);
  const hasAllEvidenceRef = combinedV4.every((it) => it && typeof it.evidenceRef === 'string' && it.evidenceRef.trim());
  if (hasAllEvidenceRef) {
    doc.v4Items = reduceV4ItemsWithRevisions(combinedV4, { cid, blockedIds: blocked });
  } else {
    const byId = new Map();
    const docTs = Math.max(Number(doc.updatedAtMs) || 0, readMtimeMs(charterFile));
    const upsert = (it, ownerTs) => {
      if (!it?.id || isLearnPivotV4Item(it) || itemMatchesAnyId(it, blocked)) return;
      const prev = byId.get(it.id);
      const itTs = Number(it.createdAtMs) || 0;
      if (!prev || itTs > (Number(prev.item.createdAtMs) || 0) || (itTs === (Number(prev.item.createdAtMs) || 0) && ownerTs >= prev.ownerTs)) {
        byId.set(it.id, { item: { ...it }, ownerTs });
      }
    };
    for (const it of doc.v4Items) upsert(it, docTs);
    for (const s of siblings) for (const it of s.doc.v4Items) upsert(it, s.rankTs);
    doc.v4Items = applyPerKindStorageQuotas([...byId.values()].map((e) => e.item));
  }
  doc.dismissedIds = [...dismissedSet].slice(-MAX_DISMISSED_IDS);
  doc.resolvedIds = [...resolvedSet].slice(-MAX_DISMISSED_IDS);
  doc.dismissedStatements = normalizeDismissedStatements(mergedDismissedStatements);
  doc.milestones = mergeMilestones(doc.milestones, splitMilestonesByTrack(siblingMilestones), dismissedSet, {
    explicitLimit: MAX_EXPLICIT_MILESTONES,
    passiveLimit: MAX_PASSIVE_MILESTONES,
  });
  doc.lastAnchorRecordStepIdx = maxStep;
  doc.userGoalClearedAt = maxClearedAt;
  const newest = siblings[siblings.length - 1];
  const newestGoalSib = [...siblings]
    .reverse()
    .find((s) => s.doc.userGoalOverride && (maxClearedAt === 0 || (Number(s.updatedAtMs) || 0) > maxClearedAt));
  if (!existedOnDisk) {
    if (newest.doc.userGoalOverride && (maxClearedAt === 0 || (Number(newest.updatedAtMs) || 0) > maxClearedAt)) {
      doc.userGoalOverride = newest.doc.userGoalOverride;
    } else if (newest.doc.revision === 0 && newestGoalSib) {
      doc.userGoalOverride = newestGoalSib.doc.userGoalOverride;
    } else {
      doc.userGoalOverride = '';
    }
    if (!doc.rootUserGoal && newest.doc.rootUserGoal) doc.rootUserGoal = newest.doc.rootUserGoal;
  } else if (doc.userGoalOverride && maxClearedAt > prevDocClearedAt && (Number(doc.updatedAtMs) || 0) <= maxClearedAt) {
    doc.userGoalOverride = '';
  } else if (
    newestGoalSib &&
    ((!doc.userGoalOverride && Number(doc.revision || 0) === 0 && maxClearedAt === 0) ||
      newestGoalSib.updatedAtMs > Math.max(Number(doc.updatedAtMs) || 0, maxClearedAt))
  ) {
    doc.userGoalOverride = newestGoalSib.doc.userGoalOverride;
  }
  return { merged: true, dirty: snap() !== before };
}

function loadStoredV4Doc(paths, { cid, rootCid, tipCid, storageKey, charterFile, worktreePath, lineage }) {
  const v4Raw = readJsonOrFallback(charterFile, null);
  if (v4Raw && typeof v4Raw === 'object' && v4Raw.schema === CHARTER_SCHEMA_VERSION) {
    const rawHadPivot = Array.isArray(v4Raw.v4Items) && v4Raw.v4Items.some(isLearnPivotV4Item);
    const doc = normalizeStoredV4Doc(v4Raw, { cid, rootCid, tipCid, storageKey, worktreePath });
    const sib = mergeSameCidV4Siblings(doc, paths?.stateDir, { cid, rootCid, tipCid, charterFile, existedOnDisk: true });
    return { doc, source: 'v4', existedOnDisk: true, dirty: rawHadPivot || sib.dirty };
  }
  const freshSibDoc = normalizeStoredV4Doc(null, { cid, rootCid, tipCid, storageKey, worktreePath });
  if (mergeSameCidV4Siblings(freshSibDoc, paths?.stateDir, { cid, rootCid, tipCid, charterFile, existedOnDisk: false }).merged) {
    return { doc: freshSibDoc, source: 'v4-sibling', existedOnDisk: false, dirty: true };
  }
  const freshDoc = normalizeStoredV4Doc(null, { cid, rootCid, tipCid, storageKey, worktreePath });
  const parentCid = getSafeCid(lineage?.handedOffFrom?.fromCid);
  if (parentCid && parentCid !== cid) {
    const parentKey = buildLineageStorageKey(parentCid, worktreePath);
    const parentRaw = readJsonOrFallback(getLineageV4FilePath(paths.stateDir, parentKey), null);
    if (parentRaw && typeof parentRaw === 'object' && parentRaw.schema === CHARTER_SCHEMA_VERSION) {
      const parentDoc = normalizeStoredV4Doc(parentRaw, { cid: parentCid, rootCid, tipCid: parentCid, storageKey: parentKey, worktreePath });
      freshDoc.rootUserGoal = parentDoc.rootUserGoal;
      freshDoc.userGoalOverride = parentDoc.userGoalOverride;
      freshDoc.userGoalClearedAt = parentDoc.userGoalClearedAt;
      freshDoc.dismissedIds = [...parentDoc.dismissedIds];
      freshDoc.resolvedIds = [...parentDoc.resolvedIds];
      freshDoc.dismissedStatements = { ...(parentDoc.dismissedStatements || {}) };
      freshDoc.v4Items = parentDoc.v4Items.map((it) => ({ ...it }));
    }
  }
  return { doc: freshDoc, source: 'fresh', existedOnDisk: false, dirty: false };
}

/* ---------- Fork-Tip Chain Topology & Brain Artifacts ---------- */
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
    if (!best || fileMtime > bestFileMtime || (fileMtime === bestFileMtime && edgeTs >= bestEdgeTs)) {
      best = edge;
      bestFileMtime = fileMtime;
      bestEdgeTs = edgeTs;
    }
  }
  return best;
}

export function resolveLineageChainTip(rawCid, lineage, { brainDir = '', conversationsDir = '', currentTitle = '', opts = {} } = {}) {
  const cid = getSafeCid(rawCid);
  const cleanCurrentTitle = typeof currentTitle === 'string' ? currentTitle.trim() : '';
  if (!cid) return { rootCid: '', tipCid: '', isAncestorView: false, tipHopChainCids: [], tipHopNodes: [], lineage: null };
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
      tipHopNodes: [{ hopIndex: 0, cid, title: cleanCurrentTitle || cid.slice(0, 8), isCurrent: true }],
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
      const parentEdge = resolveHandoffLineageForCid(effLineage.handedOffFrom.fromCid, effOpts)?.directChildren?.find?.((e) => e?.toCid === cid);
      if (parentEdge?.title) selfTitle = String(parentEdge.title).trim();
    }
    visited.add(cid);
    nodes.push({ hopIndex: nodes.length, cid, title: selfTitle || cid.slice(0, 8), isCurrent: false });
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
      if (curIdx >= 0 && curIdx + 1 < seq.length && syntheticChain[curIdx]?.cid) {
        const nextSyn = syntheticChain[curIdx];
        children = [{ toCid: nextSyn.cid, title: nextSyn.title || '', ts: nextSyn.ts || 0 }];
      }
    }
    const winner = pickNewestForkedChild(children, visited, { brainDir: effBrainDir, conversationsDir: effConversationsDir });
    if (!winner) break;
    visited.add(winner.toCid);
    const title = typeof winner.title === 'string' && winner.title.trim() ? winner.title.trim() : winner.toCid.slice(0, 8);
    nodes.push({ hopIndex: nodes.length, cid: winner.toCid, title, isCurrent: false });
    cursor = winner.toCid;
  }
  if (nodes.length === 0) nodes.push({ hopIndex: 0, cid, title: cleanCurrentTitle || cid.slice(0, 8), isCurrent: true });
  else nodes[nodes.length - 1].isCurrent = true;
  const rootCid = nodes[0].cid;
  const tipCid = nodes[nodes.length - 1].cid;
  return { rootCid, tipCid, isAncestorView: cid !== tipCid, tipHopChainCids: nodes.map((n) => n.cid), tipHopNodes: nodes, lineage: effLineage };
}

function collectChainBrainArtifacts(brainDir, hopCids) {
  if (!brainDir || !Array.isArray(hopCids) || hopCids.length === 0) return [];
  const byName = new Map();
  for (let hopIdx = 0; hopIdx < hopCids.length; hopIdx += 1) {
    const hCid = hopCids[hopIdx];
    const convDir = path.join(brainDir, hCid);
    let entries;
    try {
      entries = fs.readdirSync(convDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.md') || ent.name.startsWith('.')) continue;
      const fullPath = path.join(convDir, ent.name);
      try {
        const st = fs.statSync(fullPath);
        const prev = byName.get(ent.name);
        if (!prev || st.mtimeMs >= prev.mtimeMs) {
          byName.set(ent.name, { name: ent.name, path: fullPath, bytes: st.size, mtimeMs: st.mtimeMs, hopCid: hCid, hopIndex: hopIdx });
        }
      } catch {}
    }
  }
  return Array.from(byName.values())
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
    .slice(0, MAX_CHAIN_ARTIFACTS);
}

/* ---------- Bounded Transcript Head/Tail Scan (Zero CoT — Invariant I12) ---------- */
function stripHandoffPromptToUserFocus(rawReq) {
  const text = String(rawReq || '').trim();
  if (!text) return '';
  if (!SYNTHETIC_HANDOFF_HEADER_RE.test(text)) return text;
  const hdrMatches = [...text.matchAll(/^##\s+Next Instruction\b[^\n]*(?:\n|$)/gim)];
  if (hdrMatches.length === 0) return '';
  const afterHdr = text.slice((hdrMatches[hdrMatches.length - 1].index || 0) + hdrMatches[hdrMatches.length - 1][0].length).trim();
  if (!afterHdr || /continue directly with the unfinished next step|wait for my next instruction|summarize the pending options/i.test(afterHdr)) {
    return '';
  }
  return afterHdr.replace(/^Verify repository ground truth[^\n]*\n?/i, '').trim();
}

function parseCoalescedJsonlSteps(lines) {
  const steps = [];
  const userSlotByStepIdx = new Map();
  for (const line of lines) {
    const step = parseTranscriptLine(line);
    if (!step) continue;
    if (step.type === 'USER_INPUT' && Number.isInteger(step.step_index) && step.step_index >= 0) {
      const prevSlot = userSlotByStepIdx.get(step.step_index);
      if (prevSlot !== undefined) {
        steps[prevSlot] = step;
        continue;
      }
      userSlotByStepIdx.set(step.step_index, steps.length);
    }
    steps.push(step);
  }
  return steps;
}

function readRootHopFirstGoal(rootTranscriptPath) {
  if (!rootTranscriptPath || !fs.existsSync(rootTranscriptPath)) return '';
  let st;
  try {
    st = fs.statSync(rootTranscriptPath);
  } catch {
    return '';
  }
  if (!st.isFile() || st.size <= 0) return '';
  const fd = fs.openSync(rootTranscriptPath, 'r');
  try {
    const headLen = Math.min(st.size, HEAD_GOAL_SCAN_BYTES);
    const buf = Buffer.allocUnsafe(headLen);
    const n = fs.readSync(fd, buf, 0, headLen, 0);
    if (n <= 0) return '';
    for (const step of parseCoalescedJsonlSteps(buf.subarray(0, n).toString('utf8').split(/\r?\n/).filter(Boolean))) {
      if ((step.source === 'USER_EXPLICIT' || step.source === 'USER') && step.type === 'USER_INPUT') {
        const raw = unwrapHandoffUserRequestLines(step.content);
        if (!raw || STATUS_POLL_NOISE_RE.test(raw) || SYNTHETIC_SYSTEM_INPUT_RE.test(raw)) continue;
        const clean = stripHandoffPromptToUserFocus(raw).replace(/\s+/g, ' ').trim();
        if (clean) return sanitizeUntrustedSummaryBlock(redactSensitiveText(clean), 900);
      }
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
  return '';
}

export function scanTailHandoffSignals(transcriptPath) {
  const result = { lastSubstantiveUser: null, lastSubstantiveAssistant: null, observedPaths: [] };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return result;
  let st;
  try {
    st = fs.statSync(transcriptPath);
  } catch {
    return result;
  }
  if (!st.isFile() || st.size <= 0) return result;
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    const readStart = Math.max(0, st.size - TAIL_HANDOFF_SCAN_BYTES);
    const buf = Buffer.allocUnsafe(st.size - readStart);
    const n = fs.readSync(fd, buf, 0, buf.length, readStart);
    if (n <= 0) return result;
    const slice = buf.subarray(0, n);
    const startIdx = readStart > 0 ? slice.indexOf(0x0a) + 1 : 0;
    if (readStart > 0 && startIdx <= 0) return result;
    const lines = slice.subarray(startIdx).toString('utf8').split(/\r?\n/).filter(Boolean);
    for (const step of parseCoalescedJsonlSteps(lines)) {
      const stepIdx = Number(step.step_index) || 0;
      if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE') {
        const rawContent = typeof step.content === 'string' ? step.content : '';
        const content = rawContent ? stripHallucinatedSystemTail(rawContent).trim() : '';
        if (content) result.lastSubstantiveAssistant = { stepIdx, text: content };
        if (Array.isArray(step.tool_calls)) {
          for (const tc of step.tool_calls) {
            if (!tc || !EDIT_AND_PATH_TOOLS.has(tc.name)) continue;
            const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
            const p = args.Path || args.TargetFile || args.path || args.Cwd || args.cwd || '';
            if (typeof p === 'string' && (path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p))) {
              result.observedPaths.push(p);
            } else if (tc.name === 'run_command') {
              const cmdStr = String(args.CommandLine || args.command || '');
              const cdMatch = cmdStr.match(
                /(?:^|[\s;&|])cd(?:\s+\/[dD])?\s+(?:"((?:\/|[A-Za-z]:[\\/])[^"\r\n;]+)"|'((?:\/|[A-Za-z]:[\\/])[^'\r\n;]+)'|((?:\/|[A-Za-z]:[\\/])[^"'\s;&|\r\n]+))/
              );
              const cdPath = (cdMatch?.[1] || cdMatch?.[2] || cdMatch?.[3] || '').trim();
              if (cdPath) result.observedPaths.push(cdPath);
            }
          }
        }
      } else if ((step.source === 'USER_EXPLICIT' || step.source === 'USER') && step.type === 'USER_INPUT') {
        const raw = unwrapHandoffUserRequestLines(step.content);
        if (!raw || STATUS_POLL_NOISE_RE.test(raw) || SYNTHETIC_SYSTEM_INPUT_RE.test(raw)) continue;
        const cleanReq = stripHandoffPromptToUserFocus(raw).replace(/\s+/g, ' ').trim();
        if (!cleanReq || STATUS_POLL_NOISE_RE.test(cleanReq)) continue;
        const redacted = sanitizeUntrustedSummaryBlock(redactSensitiveText(cleanReq), 420);
        if (redacted) result.lastSubstantiveUser = { stepIdx, text: redacted };
      }
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
  return result;
}

export function classifyHandoffPhase({ cleanNextStep = '', waitForInput = false, lastUser = null, lastAssistant = null } = {}) {
  if (waitForInput === true) return 'DISCUSS_PENDING';
  if (String(cleanNextStep || '').trim()) return 'EXECUTING';
  if (!lastAssistant?.text) return 'EXECUTING';
  if (lastUser && Number(lastUser.stepIdx) > Number(lastAssistant.stepIdx)) {
    if (EXPLICIT_EXEC_APPROVAL_RE.test(lastUser.text) || !/\?|？/.test(lastUser.text)) return 'EXECUTING';
  }
  const tail = String(lastAssistant.text).slice(-1600);
  if (ASSISTANT_PENDING_PROPOSAL_RE.test(tail)) return 'DISCUSS_PENDING';
  const trimmedLines = tail
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^\[Open the Swarm UI\]/i.test(l));
  const lastLine = trimmedLines[trimmedLines.length - 1] || '';
  if (/[？?]\s*$/.test(lastLine) && !/^https?:\/\//i.test(lastLine) && lastLine.length >= 8) {
    return 'DISCUSS_PENDING';
  }
  return 'EXECUTING';
}

/* ---------- Preview Stamp & LRU Cache ---------- */
export function computeCharterSourceStamp(cidRaw, paths, { gitRoots = null, worktreePath = '', charterFile = '' } = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !paths?.stateDir || !paths?.brainDir) return { sourceStamp: '', charterFileStamp: '' };
  const resolvedFile = charterFile || resolveCharterStorageContext(cid, paths, { gitRoots, worktreePath }).charterFile;
  const txFull = transcriptPaths(cid, { brainDir: paths.brainDir })?.full || '';
  const linFile = path.join(paths.stateDir, 'handoff-lineage.json');
  const wtFile = path.join(paths.stateDir, 'conv-worktrees', `${cid}.json`);
  const recFile = getEscortReceiptsFilePath(cid, paths.stateDir);
  const dbFile = paths.conversationsDir ? path.join(paths.conversationsDir, `${cid}.db`) : '';
  const sibStamp = computeSameCidSiblingStamp(paths.stateDir, cid, resolvedFile);
  const sourceStamp = `${readFileStampSync(txFull)}|${readFileStampSync(linFile)}|${readFileStampSync(wtFile)}|${readFileStampSync(recFile)}|${readFileStampSync(dbFile)}|${readFileStampSync(dbFile ? `${dbFile}-wal` : '')}|${sibStamp}`;
  return { sourceStamp, charterFileStamp: readFileStampSync(resolvedFile) };
}

function setCachedCharterPreview(charterFile, { charterFileStamp, sourceStamp, preview }) {
  if (!charterFile || !charterFileStamp || !preview) return;
  if (charterPreviewCache.size >= CHARTER_PREVIEW_CACHE_MAX && !charterPreviewCache.has(charterFile)) {
    const oldest = charterPreviewCache.keys().next().value;
    if (oldest !== undefined) charterPreviewCache.delete(oldest);
  }
  charterPreviewCache.delete(charterFile);
  charterPreviewCache.set(charterFile, { charterFileStamp, sourceStamp, preview });
}

export function hasStoredCharterForCid(cidRaw, paths, { gitRoots = null, worktreePath = '' } = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !paths?.stateDir) return false;
  const ctx = resolveCharterStorageContext(cid, paths, { gitRoots, worktreePath });
  if (ctx.charterFile && fs.existsSync(ctx.charterFile)) return true;
  return Boolean(computeSameCidSiblingStamp(paths.stateDir, cid, ctx.charterFile));
}

export function readCachedLineageCharterPreview(cidRaw, paths, { gitRoots = null, worktreePath = '' } = {}) {
  const ctx = resolveCharterStorageContext(cidRaw, paths, { gitRoots, worktreePath });
  if (!ctx.cid || !ctx.charterFile || !paths?.brainDir) {
    return { hit: false, fresh: false, preview: null, ...ctx, sourceStamp: '' };
  }
  const { sourceStamp, charterFileStamp } = computeCharterSourceStamp(ctx.cid, paths, {
    gitRoots,
    worktreePath: ctx.worktreePath,
    charterFile: ctx.charterFile,
  });
  if (!charterFileStamp) {
    charterPreviewCache.delete(ctx.charterFile);
    return { hit: false, fresh: false, preview: null, ...ctx, sourceStamp };
  }
  const cached = charterPreviewCache.get(ctx.charterFile);
  if (cached && cached.charterFileStamp === charterFileStamp) {
    charterPreviewCache.delete(ctx.charterFile);
    charterPreviewCache.set(ctx.charterFile, cached);
    return { hit: true, fresh: cached.sourceStamp === sourceStamp, preview: cached.preview, ...ctx, sourceStamp };
  }
  const diskDoc = readJsonOrFallback(ctx.charterFile, null);
  if (
    diskDoc &&
    diskDoc.schema === CHARTER_SCHEMA_VERSION &&
    !(Array.isArray(diskDoc.v4Items) && diskDoc.v4Items.some(isLearnPivotV4Item)) &&
    diskDoc.cachedStatusPreview &&
    typeof diskDoc.cachedStatusPreview === 'object'
  ) {
    const preview = diskDoc.cachedStatusPreview;
    const savedStamp = typeof preview.sourceStamp === 'string' ? preview.sourceStamp : '';
    setCachedCharterPreview(ctx.charterFile, { charterFileStamp, sourceStamp: savedStamp, preview });
    return { hit: true, fresh: savedStamp === sourceStamp, preview, ...ctx, sourceStamp };
  }
  return { hit: false, fresh: false, preview: null, ...ctx, sourceStamp };
}

/* ---------- Result Projection & ViewModel ---------- */
function buildCachedPreviewPayload(res, gitRoots, sourceStamp) {
  return {
    phase: res.phase || 'EXECUTING',
    docDrifts: [],
    summary: res.summary || null,
    activeSubWorktree: res.activeSubWorktree?.topLevel ? { topLevel: res.activeSubWorktree.topLevel } : null,
    activeWorktreeRoot: res.activeSubWorktree?.topLevel || gitRoots?.topLevel || '',
    workspaceTruth: res.workspaceTruth || null,
    sourceStamp: sourceStamp || '',
  };
}

function charterResultToSummaryAndView(cid, c, gitRoots = null) {
  const rootGoalText = c.effectiveGoal || c.rootUserGoal || '';
  const v4Items = Array.isArray(c.v4Items) ? c.v4Items : [];
  const milestones = Array.isArray(c.milestones) ? c.milestones : [];
  const v4ItemCount = v4Items.length;
  const vetoCount = v4Items.filter((it) => it?.kind === 'user_veto').length;
  const deadEndCount = v4Items.filter((it) => it?.kind === 'verified_dead_end').length;
  const quantAnchorCount = v4Items.filter((it) => it?.kind === 'quant_anchor').length;
  const agreementCount = vetoCount + quantAnchorCount;
  const milestoneCount = milestones.length;
  const milestoneDoneCount = milestones.filter((m) => m?.status === 'done').length;
  const latestReceipt = c.latestReceipt || null;
  const repoPitfalls = Array.isArray(c.repoPitfalls) ? c.repoPitfalls : [];
  const hopCount = c.hopChainCids?.length || 1;
  const hasSignal = Boolean(v4ItemCount > 0 || milestoneCount > 0 || latestReceipt || hopCount >= 2 || c.hasUserEdits);
  const summary = {
    schema: CHARTER_SCHEMA_VERSION,
    rootCid: c.rootCid,
    tipCid: c.tipCid || cid,
    isAncestorView: Boolean(c.isAncestorView),
    cid,
    storageKey: c.storageKey || '',
    version: Number(c.version) || 0,
    revision: c.revision || 0,
    hopIndex: c.hopIndex || 0,
    hopCount,
    rootGoal: rootGoalText.length > 140 ? `${rootGoalText.slice(0, 139)}…` : rootGoalText,
    artifactCount: (c.chainArtifacts || []).length,
    phase: c.phase || 'EXECUTING',
    hasUserEdits: Boolean(c.hasUserEdits),
    v4ItemCount,
    vetoCount,
    deadEndCount,
    quantAnchorCount,
    agreementCount,
    milestoneCount,
    milestoneDoneCount,
    latestReceipt,
    repoPitfallCount: repoPitfalls.length,
    hasSignal,
  };
  const view = {
    schema: CHARTER_SCHEMA_VERSION,
    rootCid: c.rootCid,
    tipCid: c.tipCid || cid,
    isAncestorView: Boolean(c.isAncestorView),
    cid,
    storageKey: c.storageKey || '',
    worktreePath: c.worktreePath || '',
    version: Number(c.version) || 0,
    revision: c.revision || 0,
    hopIndex: c.hopIndex || 0,
    hopNodes: c.hopNodes || [],
    rootGoal: c.rootUserGoal || '',
    userGoalOverride: c.userGoalOverride || '',
    effectiveGoal: rootGoalText,
    phase: c.phase || 'EXECUTING',
    activeWorktreeRoot: c.activeSubWorktree?.topLevel || gitRoots?.topLevel || '',
    chainArtifacts: c.chainArtifacts || [],
    docDrifts: [],
    lastUserEditSummary: c.lastUserEditSummary || '',
    v4Items,
    milestones,
    latestReceipt,
    receipts: Array.isArray(c.receipts) ? c.receipts : [],
    repoPitfalls,
    workspaceTruth: c.workspaceTruth || null,
  };
  return { summary, view };
}

function pickNewestActiveExplicitMilestone(milestones) {
  const list = Array.isArray(milestones) ? milestones : [];
  let best = null;
  let bestStep = -1;
  let bestTs = -1;
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (!m || m.source !== 'milestone_record' || m.status !== 'active') continue;
    const step = Number.isFinite(Number(m.stepIdx)) ? Number(m.stepIdx) : i;
    const ts = Number.isFinite(Number(m.updatedAtMs)) ? Number(m.updatedAtMs) : 0;
    if (!best || step > bestStep || (step === bestStep && ts >= bestTs)) {
      best = m;
      bestStep = step;
      bestTs = ts;
    }
  }
  return best;
}

export function filterEscortReceiptByActiveState(
  receipt,
  blockedV4Ids,
  activePitfallIds = null,
  { dismissedPitfallIds = null, expiredPitfallIds = null } = {}
) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null;
  const blocked = blockedV4Ids instanceof Set ? blockedV4Ids : new Set(Array.isArray(blockedV4Ids) ? blockedV4Ids : []);
  const dismissedPitfalls = dismissedPitfallIds instanceof Set ? dismissedPitfallIds : new Set(Array.isArray(dismissedPitfallIds) ? dismissedPitfallIds : []);
  const expiredPitfalls = expiredPitfallIds instanceof Set ? expiredPitfallIds : new Set(Array.isArray(expiredPitfallIds) ? expiredPitfallIds : []);
  const isRepoEscort =
    receipt.type === 'escort_injected' ||
    receipt.kind === 'escort_injected' ||
    receipt.kind === 'repo_escort' ||
    Boolean(receipt.escortRevision);
  if (!Array.isArray(receipt.items) || receipt.items.length === 0) return receipt;
  const filteredItems = receipt.items.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    const itemId = typeof item.id === 'string' ? item.id.trim() : '';
    if (itemMatchesAnyId(item, blocked)) return false;
    if (isRepoEscort && itemId) {
      if (dismissedPitfalls.has(itemId) || expiredPitfalls.has(itemId)) return false;
      if (dismissedPitfallIds === null && expiredPitfallIds === null && activePitfallIds instanceof Set && !activePitfallIds.has(itemId)) {
        return false;
      }
    }
    return true;
  });
  if (filteredItems.length === 0) return null;
  return {
    ...receipt,
    items: filteredItems,
    itemCount: filteredItems.length,
    count: filteredItems.length,
  };
}

function finalizeCharterResult({
  cid, rootCid, tipCid, isAncestorView, hopIndex, hopChainCids, hopNodes, tipHopNodes,
  storageKey, worktreePath, doc, paths, gitRoots, activeSubWorktree, lastUser, lastAssistant,
  cleanNextStep = '', waitForInput = false, opts = {},
}) {
  const dismissedSet = new Set(doc.dismissedIds);
  const resolvedSet = new Set(Array.isArray(doc.resolvedIds) ? doc.resolvedIds : []);
  const blocked = new Set([...dismissedSet, ...resolvedSet]);
  const v4Items = (Array.isArray(doc.v4Items) ? doc.v4Items : []).filter(
    (it) => it && it.id && !itemMatchesAnyId(it, blocked)
  );
  const milestones = (Array.isArray(doc.milestones) ? doc.milestones : []).filter(
    (m) => m && m.id && !dismissedSet.has(m.id)
  );
  const nowMs = Number(opts?.now) > 0 ? Math.floor(Number(opts.now)) : Date.now();
  const escortReceipts = readEscortReceipts(cid, paths);
  const effectiveGitRoots = activeSubWorktree || gitRoots;
  const effectiveRepoRoot =
    activeSubWorktree?.mainRoot ||
    gitRoots?.mainRoot ||
    activeSubWorktree?.topLevel ||
    gitRoots?.topLevel ||
    worktreePath ||
    doc.verifiedRepoRoot ||
    '';
  const repoPitfalls = effectiveRepoRoot
    ? listActiveRepoPitfalls(effectiveRepoRoot, paths, { excludeCid: cid, now: nowMs })
    : [];
  const pitfallSnap = effectiveRepoRoot
    ? readRepoPitfallsSnapshotReadOnly(effectiveRepoRoot, paths, { now: nowMs })
    : null;
  const dismissedPitfallIds = new Set(Array.isArray(pitfallSnap?.dismissedIds) ? pitfallSnap.dismissedIds : []);
  const expiredPitfallIds = new Set(
    (Array.isArray(pitfallSnap?.rawItems) ? pitfallSnap.rawItems : [])
      .filter((it) => it?.id && nowMs > Number(it.expiresAtMs || 0))
      .map((it) => String(it.id))
  );
  const activePitfallIds = new Set(repoPitfalls.map((p) => p?.id).filter(Boolean));
  const filteredReceipts = (Array.isArray(escortReceipts.receipts) ? escortReceipts.receipts : [])
    .map((r) => filterEscortReceiptByActiveState(r, blocked, activePitfallIds, { dismissedPitfallIds, expiredPitfallIds }))
    .filter(Boolean);
  const latestReceipt =
    filteredReceipts.length > 0
      ? filteredReceipts[filteredReceipts.length - 1]
      : filterEscortReceiptByActiveState(escortReceipts.latestReceipt, blocked, activePitfallIds, { dismissedPitfallIds, expiredPitfallIds });
  const workspaceTruth = buildWorkspaceTruthFast(effectiveGitRoots, worktreePath, opts?.workspaceTruth || null);
  const effectiveGoal = doc.userGoalOverride || doc.rootUserGoal || '';
  const chainArtifacts = collectChainBrainArtifacts(paths.brainDir, hopChainCids);
  const phase =
    doc.phaseOverride && !cleanNextStep && waitForInput !== true
      ? doc.phaseOverride
      : classifyHandoffPhase({ cleanNextStep, waitForInput, lastUser, lastAssistant });
  const hasUserEdits = Boolean(doc.revision > 0 || doc.userGoalOverride || doc.phaseOverride);

  const charterSections = [];
  if (effectiveGoal) {
    const goalLabel = doc.userGoalOverride ? 'Authoritative Root Goal (User-Edited, ' : 'Original Root Goal (';
    charterSections.push(`- **${goalLabel}Hop 0 \`${rootCid.slice(0, 8)}\`)**: ${effectiveGoal.slice(0, 260)}`);
  }
  if (hopIndex > 0) {
    charterSections.push(`- **Lineage Depth**: Hop ${hopIndex + 1} (Root \`${rootCid.slice(0, 8)}\` -> Current \`${cid.slice(0, 8)}\`)`);
  }
  if (activeSubWorktree?.topLevel) {
    charterSections.push(`- **Active Sub-Worktree (Use This Path, Not Primary Checkout)**: \`${activeSubWorktree.topLevel}\``);
  }
  const v4Lines = formatV4WorkingMemoryLines(v4Items);
  if (v4Lines.length > 0) {
    charterSections.push(
      `- **Verified Working Memory (Advisory — Explicit User Instructions Take Precedence)**:\n${v4Lines.map((l) => `  ${l}`).join('\n')}`
    );
  }

  const res = {
    schema: CHARTER_SCHEMA_VERSION,
    storageKey,
    worktreePath,
    cid,
    rootCid,
    tipCid,
    isAncestorView,
    hopIndex,
    hopChainCids,
    hopNodes,
    tipHopNodes,
    rootUserGoal: doc.rootUserGoal,
    userGoalOverride: doc.userGoalOverride || '',
    effectiveGoal,
    version: Number(doc.version) || 0,
    revision: doc.revision,
    phase,
    activeSubWorktree,
    chainArtifacts,
    docDrifts: [],
    lastUserEditSummary: doc.lastUserEditSummary,
    hasUserEdits,
    v4Items,
    milestones,
    latestReceipt,
    receipts: filteredReceipts,
    repoPitfalls,
    workspaceTruth,
    charterMarkdown: charterSections.join('\n').slice(0, 6000),
  };
  res.summary = charterResultToSummaryAndView(cid, res, gitRoots).summary;
  return res;
}

function buildLineageCharterInternal(
  cidRaw,
  paths,
  { gitRoots = null, cleanNextStep = '', waitForInput = false, persist = true, currentTitle = '', opts = {} } = {}
) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !paths?.stateDir || !paths?.brainDir) {
    const emptyNodes = cid ? [{ hopIndex: 0, cid, title: cid.slice(0, 8), isCurrent: true }] : [];
    return {
      res: {
        schema: CHARTER_SCHEMA_VERSION,
        storageKey: '', worktreePath: '', cid: cid || '', rootCid: cid || '', tipCid: cid || '',
        isAncestorView: false, hopIndex: 0, hopChainCids: cid ? [cid] : [], hopNodes: emptyNodes, tipHopNodes: emptyNodes,
        rootUserGoal: '', userGoalOverride: '', effectiveGoal: '', version: 0, revision: 0,
        phase: waitForInput ? 'DISCUSS_PENDING' : 'EXECUTING', activeSubWorktree: null, chainArtifacts: [], docDrifts: [],
        lastUserEditSummary: '', hasUserEdits: false, v4Items: [], milestones: [], latestReceipt: null, receipts: [], repoPitfalls: [],
        workspaceTruth: null, charterMarkdown: '',
      },
      internal: null,
    };
  }

  const baseOpts = opts && typeof opts === 'object' ? opts : {};
  const lineageOpts = baseOpts.stateDir ? baseOpts : { ...baseOpts, stateDir: paths.stateDir };
  const lineage = baseOpts.lineageChain !== undefined ? baseOpts.lineageChain : resolveHandoffLineageForCid(cid, lineageOpts);
  const chainTip = resolveLineageChainTip(cid, lineage, {
    brainDir: paths.brainDir,
    conversationsDir: paths.conversationsDir || baseOpts.conversationsDir || '',
    currentTitle,
    opts: lineageOpts,
  });
  const rootCid = chainTip.rootCid || cid;
  const tipCid = chainTip.tipCid || cid;
  const isAncestorView = Boolean(chainTip.isAncestorView);
  const hopChainCids = chainTip.tipHopChainCids?.length > 0 ? chainTip.tipHopChainCids : [cid];
  const tipHopNodes =
    chainTip.tipHopNodes?.length > 0
      ? chainTip.tipHopNodes
      : [{ hopIndex: 0, cid, title: currentTitle || cid.slice(0, 8), isCurrent: true }];
  const hopNodes = tipHopNodes.map((n) => ({ ...n, isCurrent: n.cid === cid, isTip: n.cid === tipCid }));
  const viewedIdx = tipHopNodes.findIndex((n) => n.cid === cid);
  const hopIndex = viewedIdx >= 0 ? viewedIdx : Math.max(0, (lineage?.ancestors || []).length);

  const storage = resolveCharterStorageContext(cid, paths, { gitRoots, worktreePath: baseOpts.worktreePath || '' });
  const loaded = loadStoredV4Doc(paths, {
    cid, rootCid, tipCid, storageKey: storage.storageKey, charterFile: storage.charterFile, worktreePath: storage.worktreePath, lineage,
  });
  const doc = loaded.doc;
  let dirty = Boolean(loaded.dirty);

  if (!doc.rootUserGoal) {
    const rootGoal = readRootHopFirstGoal(transcriptPaths(rootCid, { brainDir: paths.brainDir })?.full);
    if (rootGoal) {
      doc.rootUserGoal = rootGoal;
      dirty = true;
    }
  }

  const tail = !isAncestorView ? scanTailHandoffSignals(transcriptPaths(cid, { brainDir: paths.brainDir })?.full) : {
    lastSubstantiveUser: null, lastSubstantiveAssistant: null, observedPaths: [],
  };
  let activeSubWorktree = null;
  const convWt = readJsonOrFallback(path.join(paths.stateDir, 'conv-worktrees', `${cid}.json`), null);
  if (convWt?.worktreePath && fs.existsSync(convWt.worktreePath)) {
    const wtInfo = resolveGitWorktreeRootFromPath(convWt.worktreePath);
    if (wtInfo?.isLinkedWorktree) activeSubWorktree = wtInfo;
  }
  if (!activeSubWorktree && tail.observedPaths.length > 0) {
    for (let i = tail.observedPaths.length - 1; i >= 0; i -= 1) {
      const wtInfo = resolveGitWorktreeRootFromPath(tail.observedPaths[i]);
      if (wtInfo?.isLinkedWorktree) {
        activeSubWorktree = wtInfo;
        break;
      }
    }
  }

  const v4Sync = syncV4AnchorsForCharter(cid, doc, paths, {
    gitRoots, activeSubWorktree, worktreePath: storage.worktreePath, persist: false, opts: baseOpts,
  });
  if (v4Sync.dirty) dirty = true;

  const prevMilestonesJson = JSON.stringify(doc.milestones || []);
  const explicitMilestones = extractExplicitMilestones(cid, paths, baseOpts);
  const passiveMilestones = explicitMilestones.length === 0 ? extractPassiveMilestones(cid, paths, baseOpts) : [];
  doc.milestones = mergeMilestones(doc.milestones, { explicit: explicitMilestones, passive: passiveMilestones }, doc.dismissedIds, {
    explicitLimit: MAX_EXPLICIT_MILESTONES,
    passiveLimit: MAX_PASSIVE_MILESTONES,
  });
  if (JSON.stringify(doc.milestones) !== prevMilestonesJson) dirty = true;

  const gitCheckRoot = v4Sync.verifiedWorktree || storage.worktreePath || gitRoots?.topLevel || '';
  const discoveredGit = gitCheckRoot ? findGitRootsNoSpawn(gitCheckRoot) : null;
  const nextVerifiedRepoRoot = discoveredGit?.mainRoot ? normalizeWorktreePathForStorage(discoveredGit.mainRoot) : '';
  if (nextVerifiedRepoRoot && doc.verifiedRepoRoot !== nextVerifiedRepoRoot) {
    doc.verifiedRepoRoot = nextVerifiedRepoRoot;
    dirty = true;
  }

  const res = finalizeCharterResult({
    cid, rootCid, tipCid, isAncestorView, hopIndex, hopChainCids, hopNodes, tipHopNodes,
    storageKey: storage.storageKey, worktreePath: storage.worktreePath, doc, paths, gitRoots,
    activeSubWorktree, lastUser: tail.lastSubstantiveUser, lastAssistant: tail.lastSubstantiveAssistant,
    cleanNextStep, waitForInput, opts: baseOpts,
  });

  const nowMs = Number(baseOpts.now) > 0 ? Math.floor(Number(baseOpts.now)) : Date.now();
  const { sourceStamp } = computeCharterSourceStamp(cid, paths, {
    gitRoots, worktreePath: storage.worktreePath, charterFile: storage.charterFile,
  });
  const shouldWrite =
    persist && (dirty || !loaded.existedOnDisk || Boolean(baseOpts.forceWrite) || doc.cachedStatusPreview?.sourceStamp !== sourceStamp);

  let charterCommitted = !shouldWrite;
  if (shouldWrite) {
    try {
      const nextVer = (Number(doc.version) || 0) + 1;
      doc.tipCid = tipCid;
      doc.updatedAtMs = nowMs;
      const preview = buildCachedPreviewPayload({ ...res, version: nextVer, summary: { ...res.summary, version: nextVer } }, gitRoots, sourceStamp);
      doc.cachedStatusPreview = preview;
      const writeRes = writeVersionedCharterDocSync(storage.charterFile, doc);
      if (writeRes.ok) {
        charterCommitted = true;
        doc.version = writeRes.version;
        res.version = writeRes.version;
        res.summary.version = writeRes.version;
        preview.summary.version = writeRes.version;
        setCachedCharterPreview(storage.charterFile, { charterFileStamp: readFileStampSync(storage.charterFile), sourceStamp, preview });
      }
    } catch {}
  } else if (loaded.existedOnDisk) {
    const charterFileStamp = readFileStampSync(storage.charterFile);
    if (charterFileStamp) {
      setCachedCharterPreview(storage.charterFile, { charterFileStamp, sourceStamp, preview: buildCachedPreviewPayload(res, gitRoots, sourceStamp) });
    }
  }
  if (persist && charterCommitted) {
    if (v4Sync.repoRoot) syncRepoPitfalls(v4Sync.repoRoot, cid, doc.v4Items, paths, baseOpts);
    publishPostCompactionReanchorPacket(cid, doc, paths, {
      verifiedWorktree: v4Sync.verifiedWorktree,
      evidenceWatermark: v4Sync.evidenceWatermark,
      activeItems: doc.v4Items,
      activeMilestone: pickNewestActiveExplicitMilestone(doc.milestones),
      ...baseOpts,
    });
  }

  return {
    res,
    internal: {
      cid, rootCid, tipCid, isAncestorView, hopIndex, hopChainCids, hopNodes, tipHopNodes,
      storage, loaded, doc, activeSubWorktree, lastUser: tail.lastSubstantiveUser, lastAssistant: tail.lastSubstantiveAssistant, sourceStamp,
    },
  };
}

export function syncAndBuildLineageCharter(cidRaw, paths, options = {}) {
  return buildLineageCharterInternal(cidRaw, paths, options).res;
}

export async function syncAndBuildLineageCharterSerialized(cidRaw, paths, options = {}) {
  const cid = getSafeCid(cidRaw);
  const gitRoots = options.gitRoots || null;
  const opts = options.opts || {};
  if (!cid || !paths?.stateDir || options.persist === false) {
    return syncAndBuildLineageCharter(cidRaw, paths, options);
  }
  const storage = resolveCharterStorageContext(cid, paths, { gitRoots, worktreePath: opts.worktreePath || '' });
  if (!storage?.charterFile) {
    return syncAndBuildLineageCharter(cidRaw, paths, options);
  }
  return runSerializedCharterOp(storage.charterFile, () => syncAndBuildLineageCharter(cidRaw, paths, options));
}

export function buildCharterViewModel(cidRaw, paths, { gitRoots = null, currentTitle = '', opts = {} } = {}) {
  const cid = getSafeCid(cidRaw);
  const built = syncAndBuildLineageCharter(cid, paths, { gitRoots, persist: opts.persist !== false, currentTitle, opts });
  return charterResultToSummaryAndView(cid, built, gitRoots);
}

/* ---------- Pure-v4 Mutations & Refresh ---------- */
function appendIdBounded(list, rawId) {
  const id = typeof rawId === 'string' ? rawId.trim().slice(0, 120) : '';
  if (!id) return list;
  return list.includes(id) ? list : [...list, id].slice(-MAX_DISMISSED_IDS);
}

export function updateLineageCharter(payload = {}, paths, opts = {}) {
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  if (!cid || !paths?.stateDir || !paths?.brainDir) return { ok: false, error: 'invalid_charter_context' };
  const op = typeof payload.op === 'string' ? payload.op.trim() : '';
  const gitRoots = opts.gitRoots || null;
  const { internal } = buildLineageCharterInternal(cid, paths, {
    gitRoots, persist: false, currentTitle: payload.currentTitle || '', opts,
  });
  if (!internal) return { ok: false, error: 'invalid_charter_context' };

  const { storage, loaded, doc, rootCid, sourceStamp } = internal;
  const currentVersion = loaded.existedOnDisk ? Number(doc.version) || 0 : 0;
  const currentRevision = Number(doc.revision) || 0;
  if (payload.expectedVersion !== undefined && payload.expectedVersion !== null && payload.expectedVersion !== '') {
    const expV = Number(payload.expectedVersion);
    if (!Number.isFinite(expV) || Math.floor(expV) !== currentVersion) {
      return { ok: false, error: 'version_conflict', version: currentVersion, revision: currentRevision };
    }
  }
  if (payload.expectedRevision !== undefined && payload.expectedRevision !== null && payload.expectedRevision !== '') {
    const expR = Number(payload.expectedRevision);
    if (!Number.isFinite(expR) || Math.floor(expR) !== currentRevision) {
      return { ok: false, error: 'version_conflict', version: currentVersion, revision: currentRevision };
    }
  }

  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  let editSummary = '';
  let republishReanchor = false;
  const extraOpFields = {};
  const effectiveRepoRoot =
    internal.activeSubWorktree?.mainRoot || gitRoots?.mainRoot || internal.activeSubWorktree?.topLevel || gitRoots?.topLevel || storage.worktreePath || doc.verifiedRepoRoot || '';

  switch (op) {
    case 'set_goal': {
      if (typeof payload.text !== 'string') return { ok: false, error: 'invalid_goal_text' };
      const cleanGoal = normalizeCharterInlineText(payload.text, 240);
      if (!cleanGoal) {
        doc.userGoalOverride = '';
        doc.userGoalClearedAt = now;
        editSummary = 'Cleared custom goal override';
      } else {
        doc.userGoalOverride = cleanGoal;
        editSummary = `Updated goal: ${cleanGoal.slice(0, 80)}`;
      }
      doc.revision = currentRevision + 1;
      break;
    }
    case 'dismiss_v4_item': {
      const targetId = typeof payload.id === 'string' ? payload.id.trim().slice(0, 120) : '';
      if (!targetId) return { ok: false, error: 'missing_v4_item_id' };
      const idSet = new Set([targetId]);
      const matched = doc.v4Items.find((it) => itemMatchesAnyId(it, idSet));
      if (matched) recordDismissedStatement(doc, matched);
      doc.dismissedIds = appendIdBounded(doc.dismissedIds, targetId);
      doc.v4Items = doc.v4Items.filter((it) => it && !itemMatchesAnyId(it, idSet));
      editSummary = `Dismissed anchor ${targetId.slice(0, 32)}`;
      republishReanchor = true;
      break;
    }
    case 'dismiss_v4_items': {
      const rawIds = Array.isArray(payload.ids) ? payload.ids : [];
      const cleanIds = [...new Set(rawIds.map((x) => (typeof x === 'string' ? x.trim().slice(0, 120) : '')).filter(Boolean))];
      if (cleanIds.length === 0) return { ok: false, error: 'missing_v4_item_ids' };
      const idSet = new Set(cleanIds);
      for (const it of doc.v4Items) {
        if (itemMatchesAnyId(it, idSet)) recordDismissedStatement(doc, it);
      }
      for (const id of cleanIds) doc.dismissedIds = appendIdBounded(doc.dismissedIds, id);
      doc.v4Items = doc.v4Items.filter((it) => it && !itemMatchesAnyId(it, idSet));
      doc.milestones = (Array.isArray(doc.milestones) ? doc.milestones : []).filter((m) => m && !idSet.has(m.id));
      extraOpFields.dismissedCount = cleanIds.length;
      editSummary = `Dismissed ${cleanIds.length} item(s)`;
      republishReanchor = true;
      break;
    }
    case 'dismiss_milestone': {
      const targetId = typeof payload.id === 'string' ? payload.id.trim().slice(0, 120) : '';
      if (!targetId) return { ok: false, error: 'missing_milestone_id' };
      const wasActiveExplicit = (Array.isArray(doc.milestones) ? doc.milestones : []).some(
        (m) => m && m.id === targetId && m.source === 'milestone_record' && m.status === 'active'
      );
      doc.dismissedIds = appendIdBounded(doc.dismissedIds, targetId);
      doc.milestones = (Array.isArray(doc.milestones) ? doc.milestones : []).filter((m) => m && m.id !== targetId);
      editSummary = `Dismissed milestone ${targetId.slice(0, 32)}`;
      if (wasActiveExplicit) republishReanchor = true;
      break;
    }
    case 'resolve_v4_item': {
      const targetId = typeof payload.id === 'string' ? payload.id.trim().slice(0, 120) : '';
      if (!targetId) return { ok: false, error: 'missing_v4_item_id' };
      const idSet = new Set([targetId]);
      doc.resolvedIds = appendIdBounded(doc.resolvedIds, targetId);
      doc.v4Items = doc.v4Items.filter((it) => it && !itemMatchesAnyId(it, idSet));
      editSummary = `Resolved anchor ${targetId.slice(0, 32)}`;
      republishReanchor = true;
      break;
    }
    case 'dismiss_repo_pitfall': {
      const targetId = typeof payload.id === 'string' ? payload.id.trim().slice(0, 120) : '';
      if (!targetId) return { ok: false, error: 'missing_pitfall_id' };
      const dRes = dismissRepoPitfall(effectiveRepoRoot, targetId, paths, opts);
      if (!dRes.ok) return dRes;
      extraOpFields.remainingCount = dRes.remainingCount;
      editSummary = `Dismissed repo pitfall ${targetId.slice(0, 32)}`;
      break;
    }
    case 'dismiss_repo_pitfalls': {
      const rawIds = Array.isArray(payload.ids) ? payload.ids : [];
      const cleanIds = [...new Set(rawIds.map((x) => (typeof x === 'string' ? x.trim().slice(0, 120) : '')).filter(Boolean))];
      if (cleanIds.length === 0) return { ok: false, error: 'missing_pitfall_ids' };
      const dRes = dismissRepoPitfalls(effectiveRepoRoot, cleanIds, paths, opts);
      if (!dRes.ok) return dRes;
      extraOpFields.dismissedCount = dRes.dismissedCount;
      extraOpFields.remainingCount = dRes.remainingCount;
      editSummary = `Dismissed ${dRes.dismissedCount} repo pitfall(s)`;
      break;
    }
    case 'escort_repo_pitfalls': {
      const ids = Array.isArray(payload.ids) ? payload.ids : payload.id ? [payload.id] : [];
      const eRes = escortRepoPitfallsForChat(cid, effectiveRepoRoot, ids, paths, opts);
      if (!eRes.ok) return eRes;
      extraOpFields.count = eRes.count;
      extraOpFields.escortedCount = eRes.count;
      extraOpFields.escortRevision = eRes.escortRevision;
      editSummary = `Escorted ${eRes.count} repo pitfall(s)`;
      break;
    }
    default:
      return { ok: false, error: 'unsupported_charter_op' };
  }

  doc.lastUserEditSummary = editSummary.slice(0, 240);
  doc.updatedAtMs = now;
  doc.version = currentVersion + 1;

  const updatedRes = finalizeCharterResult({
    cid, rootCid, tipCid: internal.tipCid, isAncestorView: internal.isAncestorView,
    hopIndex: internal.hopIndex, hopChainCids: internal.hopChainCids, hopNodes: internal.hopNodes, tipHopNodes: internal.tipHopNodes,
    storageKey: storage.storageKey, worktreePath: storage.worktreePath, doc, paths, gitRoots,
    activeSubWorktree: internal.activeSubWorktree, lastUser: internal.lastUser, lastAssistant: internal.lastAssistant, opts,
  });
  const preview = buildCachedPreviewPayload(updatedRes, gitRoots, sourceStamp);
  doc.cachedStatusPreview = preview;
  doc.version = currentVersion;

  // Commit-Before-Publish: commit charter atomically FIRST; publish re-anchor packet ONLY after commit succeeds
  const writeRes = writeVersionedCharterDocSync(storage.charterFile, doc, { expectedVersion: currentVersion });
  if (!writeRes.ok) return writeRes;
  doc.version = writeRes.version;
  updatedRes.version = writeRes.version;

  if (republishReanchor) {
    publishPostCompactionReanchorPacket(cid, doc, paths, {
      verifiedWorktree: internal.activeSubWorktree?.topLevel || gitRoots?.topLevel || storage.worktreePath || '',
      activeItems: doc.v4Items,
      activeMilestone: pickNewestActiveExplicitMilestone(doc.milestones),
      forcePublish: true,
      ...opts,
    });
  }

  const { summary, view } = charterResultToSummaryAndView(cid, updatedRes, gitRoots);
  preview.summary = summary;
  setCachedCharterPreview(storage.charterFile, { charterFileStamp: readFileStampSync(storage.charterFile), sourceStamp, preview });

  return { ok: true, version: writeRes.version, revision: doc.revision, summary, view, repoPitfalls: view.repoPitfalls, ...extraOpFields };
}

export async function updateLineageCharterSerialized(payload = {}, paths, opts = {}) {
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  if (!cid || !paths?.stateDir || !paths?.brainDir) return { ok: false, error: 'invalid_charter_context' };
  const storage = resolveCharterStorageContext(cid, paths, { gitRoots: opts.gitRoots || null, worktreePath: opts.worktreePath || '' });
  return runSerializedCharterOp(storage.charterFile, () => updateLineageCharter(payload, paths, opts));
}

export async function redistillLineageCharter(payload = {}, paths, opts = {}) {
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  if (!cid || !paths?.stateDir || !paths?.brainDir) return { ok: false, error: 'invalid_charter_context' };
  const gitRoots = opts.gitRoots || null;
  const storage = resolveCharterStorageContext(cid, paths, { gitRoots, worktreePath: opts.worktreePath || '' });
  return runSerializedCharterOp(storage.charterFile, () => {
    const built = syncAndBuildLineageCharter(cid, paths, {
      gitRoots, persist: true, currentTitle: payload.currentTitle || '', opts: { ...opts, forceWrite: true },
    });
    const { summary, view } = charterResultToSummaryAndView(cid, built, gitRoots);
    return { ok: true, distilled: true, version: summary.version || 0, revision: summary.revision || 0, summary, view };
  });
}
