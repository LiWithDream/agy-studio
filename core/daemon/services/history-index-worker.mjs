import { randomBytes } from 'node:crypto';
import { isMainThread, parentPort, workerData, threadId } from 'node:worker_threads';
import { authorizeHistory } from '../../shared/history-scope.mjs';
import { queryHistory } from '../../shared/history-query.mjs';
import { formatHistoryBrief, readLocalHistoryBrief } from '../../shared/history-brief.mjs';
import { HistoryIndexStore } from './history-index-store.mjs';

function brief(db, conversationId, workspaceRoot, { omitCurrentPrompt = false, maxChars = 0 } = {}) {
  const start = db.prepare("SELECT step FROM events WHERE cid=? AND json_extract(evidence,'$.checkpoint')=1 ORDER BY step DESC LIMIT 1 OFFSET 1")
    .get(conversationId)?.step ?? -1;
  const goal = omitCurrentPrompt ? undefined
    : db.prepare("SELECT step,body FROM events WHERE cid=? AND kind='prompt' ORDER BY step DESC LIMIT 1").get(conversationId);
  const files = db.prepare('SELECT file FROM file_touches WHERE cid=? AND step>? GROUP BY file ORDER BY MAX(step) DESC,file LIMIT 6')
    .all(conversationId, start).reverse().map(row => row.file);
  const commands = db.prepare('SELECT step,command,status FROM commands WHERE cid=? AND step>? ORDER BY step DESC,rowid DESC LIMIT 24')
    .all(conversationId, start).reverse();
  return formatHistoryBrief({ conversationId, workspaceRoot, goal, files, commands, maxChars });
}

