/**
 * Decision inbox combines live blockers, stalls and reviews with the shared cached Git scan.
 * Trust only authorized bindings for paths and project IDs. The remote formatter rebuilds
 * items from its own allowlist, without desktop summaries or write actions.
 */
import { clampNonNegInt, sanitizeInline } from '../../shared/sanitize.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {
  ANTIGRAVITY_BRAIN_DIR, HOME, NATIVE_PROJECTS_DIR, STATE_DIR, readJsonOrFallback,
  resolveNow,
} from '../env.mjs';
import { normalizeWaitingStepsWithSha, readConversationListFromDisk } from '../remote/disk-fallback.mjs';
import { isRemoteConversationRef, isReadOnlyRemoteEntry } from '../../../remote/shared/protocol.mjs';
import {
  INBOX_SCHEMA_VERSION, MAX_RAW_LIVE_SCAN, collectRemoteInboxItems,
  remoteInboxFields, sanitizeRemoteConversationsInput,
} from './inbox-format.mjs';
export { collectRemoteInboxItems, sanitizeRemoteConversationsInput };
export { INBOX_SCHEMA_VERSION, VALID_INBOX_KINDS, sanitizeInboxForRemote } from './inbox-format.mjs';
import {
  CONV_WORKTREES_DIR, SAFE_CID_RE, loadConversationWorktreeMap, normalizeRealPath,
} from '../worktrees.mjs';
import { inspectConversationBgState, redactCommandPreview } from './bg-task-status.mjs';
import {
  MAX_SCAN_REPOS, buildCollisionItems, invalidateInboxGitCache, readAuthorizedProjectCatalog, resetInboxGitCache,
  scanInboxGitLayerAsync, sha1Short, verifyWaitingStepAgainstLocks,
} from './inbox-git-scan.mjs';
import { isSubagentConversationFromDb } from './opus-gate-service.mjs';
import { redactCommandText } from './receipt-transcript.mjs';

export { invalidateInboxGitCache, resetInboxGitCache };

export const BLOCKING_INBOX_KINDS = new Set(['lock', 'approval', 'question']);

const MAX_LIVE_CONVERSATIONS = 200;
const MAX_WAITING_PER_CONVO = 12;
const MAX_STALL_INSPECTIONS = 24;
const MAX_VERDICT_FILES = 32;
const VERDICT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_STALL_THRESHOLD_MS = 10 * 60 * 1000;
const MAX_EFFECTIVE_STALL_THRESHOLD_MS = 300_000;
const UNBOUND_WORKTREE_COOLDOWN_MS = 60 * 1000;
const DISMISSAL_TTL_MS = 24 * 60 * 60 * 1000;
const SAFE_ITEM_ID_RE = /^[A-Za-z0-9._:-]{4,160}$/;

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 1e11) return Math.floor(n);
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return 0;
}

function sanitizeSafeSummary(rawText, maxLen = 180) {
  return redactCommandText(sanitizeInline(rawText, maxLen + 40), maxLen);
}

/* ---- Dismissal Ledger (Atomic JSON in stateDir) ---- */

function getDismissalsFile(opts = {}) {
  return path.join(opts.stateDir || STATE_DIR, 'inbox-dismissals.json');
}

function sanitizeSuppressedFiles(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of rawList) {
    if (typeof raw !== 'string') continue;
    const p = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').slice(0, 200);
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= 64) break;
  }
  return out;
}

export function loadInboxDismissals(opts = {}) {
  const now = resolveNow(opts);
  const filePath = getDismissalsFile(opts);
  const raw = readJsonOrFallback(filePath, null);
  const entries = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object' ? raw.entries : {};
  const alive = {};
  for (const [id, rec] of Object.entries(entries)) {
    if (!SAFE_ITEM_ID_RE.test(id) || !rec || typeof rec !== 'object') continue;
    const dismissedAt = Number(rec.dismissedAt || 0);
    if (!dismissedAt || now - dismissedAt > DISMISSAL_TTL_MS) continue;
    const suppressedFiles = sanitizeSuppressedFiles(rec.suppressedFiles);
    alive[id] = {
      dismissedAt,
      fingerprint: typeof rec.fingerprint === 'string' ? rec.fingerprint.slice(0, 64) : '',
      kind: typeof rec.kind === 'string' ? rec.kind.slice(0, 32) : '',
      ...(suppressedFiles.length > 0 ? { suppressedFiles } : {}),
    };
  }
  return alive;
}

function isItemDismissed(dismissals, item) {
  if (!item || BLOCKING_INBOX_KINDS.has(item.kind)) return false;
  const rec = dismissals[item.id];
  if (!rec) return false;
  // For collision clusters, stay dismissed as long as every current colliding file
  // was already acknowledged (so resolving a file doesn't re-alert, while a new file resurfaces).
  if (
    item.kind === 'swarm_alert' &&
    item.meta?.alertType === 'collision' &&
    Array.isArray(rec.suppressedFiles) &&
    rec.suppressedFiles.length > 0 &&
    Array.isArray(item.meta?.collisionFiles) &&
    item.meta.collisionFiles.length > 0
  ) {
    const suppressed = new Set(rec.suppressedFiles);
    return item.meta.collisionFiles.every((f) => suppressed.has(f));
  }
  if (!rec.fingerprint || !item.fingerprint) return true;
  return rec.fingerprint === item.fingerprint;
}

/* ---- Untrusted Live Conversation Sanitizer (P1-2 + P2-1) ---- */

