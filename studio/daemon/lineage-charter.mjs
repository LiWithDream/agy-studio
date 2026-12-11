/**
 * Persistent Multi-Hop Lineage Charter, Phase Detector & Repo Doc-Drift Engine
 * (`studio/daemon/lineage-charter.mjs`).
 *
 * Acyclic leaf service imported by `anchors-service.mjs`:
 * - Walks `handoff-lineage.json` back to `Hop 0` (`rootCid`) so the original user goal and
 *   earlier `brain/<hopCid>/*.md` artifacts never evaporate across 2–8+ handoff hops.
 * - Maintains fork-safe `<stateDir>/lineage-v4/<cid>--<wtHash>.json` (schema v4) incrementally via
 *   per-hop byte watermarks, monotonic versioned single-writer serialization, and a read-only
 *   `schema: 1` legacy adapter (`<stateDir>/lineage-charter/<rootCid>.json`):
 *   - 100% local deterministic extraction with zero external network calls and zero CoT inspection
 *     (Invariant I12): Hop-0 root goal, `(proposalAnchor, userVerdict)` pairs with explicit
 *     `[superseded_by: <cid>#<step>]` pivot tags, negative-knowledge / taste guardrails, active
 *     sub-worktree path discovery, and `DISCUSS_PENDING` vs `EXECUTING` phase classification.
 * - Scans repo `AGENTS.md` / `GEMINI.md` / `ENV.md` for literal `KEY=VALUE` drift against newer user
 *   verdicts and applies user-approved patches atomically with SHA-256 CAS + primary-`main` protection.
 */
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonOrFallback } from '../../core/daemon/env.mjs';
import {
  CHARTER_ID_PREFIXES,
  sha1Short,
} from '../../core/shared/anchor-paths.mjs';
import {
  CHARTER_SCHEMA_VERSION,
  LEGACY_CHARTER_SCHEMA_VERSION,
  applyPinnedTargetsToGoal,
  canAdoptLegacyCharterDoc,
  computeSameCidSiblingStamp,
  getLegacyCharterFilePath,
  isLearnPivotV4Item,
  loadStoredCharterDoc,
  mergePinnedTargets,
  normalizeCharterInlineText,
  resolveCharterStorageContext,
  resolveLineageChainTip,
  runSerializedCharterOp,
  textJaccard,
  writePreInvocationLegacyMirrorIfSafe,
  writeVersionedCharterDocSync,
} from './charter-evidence.mjs';
import { resolveHandoffLineageForCid } from './handoff-lineage.mjs';
import {
  CHARTER_DISTILL_VERSION,
  buildCleanFallbackCharter,
  cleanCharterSnippet,
  collectChainDistillEvidence,
} from './charter-distill.mjs';

import { transcriptPaths } from '../../core/shared/transcript.mjs';
import { SHORT_APPROVAL_RE, scanHopTranscriptSignals } from './charter-scan.mjs';
import { applyApprovedDocDriftPatches, detectRepoDocDrift, resolveGitWorktreeRootFromPath } from './charter-doc-drift.mjs';
import {
  buildWorkspaceTruthFast,
  dismissRepoPitfall,
  escortRepoPitfallsForChat,
  formatV4WorkingMemoryLines,
  getEscortReceiptsFilePath,
  listActiveRepoPitfalls,
  publishPostCompactionReanchorPacket,
  readEscortReceipts,
  syncRepoPitfalls,
  syncV4AnchorsForCharter,
} from './lineage-anchors-v4.mjs';

export { applyApprovedDocDriftPatches, detectRepoDocDrift } from './charter-doc-drift.mjs';
export {
  CHARTER_SCHEMA_VERSION,
  LEGACY_CHARTER_SCHEMA_VERSION,
  buildLineageStorageKey,
  normalizeWorktreePathForStorage,
  resolveCharterStorageContext,
  runSerializedCharterOp,
} from './charter-evidence.mjs';

const SAFE_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const MAX_STORED_DECISIONS = 24;
const MAX_RENDERED_DECISIONS = 12;
const MAX_STORED_GUARDRAILS = 16;
const MAX_RENDERED_GUARDRAILS = 8;
const MAX_STORED_MILESTONES = 20;
const MAX_STORED_USER_ITEMS = 16;
const MAX_DISMISSED_IDS = 64;
const MAX_CHAIN_ARTIFACTS = 12;
const CHARTER_PREVIEW_CACHE_MAX = 64;
const VALID_MILESTONE_STATUSES = new Set(['pending', 'active', 'done']);
const VALID_PHASE_OVERRIDES = new Set(['', 'DISCUSS_PENDING', 'EXECUTING']);
const EXPLICIT_EXEC_APPROVAL_RE =
  /(?:同意|按推荐|选择推荐|开始(?:落地|执行|做|跑|实现)?|直接(?:做|改|跑|合入|部署|落地)|先做|继续(?:执行|推进)?|照这个来|按方案\s*[A-D1-4]|选\s*[A-D1-4]|go ahead|proceed|ship it|approved|let['’]?s do|implement)/i;

const ASSISTANT_PENDING_PROPOSAL_RE =
  /(?:需要你(?:拍板|确认|决定|选择)|请(?:确认|选择|拍板|告知)|是否同意|你更倾向于|等待你(?:确认|拍板|回复)|待(?:你)?拍板|(?:方案|选项)\s*[A-C1-3]\s*[：:·(（]|Wave\s*1[AB]\b|Option\s+[A-C1-3]\b|Which\s+(?:option|approach)|Would\s+you\s+like\s+me\s+to|Please\s+confirm\s+whether)/i;

const charterPreviewCache = new Map(); // charterFile -> { charterFileStamp, sourceStamp, preview }

function getSafeCid(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return SAFE_CID_RE.test(s) ? path.basename(s) : '';
}

function readFileStampSync(filePath) {
  if (!filePath) return '';
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    return st && st.isFile() ? `${st.size}:${st.mtimeMs}` : '';
  } catch {
    return '';
  }
}

export function computeCharterSourceStamp(cidRaw, paths, { gitRoots = null, worktreePath = '', charterFile = '' } = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !paths?.stateDir || !paths?.brainDir) {
    return { sourceStamp: '', charterFileStamp: '' };
  }
  const resolvedFile =
    charterFile || resolveCharterStorageContext(cid, paths, { gitRoots, worktreePath }).charterFile;
  const txFull = transcriptPaths(cid, { brainDir: paths.brainDir })?.full || '';
  const linFile = path.join(paths.stateDir, 'handoff-lineage.json');
  const wtFile = path.join(paths.stateDir, 'conv-worktrees', `${cid}.json`);
  const recFile = getEscortReceiptsFilePath(cid, paths.stateDir);
  const dbFile = paths.conversationsDir ? path.join(paths.conversationsDir, `${cid}.db`) : '';
  const sibStamp = computeSameCidSiblingStamp(paths.stateDir, cid, resolvedFile);
  const sourceStamp = `${readFileStampSync(txFull)}|${readFileStampSync(linFile)}|${readFileStampSync(wtFile)}|${readFileStampSync(recFile)}|${readFileStampSync(dbFile)}|${readFileStampSync(dbFile ? `${dbFile}-wal` : '')}|${sibStamp}`;
  const charterFileStamp = readFileStampSync(resolvedFile);
  return { sourceStamp, charterFileStamp };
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

export function hasStoredCharterForCid(cidRaw, paths, { gitRoots = null, worktreePath = '', lineage = undefined, opts = {} } = {}) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !paths?.stateDir) return false;
  const ctx = resolveCharterStorageContext(cid, paths, { gitRoots, worktreePath });
  if (ctx.charterFile && fs.existsSync(ctx.charterFile)) return true;
  if (computeSameCidSiblingStamp(paths.stateDir, cid, ctx.charterFile)) return true;
  const lineageOpts = opts?.stateDir ? opts : { ...(opts || {}), stateDir: paths.stateDir };
  const effLin = lineage === undefined ? resolveHandoffLineageForCid(cid, lineageOpts) : lineage;
  const rootCid = effLin?.rootCid || cid;
  const legacyFile = getLegacyCharterFilePath(paths.stateDir, rootCid);
  if (!fs.existsSync(legacyFile)) return false;
  const legacyRaw = readJsonOrFallback(legacyFile, null);
  const hopChainCids = [
    ...((effLin?.ancestors || []).map((a) => a?.cid).filter(Boolean)),
    cid,
    ...((effLin?.chain || []).map((c) => c?.cid).filter(Boolean)),
  ];
  return canAdoptLegacyCharterDoc(legacyRaw, { cid, rootCid, hopChainCids });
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
    return {
      hit: true,
      fresh: cached.sourceStamp === sourceStamp,
      preview: cached.preview,
      ...ctx,
      sourceStamp,
    };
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
    return {
      hit: true,
      fresh: savedStamp === sourceStamp,
      preview,
      ...ctx,
      sourceStamp,
    };
  }
  return { hit: false, fresh: false, preview: null, ...ctx, sourceStamp };
}

