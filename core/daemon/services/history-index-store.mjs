import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { HISTORY_SUMMARIES } from '../../../studio/host/contracts.mjs';
import { getSafeCid } from '../../shared/cid.mjs';
import { loadSubchatRelations } from '../../shared/subchat-store.mjs';
import { redactSensitiveText } from '../../shared/redact.mjs';
import { getDatabaseSync, inspectSqliteFiles, withReadOnlySqlite } from '../../shared/sqlite.mjs';
import { historySource, parseHistoryLine, reconcileCommands } from '../../shared/history-events.mjs';

const SCHEMA_VERSION = 2;

const BASE_SCHEMA = `
  PRAGMA busy_timeout = 500;
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA mmap_size = 268435456;
  PRAGMA cache_size = -65536;
  CREATE TABLE IF NOT EXISTS history_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    cid TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL, title TEXT, parentCid TEXT, updatedAt INTEGER
  );
  CREATE TABLE IF NOT EXISTS watermarks (
    cid TEXT PRIMARY KEY REFERENCES sessions ON DELETE CASCADE, source TEXT, identity TEXT,
    stamp TEXT, offset INTEGER, digest TEXT
  );
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, cid TEXT REFERENCES sessions ON DELETE CASCADE,
    step INTEGER, kind TEXT, body TEXT, ts INTEGER, offset INTEGER, bytes INTEGER,
    digest TEXT, evidence TEXT, UNIQUE(cid,step)
  );
  CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
  CREATE TABLE IF NOT EXISTS links (
    cid TEXT REFERENCES sessions ON DELETE CASCADE, step INTEGER, parentCid TEXT,
    PRIMARY KEY(cid,step,parentCid)
  );
  CREATE TABLE IF NOT EXISTS file_touches (
    cid TEXT, step INTEGER, file TEXT, PRIMARY KEY(cid,step,file),
    FOREIGN KEY(cid,step) REFERENCES events(cid,step) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS commands (
    cid TEXT, step INTEGER, command TEXT, status TEXT, resultStep INTEGER,
    FOREIGN KEY(cid,step) REFERENCES events(cid,step) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS command_order ON commands(cid,step);
`;

const FTS_V2_TABLE = `
  CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
    body, content='events', content_rowid='id', tokenize='trigram'
  );
`;

const FTS_V2_TRIGGERS = `
  DROP TRIGGER IF EXISTS index_event;
  DROP TRIGGER IF EXISTS remove_event;
  DROP TRIGGER IF EXISTS events_au;
  CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
    INSERT INTO events_fts(rowid, body) VALUES (new.id, new.body);
  END;
  CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
    INSERT INTO events_fts(events_fts, rowid, body) VALUES ('delete', old.id, old.body);
    DELETE FROM links WHERE cid = old.cid AND step = old.step;
  END;
  CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events
  WHEN old.id != new.id OR old.body IS NOT new.body BEGIN
    INSERT INTO events_fts(events_fts, rowid, body) VALUES ('delete', old.id, old.body);
    INSERT INTO events_fts(rowid, body) VALUES (new.id, new.body);
  END;
`;

function workspaceJson(value) {
  const text = Buffer.isBuffer(value) || value instanceof Uint8Array
    ? Buffer.from(value).toString() : String(value ?? '');
  try {
    const uris = text.startsWith('file:') ? [text] : JSON.parse(text);
    if (Array.isArray(uris) && uris.every(uri => typeof uri === 'string' && uri.trim())) {
      return JSON.stringify(uris);
    }
  } catch {}
  return '[]';
}