function sanitizeWaitingStepInput(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const questions = Array.isArray(raw.questions)
    ? raw.questions.slice(0, 6).map((q) => ({
        question: sanitizeInline(q?.question || q?.title || '', 140),
      }))
    : [];
  return {
    stepIndex: clampNonNegInt(raw.stepIndex) || 0,
    toolName: sanitizeInline(raw.toolName || '', 64),
    action: sanitizeSafeSummary(raw.action || '', 220),
    commandLine: redactCommandText(raw.commandLine || '', 240),
    trajectoryId: sanitizeInline(raw.trajectoryId || '', 96),
    interactionCase: sanitizeInline(raw.interactionCase || '', 48),
    ...(typeof raw.targetPath === 'string' && raw.targetPath.trim()
      ? { targetPath: sanitizeInline(raw.targetPath, 220) }
      : {}),
    ...(questions.length > 0 ? { questions } : {}),
  };
}

function isConversationActiveRecord(c) {
  if (!c || typeof c !== 'object') return false;
  const st = String(c.status || '').trim().toUpperCase();
  return (
    st === 'RUNNING' ||
    st === 'WAITING' ||
    Boolean(c.notFullyIdle) ||
    Number(c.backgroundTaskCount || 0) > 0 ||
    Boolean(c.hasRunningSubagents) ||
    Boolean(c.hasActiveChildren) ||
    (Array.isArray(c.waitingSteps) && c.waitingSteps.length > 0) ||
    (Array.isArray(c.waitingSubagents) && c.waitingSubagents.length > 0)
  );
}

/**
 * Strictly strips untrusted filesystem paths (`repoRoot`, `worktreePath`, `projectId`)
 * from renderer-provided `liveConversations`, prioritizes active/waiting chats before
 * capping at 200, validates CIDs, and normalizes waiting steps with deterministic SHA hashes (P1-2 & P2-1).
 */
export function sanitizeLiveConversationsInput(rawList) {
  return scanLocalConversations(rawList, {});
}

function scanLocalConversations(rawList, scan) {
  if (!Array.isArray(rawList)) return [];
  const candidates = [];
  const seen = new Set();

  const scanCap = Math.min(rawList.length, MAX_RAW_LIVE_SCAN);
  if (rawList.length > scanCap) scan.truncated = true;
  for (let i = 0; i < scanCap; i += 1) {
    const raw = rawList[i];
    if (!raw || typeof raw !== 'object') continue;
    const id =
      typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim()
        : typeof raw.cascadeId === 'string' && raw.cascadeId.trim() ? raw.cascadeId.trim() : '';
    if (!id || isRemoteConversationRef(id) || isReadOnlyRemoteEntry(raw) || !SAFE_CID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);

    const rawParent = typeof raw.parentConversationId === 'string' ? raw.parentConversationId.trim() : '';
    const parentConversationId = rawParent && SAFE_CID_RE.test(rawParent) && rawParent !== id ? rawParent : '';

    const rawSteps = boundedRows(raw.waitingSteps, MAX_WAITING_PER_CONVO, scan);
    const cleanedSteps = rawSteps.map(sanitizeWaitingStepInput).filter(Boolean);
    const normalizedSteps = normalizeWaitingStepsWithSha(id, cleanedSteps).map((norm, idx) => ({
      ...norm,
      ...(cleanedSteps[idx]?.targetPath ? { targetPath: cleanedSteps[idx].targetPath } : {}),
    }));

    const rawWaitingSubs = boundedRows(raw.waitingSubagents, 16, scan);
    const waitingSubagents = [];
    for (const sub of rawWaitingSubs) {
      if (!sub || typeof sub !== 'object') continue;
      const subId = typeof sub.id === 'string' ? sub.id.trim() : '';
      if (!subId || isReadOnlyRemoteEntry(sub) || !SAFE_CID_RE.test(subId) || subId === id) continue;
      const subCleaned = boundedRows(sub.waitingSteps, MAX_WAITING_PER_CONVO, scan)
        .map(sanitizeWaitingStepInput)
        .filter(Boolean);
      if (subCleaned.length === 0) continue;
      const subNorm = normalizeWaitingStepsWithSha(subId, subCleaned).map((norm, idx) => ({
        ...norm,
        ...(subCleaned[idx]?.targetPath ? { targetPath: subCleaned[idx].targetPath } : {}),
      }));
      waitingSubagents.push({
        id: subId,
        title: sanitizeSafeSummary(sub.title || subId.slice(0, 8), 120), waitingSteps: subNorm,
      });
    }

    candidates.push({
      id,
      title: sanitizeSafeSummary(raw.title || raw.summary || id.slice(0, 8), 120),
      status: sanitizeInline(raw.status || 'IDLE', 32).toUpperCase(),
      lastModifiedTime: parseTimestampMs(raw.lastModifiedTime), parentConversationId,
      notFullyIdle: Boolean(raw.notFullyIdle),
      backgroundTaskCount: clampNonNegInt(raw.backgroundTaskCount) || 0,
      hasRunningSubagents: Boolean(raw.hasRunningSubagents),
      hasActiveChildren: Boolean(raw.hasActiveChildren), waitingSteps: normalizedSteps,
      waitingSubagents, _origIdx: candidates.length,
    });
  }

  if (candidates.length > MAX_LIVE_CONVERSATIONS) {
    candidates.sort((a, b) => {
      const actDiff = (isConversationActiveRecord(b) ? 1 : 0) - (isConversationActiveRecord(a) ? 1 : 0);
      if (actDiff !== 0) return actDiff;
      const tsDiff = (b.lastModifiedTime || 0) - (a.lastModifiedTime || 0);
      if (tsDiff !== 0) return tsDiff;
      return a._origIdx - b._origIdx;
    });
  }

  return boundedRows(candidates, MAX_LIVE_CONVERSATIONS, scan).map(({ _origIdx, ...rec }) => rec);
}