function mergeDecisionsWithSupersession(existingDecisions, newDecisions) {
  const combined = [...existingDecisions];
  const idxByKey = new Map();
  combined.forEach((d, idx) => idxByKey.set(`${d.hopCid}:${d.stepIdx}`, idx));

  for (const dec of newDecisions) {
    const idKey = `${dec.hopCid}:${dec.stepIdx}`;
    const existingIdx = idxByKey.get(idKey);
    if (existingIdx !== undefined) {
      const prevEntry = combined[existingIdx];
      combined[existingIdx] = {
        ...dec,
        proposalAnchor: dec.proposalAnchor || prevEntry.proposalAnchor || '',
        supersededBy: prevEntry.supersededBy || dec.supersededBy || '',
      };
      if (dec.topicKey || dec.isPivot) {
        for (let i = 0; i < existingIdx; i += 1) {
          const prev = combined[i];
          if (!prev.supersededBy && dec.topicKey && prev.topicKey && prev.topicKey === dec.topicKey) {
            prev.supersededBy = `${dec.hopCid.slice(0, 8)}#${dec.stepIdx}`;
          }
        }
      }
      continue;
    }
    idxByKey.set(idKey, combined.length);

    if (dec.topicKey || dec.isPivot) {
      for (const prev of combined) {
        if (prev.supersededBy) continue;
        if (dec.topicKey && prev.topicKey && prev.topicKey === dec.topicKey) {
          prev.supersededBy = `${dec.hopCid.slice(0, 8)}#${dec.stepIdx}`;
        }
      }
    }
    combined.push({ ...dec });
  }

  return combined.slice(-MAX_STORED_DECISIONS);
}

function mergeGuardrails(existingGuardrails, newGuardrails) {
  const combined = [...existingGuardrails];
  const idxByKey = new Map();
  combined.forEach((g, idx) => idxByKey.set(`${g.hopCid}:${g.stepIdx}`, idx));
  for (const g of newGuardrails) {
    const k = `${g.hopCid}:${g.stepIdx}`;
    const existingIdx = idxByKey.get(k);
    if (existingIdx !== undefined) {
      combined[existingIdx] = { ...g };
      continue;
    }
    idxByKey.set(k, combined.length);
    combined.push({ ...g });
  }
  return combined.slice(-MAX_STORED_GUARDRAILS);
}

export function classifyHandoffPhase({
  cleanNextStep = '',
  waitForInput = false,
  lastUser = null,
  lastAssistant = null,
} = {}) {
  if (waitForInput === true) return 'DISCUSS_PENDING';
  if (String(cleanNextStep || '').trim()) return 'EXECUTING';
  if (!lastAssistant || !lastAssistant.text) return 'EXECUTING';

  // If the user spoke AFTER the last assistant turn with an approval/instruction, phase is EXECUTING
  if (lastUser && Number(lastUser.stepIdx) > Number(lastAssistant.stepIdx)) {
    if (EXPLICIT_EXEC_APPROVAL_RE.test(lastUser.text) || !/\?|？/.test(lastUser.text)) {
      return 'EXECUTING';
    }
  }

  const tail = String(lastAssistant.text).slice(-1600);
  if (ASSISTANT_PENDING_PROPOSAL_RE.test(tail)) {
    return 'DISCUSS_PENDING';
  }
  // Trailing direct question from assistant at the end of reply (excluding URLs or markdown links)
  const trimmedLines = tail
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^\[Open the Swarm UI\]/i.test(l));
  const lastLine = trimmedLines[trimmedLines.length - 1] || '';
  if ((/[？?]\s*$/.test(lastLine) && !/^https?:\/\//i.test(lastLine)) && lastLine.length >= 8) {
    return 'DISCUSS_PENDING';
  }
  return 'EXECUTING';
}

function collectChainBrainArtifacts(brainDir, hopCids) {
  if (!brainDir || !Array.isArray(hopCids) || hopCids.length === 0) return [];
  const byName = new Map();
  for (let hopIdx = 0; hopIdx < hopCids.length; hopIdx += 1) {
    const hCid = hopCids[hopIdx];
    const convDir = path.join(brainDir, hCid);
    let entries = [];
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
          byName.set(ent.name, {
            name: ent.name,
            path: fullPath,
            bytes: st.size,
            mtimeMs: st.mtimeMs,
            hopCid: hCid,
            hopIndex: hopIdx,
          });
        }
      } catch {}
    }
  }
  return Array.from(byName.values())
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
    .slice(0, MAX_CHAIN_ARTIFACTS);
}

const normalizeCharterText = normalizeCharterInlineText;

function matchesDismissedText(text, dismissedTexts) {
  if (!text || !Array.isArray(dismissedTexts) || dismissedTexts.length === 0) return false;
  return dismissedTexts.some((dt) => textJaccard(text, dt) >= 0.6);
}

function resolveCharterMilestones({ doc, hopNodes, evidence, dismissedSet }) {
  const hasV3 = doc.derivedSummary?.distillVersion === CHARTER_DISTILL_VERSION;
  const baseList = hasV3 && Array.isArray(doc.derivedSummary.milestones) && doc.derivedSummary.milestones.length > 0
    ? doc.derivedSummary.milestones
    : buildCleanFallbackCharter({
        hopNodes,
        evidence,
        rootUserGoal: doc.userGoalOverride || doc.rootUserGoal,
        dismissedSet,
      }).milestones;

  const storedList = Array.isArray(doc.milestones) ? doc.milestones : [];
  const storedById = new Map();
  const userCustom = [];
  for (const m of storedList) {
    if (!m || dismissedSet.has(m.id)) continue;
    storedById.set(m.id, m);
    if (m.source === 'user') {
      userCustom.push(m);
    }
  }

  const ordered = [];
  const seenIds = new Set();
  for (const m of baseList) {
    if (!m || !m.id || dismissedSet.has(m.id) || seenIds.has(m.id)) continue;
    if (m.source !== 'user' && matchesDismissedText(m.text, doc.dismissedTexts)) continue;
    seenIds.add(m.id);
    const override = storedById.get(m.id);
    ordered.push(
      override
        ? {
            ...m,
            status: override.status,
            updatedAtMs: override.updatedAtMs || m.updatedAtMs || 0,
          }
        : {
            ...m,
            stage: m.stage || `H${m.hopIndex ?? 0}`,
          }
    );
  }
  for (const u of userCustom) {
    if (seenIds.has(u.id)) continue;
    seenIds.add(u.id);
    ordered.push(u);
  }
  return ordered.slice(-MAX_STORED_MILESTONES);
}

