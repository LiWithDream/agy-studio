/**
 * Daemon-side Auto-Compact Service:
 * - Reads, claims (30s CAS lease), commits, releases & dismisses per-conversation
 *   auto-compact requests (`auto-compact-requests/<cid>.json`)
 * - Idempotently syncs/removes the native `maga-auto-compact` Antigravity plugin
 * - Verifies SQLite `step_type = 132` schedule decoder compatibility for `doctor`
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUTO_COMPACT_REQUESTS_DIR,
  DB_FILE_RE,
  DatabaseSync,
  STUDIO_PREFS_FILE,
  readJsonOrFallback,
  writeAtomicUtf8,
} from '../../core/daemon/env.mjs';
import { parseProtoFieldsLast as parseProtoMap, readUtf8 } from './lib/proto-wire.mjs';
import { resolveCanonicalRpcAction } from '../shared/rpc-contract.mjs';
import {
  classifyQuietBoundary,
  readCompletedCheckpointWatermark,
  readValidCheckpointCount,
} from '../../core/shared/auto-compact-core.mjs';
import { withReadOnlySqlite } from '../../core/shared/sqlite-readonly.mjs';
import {
  buildPinnedHooksJsonForPlugin,
  extractPluginHookNodeBin,
  getPluginTargetDir as resolveManagedPluginTargetDir,
  isPluginInstalled,
  syncManagedPlugin,
  verifyPluginHookNodeRuntime,
} from './plugin-sync.mjs';

import { SAFE_CID_RE } from '../../core/shared/cid.mjs';

export { classifyQuietBoundary, readCompletedCheckpointWatermark, readValidCheckpointCount };
export const AUTO_COMPACT_REQUEST_TTL_MS = 5 * 60 * 1000;
export const AUTO_COMPACT_LEASE_TTL_MS = 30 * 1000;
export const AUTO_COMPACT_SETTLE_GRACE_MS = 3500;
export const AUTO_COMPACT_VERIFY_TIMEOUT_MS = 60 * 1000;
export const AUTO_COMPACT_COOLDOWN_MS = 120 * 1000;
export const AUTO_COMPACT_MAX_AUTO_PER_SESSION = 12;
export const AUTO_COMPACT_UNCONFIRMED_BACKOFF_MS = 120 * 1000;
const LOCK_STALE_MS = 5000;
const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
const MAX_REQUEST_FILES = 32;
const MAX_REQUEST_AGE_MS = 24 * 60 * 60 * 1000;
const PLUGIN_NAME = 'maga-auto-compact';
const PLUGIN_FILES = [
  'plugin.json',
  'hooks.json',
  'rules/AGENTS.md',
  'skills/auto-compact/SKILL.md',
  'hooks/compact-check.mjs',
  'hooks/core.gen.mjs',
];
const REQUIRED_PLUGIN_FILES = ['plugin.json', 'hooks.json', 'hooks/compact-check.mjs', 'hooks/core.gen.mjs'];
const EXECUTABLE_PLUGIN_FILES = new Set(['hooks/compact-check.mjs']);

export const AUTO_COMPACT_ACTIONS = new Set([
  'getAutoCompactStatus',
  'claimAutoCompactRequest',
  'commitAutoCompactRequest',
  'releaseAutoCompactRequest',
  'dismissAutoCompactRequest',
  'syncAutoCompactPlugin',
]);

export function withRequestLock(reqFile, fn, { now = Date.now(), maxWaitMs = 200 } = {}) {
  if (!reqFile) return fn();
  const lockPath = `${reqFile}.lock`;
  fs.mkdirSync(path.dirname(reqFile), { recursive: true });
  let acquired = false;
  const deadline = Date.now() + maxWaitMs;
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, `${process.pid}:${now}\n`);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') break;
      try {
        const st = fs.statSync(lockPath, { throwIfNoEntry: false });
        if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) break;
      if (SLEEP_BUF) {
        try {
          Atomics.wait(SLEEP_BUF, 0, 0, 8);
        } catch {}
      }
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {}
    }
  }
}

function getRequestsDir(opts = {}) {
  return opts.requestsDir || (opts.stateDir ? path.join(opts.stateDir, 'auto-compact-requests') : AUTO_COMPACT_REQUESTS_DIR);
}

function getRequestFilePath(cid, opts = {}) {
  const safe = typeof cid === 'string' ? cid.trim() : '';
  if (!SAFE_CID_RE.test(safe)) return '';
  return path.join(getRequestsDir(opts), `${path.basename(safe)}.json`);
}

function pruneRequestsDir(dir, now = Date.now()) {
  try {
    if (!dir || !fs.existsSync(dir)) return;
    const alive = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > MAX_REQUEST_AGE_MS) {
          fs.rmSync(full, { force: true });
        } else {
          alive.push({ full, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
    if (alive.length > MAX_REQUEST_FILES) {
      alive.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of alive.slice(0, alive.length - MAX_REQUEST_FILES)) {
        try {
          fs.rmSync(item.full, { force: true });
        } catch {}
      }
    }
  } catch {}
}

export function readAutoCompactRequest(cid, opts = {}) {
  const filePath = getRequestFilePath(cid, opts);
  if (!filePath) return null;
  const raw = readJsonOrFallback(filePath, null);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

export function writeAutoCompactRequest(cid, reqObj, opts = {}) {
  const filePath = getRequestFilePath(cid, opts);
  if (!filePath || !reqObj || typeof reqObj !== 'object') return false;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeAtomicUtf8(filePath, `${JSON.stringify(reqObj, null, 2)}\n`);
  pruneRequestsDir(path.dirname(filePath), Number(opts.now) > 0 ? Number(opts.now) : Date.now());
  return true;
}

function isRequestActive(entry, now) {
  if (!entry || entry.consumed === true || entry.dismissed === true) return false;
  const ts = Number(entry.ts || 0);
  if (!ts || now - ts >= AUTO_COMPACT_REQUEST_TTL_MS) return false;
  if (Number(entry.claimExpiresAt || 0) > now) return false;
  return true;
}

function getPluginTargetDir(opts = {}) {
  return resolveManagedPluginTargetDir(PLUGIN_NAME, opts);
}

export function isAutoCompactPluginInstalled(opts = {}) {
  return isPluginInstalled(PLUGIN_NAME, REQUIRED_PLUGIN_FILES, opts);
}

export function buildPinnedHooksJson(rawText, nodeBin = process.execPath) {
  return buildPinnedHooksJsonForPlugin(PLUGIN_NAME, rawText, nodeBin);
}

export function extractHookNodeBin(hooksObj) {
  return extractPluginHookNodeBin(PLUGIN_NAME, hooksObj);
}

export function syncAutoCompactPlugin({ remove = false } = {}, opts = {}) {
  return syncManagedPlugin(
    {
      pluginName: PLUGIN_NAME,
      pluginFiles: PLUGIN_FILES,
      requiredFiles: REQUIRED_PLUGIN_FILES,
      executableFiles: EXECUTABLE_PLUGIN_FILES,
      remove,
    },
    opts
  );
}

export function verifyInstalledHookNodeRuntime(opts = {}) {
  return verifyPluginHookNodeRuntime(PLUGIN_NAME, { requireSqlite: true }, opts);
}

export function loadStudioPrefsForQuiet(opts = {}) {
  if (opts.prefs && typeof opts.prefs === 'object') return opts.prefs;
  const prefsFile =
    opts.studioPrefsFile ||
    (opts.stateDir ? path.join(opts.stateDir, 'studio-prefs.json') : STUDIO_PREFS_FILE);
  return readJsonOrFallback(prefsFile, {}) || {};
}

export function getAutoCompactStatus(payload = {}, opts = {}) {
  const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const pluginDir = getPluginTargetDir(opts);
  const pluginInstalled = isAutoCompactPluginInstalled(opts);
  let request = null;
  let blocked = false;
  let blockedReason = '';
  let pendingRequestId = '';
  if (cid && SAFE_CID_RE.test(cid)) {
    const raw = readAutoCompactRequest(cid, opts);
    if (isRequestActive(raw, now)) {
      if (opts.skipQuietCheck !== true) {
        const prefs = loadStudioPrefsForQuiet(opts);
        const qb = classifyQuietBoundary(cid, prefs, {
          conversationsDir: opts.conversationsDir,
          summariesDbPath: opts.summariesDbPath,
          requireDb: false,
          now,
        });
        if (!qb.quiet) {
          blocked = true;
          blockedReason = qb.reason;
          pendingRequestId = raw.id || '';
          if (qb.reason === 'already_compacted') {
            dismissAutoCompactRequest({ cascadeId: cid, requestId: raw.id || '' }, { ...opts, now });
          }
        } else {
          request = raw;
        }
      } else {
        request = raw;
      }
    }
  }
  return {
    ok: true,
    pluginInstalled,
    pluginDir,
    request,
    ...(blocked ? { blocked: true, blockedReason, pendingRequestId } : {}),
  };
}

function isValidWatermarkSnap(snap) {
  return Boolean(
    snap &&
    typeof snap === 'object' &&
    !snap.error &&
    Number.isFinite(snap.count) &&
    Number.isFinite(snap.maxIdx)
  );
}

function getClaimBaselineWatermark(cur) {
  if (Number.isInteger(cur?.preClaimCpWatermark) && cur?.hasClaimCpBaseline !== false) {
    return Number(cur.preClaimCpWatermark);
  }
  return null;
}

export function claimAutoCompactRequest(payload = {}, opts = {}) {
  const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId.trim() : '';
  if (!cid || !SAFE_CID_RE.test(cid)) {
    return { ok: false, error: 'invalid_cascade_id' };
  }
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  return withRequestLock(getRequestFilePath(cid, opts), () => {
    const cur = readAutoCompactRequest(cid, opts);
    if (!cur || !isRequestActive(cur, now)) {
      return { ok: true, cascadeId: cid, matched: false };
    }
    if (requestId && cur.id && cur.id !== requestId) {
      return { ok: true, cascadeId: cid, matched: false };
    }
    if (opts.skipQuietCheck !== true) {
      const prefs = loadStudioPrefsForQuiet(opts);
      const qb = classifyQuietBoundary(cid, prefs, {
        conversationsDir: opts.conversationsDir,
        summariesDbPath: opts.summariesDbPath,
        requireDb: Boolean(opts.requireDb),
        now,
      });
      if (!qb.quiet) {
        if (qb.reason === 'already_compacted') {
          writeAutoCompactRequest(cid, { ...cur, dismissed: true, dismissedAt: now }, opts);
        } else if (String(cur.blockedReason || '') !== qb.reason) {
          writeAutoCompactRequest(cid, { ...cur, blockedReason: qb.reason }, opts);
        }
        return { ok: true, cascadeId: cid, matched: false, blocked: true, blockedReason: qb.reason };
      }
    }
    const claimToken = crypto.randomBytes(12).toString('hex');
    const cpSnap = readCompletedCheckpointWatermark(cid, opts);
    const hasClaimCpBaseline = isValidWatermarkSnap(cpSnap);
    const nextClaimed = {
      ...cur,
      claimToken,
      claimedAt: now,
      claimExpiresAt: now + AUTO_COMPACT_LEASE_TTL_MS,
      hasClaimCpBaseline,
    };
    if (hasClaimCpBaseline) {
      nextClaimed.preClaimCpWatermark = cpSnap.maxIdx;
      nextClaimed.preClaimCpCount = cpSnap.count;
    } else {
      delete nextClaimed.preClaimCpWatermark;
      delete nextClaimed.preClaimCpCount;
    }
    writeAutoCompactRequest(cid, nextClaimed, opts);
    return { ok: true, cascadeId: cid, matched: true, claimToken };
  }, { now });
}

export function commitAutoCompactRequest(payload = {}, opts = {}) {
  const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId.trim() : '';
  const claimToken = typeof payload?.claimToken === 'string' ? payload.claimToken.trim() : '';
  if (!cid || !SAFE_CID_RE.test(cid)) {
    return { ok: false, error: 'invalid_cascade_id' };
  }
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  return withRequestLock(getRequestFilePath(cid, opts), () => {
    const cur = readAutoCompactRequest(cid, opts);
    if (!cur || cur.consumed === true || cur.dismissed === true) {
      return { ok: true, cascadeId: cid, matched: false };
    }
    if (requestId && cur.id && cur.id !== requestId) {
      return { ok: true, cascadeId: cid, matched: false };
    }
    if (!claimToken || !cur.claimToken || cur.claimToken !== claimToken) {
      return { ok: true, cascadeId: cid, matched: false };
    }
    const claimWatermark = getClaimBaselineWatermark(cur);
    const hasClaimBaseline = claimWatermark !== null;
    const nowSnap = readCompletedCheckpointWatermark(cid, opts);
    const hasNowSnap = isValidWatermarkSnap(nowSnap);
    const hasDbCp = hasClaimBaseline || hasNowSnap;
    const baselineWatermark = hasClaimBaseline
      ? claimWatermark
      : hasNowSnap
        ? nowSnap.maxIdx
        : null;
    const baselineCount = hasClaimBaseline
      ? Number.isInteger(cur.preClaimCpCount)
        ? Number(cur.preClaimCpCount)
        : Number(cur.preCommitCpCount || 0)
      : hasNowSnap
        ? nowSnap.count
        : Number(cur.preCommitCpCount || 0);
    const alreadyVerified = Boolean(
      hasClaimBaseline &&
      hasNowSnap &&
      nowSnap.count > 0 &&
      nowSnap.maxIdx > claimWatermark
    );
    const isVerified = !hasDbCp || alreadyVerified;
    const nextAutoCount = Number(cur.autoCount || 0) + 1;
    const next = {
      ...cur,
      consumed: true,
      consumedAt: now,
      lastCommittedAt: now,
      prevCommittedGenIdx: Number(cur.lastCommittedGenIdx || 0),
      lastCommittedGenIdx: Number(cur.genIdx || 0),
      autoCount: nextAutoCount,
      preCommitCpCount: baselineCount,
      ...(hasClaimBaseline
        ? {
            preClaimCpWatermark: claimWatermark,
            preClaimCpCount: baselineCount,
            hasClaimCpBaseline: true,
          }
        : hasNowSnap
          ? {
              preCommitCpWatermark: baselineWatermark,
            }
          : {}),
      verified: isVerified,
      verifyDeadlineAt: isVerified ? 0 : now + AUTO_COMPACT_VERIFY_TIMEOUT_MS,
      blockedReason: '',
    };
    if (isVerified) {
      next.verifiedAt = now;
    } else {
      delete next.verifiedAt;
    }
    delete next.claimToken;
    delete next.claimedAt;
    delete next.claimExpiresAt;
    writeAutoCompactRequest(cid, next, opts);
    return { ok: true, cascadeId: cid, matched: true, autoCount: nextAutoCount, verified: isVerified };
  }, { now });
}

/**
 * Verifies that a dispatched/committed compaction actually produced a new completed
 * (`step_type = 23 AND status = 3`) checkpoint past the pre-claim watermark in `<cid>.db`
 * within `AUTO_COMPACT_VERIFY_TIMEOUT_MS`. Rolls back `autoCount` and applies
 * `backoffUntil` when unconfirmed.
 */