function boundedRows(rows, limit, scan) {
  if (!Array.isArray(rows)) return [];
  if (rows.length > limit) scan.truncated = true;
  return rows.slice(0, limit);
}

function bindingFields({ project, repoRoot, worktreePath, branch }) {
  return { project, repoRoot, worktreePath, branch };
}

function resolveAuthorizedBindingForCid(cid, convWtMap, catalog) {
  const empty = { repoRoot: '', worktreePath: '', branch: '', project: '', projectId: '' };
  if (!cid || !SAFE_CID_RE.test(cid)) return empty;
  const rec = convWtMap?.entries?.[cid];
  if (!rec || typeof rec !== 'object') return empty;

  const rawRepo = typeof rec.repoRoot === 'string' ? rec.repoRoot.trim() : '';
  const rawWt = typeof rec.worktreePath === 'string' ? rec.worktreePath.trim() : '';
  const repoNorm = rawRepo ? normalizeRealPath(rawRepo) : '';
  if (!repoNorm) return empty;

  const projEntry = catalog.byNorm.get(repoNorm) || null;
  if (!projEntry) return empty; // Fail-closed: only expose daemon-authorized repositories

  return {
    repoRoot: projEntry.dirPath, worktreePath: rawWt || projEntry.dirPath,
    branch: sanitizeInline(rec.branch || '', 96), project: projEntry.name, projectId: projEntry.id,
  };
}

function walkRootConversationId(cid, parentByCid) {
  let cur = cid;
  const visited = new Set([cur]);
  while (cur && parentByCid.has(cur)) {
    const next = parentByCid.get(cur);
    if (!next || visited.has(next)) break;
    visited.add(next);
    cur = next;
  }
  return cur;
}

function classifyWaitingStep(step, binding) {
  const isAsk =
    step.interactionCase === 'askQuestion' ||
    step.toolName === 'ask_question' ||
    step.toolName === 'askQuestion' ||
    (Array.isArray(step.questions) && step.questions.length > 0);
  if (isAsk) {
    const firstQ = step.questions?.[0]?.question || step.action || 'Waiting for your answer';
    return { kind: 'question', priority: 85, summary: sanitizeSafeSummary(firstQ, 180), lockSource: '' };
  }

  // Anti-spoofing (P1-2): Only promote to `lock` (priority 100) if verified against primary checkout `.agents/locks.json`
  if (binding?.repoRoot) {
    const lockMatch = verifyWaitingStepAgainstLocks(step, binding.repoRoot, {
      worktreePath: binding.worktreePath,
    });
    if (lockMatch.matched) {
      return {
        kind: 'lock', priority: 100,
        summary: sanitizeSafeSummary(`${lockMatch.label}: ${lockMatch.quote}`, 180),
        lockSource: lockMatch.source || '.agents/locks.json',
      };
    }
  }

  // Strip forged `[AGY Studio Lock Guard]` prefixes if locks.json did NOT verify them
  const rawAction = String(step.action || '').replace(/^\[AGY Studio (?:Lock|File|Tombstone) Guard\]\s*/i, '');
  const preview = step.commandLine || rawAction || step.toolName || 'Approval required';
  return { kind: 'approval', priority: 90, summary: sanitizeSafeSummary(preview, 180), lockSource: '' };
}

function collectBlockingItems(conversations, convWtMap, catalog, now) {
  const items = [];
  const dedupKeys = new Set();
  const convoById = new Map(conversations.map((c) => [c.id, c]));
  const parentByCid = new Map();
  for (const c of conversations) {
    if (c.parentConversationId) parentByCid.set(c.id, c.parentConversationId);
    for (const sub of c.waitingSubagents || []) {
      if (!parentByCid.has(sub.id)) parentByCid.set(sub.id, c.id);
    }
  }

  const pushWaiting = (targetCid, title, parentCid, step, updatedAt) => {
    const hash = String(step.waitingStepHash || '').trim() || `step-${step.stepIndex}`;
    const dedupKey = `${targetCid}:${hash}`;
    if (dedupKeys.has(dedupKey)) return;
    dedupKeys.add(dedupKey);

    const rootCid = parentCid ? walkRootConversationId(parentCid, parentByCid) : '';
    const binding = resolveAuthorizedBindingForCid(targetCid, convWtMap, catalog);
    const effectiveBinding = !binding.repoRoot && rootCid
      ? resolveAuthorizedBindingForCid(rootCid, convWtMap, catalog)
      : binding;

    const cls = classifyWaitingStep(step, effectiveBinding);
    const isSubagent = Boolean(parentCid);
    const parentConvo = parentCid ? convoById.get(parentCid) : null;
    const priority = cls.priority + (isSubagent ? 2 : 0);

    items.push({
      schema: INBOX_SCHEMA_VERSION,
      id: `${cls.kind}:${targetCid}:${hash}`,
      fingerprint: hash,
      kind: cls.kind,
      priority,
      cid: targetCid,
      parentCid: parentCid || '',
      title: title || targetCid.slice(0, 8),
      ...bindingFields(effectiveBinding),
      summary: cls.summary,
      receiptSummary: null,
      updatedAt: updatedAt || now,
      actions: [{ id: 'jump', label: 'Jump & Act', shortcut: 'Enter' }],
      meta: {
        isSubagent,
        ...(parentCid ? { rootCid: rootCid || parentCid } : {}),
        ...(parentConvo?.title ? { parentTitle: parentConvo.title } : {}),
        ...(step.toolName ? { toolName: step.toolName } : {}), stepIndex: Number(step.stepIndex || 0),
        waitingStepHash: hash,
        ...(step.interactionCase ? { interactionCase: step.interactionCase } : {}),
        ...(Array.isArray(step.questions) && step.questions.length > 0 ? { questionCount: step.questions.length } : {}),
        ...(cls.lockSource ? { lockSource: cls.lockSource } : {}),
        ...(effectiveBinding.projectId ? { projectId: effectiveBinding.projectId } : {}),
      },
    });
  };

  for (const c of conversations) {
    for (const step of c.waitingSteps || []) {
      pushWaiting(c.id, c.title, c.parentConversationId, step, c.lastModifiedTime);
    }
    for (const sub of c.waitingSubagents || []) {
      for (const step of sub.waitingSteps || []) {
        pushWaiting(sub.id, sub.title, c.id, step, c.lastModifiedTime);
      }
    }
  }
  return items;
}

