/**
 * Daemon-side Background Auto-Compact Runner:
 * - Periodically sweeps `auto-compact-requests/` (and reacts to `fs.watch` hints).
 * - Enforces `AUTO_COMPACT_SETTLE_GRACE_MS` + fail-closed `classifyQuietBoundary()`
 *   so mid-turn WAL lag or active background tasks never trigger premature compaction.
 * - Leaves visible foreground chats to `desktop/modules/auto-compact.mjs` (draft-safe),
 *   and dispatches background / hidden-window chats via independent `host-tap.mjs` RPC.
 */
import fs from 'node:fs';
import path from 'node:path';
import { AUTO_COMPACT_REQUESTS_DIR, DAEMON_OPTIONS_FILE, readJsonOrFallback } from '../env.mjs';
import { shouldDismissInvalidatedAutoCompactRequest } from '../../shared/auto-compact-core.mjs';
import { withCascadeWriteLock } from '../cascade-lease.mjs';
import { inspectCascadeHostPresence, invokeTapOnHost } from '../host-tap.mjs';
import {
  AUTO_COMPACT_MAX_AUTO_PER_SESSION,
  AUTO_COMPACT_SETTLE_GRACE_MS,
  claimAutoCompactRequest,
  classifyQuietBoundary,
  commitAutoCompactRequest,
  dismissAutoCompactRequest,
  listPendingAutoCompactRequests,
  loadStudioPrefsForQuiet,
  releaseAutoCompactRequest,
  updateAutoCompactBlockedReason,
  verifyCommittedCompaction,
} from './auto-compact-service.mjs';

const DEFAULT_SWEEP_INTERVAL_MS = 3000;
const DEFAULT_WATCH_DEBOUNCE_MS = 500;
const DEFAULT_RETRY_BACKOFF_MS = 10_000;
export const AUTO_COMPACT_FG_FALLBACK_MS = 45 * 1000;

function resolveNowMs(nowOpt) {
  if (typeof nowOpt === 'function') {
    const val = Number(nowOpt());
    return Number.isFinite(val) && val > 0 ? val : Date.now();
  }
  const n = Number(nowOpt);
  return Number.isFinite(n) && n > 0 ? n : Date.now();
}

/**
 * Creates a daemon-lifecycle background Auto-Compact runner with dependency injection
 * for hermetic testing.
 */
