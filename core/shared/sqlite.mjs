import { copyFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let cachedDatabaseSync;
let databaseSyncLoaded = false;

export function getDatabaseSync() {
  if (databaseSyncLoaded) return cachedDatabaseSync;
  databaseSyncLoaded = true;
  try {
    ({ DatabaseSync: cachedDatabaseSync } = createRequire(import.meta.url)('node:sqlite'));
  } catch {
    cachedDatabaseSync = undefined;
  }
  return cachedDatabaseSync;
}

let tempCopySeq = 0;
const SQLITE_RETRYABLE_RE = /malformed|corrupt|busy|locked|disk i\/o|not a database/i;

function isUncPath(p) {
  return typeof p === 'string' && p.startsWith('\\\\');
}

function withTempCopyDb(dbPath, fn, DbCtor, timeout) {
  tempCopySeq = (tempCopySeq + 1) % 100000;
  const tmpBase = path.join(os.tmpdir(), `agy-sqlite-${process.pid}-${Date.now()}-${tempCopySeq}.db`);
  let tmpDb = null;
  try {
    copyFileSync(dbPath, tmpBase);
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(`${dbPath}${suffix}`)) {
        try {
          copyFileSync(`${dbPath}${suffix}`, `${tmpBase}${suffix}`);
        } catch {}
      }
    }
    tmpDb = new DbCtor(tmpBase, { readOnly: true, timeout });
    tmpDb.exec(`PRAGMA busy_timeout = ${timeout}`);
    return fn(tmpDb);
  } finally {
    try {
      tmpDb?.close();
    } catch {}
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        rmSync(`${tmpBase}${suffix}`, { force: true });
      } catch {}
    }
  }
}

export function inspectSqliteFiles(dbPath) {
  let stat;
  try {
    stat = statSync(dbPath, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (!stat?.isFile()) return null;
  let hasSidecars = false;
  const stamp = [`${stat.mtimeMs}:${stat.size}`];
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      const sidecar = statSync(`${dbPath}${suffix}`, { throwIfNoEntry: false });
      if (sidecar) hasSidecars = true;
      stamp.push(sidecar ? `${sidecar.mtimeMs}:${sidecar.size}` : 'missing');
    } catch {
      hasSidecars = true;
      stamp.push('unreadable');
    }
  }
  return { hasSidecars, stamp: stamp.join('|') };
}

/**
 * Open a short-lived read-only DB for a synchronous callback.
 * Supports idle ?immutable=1 reads (leaving zero -wal/-shm sidecars), active-WAL fallback,
 * optional UNC / busy temp-copy fallback (`tempCopyFallback: 'unc' | true`), and custom DB ctor.
 */
export function withReadOnlyDb(
  dbPath,
  fn,
  {
    timeoutMs,
    busyTimeoutMs,
    walTolerant = true,
    immutable = true,
    tempCopyFallback = false,
    meta,
    DatabaseSyncImpl,
  } = {}
) {
  const DbCtor = DatabaseSyncImpl === undefined ? getDatabaseSync() : DatabaseSyncImpl;
  if (!DbCtor) throw new Error('sqlite_unavailable');
  const requestedTimeout = Number(busyTimeoutMs ?? timeoutMs ?? 150);
  const timeout = Number.isFinite(requestedTimeout) ? Math.max(0, Math.trunc(requestedTimeout)) : 150;
  if (tempCopyFallback && isUncPath(dbPath)) {
    return withTempCopyDb(dbPath, fn, DbCtor, timeout);
  }
  const options = { readOnly: true, timeout };
  const fileMeta = meta !== undefined ? meta : inspectSqliteFiles(dbPath);
  let db = null;
  let usedImmutable = false;
  if (immutable && fileMeta && !fileMeta.hasSidecars) {
    const location = pathToFileURL(dbPath);
    location.searchParams.set('immutable', '1');
    try {
      db = new DbCtor(location, options);
      usedImmutable = true;
    } catch (error) {
      if (!walTolerant) throw error;
    }
  } else if (!walTolerant && fileMeta?.hasSidecars) {
    throw new Error('sqlite_sidecars_present');
  }
  try {
    if (usedImmutable) {
      try {
        return fn(db);
      } catch (error) {
        if (!walTolerant || !SQLITE_RETRYABLE_RE.test(String(error?.message || ''))) throw error;
        try {
          db.close();
        } catch {}
        db = null;
      }
    }
    if (!db) {
      try {
        db = new DbCtor(dbPath, options);
        db.exec(`PRAGMA busy_timeout = ${timeout}`);
      } catch (error) {
        if (tempCopyFallback === true && fileMeta) {
          try {
            db?.close();
          } catch {}
          db = null;
          return withTempCopyDb(dbPath, fn, DbCtor, timeout);
        }
        throw error;
      }
    }
    return fn(db);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}