/* ---- Active Conversation & Worktree State Maps (Fast Layer, Uncached) ---- */

function buildActiveStateMaps(conversations, blockingCids, convWtMap) {
  const parentByCid = new Map();
  const childrenByParent = new Map();
  for (const c of conversations) {
    if (!c?.id) continue;
    if (c.parentConversationId) {
      parentByCid.set(c.id, c.parentConversationId);
      let kids = childrenByParent.get(c.parentConversationId);
      if (!kids) {
        kids = [];
        childrenByParent.set(c.parentConversationId, kids);
      }
      kids.push(c);
    }
  }

  const activeConversationCids = new Set();
  const activeChildrenByParent = new Map();
  for (const c of conversations) {
    if (!c?.id) continue;
    const isActive = isConversationActiveRecord(c) || blockingCids.has(c.id);
    if (!isActive) continue;
    if (c.parentConversationId) {
      let activeKids = activeChildrenByParent.get(c.parentConversationId);
      if (!activeKids) {
        activeKids = [];
        activeChildrenByParent.set(c.parentConversationId, activeKids);
      }
      activeKids.push(c.id);
    }
    let cur = c.id;
    const visited = new Set();
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      activeConversationCids.add(cur);
      cur = parentByCid.get(cur) || '';
    }
  }

  const activeWorktreeNorms = new Set();
  if (convWtMap?.entries && typeof convWtMap.entries === 'object') {
    for (const [entryCid, rec] of Object.entries(convWtMap.entries)) {
      if (!activeConversationCids.has(entryCid) || !rec || typeof rec !== 'object') continue;
      const wtNorm = normalizeRealPath(rec.worktreePath || '');
      if (wtNorm) activeWorktreeNorms.add(wtNorm);
    }
  }

  return { activeConversationCids, activeChildrenByParent, childrenByParent, parentByCid, activeWorktreeNorms };
}

/* ---- Opus Gate Unresolved REVISE/HOLD Verdicts ---- */

function reviewActions(first) {
  return [
    { id: first, label: first === 'review' ? 'Review' : 'Receipt', shortcut: 'r' },
    { id: 'jump', label: 'Open Chat', shortcut: 'Enter' },
    { id: 'dismiss', label: 'Dismiss', shortcut: 'd' },
  ];
}