export function verifyCommittedCompaction(cid, opts = {}) {
  const safeCid = typeof cid === 'string' ? cid.trim() : '';
  if (!SAFE_CID_RE.test(safeCid)) {
    return { ok: false, error: 'invalid_cascade_id' };
  }
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  return withRequestLock(getRequestFilePath(safeCid, opts), () => {
    const cur = readAutoCompactRequest(safeCid, opts);
    if (!cur || cur.consumed !== true || cur.verified !== false) {
      return { ok: true, cascadeId: safeCid, status: 'skipped' };
    }
    const nowSnap = readCompletedCheckpointWatermark(safeCid, opts);
    const baselineWatermark = Number.isInteger(cur.preClaimCpWatermark)
      ? Number(cur.preClaimCpWatermark)
      : Number.isInteger(cur.preCommitCpWatermark)
        ? Number(cur.preCommitCpWatermark)
        : null;
    const isVerified =
      isValidWatermarkSnap(nowSnap) &&
      nowSnap.count > 0 &&
      (baselineWatermark !== null
        ? nowSnap.maxIdx > baselineWatermark
        : nowSnap.maxIdx >= 0 && nowSnap.count > Number(cur.preCommitCpCount || 0));
    if (isVerified) {
      const next = { ...cur, verified: true, verifiedAt: now };
      writeAutoCompactRequest(safeCid, next, opts);
      return {
        ok: true,
        cascadeId: safeCid,
        status: 'verified',
        checkpointCount: nowSnap.count,
        checkpointWatermark: nowSnap.maxIdx,
      };
    }
    if (Number(cur.verifyDeadlineAt || 0) > 0 && now >= Number(cur.verifyDeadlineAt)) {
      const rolledBack = Math.max(0, Number(cur.autoCount || 1) - 1);
      const next = {
        ...cur,
        autoCount: rolledBack,
        verified: 'unconfirmed',
        verifiedAt: now,
        lastCommittedGenIdx: Number(cur.prevCommittedGenIdx || 0),
        backoffUntil: now + AUTO_COMPACT_UNCONFIRMED_BACKOFF_MS,
      };
      writeAutoCompactRequest(safeCid, next, opts);
      return { ok: true, cascadeId: safeCid, status: 'unconfirmed', autoCount: rolledBack };
    }
    return { ok: true, cascadeId: safeCid, status: 'pending' };
  }, { now });
}