function run() {
  const store = new HistoryIndexStore(workerData);
  const cursorKey = randomBytes(32);
  let synced = 0, lastCid, migrationTimer = null, closed = false;
  let migrationErrors = 0;
  let lastOptimizeAt = Date.now();
  const MAX_MIGRATION_ERRORS = 3;
  const OPTIMIZE_MIN_WRITES = 20;
  const OPTIMIZE_INTERVAL_MS = 10 * 60_000;

  function setBusy(busy) {
    if (closed) return;
    try { parentPort.postMessage({ event: 'busy', busy: Boolean(busy) }); } catch {}
  }

  function runMigrationChunk(budgetMs) {
    try {
      const res = store.migrateFtsStep({ budgetMs, batchSize: 1000, onBusy: setBusy });
      migrationErrors = 0;
      if (res.done) {
        const syncResult = store.sync({ maxSessions: 100, budgetMs: 500 });
        synced = Date.now();
        lastCid = undefined;
        return { done: true, syncResult };
      }
      return { done: false };
    } catch (err) {
      migrationErrors++;
      console.warn(`[History] FTS migration chunk failed (${migrationErrors}/${MAX_MIGRATION_ERRORS}):`, err?.message || err);
      if (migrationErrors >= MAX_MIGRATION_ERRORS) {
        console.warn('[History] FTS migration exceeded retry limit; falling back to legacy index');
        store.ftsNeedsMigration = false;
      }
      return { done: !store.needsFtsMigration(), failed: true };
    }
  }

  function scheduleMigration() {
    if (closed || migrationTimer || !store.needsFtsMigration()) return;
    migrationTimer = setTimeout(() => {
      migrationTimer = null;
      if (closed || !store.needsFtsMigration()) return;
      const step = runMigrationChunk(200);
      if (!step.done && !closed && store.needsFtsMigration()) scheduleMigration();
    }, 20);
    migrationTimer.unref();
  }

  function execute({ op, params, binding }) {
    if (op === 'close') {
      closed = true;
      if (migrationTimer) { clearTimeout(migrationTimer); migrationTimer = null; }
      store.close();
      parentPort.close();
      return {};
    }
    if (op === 'sync') {
      if (store.needsFtsMigration()) {
        if (!store.fresh) store.ensureSessions();
        const step = runMigrationChunk(500);
        if (step.done && step.syncResult) return step.syncResult;
        if (!step.done && store.needsFtsMigration()) scheduleMigration();
        return { fresh: store.fresh, indexed: 0, failed: step.failed ? 1 : 0, pending: store.pendingSessions(), migrating: store.needsFtsMigration() };
      }
      if (params?.idle) {
        store.maybeVacuum({ onBusy: setBusy });
      }
      const result = store.sync({ maxSessions: 100, budgetMs: 500 });
      if (params?.idle && result.pending === 0 && result.indexed === 0 && store.ftsDirty) {
        const elapsed = Date.now() - lastOptimizeAt;
        if (store.ftsDirtyWrites >= OPTIMIZE_MIN_WRITES || elapsed >= OPTIMIZE_INTERVAL_MS) {
          setBusy(true);
          try {
            if (store.optimizeFts()) lastOptimizeAt = Date.now();
          } catch (err) {
            console.warn('[History] idle FTS optimize failed:', err?.message || err);
          } finally {
            setBusy(false);
          }
        }
      }
      synced = Date.now();
      lastCid = undefined;
      return result;
    }
    const cid = params.conversationId ?? binding.currentCid;
    const discovery = op === 'list' || op === 'search';
    const migrating = store.needsFtsMigration();
    const due = op === 'brief' || params.full || params.cursor !== undefined
      || Date.now() - synced >= 1000 || (cid && cid !== lastCid);
    if (!migrating && (due || discovery)) {
      store.ensureSessions({ conversationId: cid, forceRefresh: params.full || params.cursor !== undefined });
    }
    const sessions = store.db.prepare('SELECT cid, workspace_uris FROM sessions ORDER BY cid').all();
    const scope = authorizeHistory(sessions, binding, params, op);
    if (!migrating && (due || (discovery && store.pendingSessions(scope.ids)))) {
      const sync = store.syncTranscripts({
        conversationId: discovery ? params.conversationId : cid,
        priorityIds: discovery ? scope.ids : undefined,
        maxSessions: op === 'brief' ? 1 : 8, budgetMs: op === 'brief' ? 350 : 120,
      });
      if (op === 'brief' && sync.failed) throw new Error('stale_source');
      synced = Date.now();
      lastCid = discovery ? undefined : cid;
    }
    if (op === 'brief') {
      if (Object.keys(params).some(key => !['scope', 'workspace', 'conversationId', 'postCompact'].includes(key))) {
        throw new Error('invalid_request');
      }
      const postCompact = params.postCompact === true;
      const mark = store.db.prepare('SELECT stamp, offset FROM watermarks WHERE cid=?').get(cid);
      if (!store.fresh || !mark?.offset) throw new Error('stale_source');
      if (!mark.stamp) {
        // A paused prefix cannot supply the latest goal. Keep its resume point and read the bounded tail.
        const brief = readLocalHistoryBrief({
          conversationId: cid, brainDir: store.brainDir, workspaceRoot: scope.active,
          omitCurrentPrompt: postCompact, maxChars: postCompact ? 300 : 0,
        });
        return { brief, fresh: false, pendingSessions: 1 };
      }
      return { brief: brief(store.db, cid, scope.active, { omitCurrentPrompt: postCompact, maxChars: postCompact ? 300 : 0 }) };
    }
    const result = queryHistory(store, op, params, scope, cursorKey);
    if (discovery) result.pendingSessions = store.pendingSessions(scope.ids);
    return result;
  }

  parentPort.on('message', message => {
    const { id } = message;
    try {
      const result = execute(message);
      parentPort.postMessage({ id, result: { ok: true, fresh: store.fresh, threadId, ...result } });
    } catch (err) {
      const error = ['invalid_request', 'forbidden', 'stale_source'].includes(err.message) ? err.message : 'unavailable';
      parentPort.postMessage({ id, result: { ok: false, error } });
    }
  });
}

if (!isMainThread && parentPort) run();