function collectReviewItems(convoById, convWtMap, catalog, opts = {}) {
  const now = resolveNow(opts);
  const stateDir = opts.stateDir || STATE_DIR;
  const conversationsDir =
    opts.conversationsDir ||
    process.env.ANTI_CLAUDE_CONVERSATIONS_DIR ||
    path.join(HOME, '.gemini', 'antigravity', 'conversations');
  const pluginDataDir = opts.pluginDataDir || path.join(stateDir, 'opus-gate-data');
  const activeChildrenByParent = opts.activeChildrenByParent || new Map();
  const parentByCid = opts.parentByCid || new Map();
  const items = [];

  // Subagent / child conversations report to their parent coordinator and must never
  // appear as standalone "Review" items (even after they finish and transition to IDLE).
  const isSubagentCid = (cid, convo) => {
    if (convo?.parentConversationId) return true;
    if (parentByCid.has(cid)) return true;
    return isSubagentConversationFromDb(cid, { conversationsDir });
  };

  // Unresolved REVISE / HOLD verdicts from opus-gate-data (drop stale verdicts when linked worktree was landed/deleted)
  try {
    if (pluginDataDir && fs.existsSync(pluginDataDir)) {
      const ents = boundedRows(fs.readdirSync(pluginDataDir, { withFileTypes: true }), MAX_VERDICT_FILES * 2, opts.scan);
      for (const ent of ents) {
        if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
        const cid = ent.name.slice(0, -'.json'.length);
        if (!SAFE_CID_RE.test(cid)) continue;
        const rec = readJsonOrFallback(path.join(pluginDataDir, ent.name), null);
        if (!rec || typeof rec !== 'object') continue;
        const verdict = String(rec.lastVerdict || '').trim().toUpperCase();
        if (verdict !== 'REVISE' && verdict !== 'HOLD') continue;
        const auditedAt = Number(rec.lastAuditedAt || 0);
        if (!auditedAt || now - auditedAt > VERDICT_WINDOW_MS) continue;

        const hasActiveChild = (activeChildrenByParent.get(cid)?.length || 0) > 0;
        if (hasActiveChild) continue;

        const rawBind = convWtMap?.entries?.[cid];
        if (rawBind && typeof rawBind === 'object') {
          const rawWt = typeof rawBind.worktreePath === 'string' ? rawBind.worktreePath.trim() : '';
          const rawRepo = typeof rawBind.repoRoot === 'string' ? rawBind.repoRoot.trim() : '';
          const isLinkedWt = Boolean(rawWt && rawRepo && normalizeRealPath(rawWt) !== normalizeRealPath(rawRepo));
          if (isLinkedWt && !fs.existsSync(rawWt)) continue;
        }

        const convo = convoById.get(cid);
        if (isSubagentCid(cid, convo)) continue;
        const binding = resolveAuthorizedBindingForCid(cid, convWtMap, catalog);
        const reviewer = sanitizeInline(rec.lastReviewerModel || 'opus', 64);

        items.push({
          schema: INBOX_SCHEMA_VERSION,
          id: `review:verdict:${cid}:${verdict.toLowerCase()}`,
          fingerprint: `${verdict}:${auditedAt}`,
          kind: 'review',
          priority: verdict === 'HOLD' ? 68 : 64,
          cid,
          parentCid: convo?.parentConversationId || '',
          title: convo?.title || `Audit ${verdict} · ${cid.slice(0, 8)}`,
          ...bindingFields(binding),
          summary: `${verdict} verdict (${reviewer}) — action needed`,
          receiptSummary: null,
          updatedAt: auditedAt,
          actions: reviewActions('receipt'),
          meta: {
            verdict, reviewerModel: reviewer,
            ...(binding.projectId ? { projectId: binding.projectId } : {}),
          },
        });
      }
    }
  } catch { opts.scan.failed = true; }

  return items;
}

/* ---- Stalled Background Tasks / Swarm Workers (Fast Layer) ---- */

function readConversationLastActivityMs(cid, conversationsDir, fallbackMs = 0) {
  if (!cid || !SAFE_CID_RE.test(cid) || !conversationsDir) return fallbackMs;
  const dbPath = path.join(conversationsDir, `${cid}.db`);
  let latest = fallbackMs;
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      const st = fs.statSync(p, { throwIfNoEntry: false });
      if (st?.isFile() && st.mtimeMs > latest) latest = Math.floor(st.mtimeMs);
    } catch {}
  }
  return latest;
}

function readLatestTaskLogMtimeMs(cid, brainDir) {
  if (!cid || !SAFE_CID_RE.test(cid) || !brainDir) return 0;
  const tasksDir = path.join(brainDir, cid, '.system_generated', 'tasks');
  let latest = 0;
  try {
    if (!fs.existsSync(tasksDir)) return 0;
    const names = fs.readdirSync(tasksDir).slice(0, 32);
    for (const name of names) {
      if (!name.endsWith('.log')) continue;
      const st = fs.statSync(path.join(tasksDir, name), { throwIfNoEntry: false });
      if (st?.isFile() && st.mtimeMs > latest) latest = Math.floor(st.mtimeMs);
    }
  } catch {}
  return latest;
}

function resolveEffectiveStallThresholdMs(bg, thresholdMs) {
  if (bg?.kind !== 'command') return thresholdMs;
  const timeoutSec = Number(bg.notificationTimeoutSec || 0);
  const timeoutMs = Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec * 1000 : 0;
  return Math.min(Math.max(thresholdMs, timeoutMs), MAX_EFFECTIVE_STALL_THRESHOLD_MS);
}

function extractInspectableBgTasks(bg) {
  if (!bg || bg.degraded) return [];
  if (Array.isArray(bg.tasks) && bg.tasks.length > 0) {
    return bg.tasks.filter(
      (t) =>
        t &&
        t.isDaemon !== true &&
        t.kind !== 'timer' &&
        (t.kind === 'subagent' || t.kind === 'command' || t.kind === 'bg-wait')
    );
  }
  if (bg.isDaemon === true || bg.kind === 'timer') return [];
  if (bg.kind !== 'subagent' && bg.kind !== 'command' && bg.kind !== 'bg-wait') return [];
  return [bg];
}

function isConversationWaitingOrRunningBg(c) {
  return Boolean(c && (c.status === 'RUNNING' || c.notFullyIdle || c.backgroundTaskCount > 0));
}

function stallAlert(c, binding, { id, fingerprint, parentCid, summary, updatedAt, meta }) {
  return {
    schema: INBOX_SCHEMA_VERSION, id, fingerprint, kind: 'swarm_alert', priority: 72,
    cid: c.id, parentCid, title: c.title || c.id.slice(0, 8), ...bindingFields(binding),
    summary, receiptSummary: null, updatedAt,
    actions: [
      { id: 'jump', label: 'Inspect', shortcut: 'Enter' },
      { id: 'dismiss', label: 'Dismiss', shortcut: 'd' },
    ],
    meta: { alertType: 'stall', ...meta, ...(binding.projectId ? { projectId: binding.projectId } : {}) },
  };
}