/** Updates `blockedReason` on an unconsumed/undismissed request only when changed. */
export function updateAutoCompactBlockedReason(cid, requestId, blockedReason, opts = {}) {
  const safeCid = typeof cid === 'string' ? cid.trim() : '';
  if (!SAFE_CID_RE.test(safeCid)) return false;
  const nextReason = String(blockedReason || '').trim();
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  return withRequestLock(getRequestFilePath(safeCid, opts), () => {
    const cur = readAutoCompactRequest(safeCid, opts);
    if (!cur || cur.consumed === true || cur.dismissed === true) return false;
    if (requestId && cur.id && cur.id !== requestId) return false;
    if (String(cur.blockedReason || '') === nextReason) return false;
    writeAutoCompactRequest(safeCid, { ...cur, blockedReason: nextReason }, opts);
    return true;
  }, { now });
}

/** Lists active pending requests AND recently committed requests awaiting checkpoint verification. */
export function listPendingAutoCompactRequests(opts = {}) {
  const dir = getRequestsDir(opts);
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const pending = [];
  const unverified = [];
  try {
    if (!dir || !fs.existsSync(dir)) return { pending, unverified };
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const cid = ent.name.slice(0, -'.json'.length);
      if (!SAFE_CID_RE.test(cid)) continue;
      const entry = readAutoCompactRequest(cid, opts);
      if (!entry) continue;
      if (isRequestActive(entry, now)) {
        pending.push(entry);
      } else if (entry.consumed === true && entry.verified === false) {
        unverified.push(entry);
      }
    }
  } catch {}
  pending.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
  return { pending, unverified };
}

