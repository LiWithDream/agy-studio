import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDatabaseSync, inspectSqliteFiles } from './sqlite.mjs';

export { getDatabaseSync, inspectSqliteFiles };

let uncTmpSeq = 0;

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

/**
 * Open a short-lived read-only SQLite connection safely across local, WAL,
 * Windows UNC/WSL, and Windows non-ASCII paths. Always closes the handle and
 * cleans up any temporary copies (-wal / -shm / -journal) in `finally`.
 */
export function withReadOnlySqlite(
  dbPath,
  fn,
  {
    timeoutMs = 150,
    walTolerant = true,
    platform = process.platform,
    forceTempCopy = false,
    tmpDir = os.tmpdir(),
    DatabaseSyncImpl,
  } = {}
) {
  const DbCtor = DatabaseSyncImpl === undefined ? getDatabaseSync() : DatabaseSyncImpl;
  if (!DbCtor) throw new Error('sqlite_unavailable');
  const requestedTimeout = Number(timeoutMs);
  const timeout = Number.isFinite(requestedTimeout)
    ? Math.max(0, Math.trunc(requestedTimeout))
    : 150;
  const options = { readOnly: true, timeout };

  if (needsTempCopyForSqlite(dbPath, { platform, forceTempCopy })) {
    uncTmpSeq = (uncTmpSeq + 1) % 100000;
    const tmpBase = path.join(
      tmpDir,
      `agy-ro-sqlite-${process.pid}-${Date.now()}-${uncTmpSeq}.db`
    );
    let tmpDb = null;
    try {
      fs.copyFileSync(dbPath, tmpBase);
      for (const sfx of ['-wal', '-journal']) {
        const sidecarSrc = `${dbPath}${sfx}`;
        if (fs.existsSync(sidecarSrc)) {
          try {
            fs.copyFileSync(sidecarSrc, `${tmpBase}${sfx}`);
          } catch {}
        }
      }
      tmpDb = new DbCtor(tmpBase, options);
      if (timeout > 0) {
        try {
          tmpDb.exec(`PRAGMA busy_timeout = ${timeout}`);
        } catch {}
      }
      return fn(tmpDb);
    } finally {
      try {
        tmpDb?.close();
      } catch {}
      for (const sfx of ['', '-wal', '-shm', '-journal']) {
        try {
          fs.rmSync(`${tmpBase}${sfx}`, { force: true });
        } catch {}
      }
    }
  }

  const meta = inspectSqliteFiles(dbPath);
  const hasWalOrShm = Boolean(
    meta?.hasSidecars ||
      fs.existsSync(`${dbPath}-wal`) ||
      fs.existsSync(`${dbPath}-shm`)
  );
  let db = null;
  if (meta && !hasWalOrShm) {
    const location = pathToFileURL(dbPath);
    location.searchParams.set('immutable', '1');
    try {
      db = new DbCtor(location, options);
    } catch (error) {
      if (!walTolerant) throw error;
    }
  } else if (!walTolerant && hasWalOrShm) {
    throw new Error('sqlite_sidecars_present');
  }
  try {
    if (!db) {
      db = new DbCtor(dbPath, options);
      db.exec(`PRAGMA busy_timeout = ${timeout}`);
    }
    return fn(db);
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