function collectStalledBgAlerts(conversations, blockingCids, convWtMap, catalog, opts = {}) {
  const now = resolveNow(opts);
  const thresholdMs =
    Number(opts.stallThresholdMs) > 0 ? Number(opts.stallThresholdMs) : DEFAULT_STALL_THRESHOLD_MS;
  const conversationsDir = opts.conversationsDir || path.join(HOME, '.gemini', 'antigravity', 'conversations');
  const brainDir = opts.brainDir || ANTIGRAVITY_BRAIN_DIR;
  const childrenByParent = opts.childrenByParent || new Map();
  const inspectFn = opts.inspectBgState || inspectConversationBgState;
  const inspect = (cid) => {
    try {
      const bg = inspectFn(cid, { conversationsDir });
      if (bg?.degraded) opts.scan.failed = true;
      return bg;
    } catch {
      opts.scan.failed = true;
      return null;
    }
  };
  const items = [];
  const reportedChildCids = new Set();
  let inspected = 0;

  // Process parent/top-level conversations first so child silence alerts attribute to parents and never duplicate.
  const orderedConversations = [
    ...conversations.filter((c) => c && !c.parentConversationId),
    ...conversations.filter((c) => c && c.parentConversationId),
  ];

  for (const c of orderedConversations) {
    if (!c || !SAFE_CID_RE.test(c.id)) continue;
    if (blockingCids.has(c.id)) continue;
    if (c.parentConversationId && reportedChildCids.has(c.id)) continue;

    const isActiveBg = isConversationWaitingOrRunningBg(c);
    const rawChildren = !c.parentConversationId ? childrenByParent.get(c.id) || [] : [];
    const activeChildren = rawChildren.filter(
      (ch) => ch && SAFE_CID_RE.test(ch.id) && !blockingCids.has(ch.id) && isConversationWaitingOrRunningBg(ch)
    );
    if (!isActiveBg && activeChildren.length === 0) continue;

    let emittedChildAlertForParent = false;
    let latestChildActivityMs = 0;

    for (const child of activeChildren) {
      if (inspected >= MAX_STALL_INSPECTIONS) {
        opts.scan.truncated = true;
        break;
      }
      inspected += 1;
      reportedChildCids.add(child.id);

      const childBg = inspect(child.id);

      const childActivityMs = Math.max(
        readConversationLastActivityMs(child.id, conversationsDir, child.lastModifiedTime || 0),
        readLatestTaskLogMtimeMs(child.id, brainDir)
      );
      if (childActivityMs > latestChildActivityMs) latestChildActivityMs = childActivityMs;
      if (!childActivityMs) continue;

      const candidateTasks = extractInspectableBgTasks(childBg);
      if (candidateTasks.length === 0) continue;

      const childLabel = sanitizeInline(child.title || child.id.slice(0, 8), 48) || child.id.slice(0, 8);
      const seenStepKeys = new Set();

      for (const taskBg of candidateTasks) {
        const effectiveThresholdMs = resolveEffectiveStallThresholdMs(taskBg, thresholdMs);
        const stallDurationMs = now - childActivityMs;
        if (stallDurationMs < effectiveThresholdMs) continue;

        const toolName = sanitizeInline(taskBg.toolName || taskBg.kind, 48);
        const stepKey = Number.isInteger(taskBg.stepIdx)
          ? String(taskBg.stepIdx)
          : sha1Short(toolName || taskBg.kind, 8);
        if (seenStepKeys.has(stepKey)) continue;
        seenStepKeys.add(stepKey);

        const binding = resolveAuthorizedBindingForCid(c.id, convWtMap, catalog);
        const detail = redactCommandPreview(taskBg.detail || '', 96);
        const mins = Math.max(1, Math.round(stallDurationMs / 60_000));
        const baseSummary = `Subagent ${childLabel} ${taskBg.kind === 'command' ? 'command ' : ''}silent ${mins}m`;

        items.push(stallAlert(c, binding, {
          id: `swarm_alert:stall:${c.id}:${child.id}:${stepKey}`,
          fingerprint: `${child.id}:${taskBg.stepIdx ?? 0}:${toolName}`,
          parentCid: '',
          summary: detail ? `${baseSummary} · ${detail}` : baseSummary,
          updatedAt: childActivityMs,
          meta: {
            bgKind: taskBg.kind, toolName, stallDurationMs, childCid: child.id,
            ...(Number.isInteger(taskBg.stepIdx) ? { stepIdx: taskBg.stepIdx } : {}),
          },
        }));
        emittedChildAlertForParent = true;
      }
    }

    if (!isActiveBg) continue;
    if (inspected >= MAX_STALL_INSPECTIONS) {
      opts.scan.truncated = true;
      break;
    }
    inspected += 1;

    const bg = inspect(c.id);
    if (!bg || bg.degraded || bg.kind === 'timer' || bg.isDaemon === true) continue; // Scheduled timers & daemons intentionally wait
    if (bg.kind !== 'subagent' && bg.kind !== 'command' && bg.kind !== 'bg-wait') continue;
    if (bg.kind === 'subagent' && emittedChildAlertForParent) continue;

    let lastActivityMs = readConversationLastActivityMs(c.id, conversationsDir, c.lastModifiedTime || 0);
    if (bg.kind === 'subagent') {
      if (latestChildActivityMs > lastActivityMs) lastActivityMs = latestChildActivityMs;
      for (const child of rawChildren) {
        const childAct = readConversationLastActivityMs(child.id, conversationsDir, child.lastModifiedTime || 0);
        if (childAct > lastActivityMs) lastActivityMs = childAct;
      }
    } else if (bg.kind === 'command' || bg.kind === 'bg-wait') {
      const logAct = readLatestTaskLogMtimeMs(c.id, brainDir);
      if (logAct > lastActivityMs) lastActivityMs = logAct;
    }
    if (!lastActivityMs) continue;

    const effectiveThresholdMs = resolveEffectiveStallThresholdMs(bg, thresholdMs);
    const stallDurationMs = now - lastActivityMs;
    if (stallDurationMs < effectiveThresholdMs) continue;

    const binding = resolveAuthorizedBindingForCid(c.id, convWtMap, catalog);
    const toolName = sanitizeInline(bg.toolName || bg.kind, 48);
    const detail = redactCommandPreview(bg.detail || '', 96);
    const mins = Math.max(1, Math.round(stallDurationMs / 60_000));
    const kindLabel = bg.kind === 'subagent' ? 'Subagent/Swarm' : bg.kind === 'command' ? 'Command' : 'Background task';

    items.push(stallAlert(c, binding, {
      id: `swarm_alert:stall:${c.id}:${sha1Short(toolName || bg.kind, 8)}`,
      fingerprint: `${c.id}:${toolName}:${bg.count || 0}`,
      parentCid: c.parentConversationId || '',
      summary: detail ? `${kindLabel} silent ${mins}m · ${detail}` : `${kindLabel} silent ${mins}m`,
      updatedAt: lastActivityMs,
      meta: { bgKind: bg.kind, toolName, stallDurationMs },
    }));
  }
  return items;
}

