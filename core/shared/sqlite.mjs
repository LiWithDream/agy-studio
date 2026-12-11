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

export function isUncOrWslSqlitePath(p) {
  const s = String(p || '');
  return s.startsWith('\\\\') || s.startsWith('//') || s.startsWith('/mnt/');
}

export function needsTempCopyForSqlite(
  dbPath,
  { platform = process.platform, forceTempCopy = false } = {}
) {
  if (forceTempCopy === true) return true;
  const s = String(dbPath || '');
  if (!s) return false;
  if (isUncOrWslSqlitePath(s)) return true;
  return platform === 'win32' && /[^\x00-\x7f]/.test(s);
}

function withTempCopyDb(dbPath, fn, DbCtor, timeout, tmpDir = os.tmpdir()) {
  tempCopySeq = (tempCopySeq + 1) % 100000;
  const tmpBase = path.join(tmpDir, `agy-sqlite-${process.pid}-${Date.now()}-${tempCopySeq}.db`);
  let tmpDb = null;
  try {
    copyFileSync(dbPath, tmpBase);
    // Copy only -wal and -journal; skip -shm so SQLite cleanly rebuilds it from -wal without stale index corruption
    for (const suffix of ['-wal', '-journal']) {
      if (existsSync(`${dbPath}${suffix}`)) {
        try {
          copyFileSync(`${dbPath}${suffix}`, `${tmpBase}${suffix}`);
        } catch {}
      }
    }
    // Open the isolated disposable copy read-write so hot -journal recovery and -shm rebuild succeed without touching the live DB
    tmpDb = new DbCtor(tmpBase, { readOnly: false, timeout });
    if (timeout > 0) {
      try {
        tmpDb.exec(`PRAGMA busy_timeout = ${timeout}`);
      } catch {}
    }
    // Trigger any pending hot -journal rollback or -wal/-shm rebuild before locking the disposable copy read-only
    try {
      tmpDb.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    } catch {}
    try {
      tmpDb.exec('PRAGMA query_only = ON');
    } catch {}
    return fn(tmpDb);
  } finally {
    try {
      tmpDb?.close();
    } catch {}
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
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
 * UNC/WSL/Windows non-ASCII temp-copy fallback by default (`tempCopyFallback: 'unc' | true | false`
 * or `forceTempCopy: true`), injectable `platform`/`tmpDir`, and custom DB ctor.
 */
export function withReadOnlyDb(
  dbPath,
  fn,
  {
    timeoutMs,
    busyTimeoutMs,
    walTolerant = true,
    immutable = true,
    tempCopyFallback = 'unc',
    platform = process.platform,
    forceTempCopy = false,
    tmpDir = os.tmpdir(),
    meta,
    DatabaseSyncImpl,
  } = {}
) {
  const DbCtor = DatabaseSyncImpl === undefined ? getDatabaseSync() : DatabaseSyncImpl;
  if (!DbCtor) throw new Error('sqlite_unavailable');
  const requestedTimeout = Number(busyTimeoutMs ?? timeoutMs ?? 150);
  const timeout = Number.isFinite(requestedTimeout) ? Math.max(0, Math.trunc(requestedTimeout)) : 150;
  let fileMeta;
  if (!walTolerant) {
    fileMeta = meta !== undefined ? meta : inspectSqliteFiles(dbPath);
    if (fileMeta?.hasSidecars) {
      throw new Error('sqlite_sidecars_present');
    }
  }
  if (forceTempCopy === true || (tempCopyFallback && needsTempCopyForSqlite(dbPath, { platform }))) {
    return withTempCopyDb(dbPath, fn, DbCtor, timeout, tmpDir);
  }
  const options = { readOnly: true, timeout };
  if (fileMeta === undefined) {
    fileMeta = meta !== undefined ? meta : inspectSqliteFiles(dbPath);
  }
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
          return withTempCopyDb(dbPath, fn, DbCtor, timeout, tmpDir);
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

/**
 * Convenience wrapper over `withReadOnlyDb` with UNC/WSL/Windows non-ASCII temp-copy
 * enabled by default (`tempCopyFallback: 'unc'`).
 */
export function withReadOnlySqlite(dbPath, fn, opts = {}) {
  return withReadOnlyDb(dbPath, fn, {
    tempCopyFallback: 'unc',
    ...opts,
  });
}