export function createAutoCompactRunner(opts = {}) {
  const requestsDir = opts.requestsDir || AUTO_COMPACT_REQUESTS_DIR;
  const sweepIntervalMs = Number(opts.sweepIntervalMs) > 0 ? Number(opts.sweepIntervalMs) : DEFAULT_SWEEP_INTERVAL_MS;
  const watchDebounceMs = Number(opts.watchDebounceMs) > 0 ? Number(opts.watchDebounceMs) : DEFAULT_WATCH_DEBOUNCE_MS;
  const retryBackoffMs = Number(opts.retryBackoffMs) >= 0 ? Number(opts.retryBackoffMs) : DEFAULT_RETRY_BACKOFF_MS;
  const settleGraceMs =
    opts.settleGraceMs !== undefined ? Math.max(0, Number(opts.settleGraceMs) || 0) : AUTO_COMPACT_SETTLE_GRACE_MS;
  const fgFallbackDelayMs =
    opts.fgFallbackDelayMs !== undefined && Number.isFinite(Number(opts.fgFallbackDelayMs))
      ? Number(opts.fgFallbackDelayMs)
      : AUTO_COMPACT_FG_FALLBACK_MS;
  const requireDb = opts.requireDb !== undefined ? Boolean(opts.requireDb) : true;
  const inspectHostPresence = opts.inspectHostPresence || ((cid) => inspectCascadeHostPresence(cid));
  const dispatchCompact =
    opts.dispatchCompact ||
    ((host, cid, dispatchOpts = {}) =>
      invokeTapOnHost(
        host,
        'convo.compact',
        { cascadeId: cid, ...(dispatchOpts?.requireEmptyDraft ? { requireEmptyDraft: true } : {}) },
        8000
      ));

  let disposed = false;
  let started = false;
  let inFlight = false;
  let sweepTimer = null;
  let debounceTimer = null;
  let dirWatcher = null;
  const retryAfterByReqId = new Map();

  function pruneRetryMap(curNow) {
    if (retryAfterByReqId.size === 0) return;
    for (const [k, until] of retryAfterByReqId.entries()) {
      if (until <= curNow) retryAfterByReqId.delete(k);
    }
    if (retryAfterByReqId.size > 200) {
      const excess = retryAfterByReqId.size - 200;
      let removed = 0;
      for (const k of retryAfterByReqId.keys()) {
        retryAfterByReqId.delete(k);
        removed += 1;
        if (removed >= excess) break;
      }
    }
  }

  async function sweep(overrideOpts = {}) {
    if (disposed || inFlight) {
      return { ok: true, skipped: true, reason: disposed ? 'disposed' : 'in_flight' };
    }
    inFlight = true;
    try {
      const mergedOpts = {
        requestsDir,
        ...(opts.stateDir ? { stateDir: opts.stateDir } : {}),
        ...(opts.studioPrefsFile ? { studioPrefsFile: opts.studioPrefsFile } : {}),
        ...(opts.conversationsDir ? { conversationsDir: opts.conversationsDir } : {}),
        ...(opts.summariesDbPath ? { summariesDbPath: opts.summariesDbPath } : {}),
        ...(opts.prefs ? { prefs: opts.prefs } : {}),
        ...overrideOpts,
      };
      const curNow = resolveNowMs(mergedOpts.now !== undefined ? mergedOpts.now : opts.now);
      pruneRetryMap(curNow);

      const { pending, unverified } = listPendingAutoCompactRequests({ ...mergedOpts, now: curNow });

      let verifiedCount = 0;
      for (const entry of unverified) {
        if (disposed) break;
        const vRes = verifyCommittedCompaction(entry.cid, { ...mergedOpts, now: curNow });
        if (vRes?.status === 'verified' || vRes?.status === 'unconfirmed') {
          verifiedCount += 1;
        }
      }

      const daemonOptionsFile =
        opts.daemonOptionsFile || (opts.stateDir ? path.join(opts.stateDir, 'daemon-options.json') : DAEMON_OPTIONS_FILE);
      const daemonOpts = readJsonOrFallback(daemonOptionsFile, null);
      if (daemonOpts?.paused === true || daemonOpts?.safeMode?.active === true) {
        return {
          ok: true,
          skipped: true,
          reason: daemonOpts?.safeMode?.active === true ? 'safe_mode' : 'paused',
          processed: 0,
          dispatched: 0,
          deferred: 0,
          verifiedCount,
        };
      }

      const prefs = loadStudioPrefsForQuiet(mergedOpts);
      const mode = ['off', 'semi', 'auto'].includes(prefs?.autoCompactMode) ? prefs.autoCompactMode : 'semi';
      if (mode !== 'auto') {
        return { ok: true, mode, processed: 0, dispatched: 0, deferred: 0, verifiedCount };
      }

      let processed = 0;
      let dispatched = 0;
      let deferred = 0;

      for (const req of pending) {
        if (disposed) break;
        const cid = typeof req?.cid === 'string' ? req.cid.trim() : '';
        const reqId = typeof req?.id === 'string' ? req.id.trim() : '';
        if (!cid || !reqId) continue;
        processed += 1;

        if (req.softHandoffGate || Number(req.completedCheckpointCount) >= 2) {
          if (req.blockedReason !== 'handoff_recommended_semi') {
            updateAutoCompactBlockedReason(cid, reqId, 'handoff_recommended_semi', { ...mergedOpts, now: curNow });
          }
          deferred += 1;
          continue;
        }

        const retryUntil = retryAfterByReqId.get(reqId) || 0;
        if (retryUntil > curNow) {
          deferred += 1;
          continue;
        }

        if (curNow - Number(req.ts || 0) < settleGraceMs) {
          deferred += 1;
          continue;
        }

        if (Number(req.autoCount || 0) >= AUTO_COMPACT_MAX_AUTO_PER_SESSION) {
          updateAutoCompactBlockedReason(cid, reqId, 'session_cap', { ...mergedOpts, now: curNow });
          deferred += 1;
          continue;
        }

        if (Number(req.backoffUntil || 0) > curNow) {
          updateAutoCompactBlockedReason(cid, reqId, 'unconfirmed_backoff', { ...mergedOpts, now: curNow });
          deferred += 1;
          continue;
        }

        const qb = classifyQuietBoundary(cid, prefs, {
          conversationsDir: mergedOpts.conversationsDir,
          summariesDbPath: mergedOpts.summariesDbPath,
          requireDb,
          now: curNow,
        });
        if (shouldDismissInvalidatedAutoCompactRequest(req, qb, qb.currentSnap)) {
          dismissAutoCompactRequest({ cascadeId: cid, requestId: reqId }, { ...mergedOpts, now: curNow, onlyIfActive: true });
          continue;
        }
        if (!qb.quiet) {
          updateAutoCompactBlockedReason(cid, reqId, qb.reason, { ...mergedOpts, now: curNow });
          deferred += 1;
          continue;
        }

        const presence = await Promise.resolve(inspectHostPresence(cid)).catch(() => null);
        if (!presence || !presence.probeOk || !presence.host) {
          updateAutoCompactBlockedReason(cid, reqId, 'host_unavailable', { ...mergedOpts, now: curNow });
          deferred += 1;
          continue;
        }
        const reqAgeMs = curNow - Number(req.ts || 0);
        const fgFallbackEligible = Boolean(
          presence.hasVisibleActiveHost && fgFallbackDelayMs >= 0 && reqAgeMs >= fgFallbackDelayMs
        );
        if (presence.hasVisibleActiveHost && !fgFallbackEligible) {
          deferred += 1;
          continue;
        }

        try {
          await withCascadeWriteLock(
            cid,
            'auto-compact.runner',
            async () => {
              const claim = claimAutoCompactRequest(
                { cascadeId: cid, requestId: reqId },
                { ...mergedOpts, now: curNow, requireDb }
              );
              if (!claim?.matched || !claim?.claimToken) {
                deferred += 1;
                return;
              }

              let rpcRes = null;
              try {
                rpcRes = fgFallbackEligible
                  ? await dispatchCompact(presence.host, cid, { requireEmptyDraft: true })
                  : await dispatchCompact(presence.host, cid);
              } catch (err) {
                rpcRes = { ok: false, error: String(err?.message || err || 'dispatch_error') };
              }

              if (rpcRes?.ok && rpcRes.value?.ok) {
                commitAutoCompactRequest(
                  { cascadeId: cid, requestId: reqId, claimToken: claim.claimToken },
                  { ...mergedOpts, now: curNow }
                );
                retryAfterByReqId.delete(reqId);
                dispatched += 1;
              } else {
                releaseAutoCompactRequest(
                  { cascadeId: cid, requestId: reqId, claimToken: claim.claimToken },
                  { ...mergedOpts, now: curNow }
                );
                if (retryBackoffMs > 0) {
                  retryAfterByReqId.set(reqId, curNow + retryBackoffMs);
                }
                const errReason = String(rpcRes?.value?.error || rpcRes?.error || 'dispatch_rejected');
                updateAutoCompactBlockedReason(cid, reqId, errReason, { ...mergedOpts, now: curNow });
                deferred += 1;
              }
            },
            { stateDir: mergedOpts.stateDir, now: curNow }
          );
        } catch (err) {
          if (err?.code === 'cascade_write_busy') {
            updateAutoCompactBlockedReason(cid, reqId, 'cascade_write_busy', { ...mergedOpts, now: curNow });
            deferred += 1;
            continue;
          }
          throw err;
        }
      }

      return { ok: true, mode, processed, dispatched, deferred, verifiedCount };
    } finally {
      inFlight = false;
    }
  }

  function scheduleWatchSweep() {
    if (disposed || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!disposed) void sweep();
    }, watchDebounceMs);
    debounceTimer.unref?.();
  }

  function start() {
    if (disposed || started) return api;
    started = true;
    try {
      fs.mkdirSync(requestsDir, { recursive: true });
      dirWatcher = fs.watch(requestsDir, { persistent: false }, (_eventType, filename) => {
        if (disposed) return;
        if (!filename || String(filename).endsWith('.json')) {
          scheduleWatchSweep();
        }
      });
      dirWatcher.on?.('error', () => {});
    } catch {}

    sweepTimer = setInterval(() => {
      if (!disposed) void sweep();
    }, sweepIntervalMs);
    sweepTimer.unref?.();
    void sweep();
    return api;
  }

  function stop() {
    if (disposed) return;
    disposed = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    try {
      dirWatcher?.close();
    } catch {}
    dirWatcher = null;
    retryAfterByReqId.clear();
  }

  const api = { start, stop, sweep };
  return api;
}

/** Runs a single background sweep pass with optional injected test dependencies. */
export async function sweepAutoCompactRequests(opts = {}) {
  const runner = createAutoCompactRunner(opts);
  return runner.sweep(opts);
}