/* ---- Git Layer Projection (Collisions + Landables) ---- */

function buildGitLayerItems(gitScan, convoById, { activeConversationCids, activeWorktreeNorms, now, desktop }) {
  const items = buildCollisionItems(gitScan, convoById, activeConversationCids, now);

  for (const land of gitScan?.landables || []) {
    // Fast-layer active guard (uncached): never surface a worktree as landable while any bound chat/subagent is active
    const allBoundCids = Array.from(
      new Set([...(Array.isArray(land.boundCids) ? land.boundCids : []), ...(land.cid ? [land.cid] : [])])
    );
    const wtNorm = normalizeRealPath(land.worktreePath || '');
    const isBoundActive =
      allBoundCids.some((id) => activeConversationCids.has(id)) || (wtNorm && activeWorktreeNorms.has(wtNorm));
    if (isBoundActive) continue;

    // CLI-created unbound worktree cooldown: avoid promoting a branch that was just mutated within 60s
    if (allBoundCids.length === 0 && Number(land.recentWriteMs || 0) > 0 && now - Number(land.recentWriteMs) < UNBOUND_WORKTREE_COOLDOWN_MS) {
      continue;
    }

    const rs = { ...land.receiptSummary, scannedAt: Number(gitScan?.scannedAt || now) };
    const verBonus =
      rs.verificationState === 'passed' ? 4 : rs.verificationState === 'failed' ? -4 : rs.verificationState === 'unverified_after_edit' ? -2 : 0;
    const convo = land.cid ? convoById.get(land.cid) : null;
    const realUpdatedAt =
      Math.max(Number(land.updatedAt || 0), Number(rs.headCommitTs || 0), Number(convo?.lastModifiedTime || 0)) ||
      Number(gitScan?.scannedAt || now);
    items.push({
      schema: INBOX_SCHEMA_VERSION,
      id: land.id,
      fingerprint: land.fingerprint,
      kind: 'landable',
      priority: 50 + verBonus,
      cid: land.cid || '',
      parentCid: convo?.parentConversationId || '',
      title: convo?.title || `${land.branch} → ${rs.baseBranch}`,
      project: land.project || '',
      repoRoot: land.repoRoot || '',
      worktreePath: land.worktreePath || '',
      branch: land.branch || rs.branch,
      summary: `${rs.ahead} ahead · ${rs.filesChanged} files (+${rs.added}/-${rs.deleted}) · ${rs.verificationState}`,
      ...(desktop ? { deliverableSummary: land.deliverableSummary } : {}),
      receiptSummary: rs,
      updatedAt: realUpdatedAt,
      actions: [
        { id: 'land', label: `Land → ${rs.baseBranch}`, shortcut: 'm' },
        { id: 'receipt', label: 'Receipt', shortcut: 'r' },
        ...(land.cid ? [{ id: 'jump', label: 'Open Chat', shortcut: 'Enter' }] : []),
        { id: 'dismiss', label: 'Dismiss', shortcut: 'd' },
      ],
      meta: { ...(land.projectId ? { projectId: land.projectId } : {}) },
    });
  }

  return items;
}

/* ---- Main Aggregator ---- */