function buildMergedGuardrails(doc, dismissedSet) {
  const out = [];
  const seenText = new Set();
  const pushUnique = (item) => {
    if (!item?.id || !item?.rule || dismissedSet.has(item.id)) return;
    if (item.source !== 'user' && matchesDismissedText(item.rule, doc.dismissedTexts)) return;
    const key = item.rule.toLowerCase();
    if (seenText.has(key)) return;
    seenText.add(key);
    out.push(item);
  };
  for (const g of doc.userGuardrails || []) {
    pushUnique({ id: g.id, rule: g.rule, source: 'user', createdAtMs: g.createdAtMs || 0 });
  }
  const hasV3 = doc.derivedSummary?.distillVersion === CHARTER_DISTILL_VERSION;
  const guardrailIds = doc.derivedSummary?.guardrailIds;
  if (hasV3) {
    const v3Guards = Array.isArray(doc.derivedSummary.guardrails)
      ? doc.derivedSummary.guardrails
      : doc.derivedSummary.activeInvariants || [];
    for (const s of v3Guards) {
      const clean = normalizeCharterText(s, 140);
      if (!clean) continue;
      if (dismissedSet.has(`${CHARTER_ID_PREFIXES.legacyInvariant}${sha1Short(s)}`)) continue;
      const id =
        guardrailIds?.[clean] ||
        guardrailIds?.[s] ||
        `${CHARTER_ID_PREFIXES.distilledGuardrail}${sha1Short(clean)}`;
      pushUnique({ id, rule: clean, source: 'distilled' });
    }
    return out;
  }
  for (const s of doc.derivedSummary?.activeInvariants || []) {
    const clean = normalizeCharterText(s, 160);
    if (clean) pushUnique({ id: `${CHARTER_ID_PREFIXES.legacyInvariant}${sha1Short(s)}`, rule: clean, source: 'derived' });
  }
  for (const g of doc.guardrails || []) {
    const id = `${CHARTER_ID_PREFIXES.autoGuardrail}${g.hopCid}#${g.stepIdx}`;
    pushUnique({ id, rule: cleanCharterSnippet(g.rule, 160, { stripUuid: true }), source: 'auto', hopCid: g.hopCid, stepIdx: g.stepIdx });
  }
  return out;
}

function buildMergedTombstones(doc, dismissedSet) {
  const out = [];
  const seenText = new Set();
  const pushUnique = (item) => {
    if (!item?.id || !item?.text || dismissedSet.has(item.id)) return;
    if (item.source !== 'user' && matchesDismissedText(item.text, doc.dismissedTexts)) return;
    const key = item.text.toLowerCase();
    if (seenText.has(key)) return;
    seenText.add(key);
    out.push(item);
  };
  for (const t of doc.userTombstones || []) {
    pushUnique({ id: t.id, text: t.text, source: 'user', createdAtMs: t.createdAtMs || 0 });
  }
  const tombstoneIds = doc.derivedSummary?.tombstoneIds;
  for (const t of doc.derivedSummary?.tombstones || []) {
    const clean = normalizeCharterText(t, 140);
    if (!clean) continue;
    const id =
      tombstoneIds?.[clean] ||
      tombstoneIds?.[t] ||
      `${CHARTER_ID_PREFIXES.distilledTombstone}${sha1Short(clean)}`;
    pushUnique({ id, text: clean, source: 'distilled' });
  }
  const hasV3 = doc.derivedSummary?.distillVersion === CHARTER_DISTILL_VERSION && (doc.derivedSummary?.tombstones?.length || 0) > 0;
  if (!hasV3) {
    for (const d of doc.decisions || []) {
      if (!d?.supersededBy) continue;
      const id = `${CHARTER_ID_PREFIXES.supersededDecision}${d.hopCid}#${d.stepIdx}`;
      const txt = normalizeCharterText(`${d.userVerdict} (superseded by ${d.supersededBy})`, 160);
      pushUnique({ id, text: txt, source: 'auto', hopCid: d.hopCid, stepIdx: d.stepIdx, supersededBy: d.supersededBy });
    }
  }
  return out;
}

function buildDeterministicDistillSignals(doc) {
  const dismissedSet = new Set(Array.isArray(doc.dismissedIds) ? doc.dismissedIds : []);
  return {
    decisionKeys: (doc.decisions || [])
      .filter(
        (d) =>
          d &&
          (d.topicKey ||
            d.isPivot ||
            d.supersededBy ||
            (d.proposalAnchor && SHORT_APPROVAL_RE.test(d.userVerdict || '')))
      )
      .map((d) => `${d.hopCid}#${d.stepIdx}:${d.supersededBy || ''}`),
    guardrailKeys: (doc.guardrails || []).map((g) => `${g.hopCid}#${g.stepIdx}`),
    pinnedTargetKeys: (doc.pinnedTargets || [])
      .filter((t) => t && !dismissedSet.has(t.id))
      .map((t) => `${t.id}:${t.text}`),
  };
}

function buildCachedPreviewPayload(res, gitRoots, sourceStamp) {
  return {
    phase: res.phase || 'EXECUTING',
    docDrifts: res.docDrifts || [],
    summary: res.summary || null,
    activeSubWorktree: res.activeSubWorktree?.topLevel ? { topLevel: res.activeSubWorktree.topLevel } : null,
    activeWorktreeRoot: res.activeSubWorktree?.topLevel || gitRoots?.topLevel || '',
    workspaceTruth: res.workspaceTruth || null,
    sourceStamp: sourceStamp || '',
  };
}