export function releaseAutoCompactRequest(payload = {}, opts = {}) {
  const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId.trim() : '';
  const claimToken = typeof payload?.claimToken === 'string' ? payload.claimToken.trim() : '';
  if (!cid || !SAFE_CID_RE.test(cid)) {
    return { ok: false, error: 'invalid_cascade_id' };
  }
  return withRequestLock(getRequestFilePath(cid, opts), () => {
    const cur = readAutoCompactRequest(cid, opts);
    if (!cur || cur.consumed === true || cur.dismissed === true) {
      return { ok: true, cascadeId: cid, matched: false };
    }
    if (requestId && cur.id && cur.id !== requestId) {
      return { ok: true, cascadeId: cid, matched: false };
    }
    if (!claimToken || !cur.claimToken || cur.claimToken !== claimToken) {
      return { ok: true, cascadeId: cid, matched: false };
    }
    const next = { ...cur };
    delete next.claimToken;
    delete next.claimedAt;
    delete next.claimExpiresAt;
    delete next.preClaimCpWatermark;
    delete next.preClaimCpCount;
    delete next.hasClaimCpBaseline;
    writeAutoCompactRequest(cid, next, opts);
    return { ok: true, cascadeId: cid, matched: true };
  });
}

export function dismissAutoCompactRequest(payload = {}, opts = {}) {
  const cid = typeof payload?.cascadeId === 'string' ? payload.cascadeId.trim() : '';
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId.trim() : '';
  if (!cid || !SAFE_CID_RE.test(cid)) {
    return { ok: false, error: 'invalid_cascade_id' };
  }
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  return withRequestLock(getRequestFilePath(cid, opts), () => {
    const cur = readAutoCompactRequest(cid, opts);
    if (!cur) {
      return { ok: true, cascadeId: cid, matched: false };
    }
    if (requestId && cur.id && cur.id !== requestId) {
      return { ok: true, cascadeId: cid, matched: false };
    }
    const next = {
      ...cur,
      dismissed: true,
      dismissedAt: now,
    };
    delete next.claimToken;
    delete next.claimedAt;
    delete next.claimExpiresAt;
    delete next.preClaimCpWatermark;
    delete next.preClaimCpCount;
    delete next.hasClaimCpBaseline;
    writeAutoCompactRequest(cid, next, opts);
    return { ok: true, cascadeId: cid, matched: true };
  }, { now });
}