export async function buildDecisionInbox(params = {}, opts = {}) {
  const now = resolveNow(opts);
  const nativeProjectsDir = opts.nativeProjectsDir || NATIVE_PROJECTS_DIR;
  const convWtDir = opts.convWtDir || CONV_WORKTREES_DIR;
  const catalog = readAuthorizedProjectCatalog({ authorizedDirs: opts.authorizedDirs, nativeProjectsDir });

  // Validate projectId filter strictly if provided (P1-3 fail-closed)
  const filterProjectId = typeof params?.projectId === 'string' ? params.projectId.trim() : '';
  if (filterProjectId && !catalog.byProjectId.has(filterProjectId)) {
    return { ok: false, error: 'unknown_project' };
  }

  const convWtMap = loadConversationWorktreeMap({ convWtDir });

  // Fast Layer conversations: prefer caller-provided liveConversations (sanitized!), else disk fallback
  // Keep caller-supplied summaries out of options forwarded to local readers.
  const { liveConversations, ...localOpts } = opts;
  let rawConversations = Array.isArray(params?.liveConversations)
    ? params.liveConversations
    : Array.isArray(liveConversations) ? liveConversations : null;
  const liveSupplied = rawConversations !== null;
  const scan = { failed: false, truncated: false };
  if (!liveSupplied) {
    try {
      const diskRes = (opts.readConversationListFromDisk || readConversationListFromDisk)({
        includeSubagents: true,
        ...(opts.antigravityDir ? { antigravityDir: opts.antigravityDir } : {}),
      });
      scan.failed = !Array.isArray(diskRes?.conversations) || Boolean(diskRes.degraded || diskRes.ok === false || diskRes.error);
      scan.truncated = Boolean(diskRes?.truncated);
      rawConversations = Array.isArray(diskRes?.conversations) ? diskRes.conversations : [];
    } catch {
      scan.failed = true;
      rawConversations = [];
    }
  }
  const conversations = scanLocalConversations(rawConversations, scan);
  const remote = filterProjectId ? [] : sanitizeRemoteConversationsInput(rawConversations);
  const remoteItems = collectRemoteInboxItems(remote, now);
  // Detect waiting steps dropped by the remote card limit without duplicating the formatter's cap.
  if (remote.length) {
    const shown = new Set(remoteItems.map(item => item.meta.waitingStepHash));
    const omitted = c => c.waitingSteps.some(step => !shown.has(step.waitingStepHash));
    if (remote.some(c => omitted(c) || c.waitingSubagents.some(omitted))) scan.truncated = true;
  }
  const convoById = new Map(conversations.map((c) => [c.id, c]));

  // Fast Layer (uncached — never collides across Desktop & Remote snapshots)
  const blockingItems = collectBlockingItems(conversations, convWtMap, catalog, now);
  const blockingCids = new Set(blockingItems.map((it) => it.cid).filter(Boolean));
  const { activeConversationCids, activeChildrenByParent, childrenByParent, parentByCid, activeWorktreeNorms } =
    buildActiveStateMaps(conversations, blockingCids, convWtMap);
  const reviewItems = collectReviewItems(convoById, convWtMap, catalog, {
    ...localOpts, activeChildrenByParent, parentByCid, now, scan,
  });
  const stallItems = collectStalledBgAlerts(conversations, blockingCids, convWtMap, catalog, {
    ...localOpts, childrenByParent, now, scan,
  });

  // Git Layer (daemon-wide 20s cache + concurrency cap = 4)
  let gitScan = {};
  let gitScanned = false;
  let gitError = '';
  if (opts.skipGitScan === true) {
    gitError = 'git_scan_skipped';
  } else {
    try {
      gitScan = await (opts.scanGitLayer || scanInboxGitLayerAsync)({
        ...localOpts, projectCatalog: catalog, force: Boolean(params?.force),
        fastOnly: Boolean(params?.fastOnly), now,
      }) ?? {};
      gitScanned = Array.isArray(gitScan.collisions) && Array.isArray(gitScan.landables);
      // Never forward per-repository errors, which may contain paths or command arguments.
      if (!gitScanned || gitScan.scanFailed || gitScan.failedRepos?.length || gitScan.degraded ||
          gitScan.gitDegraded || gitScan.failed || gitScan.ok === false || gitScan.error || gitScan.scanError) {
        gitError = 'git_scan_failed';
      }
      if (gitScan.truncated || catalog.list.length > MAX_SCAN_REPOS) scan.truncated = true;
    } catch {
      gitError = 'git_scan_failed';
    }
  }
  const gitItems = buildGitLayerItems(gitScan, convoById, {
    activeConversationCids, activeWorktreeNorms, now, desktop: opts.desktop,
  });

  const dismissals = loadInboxDismissals({ ...localOpts, now });

  let merged = [...blockingItems, ...reviewItems, ...stallItems, ...gitItems].filter(
    (item) => !isItemDismissed(dismissals, item)
  );

  if (filterProjectId) {
    merged = merged.filter((item) => item.meta?.projectId === filterProjectId);
  }

  merged.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if ((b.updatedAt || 0) !== (a.updatedAt || 0)) return (b.updatedAt || 0) - (a.updatedAt || 0);
    return String(a.id).localeCompare(String(b.id));
  });

  const counts = {
    total: merged.length, lock: 0, approval: 0, question: 0, swarm_alert: 0,
    review: 0, landable: 0, blocking: 0,
  };
  for (const item of merged) {
    if (item.kind in counts) counts[item.kind] += 1;
    if (BLOCKING_INBOX_KINDS.has(item.kind) || item.blocking === true) counts.blocking += 1;
  }

  return {
    ok: true, schema: INBOX_SCHEMA_VERSION, generatedAt: now, gitScannedAt: gitScan.scannedAt || now,
    gitFromCache: Boolean(gitScan.fromCache), counts, items: merged, ...remoteInboxFields(remoteItems),
    coverage: {
      complete: !scan.failed && !scan.truncated && gitScanned && !gitError,
      liveSupplied, gitScanned, gitDegraded: Boolean(gitError), gitError,
      localCount: merged.length, remoteCount: remoteItems.length, truncated: scan.truncated, observedAt: now,
    },
  };
}