function finalizeCharterResult({
  cid,
  rootCid,
  tipCid,
  isAncestorView,
  hopIndex,
  hopChainCids,
  hopNodes,
  tipHopNodes,
  storageKey,
  worktreePath,
  doc,
  paths,
  gitRoots,
  activeSubWorktree,
  lastUser,
  lastAssistant,
  cleanNextStep = '',
  waitForInput = false,
  evidence,
  opts = {},
}) {
  const dismissedSet = new Set(doc.dismissedIds);
  const resolvedSet = new Set(Array.isArray(doc.resolvedIds) ? doc.resolvedIds : []);
  const v4Items = (Array.isArray(doc.v4Items) ? doc.v4Items : []).filter(
    (it) => it && it.id && !dismissedSet.has(it.id) && !resolvedSet.has(it.id)
  );
  const nowMs = Number(opts?.now) > 0 ? Math.floor(Number(opts.now)) : Date.now();
  const escortReceipts = readEscortReceipts(cid, paths);
  const effectiveGitRoots = activeSubWorktree || gitRoots;
  const effectiveRepoRoot =
    effectiveGitRoots?.mainRoot || effectiveGitRoots?.topLevel || worktreePath || '';
  const repoPitfalls = effectiveRepoRoot
    ? listActiveRepoPitfalls(effectiveRepoRoot, paths, { excludeCid: cid, now: nowMs })
    : [];
  const workspaceTruth = buildWorkspaceTruthFast(effectiveGitRoots, worktreePath, opts?.workspaceTruth || null);
  const activePinnedTargets = (doc.pinnedTargets || []).filter((t) => !dismissedSet.has(t.id));
  const hasV3 = doc.derivedSummary?.distillVersion === CHARTER_DISTILL_VERSION;
  const distillStatus = 'local';

  const fallbackInfo = buildCleanFallbackCharter({
    hopNodes: tipHopNodes,
    evidence,
    rootUserGoal: doc.rootUserGoal,
    dismissedSet,
  });
  const baseGoal =
    (hasV3 && doc.derivedSummary?.goal) ||
    fallbackInfo.goal ||
    cleanCharterSnippet(doc.rootUserGoal, 200, { stripUuid: true });
  const effectiveGoal = doc.userGoalOverride
    ? doc.userGoalOverride
    : applyPinnedTargetsToGoal(baseGoal, activePinnedTargets, { maxLen: 260 });
  const currentState =
    (hasV3 && fallbackInfo.liveActiveStepText) ||
    (hasV3 && doc.derivedSummary?.currentState) ||
    fallbackInfo.currentState ||
    '';
  const activeDecisions = doc.decisions.filter((d) => !dismissedSet.has(`dec:${d.hopCid}#${d.stepIdx}`));
  const milestones = resolveCharterMilestones({
    doc,
    hopNodes: tipHopNodes,
    evidence,
    dismissedSet,
  });
  const mergedGuardrails = buildMergedGuardrails(doc, dismissedSet);
  const tombstones = buildMergedTombstones(doc, dismissedSet);

  const docDrifts = detectRepoDocDrift(effectiveGitRoots, doc.kvAssertions);
  const chainArtifacts = collectChainBrainArtifacts(paths.brainDir, hopChainCids);
  const phase =
    doc.phaseOverride && !cleanNextStep && waitForInput !== true
      ? doc.phaseOverride
      : classifyHandoffPhase({ cleanNextStep, waitForInput, lastUser, lastAssistant });
  const hasUserEdits = Boolean(
    doc.revision > 0 ||
      doc.userGoalOverride ||
      doc.phaseOverride ||
      doc.userGuardrails.length > 0 ||
      doc.userTombstones.length > 0 ||
      doc.milestones.some((m) => m.source === 'user')
  );

  const charterSections = [];
  if (effectiveGoal) {
    const goalLabel = doc.userGoalOverride ? 'Authoritative Root Goal (User-Edited, ' : 'Original Root Goal (';
    charterSections.push(`- **${goalLabel}Hop 0 \`${rootCid.slice(0, 8)}\`)**: ${effectiveGoal}`);
  }
  if (!doc.userGoalOverride && activePinnedTargets.length > 0) {
    const tgtList = activePinnedTargets
      .map((t) => `${t.text}${t.hopCid ? ` (\`${t.hopCid.slice(0, 8)}#${t.stepIdx}\`)` : ''}`)
      .join(' · ');
    charterSections.push(`- **Pinned Quantitative Targets**: ${tgtList}`);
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
  if (milestones.length > 0) {
    const msGlyph = { done: '✓', active: '▶', pending: '○' };
    const msLines = milestones.slice(-10).map((m) => {
      const stagePrefix = m.stage ? `[${m.stage}] ` : '';
      return `  - [${msGlyph[m.status] || '○'}] ${stagePrefix}${m.text}`;
    });
    charterSections.push(`- **Execution Path / Milestones**:\n${msLines.join('\n')}`);
  }
  if (currentState) {
    charterSections.push(`- **Current State**: ${currentState}`);
  }
  if (docDrifts.length > 0) {
    const driftBullets = docDrifts
      .map((d) => `  - \`${d.relPath}:L${d.lineNo}\` has stale \`${d.key}=${d.docValue}\` -> **Authoritative Active Value**: \`${d.key}=${d.sessionValue}\``)
      .join('\n');
    charterSections.push(`- **Stale Repo Doc Overrides (Session Verdicts Win Over Repo Files)**:\n${driftBullets}`);
  }
  if (mergedGuardrails.length > 0 || tombstones.length > 0) {
    const items = [
      ...tombstones.slice(-6).map((t) => `  - [Tombstone] ${t.text}`),
      ...mergedGuardrails.slice(-MAX_RENDERED_GUARDRAILS).map((g) => {
        const tag = g.hopCid ? `${g.hopCid.slice(0, 8)}#${g.stepIdx}` : g.source === 'user' ? 'User' : 'Distilled';
        return `  - [${tag}] ${g.rule}`;
      }),
    ];
    charterSections.push(`- **Explicit User Guardrails, Taste & Negative Knowledge**:\n${items.join('\n')}`);
  }
  if (activeDecisions.length > 0) {
    const decLines = activeDecisions.slice(-MAX_RENDERED_DECISIONS).map((d) => {
      const sup = d.supersededBy ? ` *(SUPERSEDED by ${d.supersededBy} — do NOT revert to this)*` : '';
      const anchor = d.proposalAnchor ? ` [Context: ${d.proposalAnchor}] ->` : '';
      return `  - \`${d.hopCid.slice(0, 8)}#${d.stepIdx}\`${anchor} **User**: ${d.userVerdict}${sup}`;
    });
    charterSections.push(`- **Lineage Decision Ledger (Proposal -> Explicit User Verdict)**:\n${decLines.join('\n')}`);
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
    isLegacyReadOnly: Boolean(doc.isLegacyReadOnly),
    version: Number(doc.version) || 0,
    revision: doc.revision,
    decisions: activeDecisions,
    guardrails: doc.guardrails.filter((g) => !dismissedSet.has(`grd:${g.hopCid}#${g.stepIdx}`)),
    pinnedTargets: activePinnedTargets,
    milestones,
    mergedGuardrails,
    tombstones,
    phase,
    activeSubWorktree,
    chainArtifacts,
    docDrifts: docDrifts.map(({ rawOldLine, rawNewLine, ...publicFields }) => publicFields),
    rawDocDrifts: docDrifts,
    lastUserEditSummary: doc.lastUserEditSummary,
    hasUserEdits,
    currentState,
    distillStatus,
    distilledAtMs: Number(doc.derivedSummary?.derivedAtMs || 0),
    v4Items,
    latestReceipt: escortReceipts.latestReceipt,
    receipts: escortReceipts.receipts,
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
  {
    gitRoots = null,
    cleanNextStep = '',
    waitForInput = false,
    persist = true,
    currentTitle = '',
    opts = {},
  } = {}
) {
  const cid = getSafeCid(cidRaw);
  if (!cid || !paths?.stateDir || !paths?.brainDir) {
    const emptyNodes = cid ? [{ hopIndex: 0, cid, title: cid.slice(0, 8), isCurrent: true }] : [];
    const emptyRes = {
      schema: CHARTER_SCHEMA_VERSION,
      storageKey: '',
      worktreePath: '',
      cid: cid || '',
      rootCid: cid || '',
      tipCid: cid || '',
      isAncestorView: false,
      hopIndex: 0,
      hopChainCids: cid ? [cid] : [],
      hopNodes: emptyNodes,
      tipHopNodes: emptyNodes,
      rootUserGoal: '',
      userGoalOverride: '',
      effectiveGoal: '',
      isLegacyReadOnly: false,
      version: 0,
      revision: 0,
      decisions: [],
      guardrails: [],
      pinnedTargets: [],
      milestones: [],
      mergedGuardrails: [],
      tombstones: [],
      phase: waitForInput ? 'DISCUSS_PENDING' : 'EXECUTING',
      activeSubWorktree: null,
      chainArtifacts: [],
      docDrifts: [],
      lastUserEditSummary: '',
      hasUserEdits: false,
      currentState: '',
      distillStatus: 'local',
      distilledAtMs: 0,
      charterMarkdown: '',
    };
    return { res: emptyRes, internal: null };
  }

  const baseOpts = opts && typeof opts === 'object' ? opts : {};
  const lineageOpts = baseOpts.stateDir ? baseOpts : { ...baseOpts, stateDir: paths.stateDir };
  const lineage =
    baseOpts.lineageChain !== undefined ? baseOpts.lineageChain : resolveHandoffLineageForCid(cid, lineageOpts);
  const chainTip = resolveLineageChainTip(cid, lineage, {
    brainDir: paths.brainDir,
    conversationsDir: paths.conversationsDir || baseOpts.conversationsDir || '',
    currentTitle,
    opts: lineageOpts,
  });
  const rootCid = chainTip.rootCid || cid;
  const tipCid = chainTip.tipCid || cid;
  const isAncestorView = Boolean(chainTip.isAncestorView);
  const tipHopChainCids = chainTip.tipHopChainCids?.length > 0 ? chainTip.tipHopChainCids : [cid];
  const tipHopNodes =
    chainTip.tipHopNodes?.length > 0
      ? chainTip.tipHopNodes
      : [{ hopIndex: 0, cid, title: currentTitle || cid.slice(0, 8), isCurrent: true }];
  const hopChainCids = tipHopChainCids;
  const hopNodes = tipHopNodes.map((n) => ({
    ...n,
    isCurrent: n.cid === cid,
    isTip: n.cid === tipCid,
  }));
  const viewedIdx = tipHopNodes.findIndex((n) => n.cid === cid);
  const hopIndex = viewedIdx >= 0 ? viewedIdx : Math.max(0, (lineage?.ancestors || []).length);

  const storage = resolveCharterStorageContext(cid, paths, {
    gitRoots,
    worktreePath: baseOpts.worktreePath || '',
  });
  const loaded = loadStoredCharterDoc(paths, {
    cid,
    rootCid,
    tipCid,
    hopChainCids,
    storageKey: storage.storageKey,
    charterFile: storage.charterFile,
    worktreePath: storage.worktreePath,
    lineage,
  });
  const doc = loaded.doc;
  let dirty = Boolean(loaded.dirty);
  if (baseOpts.resetWatermarks === true) {
    doc.hopWatermarks = {};
    doc.hopEvidenceCache = {};
    doc.decisions = [];
    doc.guardrails = [];
    doc.kvAssertions = [];
    doc.pinnedTargets = [];
    doc.derivedSummary = null;
    dirty = true;
  }

  const needsTargetBackfill = loaded.needsTargetBackfill;
  const dismissedSet = new Set(doc.dismissedIds);
  const hopOrderMap = new Map(
    tipHopNodes.map((n, idx) => [n.cid, Number.isFinite(Number(n.hopIndex)) ? Number(n.hopIndex) : idx])
  );

  let lastUser = null;
  let lastAssistant = null;
  const recentObservedPaths = [];
  const scannedPinnedTargets = [];

  for (let i = 0; i < tipHopChainCids.length; i += 1) {
    const hCid = tipHopChainCids[i];
    const tfPath = transcriptPaths(hCid, { brainDir: paths.brainDir })?.full;
    const prevWm = doc.hopWatermarks[hCid] || { offset: 0, size: 0 };
    const isViewedHop = hCid === cid && !isAncestorView;
    let curSize = 0;
    try {
      curSize = fs.statSync(tfPath).size;
    } catch {
      curSize = 0;
    }

    const watermarkFresh = !isViewedHop && curSize > 0 && prevWm.size === curSize && prevWm.offset === curSize && (i > 0 || doc.rootUserGoal);
    const targetBackfillOnly = watermarkFresh && needsTargetBackfill;
    if (watermarkFresh && !targetBackfillOnly) {
      continue;
    }

    const startOffset = targetBackfillOnly
      ? 0
      : isViewedHop
        ? Math.max(0, Math.min(prevWm.offset || 0, Math.max(0, curSize - 256 * 1024)))
        : prevWm.size <= curSize
          ? prevWm.offset || 0
          : 0;

    if (needsTargetBackfill && isViewedHop && curSize > 256 * 1024) {
      const backfillTipScan = scanHopTranscriptSignals(hCid, tfPath, { startOffset: 0, isRootHop: false });
      if (backfillTipScan.pinnedTargets.length > 0) {
        scannedPinnedTargets.push(...backfillTipScan.pinnedTargets);
      }
    }

    const scanned = scanHopTranscriptSignals(hCid, tfPath, {
      startOffset,
      isRootHop: i === 0 && !doc.rootUserGoal,
    });

    if (scanned.pinnedTargets.length > 0) {
      scannedPinnedTargets.push(...scanned.pinnedTargets);
    }
    if (targetBackfillOnly) {
      continue;
    }

    if (i === 0 && scanned.hopFirstGoal && !doc.rootUserGoal) {
      doc.rootUserGoal = scanned.hopFirstGoal;
      dirty = true;
    }
    if (scanned.decisions.length > 0) {
      doc.decisions = mergeDecisionsWithSupersession(doc.decisions, scanned.decisions);
      dirty = true;
    }
    if (scanned.guardrails.length > 0) {
      doc.guardrails = mergeGuardrails(doc.guardrails, scanned.guardrails);
      dirty = true;
    }
    if (scanned.kvAssertions.length > 0) {
      const idxByKv = new Map();
      doc.kvAssertions.forEach((x, idx) => idxByKv.set(`${x.hopCid}:${x.stepIdx}:${x.key}`, idx));
      for (const kv of scanned.kvAssertions) {
        const k = `${kv.hopCid}:${kv.stepIdx}:${kv.key}`;
        const existingIdx = idxByKv.get(k);
        if (existingIdx !== undefined) {
          doc.kvAssertions[existingIdx] = kv;
        } else {
          idxByKv.set(k, doc.kvAssertions.length);
          doc.kvAssertions.push(kv);
        }
      }
      doc.kvAssertions = doc.kvAssertions.slice(-24);
      dirty = true;
    }
    if (isViewedHop) {
      lastUser = scanned.lastSubstantiveUser;
      lastAssistant = scanned.lastSubstantiveAssistant;
      recentObservedPaths.push(...scanned.observedPaths.slice(-16));
    }
    if (scanned.fileSize > 0 && (prevWm.offset !== scanned.nextOffset || prevWm.size !== scanned.fileSize)) {
      doc.hopWatermarks[hCid] = { offset: scanned.nextOffset, size: scanned.fileSize };
      dirty = true;
    }
  }

  const nextPinnedTargets = mergePinnedTargets(doc.pinnedTargets, scannedPinnedTargets, {
    dismissedSet,
    hopOrderMap,
    maxTargets: 4,
  });
  if (needsTargetBackfill || JSON.stringify(nextPinnedTargets) !== JSON.stringify(doc.pinnedTargets)) {
    doc.pinnedTargets = nextPinnedTargets;
    dirty = true;
  }

  const deterministicSignals = buildDeterministicDistillSignals(doc);
  const evidence = collectChainDistillEvidence(tipHopNodes, paths, {
    cachedDigests: doc.hopEvidenceCache,
    deterministicSignals,
  });
  if (evidence.updatedDigests && Object.keys(evidence.updatedDigests).length > 0) {
    for (const [dCid, entry] of Object.entries(evidence.updatedDigests)) {
      doc.hopEvidenceCache[dCid] = entry;
    }
    const cacheKeys = Object.keys(doc.hopEvidenceCache);
    if (cacheKeys.length > 32) {
      const keep = new Set(tipHopChainCids);
      for (const k of cacheKeys) {
        if (!keep.has(k) && Object.keys(doc.hopEvidenceCache).length > 32) {
          delete doc.hopEvidenceCache[k];
        }
      }
    }
    dirty = true;
  }

  // Discover real active sub-worktree (conv-worktrees binding OR recent tool paths inside a linked worktree)
  let activeSubWorktree = null;
  const convWt = readJsonOrFallback(path.join(paths.stateDir, 'conv-worktrees', `${cid}.json`), null);
  if (convWt?.worktreePath && fs.existsSync(convWt.worktreePath)) {
    const wtInfo = resolveGitWorktreeRootFromPath(convWt.worktreePath);
    if (wtInfo?.isLinkedWorktree) activeSubWorktree = wtInfo;
  }
  if (!activeSubWorktree && recentObservedPaths.length > 0) {
    for (let i = recentObservedPaths.length - 1; i >= 0; i -= 1) {
      const wtInfo = resolveGitWorktreeRootFromPath(recentObservedPaths[i]);
      if (wtInfo?.isLinkedWorktree) {
        activeSubWorktree = wtInfo;
        break;
      }
    }
  }

  const v4Sync = syncV4AnchorsForCharter(cid, doc, paths, {
    gitRoots,
    activeSubWorktree,
    worktreePath: storage.worktreePath,
    persist: false,
    opts: baseOpts,
  });
  if (v4Sync.dirty) dirty = true;

  const res = finalizeCharterResult({
    cid,
    rootCid,
    tipCid,
    isAncestorView,
    hopIndex,
    hopChainCids,
    hopNodes,
    tipHopNodes,
    storageKey: storage.storageKey,
    worktreePath: storage.worktreePath,
    doc,
    paths,
    gitRoots,
    activeSubWorktree,
    lastUser,
    lastAssistant,
    cleanNextStep,
    waitForInput,
    evidence,
    opts: baseOpts,
  });

  const nowMs = Number(baseOpts.now) > 0 ? Math.floor(Number(baseOpts.now)) : Date.now();
  const { sourceStamp } = computeCharterSourceStamp(cid, paths, {
    gitRoots,
    worktreePath: storage.worktreePath,
    charterFile: storage.charterFile,
  });
  const shouldWrite =
    persist &&
    (dirty ||
      !loaded.existedOnDisk ||
      Boolean(baseOpts.forceWrite) ||
      doc.cachedStatusPreview?.sourceStamp !== sourceStamp);

  if (shouldWrite) {
    try {
      const nextVer = (Number(doc.version) || 0) + 1;
      doc.tipCid = tipCid;
      doc.updatedAtMs = nowMs;
      const preview = buildCachedPreviewPayload(
        { ...res, version: nextVer, summary: { ...res.summary, version: nextVer } },
        gitRoots,
        sourceStamp
      );
      doc.cachedStatusPreview = preview;
      const writeRes = writeVersionedCharterDocSync(storage.charterFile, doc);
      if (writeRes.ok) {
        doc.version = writeRes.version;
        res.version = writeRes.version;
        res.summary.version = writeRes.version;
        preview.summary.version = writeRes.version;
        const charterFileStamp = readFileStampSync(storage.charterFile);
        setCachedCharterPreview(storage.charterFile, { charterFileStamp, sourceStamp, preview });
      }
    } catch {}
  } else if (loaded.existedOnDisk) {
    const charterFileStamp = readFileStampSync(storage.charterFile);
    if (charterFileStamp) {
      setCachedCharterPreview(storage.charterFile, {
        charterFileStamp,
        sourceStamp,
        preview: buildCachedPreviewPayload(res, gitRoots, sourceStamp),
      });
    }
  }
  if (persist) {
    if (v4Sync.repoRoot) syncRepoPitfalls(v4Sync.repoRoot, cid, doc.v4Items, paths, baseOpts);
    publishPostCompactionReanchorPacket(cid, doc, paths, {
      verifiedWorktree: v4Sync.verifiedWorktree,
      evidenceWatermark: v4Sync.evidenceWatermark,
      activeItems: doc.v4Items,
      ...baseOpts,
    });
  }

  return {
    res,
    internal: {
      cid,
      rootCid,
      tipCid,
      isAncestorView,
      hopIndex,
      hopChainCids,
      hopNodes,
      tipHopNodes,
      storage,
      loaded,
      doc,
      lineage,
      lineageOpts,
      activeSubWorktree,
      lastUser,
      lastAssistant,
      evidence,
      sourceStamp,
    },
  };
}

export function syncAndBuildLineageCharter(cidRaw, paths, options = {}) {
  return buildLineageCharterInternal(cidRaw, paths, options).res;
}

function charterResultToSummaryAndView(cid, c, gitRoots = null) {
  const milestoneDone = c.milestones.filter((m) => m.status === 'done').length;
  const activeMs = c.milestones.find((m) => m.status === 'active') || c.milestones.find((m) => m.status === 'pending');
  const rootGoalText = c.effectiveGoal || c.rootUserGoal || '';
  const v4Items = Array.isArray(c.v4Items) ? c.v4Items : [];
  const v4ItemCount = v4Items.length;
  const vetoCount = v4Items.filter((it) => it?.kind === 'user_veto').length;
  const deadEndCount = v4Items.filter((it) => it?.kind === 'verified_dead_end').length;
  const quantAnchorCount = v4Items.filter((it) => it?.kind === 'quant_anchor').length;
  const latestReceipt = c.latestReceipt || null;
  const repoPitfalls = Array.isArray(c.repoPitfalls) ? c.repoPitfalls : [];
  const repoPitfallCount = repoPitfalls.length;
  const hopCount = c.hopChainCids?.length || 1;
  const hasSignal = Boolean(v4ItemCount > 0 || latestReceipt || hopCount >= 2 || c.hasUserEdits);
  const summary = {
    schema: Number(c.schema || 4),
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
    milestoneDone,
    milestoneTotal: c.milestones.length,
    activeMilestone: activeMs?.text || '',
    guardrailCount: c.mergedGuardrails.length,
    tombstoneCount: c.tombstones.length,
    pinnedTargetCount: (c.pinnedTargets || []).length,
    artifactCount: c.chainArtifacts.length,
    phase: c.phase || 'EXECUTING',
    hasUserEdits: Boolean(c.hasUserEdits),
    currentState: c.currentState || '',
    distillStatus: c.distillStatus || 'local',
    distilledAtMs: Number(c.distilledAtMs || 0),
    v4ItemCount,
    vetoCount,
    deadEndCount,
    quantAnchorCount,
    latestReceipt,
    repoPitfallCount,
    hasSignal,
  };
  const view = {
    schema: Number(c.schema || 4),
    isLegacyReadOnly: Boolean(c.isLegacyReadOnly),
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
    currentState: c.currentState || '',
    distillStatus: c.distillStatus || 'local',
    distilledAtMs: Number(c.distilledAtMs || 0),
    phase: c.phase || 'EXECUTING',
    activeWorktreeRoot: c.activeSubWorktree?.topLevel || gitRoots?.topLevel || '',
    milestones: c.milestones,
    guardrails: c.mergedGuardrails,
    tombstones: c.tombstones,
    pinnedTargets: c.pinnedTargets || [],
    decisions: (c.decisions || []).slice(-MAX_RENDERED_DECISIONS),
    chainArtifacts: c.chainArtifacts,
    docDrifts: c.docDrifts || [],
    lastUserEditSummary: c.lastUserEditSummary || '',
    v4Items,
    latestReceipt,
    receipts: Array.isArray(c.receipts) ? c.receipts : [],
    repoPitfalls,
    workspaceTruth: c.workspaceTruth || null,
  };
  return { summary, view };
}

export function buildCharterViewModel(cidRaw, paths, { gitRoots = null, currentTitle = '', opts = {} } = {}) {
  const cid = getSafeCid(cidRaw);
  const built = syncAndBuildLineageCharter(cid, paths, {
    gitRoots,
    persist: opts.persist !== false,
    currentTitle,
    opts,
  });
  return charterResultToSummaryAndView(cid, built, gitRoots);
}

function appendDismissedId(doc, rawId) {
  const id = typeof rawId === 'string' ? rawId.trim().slice(0, 120) : '';
  if (!id) return;
  if (!doc.dismissedIds.includes(id)) {
    doc.dismissedIds = [...doc.dismissedIds, id].slice(-MAX_DISMISSED_IDS);
  }
}

function appendDismissedText(doc, rawText) {
  const clean = normalizeCharterText(rawText, 200);
  if (!clean) return;
  const norm = clean.toLowerCase();
  const existing = Array.isArray(doc.dismissedTexts) ? doc.dismissedTexts : [];
  if (!existing.some((t) => String(t || '').toLowerCase() === norm)) {
    doc.dismissedTexts = [...existing, clean].slice(-MAX_DISMISSED_IDS);
  }
}

export function updateLineageCharter(payload = {}, paths, opts = {}) {
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  if (!cid || !paths?.stateDir || !paths?.brainDir) {
    return { ok: false, error: 'invalid_charter_context' };
  }
  const op = typeof payload.op === 'string' ? payload.op.trim() : '';
  const gitRoots = opts.gitRoots || null;
  const { res: baseline, internal } = buildLineageCharterInternal(cid, paths, {
    gitRoots,
    persist: false,
    currentTitle: payload.currentTitle || '',
    opts,
  });
  if (!internal) {
    return { ok: false, error: 'invalid_charter_context' };
  }

  const { storage, loaded, doc, rootCid, lineage, lineageOpts, sourceStamp } = internal;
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
  const makeUserId = (prefix) => `${prefix}:${now.toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
  let editSummary = '';
  let isV4Op = false;
  let republishReanchor = false;
  const extraOpFields = {};
  const effectiveRepoRoot =
    internal.activeSubWorktree?.mainRoot || gitRoots?.mainRoot || internal.activeSubWorktree?.topLevel || gitRoots?.topLevel || storage.worktreePath || '';

  switch (op) {
    case 'setGoal': {
      const nextGoal = normalizeCharterText(payload.text, 320);
      doc.userGoalOverride = nextGoal;
      editSummary = nextGoal ? `Updated goal: ${nextGoal.slice(0, 80)}` : 'Cleared goal override';
      break;
    }
    case 'addMilestone': {
      const text = normalizeCharterText(payload.text, 160);
      if (!text) return { ok: false, error: 'empty_milestone_text' };
      const status = VALID_MILESTONE_STATUSES.has(payload.status) ? payload.status : 'pending';
      doc.milestones = [
        ...doc.milestones,
        { id: makeUserId('ms:u'), text, status, hopIndex: baseline.hopIndex || 0, source: 'user', updatedAtMs: now },
      ].slice(-MAX_STORED_MILESTONES);
      editSummary = `Added milestone: ${text.slice(0, 80)}`;
      break;
    }
    case 'toggleMilestone': {
      const targetId = typeof payload.id === 'string' ? payload.id.trim().slice(0, 120) : '';
      if (!targetId) return { ok: false, error: 'missing_milestone_id' };
      const nextCycle = { pending: 'active', active: 'done', done: 'pending' };
      let found = doc.milestones.find((m) => m.id === targetId);
      if (!found) {
        const autoMatch = (baseline.milestones || []).find((m) => m.id === targetId);
        if (!autoMatch) return { ok: false, error: 'milestone_not_found' };
        found = { ...autoMatch, updatedAtMs: now };
        doc.milestones = [...doc.milestones, found].slice(-MAX_STORED_MILESTONES);
      }
      const nextStatus = VALID_MILESTONE_STATUSES.has(payload.status)
        ? payload.status
        : nextCycle[found.status] || 'active';
      found.status = nextStatus;
      found.updatedAtMs = now;
      editSummary = `Milestone [${nextStatus}]: ${found.text.slice(0, 80)}`;
      break;
    }
    case 'removeMilestone': {
      const targetId = typeof payload.id === 'string' ? payload.id.trim().slice(0, 120) : '';
      if (!targetId) return { ok: false, error: 'missing_milestone_id' };
      const removedMs =
        doc.milestones.find((m) => m.id === targetId) ||
        (baseline.milestones || []).find((m) => m.id === targetId);
      if (removedMs?.text) appendDismissedText(doc, removedMs.text);
      doc.milestones = doc.milestones.filter((m) => m.id !== targetId);
      appendDismissedId(doc, targetId);
      editSummary = `Removed milestone ${targetId.slice(0, 32)}`;
      break;
    }
    case 'addGuardrail': {
      const rule = normalizeCharterText(payload.text, 200);
      if (!rule) return { ok: false, error: 'empty_guardrail_text' };
      doc.userGuardrails = [
        ...doc.userGuardrails,
        { id: makeUserId('grd:u'), rule, createdAtMs: now },
      ].slice(-MAX_STORED_USER_ITEMS);
      editSummary = `Added guardrail: ${rule.slice(0, 80)}`;
      break;
    }
    case 'removeGuardrail': {
      const targetId = typeof payload.id === 'string' ? payload.id.trim().slice(0, 120) : '';
      if (!targetId) return { ok: false, error: 'missing_guardrail_id' };
      const removedGrd =
        doc.userGuardrails.find((g) => g.id === targetId) ||
        (baseline.mergedGuardrails || []).find((g) => g.id === targetId);
      if (removedGrd?.rule || removedGrd?.text) appendDismissedText(doc, removedGrd.rule || removedGrd.text);
      doc.userGuardrails = doc.userGuardrails.filter((g) => g.id !== targetId);
      appendDismissedId(doc, targetId);
      editSummary = `Removed guardrail ${targetId.slice(0, 32)}`;
      break;
    }
    case 'addTombstone': {
      const text = normalizeCharterText(payload.text, 200);
      if (!text) return { ok: false, error: 'empty_tombstone_text' };
      doc.userTombstones = [
        ...doc.userTombstones,
        { id: makeUserId('tomb:u'), text, createdAtMs: now },
      ].slice(-MAX_STORED_USER_ITEMS);
      editSummary = `Added dead-end: ${text.slice(0, 80)}`;
      break;
    }
    case 'removeTombstone': {
      const targetId = typeof payload.id === 'string' ? payload.id.trim().slice(0, 120) : '';
      if (!targetId) return { ok: false, error: 'missing_tombstone_id' };
      const removedTomb =
        doc.userTombstones.find((t) => t.id === targetId) ||
        (baseline.tombstones || []).find((t) => t.id === targetId);
      if (removedTomb?.text) appendDismissedText(doc, removedTomb.text);
      doc.userTombstones = doc.userTombstones.filter((t) => t.id !== targetId);
      appendDismissedId(doc, targetId);
      editSummary = `Removed dead-end ${targetId.slice(0, 32)}`;
      break;
    }
    case 'removeTarget':
    case 'dismissTarget':
    case 'dismiss': {
      const targetId = typeof payload.id === 'string' ? payload.id.trim().slice(0, 120) : '';
      if (!targetId) return { ok: false, error: 'missing_target_id' };
      if (op === 'dismiss' && /^(?:ms:|dms:|fb:)/.test(targetId)) {
        const removedMs =
          doc.milestones.find((m) => m.id === targetId) ||
          (baseline.milestones || []).find((m) => m.id === targetId);
        if (removedMs?.text) appendDismissedText(doc, removedMs.text);
        doc.milestones = doc.milestones.filter((m) => m.id !== targetId);
      } else if (op === 'dismiss' && /^(?:grd:|dgrd:|inv:)/.test(targetId)) {
        const removedGrd =
          doc.userGuardrails.find((g) => g.id === targetId) ||
          (baseline.mergedGuardrails || []).find((g) => g.id === targetId);
        if (removedGrd?.rule || removedGrd?.text) appendDismissedText(doc, removedGrd.rule || removedGrd.text);
        doc.userGuardrails = doc.userGuardrails.filter((g) => g.id !== targetId);
      } else if (op === 'dismiss' && /^(?:tomb:|dtomb:|sup:)/.test(targetId)) {
        const removedTomb =
          doc.userTombstones.find((t) => t.id === targetId) ||
          (baseline.tombstones || []).find((t) => t.id === targetId);
        if (removedTomb?.text) appendDismissedText(doc, removedTomb.text);
        doc.userTombstones = doc.userTombstones.filter((t) => t.id !== targetId);
      } else {
        doc.pinnedTargets = (doc.pinnedTargets || []).filter((t) => t.id !== targetId);
      }
      appendDismissedId(doc, targetId);
      editSummary = `Dismissed ${targetId.slice(0, 32)}`;
      break;
    }
    case 'setPhase': {
      const phase = typeof payload.phase === 'string' ? payload.phase.trim() : '';
      if (!VALID_PHASE_OVERRIDES.has(phase)) return { ok: false, error: 'invalid_phase' };
      doc.phaseOverride = phase;
      editSummary = phase ? `Phase -> ${phase}` : 'Cleared phase override';
      break;
    }
    case 'dismiss_v4_item': {
      const targetId = typeof payload.id === 'string' ? payload.id.trim().slice(0, 120) : '';
      if (!targetId) return { ok: false, error: 'missing_v4_item_id' };
      appendDismissedId(doc, targetId);
      doc.v4Items = (Array.isArray(doc.v4Items) ? doc.v4Items : []).filter((it) => it && it.id !== targetId);
      editSummary = `Dismissed anchor ${targetId.slice(0, 32)}`;
      isV4Op = true;
      republishReanchor = true;
      break;
    }
    case 'resolve_v4_item': {
      const targetId = typeof payload.id === 'string' ? payload.id.trim().slice(0, 120) : '';
      if (!targetId) return { ok: false, error: 'missing_v4_item_id' };
      if (!Array.isArray(doc.resolvedIds)) doc.resolvedIds = [];
      if (!doc.resolvedIds.includes(targetId)) doc.resolvedIds = [...doc.resolvedIds, targetId].slice(-MAX_DISMISSED_IDS);
      doc.v4Items = (Array.isArray(doc.v4Items) ? doc.v4Items : []).filter((it) => it && it.id !== targetId);
      editSummary = `Resolved anchor ${targetId.slice(0, 32)}`;
      isV4Op = true;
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
      isV4Op = true;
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
      isV4Op = true;
      break;
    }
    default:
      return { ok: false, error: 'unsupported_charter_op' };
  }

  if (!isV4Op) doc.revision = currentRevision + 1;
  doc.lastUserEditSummary = editSummary.slice(0, 240);
  doc.updatedAtMs = now;
  const predictedVersion = currentVersion + 1;
  doc.version = predictedVersion;
  if (republishReanchor) {
    publishPostCompactionReanchorPacket(cid, doc, paths, {
      verifiedWorktree: internal.activeSubWorktree?.topLevel || gitRoots?.topLevel || storage.worktreePath || '',
      activeItems: doc.v4Items,
      forcePublish: true,
      ...opts,
    });
  }

  const updatedRes = finalizeCharterResult({
    cid,
    rootCid,
    tipCid: internal.tipCid,
    isAncestorView: internal.isAncestorView,
    hopIndex: internal.hopIndex,
    hopChainCids: internal.hopChainCids,
    hopNodes: internal.hopNodes,
    tipHopNodes: internal.tipHopNodes,
    storageKey: storage.storageKey,
    worktreePath: storage.worktreePath,
    doc,
    paths,
    gitRoots,
    activeSubWorktree: internal.activeSubWorktree,
    lastUser: internal.lastUser,
    lastAssistant: internal.lastAssistant,
    evidence: internal.evidence,
    opts,
  });
  const preview = buildCachedPreviewPayload(updatedRes, gitRoots, sourceStamp);
  doc.cachedStatusPreview = preview;
  doc.version = currentVersion;

  const writeRes = writeVersionedCharterDocSync(storage.charterFile, doc, { expectedVersion: currentVersion });
  if (!writeRes.ok) {
    return writeRes;
  }
  doc.version = writeRes.version;
  updatedRes.version = writeRes.version;
  const { summary, view } = charterResultToSummaryAndView(cid, updatedRes, gitRoots);
  preview.summary = summary;
  const charterFileStamp = readFileStampSync(storage.charterFile);
  setCachedCharterPreview(storage.charterFile, { charterFileStamp, sourceStamp, preview });

  if (!isV4Op) {
    writePreInvocationLegacyMirrorIfSafe({
      stateDir: paths.stateDir,
      cid,
      rootCid,
      storageKey: storage.storageKey,
      doc: writeRes.doc,
      lineage,
      lineageOpts,
    });
  }

  return { ok: true, version: writeRes.version, revision: doc.revision, summary, view, repoPitfalls: view.repoPitfalls, ...extraOpFields };
}

export async function updateLineageCharterSerialized(payload = {}, paths, opts = {}) {
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  if (!cid || !paths?.stateDir || !paths?.brainDir) {
    return { ok: false, error: 'invalid_charter_context' };
  }
  const storage = resolveCharterStorageContext(cid, paths, {
    gitRoots: opts.gitRoots || null,
    worktreePath: opts.worktreePath || '',
  });
  return runSerializedCharterOp(storage.charterFile, () => updateLineageCharter(payload, paths, opts));
}

export async function redistillLineageCharter(payload = {}, paths, opts = {}) {
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  if (!cid || !paths?.stateDir || !paths?.brainDir) {
    return { ok: false, error: 'invalid_charter_context' };
  }
  const gitRoots = opts.gitRoots || null;
  const storage = resolveCharterStorageContext(cid, paths, {
    gitRoots,
    worktreePath: opts.worktreePath || '',
  });
  return runSerializedCharterOp(storage.charterFile, () => {
    const built = syncAndBuildLineageCharter(cid, paths, {
      gitRoots,
      persist: true,
      currentTitle: payload.currentTitle || '',
      opts: { ...opts, resetWatermarks: true, forceWrite: true },
    });
    const { summary, view } = charterResultToSummaryAndView(cid, built, gitRoots);
    return {
      ok: true,
      distilled: true,
      version: summary.version || 0,
      revision: summary.revision || 0,
      distillStatus: 'local',
      summary,
      view,
    };
  });
}