function decodeToolNameFromStepPayload(buf) {
  try {
    const top = parseProtoMap(buf);
    const body = top.get(5);
    if (!(body instanceof Uint8Array)) return '';
    const f5 = parseProtoMap(body);
    const tool = f5.get(4);
    if (!(tool instanceof Uint8Array)) return '';
    const f4 = parseProtoMap(tool);
    return readUtf8(f4.get(2)).trim();
  } catch {
    return '';
  }
}

/**
 * Verifies against recent local conversation DBs that `step_type = 132` rows
 * still carry a decodable tool name in protobuf field `5 -> 4 -> 2`.
 */
export function verifyLiveScheduleStepDecoder(
  conversationsDir = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations')
) {
  if (!DatabaseSync || !conversationsDir || !fs.existsSync(conversationsDir)) {
    return { status: 'no_samples', checkedRows: 0, decodedOk: 0, scheduleRows: 0 };
  }
  let candidates = [];
  try {
    candidates = fs
      .readdirSync(conversationsDir)
      .filter((name) => DB_FILE_RE.test(name))
      .map((name) => {
        const full = path.join(conversationsDir, name);
        const st = fs.statSync(full, { throwIfNoEntry: false });
        return st ? { full, mtimeMs: st.mtimeMs } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 5);
  } catch {
    return { status: 'no_samples', checkedRows: 0, decodedOk: 0, scheduleRows: 0 };
  }

  let checkedRows = 0;
  let decodedOk = 0;
  let scheduleRows = 0;
  for (const item of candidates) {
    if (checkedRows >= 10) break;
    try {
      const rows = withReadOnlySqlite(
        item.full,
        (db) =>
          db
            .prepare('SELECT step_payload FROM steps WHERE step_type = 132 AND step_payload IS NOT NULL ORDER BY idx DESC LIMIT 5')
            .all(),
        { timeoutMs: 30 }
      );
      for (const r of rows) {
        if (checkedRows >= 10) break;
        checkedRows += 1;
        const name = decodeToolNameFromStepPayload(r.step_payload);
        if (/^[a-z][a-z0-9_]{1,64}$/i.test(name)) {
          decodedOk += 1;
          if (name === 'schedule') scheduleRows += 1;
        }
      }
    } catch {}
  }

  const status = checkedRows === 0 ? 'no_samples' : decodedOk > 0 ? 'verified' : 'unverified';
  return { status, checkedRows, decodedOk, scheduleRows };
}

export async function handleAutoCompactRpc(action, payload = {}, opts = {}) {
  switch (resolveCanonicalRpcAction(action)) {
    case 'compact.status.get':
      return getAutoCompactStatus(payload, opts);
    case 'compact.request.claim':
      return claimAutoCompactRequest(payload, opts);
    case 'compact.request.commit':
      return commitAutoCompactRequest(payload, opts);
    case 'compact.request.release':
      return releaseAutoCompactRequest(payload, opts);
    case 'compact.request.dismiss':
      return dismissAutoCompactRequest(payload, opts);
    case 'compact.plugin.sync':
      return syncAutoCompactPlugin(payload, opts);
    default:
      return { ok: false, error: 'unknown_auto_compact_action' };
  }
}