function summarySnapshot(file) {
  const { sqlTable, requiredColumns, optionalColumns } = HISTORY_SUMMARIES;
  return withReadOnlySqlite(file, db => {
    const cols = new Set(db.prepare(`PRAGMA table_info(${sqlTable})`).all().map(c => c.name));
    if (!requiredColumns.every(c => cols.has(c))) throw new Error('history_summary_schema');
    const fields = [...requiredColumns, ...optionalColumns.filter(c => cols.has(c))];
    return db.prepare(`SELECT ${fields.join(',')} FROM ${sqlTable}`).all();
  }, { forceTempCopy: true, immutable: false });
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function fileVersion(fd) {
  const stat = fs.fstatSync(fd, { bigint: true });
  if (!stat.isFile()) throw new Error('invalid_history_file');
  return {
    identity: [stat.dev, stat.ino, stat.birthtimeNs].join(':'),
    stamp: [stat.size, stat.mtimeNs, stat.ctimeNs].join(':'),
    size: Number(stat.size),
  };
}

function openSource(brainDir, file) {
  // A valid CID must not become an alias for another session via a link.
  const expected = path.resolve(fs.realpathSync.native(brainDir), path.relative(brainDir, file));
  const target = fs.realpathSync.native(file);
  if (path.relative(expected, target)) throw new Error('invalid_history_path');
  return fs.openSync(target, 'r');
}

function* chunks(fd, start, end) {
  for (let pos = start; pos < end;) {
    const buffer = Buffer.allocUnsafe(Math.min(end - pos, 128 * 1024));
    const n = fs.readSync(fd, buffer, 0, buffer.length, pos);
    if (!n) throw new Error('history_source_changed');
    yield buffer.subarray(0, n);
    pos += n;
  }
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Hash the committed prefix when a file changes. In-place edits followed by
// appends can preserve both inode and the final previously committed line.
function resumePoint(fd, version, source, mark) {
  const hash = createHash('sha256');
  if (mark?.source === source && mark.identity === version.identity && mark.offset <= version.size) {
    for (const chunk of chunks(fd, 0, mark.offset)) hash.update(chunk);
    if (hash.copy().digest('hex') === mark.digest) return { hash, offset: mark.offset };
  }
  return { hash: createHash('sha256'), offset: 0 };
}

// Commit only complete records. Split by byte before UTF-8 decoding to keep
// file offsets valid across multi-byte characters and CRLF boundaries.
function* lines(fd, start, end) {
  let parts = [], size = 0;
  for (const chunk of chunks(fd, start, end)) {
    for (let i = 0; i < chunk.length;) {
      const lf = chunk.indexOf(10, i);
      const part = chunk.subarray(i, lf < 0 ? chunk.length : lf + 1);
      size += part.length;
      if (size > 32 * 1024 * 1024) throw new Error('history_line_too_large');
      parts.push(part);
      if (lf < 0) break;
      yield parts.length === 1 ? part : Buffer.concat(parts, size);
      parts = [];
      size = 0;
      i = lf + 1;
    }
  }
}

export class HistoryIndexStore {
  fresh = false;
  next = 0;
  ftsNeedsMigration = false;
  ftsDirty = false;
  ftsDirtyWrites = 0;

  constructor({ stateDir, brainDir, summariesDbPath, refreshCooldownMs = 5000, statfsSync } = {}) {
    this.stateDir = stateDir;
    this.brainDir = brainDir;
    this.refreshCooldownMs = refreshCooldownMs;
    this.summariesDbPath = summariesDbPath ?? path.join(path.dirname(brainDir), 'conversation_summaries.db');
    this.statfsSync = statfsSync ?? fs.statfsSync;
    this.dbPath = path.join(stateDir, 'history-index.sqlite');
    const DatabaseSync = getDatabaseSync();
    if (!DatabaseSync) throw new Error('sqlite_unavailable');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    try {
      // A separate SQLite lock is released by the OS on crash, without
      // monopolizing the WAL reader lock or relying on PID stale timeouts.
      this.lock = new DatabaseSync(path.join(stateDir, 'history-index.lock'));
      try {
        this.lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
      } catch (cause) {
        throw new Error('history_writer_locked', { cause });
      }
      this.db = new DatabaseSync(this.dbPath);
      this.db.exec(BASE_SCHEMA);
      this.initFtsSchema();
    } catch (err) {
      this.close();
      throw err;
    }
  }

  initFtsSchema() {
    const db = this.db;
    const version = db.prepare('PRAGMA user_version').get().user_version;
    const ftsRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='events_fts'").get();
    const hasExternalFts = typeof ftsRow?.sql === 'string' && /content\s*=\s*['"]?events['"]?/i.test(ftsRow.sql);
    if (!ftsRow) {
      transaction(db, () => {
        db.exec(FTS_V2_TABLE);
        db.exec(FTS_V2_TRIGGERS);
        if (db.prepare('SELECT 1 FROM events LIMIT 1').get()) {
          db.exec("INSERT INTO events_fts(events_fts) VALUES('rebuild')");
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      });
      this.ftsNeedsMigration = false;
    } else if (hasExternalFts) {
      if (version < SCHEMA_VERSION) {
        transaction(db, () => {
          db.exec(FTS_V2_TRIGGERS);
          db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        });
      } else {
        db.exec(FTS_V2_TRIGGERS);
      }
      this.ftsNeedsMigration = false;
    } else {
      // Preserve legacy internal-content events_fts until worker migration completes.
      this.ftsNeedsMigration = true;
    }
  }

  needsFtsMigration() {
    return this.ftsNeedsMigration;
  }

  resetPendingMigrationShadow() {
    if (!this.ftsNeedsMigration) return;
    const db = this.db;
    const hasMig = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events_fts_mig'").get();
    if (!hasMig) return;
    transaction(db, () => {
      db.exec('DROP TABLE IF EXISTS events_fts_mig');
      db.prepare("DELETE FROM history_meta WHERE key = 'fts_mig_last_id'").run();
    });
  }

  runPostMigrationVacuum({ onBusy } = {}) {
    const db = this.db;
    let dbBytes = 0;
    try {
      dbBytes += fs.statSync(this.dbPath).size;
      const walPath = `${this.dbPath}-wal`;
      if (fs.existsSync(walPath)) dbBytes += fs.statSync(walPath).size;
    } catch {}
    const requiredBytes = dbBytes * 2;
    let freeBytes = 0;
    try {
      const statfs = this.statfsSync(this.stateDir);
      freeBytes = Number(statfs.bavail) * Number(statfs.bsize);
    } catch (err) {
      console.warn('[History] skipping post-migration VACUUM: statfs failed', err?.message || err);
      db.prepare("DELETE FROM history_meta WHERE key = 'fts_v2_vacuum_pending'").run();
      return { vacuumed: false, vacuumSkippedReason: 'statfs_failed', freeBytes: 0, requiredBytes };
    }
    if (!Number.isFinite(freeBytes) || freeBytes < requiredBytes) {
      console.warn(`[History] skipping post-migration VACUUM: insufficient disk space (free=${freeBytes}, required=${requiredBytes})`);
      db.prepare("DELETE FROM history_meta WHERE key = 'fts_v2_vacuum_pending'").run();
      return { vacuumed: false, vacuumSkippedReason: 'insufficient_disk_space', freeBytes, requiredBytes };
    }
    onBusy?.(true);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.exec('VACUUM');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.prepare("DELETE FROM history_meta WHERE key = 'fts_v2_vacuum_pending'").run();
      return { vacuumed: true, vacuumSkippedReason: null, freeBytes, requiredBytes };
    } catch (err) {
      console.warn('[History] post-migration VACUUM failed, continuing without vacuum:', err?.message || err);
      try { db.prepare("DELETE FROM history_meta WHERE key = 'fts_v2_vacuum_pending'").run(); } catch {}
      return { vacuumed: false, vacuumSkippedReason: err?.message || 'vacuum_failed', freeBytes, requiredBytes };
    } finally {
      onBusy?.(false);
    }
  }

  maybeVacuum({ onBusy } = {}) {
    if (this.ftsNeedsMigration) return null;
    const vacPending = this.db.prepare("SELECT value FROM history_meta WHERE key = 'fts_v2_vacuum_pending'").get();
    if (vacPending?.value !== '1') return null;
    return this.runPostMigrationVacuum({ onBusy });
  }

  migrateFtsStep({ budgetMs = 250, batchSize = 1000, vacuum = true, onBusy } = {}) {
    const db = this.db;
    if (!this.ftsNeedsMigration) {
      if (vacuum) {
        const vac = this.maybeVacuum({ onBusy });
        if (vac) return { done: true, migratedRows: 0, ...vac };
      }
      return { done: true, migratedRows: 0, vacuumed: false, vacuumSkippedReason: null };
    }
    const deadline = Date.now() + budgetMs;
    const migRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='events_fts_mig'").get();
    const validShadow = typeof migRow?.sql === 'string' && /content\s*=\s*['"]?events['"]?/i.test(migRow.sql);
    if (!validShadow) {
      transaction(db, () => {
        db.exec('DROP TABLE IF EXISTS events_fts_mig');
        db.exec("CREATE VIRTUAL TABLE events_fts_mig USING fts5(body, content='events', content_rowid='id', tokenize='trigram')");
        db.prepare("INSERT OR REPLACE INTO history_meta(key, value) VALUES ('fts_mig_last_id', '0')").run();
      });
    }
    let lastId = Number(db.prepare("SELECT value FROM history_meta WHERE key = 'fts_mig_last_id'").get()?.value ?? 0);
    if (!Number.isFinite(lastId) || lastId < 0) lastId = 0;

    let migratedRows = 0;
    let reachedEnd = false;
    do {
      const batch = transaction(db, () => {
        const range = db.prepare(
          'SELECT MAX(id) AS maxId, COUNT(*) AS n FROM (SELECT id FROM events WHERE id > ? ORDER BY id LIMIT ?)'
        ).get(lastId, batchSize);
        if (!range || !range.n) return null;
        db.prepare(
          'INSERT INTO events_fts_mig(rowid, body) SELECT id, body FROM events WHERE id > ? AND id <= ? ORDER BY id'
        ).run(lastId, range.maxId);
        db.prepare("INSERT OR REPLACE INTO history_meta(key, value) VALUES ('fts_mig_last_id', ?)").run(String(range.maxId));
        return { maxId: range.maxId, count: range.n };
      });
      if (!batch) {
        reachedEnd = true;
        break;
      }
      lastId = batch.maxId;
      migratedRows += batch.count;
      if (batch.count < batchSize) {
        reachedEnd = true;
        break;
      }
    } while (Date.now() < deadline);

    if (!reachedEnd) {
      return { done: false, migratedRows, lastId, vacuumed: false, vacuumSkippedReason: null };
    }

    onBusy?.(true);
    try {
      // Optimize shadow FTS before swapping so failure still preserves legacy events_fts.
      db.exec("INSERT INTO events_fts_mig(events_fts_mig) VALUES('optimize')");
      transaction(db, () => {
        db.prepare(
          'INSERT INTO events_fts_mig(rowid, body) SELECT id, body FROM events WHERE id > ? ORDER BY id'
        ).run(lastId);
        db.exec('DROP TRIGGER IF EXISTS index_event');
        db.exec('DROP TRIGGER IF EXISTS remove_event');
        db.exec('DROP TABLE events_fts');
        db.exec('ALTER TABLE events_fts_mig RENAME TO events_fts');
        db.exec(FTS_V2_TRIGGERS);
        db.prepare("DELETE FROM history_meta WHERE key = 'fts_mig_last_id'").run();
        db.prepare("INSERT OR REPLACE INTO history_meta(key, value) VALUES ('fts_v2_vacuum_pending', '1')").run();
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      });
      this.ftsNeedsMigration = false;
      this.ftsDirty = false;
      this.ftsDirtyWrites = 0;
    } finally {
      onBusy?.(false);
    }

    const vac = vacuum ? this.runPostMigrationVacuum({ onBusy }) : { vacuumed: false, vacuumSkippedReason: 'deferred' };
    return { done: true, migratedRows, ...vac };
  }

  migrateFts({ batchSize = 2000, vacuum = true, onBusy } = {}) {
    let totalMigrated = 0;
    let res;
    do {
      res = this.migrateFtsStep({ budgetMs: 60_000, batchSize, vacuum, onBusy });
      totalMigrated += res.migratedRows;
    } while (!res.done);
    return { ...res, migratedRows: totalMigrated };
  }

  optimizeFts() {
    if (this.ftsNeedsMigration || !this.ftsDirty) return false;
    this.db.exec("INSERT INTO events_fts(events_fts) VALUES('optimize')");
    this.ftsDirty = false;
    this.ftsDirtyWrites = 0;
    return true;
  }

  close() {
    try {
      this.db?.close();
    } finally {
      if (this.lock) this.lock.close();
      this.db = this.lock = null;
    }
  }

  refreshSessions() {
    const db = this.db;
    this.fresh = false;
    let rows;
    try {
      rows = summarySnapshot(this.summariesDbPath);
    } catch {
      return;
    }
    const relations = loadSubchatRelations({ stateDir: this.stateDir });
    transaction(db, () => {
      const existing = new Map(db.prepare('SELECT * FROM sessions').all().map(row => [row.cid, row]));
      const save = db.prepare(`INSERT INTO sessions VALUES(?,?,?,?,?) ON CONFLICT(cid) DO UPDATE SET
        workspace_uris=excluded.workspace_uris,title=excluded.title,
        parentCid=excluded.parentCid,updatedAt=excluded.updatedAt`);
      const unlink = db.prepare('DELETE FROM links WHERE cid=? AND step=-1');
      const link = db.prepare('INSERT INTO links VALUES(?,-1,?)');
      const drop = db.prepare('DELETE FROM sessions WHERE cid=?');
      for (const row of rows) {
        const cid = getSafeCid(row.conversation_id);
        if (!cid || cid !== row.conversation_id) continue;
        const uris = workspaceJson(row.workspace_uris);
        const title = redactSensitiveText(row.title).slice(0, 500);
        const rel = relations[cid];
        const parent = getSafeCid(row.parent_conversation_id) || (!rel?.unlinked ? getSafeCid(rel?.parentCid) : '');
        const ts = Number(row.last_modified_time) || Date.parse(row.last_modified_time) || 0;
        const prev = existing.get(cid);
        existing.delete(cid);
        if (prev?.workspace_uris === uris && prev.title === title &&
            prev.parentCid === parent && prev.updatedAt === ts) continue;
        // Rebinding invalidates both the cached text and its byte offsets,
        // even if the current sync budget won't reach this session.
        if (prev && prev.workspace_uris !== uris) {
          drop.run(cid);
          this.ftsDirty = true;
          this.ftsDirtyWrites++;
        }
        save.run(cid, uris, title, parent, ts);
        unlink.run(cid);
        if (parent) link.run(cid, parent);
      }
      for (const cid of existing.keys()) {
        drop.run(cid);
        this.ftsDirty = true;
        this.ftsDirtyWrites++;
      }
    });
    if (this.ftsDirty) this.resetPendingMigrationShadow();
    this.fresh = true;
  }

  ensureSessions({ conversationId, forceRefresh = false } = {}) {
    const stamp = inspectSqliteFiles(this.summariesDbPath)?.stamp;
    if (!forceRefresh && this.fresh && stamp && stamp === this.summaryStamp
        && Date.now() - this.refreshedAt < this.refreshCooldownMs
        && (!conversationId || this.db.prepare('SELECT 1 FROM sessions WHERE cid=?').get(conversationId))) return;
    this.refreshSessions();
    if (this.fresh) {
      this.summaryStamp = stamp;
      this.refreshedAt = Date.now();
    }
  }

  pendingSessions(ids) {
    const scoped = ids ? ' AND s.cid IN (SELECT value FROM json_each(?))' : '';
    return this.db.prepare(`SELECT COUNT(*) AS n FROM sessions s LEFT JOIN watermarks w USING(cid)
      WHERE s.workspace_uris != '[]' AND COALESCE(w.stamp,'')=''` + scoped)
      .get(...(ids ? [JSON.stringify(ids)] : [])).n;
  }

  sync(options = {}) {
    this.ensureSessions(options);
    return this.syncTranscripts(options);
  }

  // The host snapshot and authorization must precede the transcript time budget.
  syncTranscripts({ maxSessions = Infinity, budgetMs = Infinity, conversationId, priorityIds } = {}) {
    const deadline = Date.now() + budgetMs;
    let indexed = 0, failed = 0;
    const visited = new Set();
    const rows = this.db.prepare(`SELECT cid, stamp FROM sessions LEFT JOIN watermarks USING(cid)
      WHERE workspace_uris != '[]' ORDER BY updatedAt DESC, cid`).all();
    const canVisit = () => this.fresh && visited.size < maxSessions && (!visited.size || Date.now() < deadline);
    const visit = cid => {
      visited.add(cid);
      try {
        const result = this.indexSession(cid, deadline);
        if (result) indexed++;
      } catch {
        failed++;
      }
    };
    if (canVisit() && conversationId && rows.some(r => r.cid === conversationId)) {
      visit(conversationId);
    }
    if (priorityIds && canVisit()) {
      const priority = new Set(priorityIds);
      const pending = rows.filter(row => priority.has(row.cid) && !row.stamp && !visited.has(row.cid));
      // Rotate past missing files so they cannot starve later sessions on every query.
      const start = pending.findIndex(row => row.cid === this.lastPriority) + 1;
      for (let i = 0; i < pending.length && canVisit(); i++) {
        this.lastPriority = pending[(start + i) % pending.length].cid;
        visit(this.lastPriority);
      }
    }
    for (let i = 0; i < rows.length && canVisit(); i++) {
      this.next %= rows.length;
      const { cid } = rows[this.next++];
      if (!visited.has(cid)) visit(cid);
    }
    return { fresh: this.fresh, indexed, failed, pending: this.pendingSessions() };
  }

  indexSession(cid, deadline) {
    const db = this.db;
    const mark = db.prepare('SELECT * FROM watermarks WHERE cid=?').get(cid);
    const origin = historySource(cid, this.brainDir);
    if (!origin) {
      if (mark) {
        transaction(db, () => {
          db.prepare('DELETE FROM events WHERE cid=?').run(cid);
          db.prepare('DELETE FROM watermarks WHERE cid=?').run(cid);
        });
        this.ftsDirty = true;
        this.ftsDirtyWrites++;
        this.resetPendingMigrationShadow();
      }
      return !!mark;
    }
    const { file, source } = origin;
    const fd = openSource(this.brainDir, file);
    try {
      const version = fileVersion(fd);
      if (mark?.source === source && mark.identity === version.identity && mark.stamp === version.stamp) {
        return false;
      }
      const { hash, offset } = resumePoint(fd, version, source, mark);
      const result = transaction(db, () => {
        if (offset === 0) db.prepare('DELETE FROM events WHERE cid=?').run(cid);
        const { next, paused } = this.applyBatch(cid, fd, offset, version.size, hash, deadline);
        if (fileVersion(fd).stamp !== version.stamp) throw new Error('history_source_changed');
        // A cleared stamp forces another pass even when no more data arrives.
        db.prepare('INSERT OR REPLACE INTO watermarks VALUES (?,?,?,?,?,?)')
          .run(cid, source, version.identity, paused ? '' : version.stamp, next, hash.digest('hex'));
        return paused ? 'paused' : true;
      });
      this.ftsDirty = true;
      this.ftsDirtyWrites++;
      this.resetPendingMigrationShadow();
      return result;
    } finally {
      fs.closeSync(fd);
    }
  }

  applyBatch(cid, fd, offset, size, hash, deadline) {
    const db = this.db;
    const remove = db.prepare('DELETE FROM events WHERE cid=? AND step=?');
    const save = db.prepare(`INSERT INTO events(cid,step,kind,body,ts,offset,bytes,digest,evidence)
      VALUES (?,?,?,?,?,?,?,?,?)`);
    const touch = db.prepare('INSERT OR IGNORE INTO file_touches VALUES(?,?,?)');
    const link = db.prepare('INSERT OR IGNORE INTO links VALUES(?,?,?)');
    let count = 0, paused = false;
    for (const bytes of lines(fd, offset, size)) {
      if (count && count % 32 === 0 && Date.now() >= deadline) {
        paused = true;
        break;
      }
      count++;
      const start = offset;
      offset += bytes.length;
      hash.update(bytes);
      const event = parseHistoryLine(bytes.toString(), { offset: start });
      if (!event) continue;
      const { step, kind, body, ts, calls, receipt, completion, checkpoint } = event;
      const evidence = JSON.stringify({ step, kind, calls, receipt, completion, checkpoint });
      remove.run(cid, step);
      save.run(cid, step, kind, body, ts, start, bytes.length, digest(bytes), evidence);
      for (const file of event.files) touch.run(cid, step, file);
      for (const parent of event.links) link.run(cid, step, parent);
    }
    // Results and async completions can arrive in later batches. Replay only
    // normalized receipt metadata, never re-parse the historical message text.
    const events = db.prepare('SELECT evidence FROM events WHERE cid=? ORDER BY step')
      .all(cid).map(r => JSON.parse(r.evidence));
    db.prepare('DELETE FROM commands WHERE cid=?').run(cid);
    const command = db.prepare('INSERT INTO commands VALUES(?,?,?,?,?)');
    for (const item of reconcileCommands(events)) {
      command.run(cid, item.step, item.command, item.status, item.resultStep ?? null);
    }
    return { next: offset, paused };
  }

  readFull(cid, step) {
    const row = this.db.prepare(`SELECT e.offset,e.bytes,e.digest,w.source,w.identity
      FROM events e JOIN watermarks w USING(cid) WHERE e.cid=? AND step=?`).get(cid, step);
    if (!row || !this.fresh) return null;
    const origin = historySource(cid, this.brainDir);
    if (origin?.source !== row.source) return null;
    let fd;
    try {
      fd = openSource(this.brainDir, origin.file);
      if (fileVersion(fd).identity !== row.identity) return null;
      const bytes = Buffer.concat([...chunks(fd, row.offset, row.offset + row.bytes)]);
      if (digest(bytes) !== row.digest) return null;
      const event = parseHistoryLine(bytes.toString(), { offset: row.offset, full: true });
      return event?.step === step ? event.body : null;
    } catch {
      return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
}
