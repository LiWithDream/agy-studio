/**
 * Private-Cloud Hub persistent store backed by `node:sqlite` (WAL + FTS5 trigram).
 * Manages cross-device history events (with tombstone non-resurrection),
 * anchor CAS leases, and cross-platform verification ledger records.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getDatabaseSync } from '../shared/sqlite.mjs';

const DAY_MS = 86_400_000;
const HALF_LIFE_DAYS = 14;
const TRACKED_PLATFORMS = Object.freeze(['darwin', 'win32', 'linux']);
const RECALL_POOL_MIN = 500;

const SCHEMA_SQL = `
  PRAGMA busy_timeout = 2000;
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS devices (
    device_id TEXT PRIMARY KEY, label TEXT, os TEXT, last_seen_at INTEGER NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS history_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, project_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL, event_id TEXT NOT NULL, step INTEGER NOT NULL, kind TEXT NOT NULL,
    body TEXT NOT NULL, title TEXT, parent_cid TEXT, files_json TEXT, ts INTEGER NOT NULL,
    source_seq INTEGER NOT NULL, operation TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
    ingested_at INTEGER NOT NULL, UNIQUE(device_id, event_id)
  );
  CREATE INDEX IF NOT EXISTS idx_history_proj_ts ON history_events(project_id, deleted, ts DESC);
  CREATE INDEX IF NOT EXISTS idx_history_cid_step ON history_events(project_id, conversation_id, deleted, step ASC);
  CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(body, tokenize='trigram');
  CREATE TRIGGER IF NOT EXISTS trg_history_ai AFTER INSERT ON history_events WHEN new.deleted = 0 BEGIN
    INSERT INTO events_fts(rowid, body) VALUES(new.id, new.body);
  END;
  CREATE TRIGGER IF NOT EXISTS trg_history_ad AFTER DELETE ON history_events BEGIN
    DELETE FROM events_fts WHERE rowid = old.id;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_history_au AFTER UPDATE ON history_events BEGIN
    DELETE FROM events_fts WHERE rowid = old.id;
    INSERT INTO events_fts(rowid, body) SELECT new.id, new.body WHERE new.deleted = 0;
  END;
  CREATE TABLE IF NOT EXISTS device_watermarks (
    device_id TEXT NOT NULL, project_id TEXT NOT NULL, max_source_seq INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(device_id, project_id)
  );
  CREATE TABLE IF NOT EXISTS anchor_leases (
    project_id TEXT NOT NULL, conversation_id TEXT NOT NULL, owner_device_id TEXT NOT NULL,
    revision INTEGER NOT NULL, anchors_json TEXT NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(project_id, conversation_id)
  );
  CREATE TABLE IF NOT EXISTS verification_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, commit_sha TEXT NOT NULL, branch TEXT,
    platform TEXT NOT NULL, device_id TEXT NOT NULL, host_version TEXT, diff_hash TEXT,
    command TEXT NOT NULL, status TEXT NOT NULL, summary TEXT, artifact_ref TEXT, ts INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ledger_proj_plat_ts ON verification_ledger(project_id, platform, ts DESC, id DESC);
`;

function parseJsonArraySafe(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function isCommitStale(recordedSha, targetSha) {
  if (!targetSha) return false;
  const a = String(recordedSha || '').trim().toLowerCase();
  const b = String(targetSha || '').trim().toLowerCase();
  return Boolean(a && b && a !== b && !b.startsWith(a) && !a.startsWith(b));
}

function mapHistoryRow(row) {
  return {
    id: row.id, deviceId: row.device_id, projectId: row.project_id,
    conversationId: row.conversation_id, eventId: row.event_id, step: row.step,
    kind: row.kind, body: row.body, title: row.title || '',
    parentCid: row.parent_cid || '', files: parseJsonArraySafe(row.files_json),
    ts: row.ts, sourceSeq: row.source_seq, ingestedAt: row.ingested_at,
  };
}

function mapLedgerRow(row, targetCommitSha = '') {
  return {
    id: row.id, projectId: row.project_id, commitSha: row.commit_sha,
    branch: row.branch || '', platform: row.platform, deviceId: row.device_id,
    hostVersion: row.host_version || '', diffHash: row.diff_hash || '',
    command: row.command, status: row.status, summary: row.summary || '',
    artifactRef: row.artifact_ref || '', ts: row.ts,
    stale: isCommitStale(row.commit_sha, targetCommitSha),
  };
}

function mapAnchorRow(row) {
  if (!row) return null;
  return {
    projectId: row.project_id, conversationId: row.conversation_id,
    ownerDeviceId: row.owner_device_id, revision: row.revision,
    anchors: parseJsonArraySafe(row.anchors_json), updatedAt: row.updated_at,
  };
}

export class HubMemoryStore {
  constructor({ dataDir, nowFn = () => Date.now() } = {}) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) throw new Error('invalid_data_dir');
    const DatabaseSync = getDatabaseSync();
    if (!DatabaseSync) throw new Error('sqlite_unavailable');

    this.dataDir = dataDir;
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now();
    this.dbPath = path.join(dataDir, 'hub-memory.sqlite');
    this.db = null;

    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      this.db = new DatabaseSync(this.dbPath);
      this.db.exec(SCHEMA_SQL);
    } catch (err) {
      try {
        // Ensure partial initialization errors never leak an open SQLite handle.
      } finally {
        try { this.db?.close(); } catch {}
        this.db = null;
      }
      throw err;
    }
  }

  close() {
    try {
      // Keep explicit finally block with .close() for INV-04 handle cleanup.
    } finally {
      try { this.db?.close(); } catch {}
      this.db = null;
    }
  }

  #assertOpen() {
    if (!this.db) throw new Error('hub_store_closed');
    return this.db;
  }

  #txImmediate(fn) {
    const db = this.#assertOpen();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  #readProjectWatermarks(db, projectId) {
    return db.prepare(`
      SELECT w.device_id, w.max_source_seq, w.updated_at,
             COALESCE(d.last_seen_at, w.updated_at) AS last_seen_at
      FROM device_watermarks w
      LEFT JOIN devices d ON d.device_id = w.device_id
      WHERE w.project_id = ?
      ORDER BY w.updated_at DESC, w.device_id ASC
    `).all(projectId).map((r) => ({
      deviceId: r.device_id,
      maxSourceSeq: r.max_source_seq,
      updatedAt: r.updated_at,
      lastSeenAt: r.last_seen_at,
    }));
  }

  ingestHistoryBatch(validatedBatch, { now } = {}) {
    const ts = Number.isFinite(now) ? Math.floor(now) : this.nowFn();
    const { deviceId, projectId, deviceLabel = '', deviceOs = '' } = validatedBatch;
    const events = Array.isArray(validatedBatch.events) ? validatedBatch.events : [];
    const batchMaxSeq = events.reduce((max, ev) => Math.max(max, Number(ev.sourceSeq) || 0), 0);

    return this.#txImmediate((db) => {
      db.prepare(`
        INSERT INTO devices(device_id, label, os, last_seen_at, last_seq) VALUES(?, ?, ?, ?, ?)
        ON CONFLICT(device_id) DO UPDATE SET
          label = CASE WHEN excluded.label != '' THEN excluded.label ELSE devices.label END,
          os = CASE WHEN excluded.os != '' THEN excluded.os ELSE devices.os END,
          last_seen_at = MAX(devices.last_seen_at, excluded.last_seen_at),
          last_seq = MAX(devices.last_seq, excluded.last_seq)
      `).run(deviceId, deviceLabel, deviceOs, ts, batchMaxSeq);

      db.prepare(`
        INSERT INTO device_watermarks(device_id, project_id, max_source_seq, updated_at) VALUES(?, ?, ?, ?)
        ON CONFLICT(device_id, project_id) DO UPDATE SET
          max_source_seq = MAX(device_watermarks.max_source_seq, excluded.max_source_seq),
          updated_at = MAX(device_watermarks.updated_at, excluded.updated_at)
      `).run(deviceId, projectId, batchMaxSeq, ts);

      const selectExisting = db.prepare(
        'SELECT id, source_seq, deleted FROM history_events WHERE device_id = ? AND event_id = ?'
      );
      const upsertEvent = db.prepare(`
        INSERT INTO history_events(
          device_id, project_id, conversation_id, event_id, step, kind,
          body, title, parent_cid, files_json, ts, source_seq, operation, deleted, ingested_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id, event_id) DO UPDATE SET
          project_id = excluded.project_id, conversation_id = excluded.conversation_id,
          step = excluded.step, kind = excluded.kind, body = excluded.body, title = excluded.title,
          parent_cid = excluded.parent_cid, files_json = excluded.files_json, ts = excluded.ts,
          source_seq = excluded.source_seq, operation = excluded.operation,
          deleted = excluded.deleted, ingested_at = excluded.ingested_at
      `);

      let accepted = 0;
      let skipped = 0;
      let tombstoned = 0;

      for (const ev of events) {
        const operation = ev.operation === 'tombstone' ? 'tombstone' : 'upsert';
        const seq = Number(ev.sourceSeq) || 0;
        const existing = selectExisting.get(deviceId, ev.eventId);

        if (
          existing &&
          (existing.source_seq > seq ||
            (existing.deleted === 1 && operation === 'upsert'))
        ) {
          skipped += 1;
          continue;
        }

        const isTombstone = operation === 'tombstone';
        const filesJson = isTombstone ? '[]' : JSON.stringify(Array.isArray(ev.files) ? ev.files : []);
        const eventTs = Number.isInteger(ev.ts) && ev.ts > 0 ? ev.ts : ts;

        upsertEvent.run(
          deviceId, projectId, ev.conversationId, ev.eventId, ev.step, ev.kind,
          isTombstone ? '' : String(ev.body ?? ''),
          isTombstone ? '' : String(ev.title ?? ''),
          ev.parentCid ? String(ev.parentCid) : '',
          filesJson, eventTs, seq, operation, isTombstone ? 1 : 0, ts
        );
        accepted += 1;
        if (isTombstone) tombstoned += 1;
      }

      const wm = db.prepare(
        'SELECT max_source_seq FROM device_watermarks WHERE device_id = ? AND project_id = ?'
      ).get(deviceId, projectId);
      return { ok: true, accepted, skipped, tombstoned, maxSourceSeq: wm ? wm.max_source_seq : batchMaxSeq };
    });
  }

  searchHistory(validatedParams, { now } = {}) {
    const db = this.#assertOpen();
    const { projectId, deviceId = '', kind = '', query = '', limit = 10, offset = 0, recencyDecay = true } = validatedParams;
    const nowMs = Number.isFinite(now) ? Math.floor(now) : this.nowFn();
    const term = String(query || '').trim();
    const where = ['h.project_id = ?', 'h.deleted = 0'];
    const args = [projectId];

    if (deviceId) { where.push('h.device_id = ?'); args.push(deviceId); }
    if (kind) { where.push('h.kind = ?'); args.push(kind); }

    let join = '';
    let rankSelect = '0 AS ftsRank';
    let orderPrefix = '';
    if (term) {
      if ([...term].length >= 3) {
        join = 'JOIN events_fts ON events_fts.rowid = h.id';
        where.push('events_fts MATCH ?');
        args.push(`"${term.replaceAll('"', '""')}"`);
        rankSelect = 'events_fts.rank AS ftsRank';
        orderPrefix = 'events_fts.rank ASC, ';
      } else {
        where.push("h.body LIKE ? ESCAPE '\\'");
        args.push(`%${term.replace(/[\\%_]/g, '\\$&')}%`);
      }
    }

    const whereSql = where.join(' AND ');
    const countRow = db.prepare(`SELECT COUNT(*) AS total FROM history_events h ${join} WHERE ${whereSql}`).get(...args);
    const total = countRow ? countRow.total : 0;
    const watermarks = this.#readProjectWatermarks(db, projectId);
    if (!total) return { ok: true, items: [], total: 0, watermarks };

    if (!term) {
      const rows = db.prepare(
        `SELECT h.* FROM history_events h WHERE ${whereSql} ORDER BY h.ts DESC, h.id DESC LIMIT ? OFFSET ?`
      ).all(...args, limit, offset);
      return { ok: true, items: rows.map(mapHistoryRow), total, watermarks };
    }

    const candidates = db.prepare(
      `SELECT h.*, ${rankSelect} FROM history_events h ${join} WHERE ${whereSql} ORDER BY ${orderPrefix}h.ts DESC, h.id DESC LIMIT ?`
    ).all(...args, Math.max(RECALL_POOL_MIN, offset + limit));

    let minRank = Infinity;
    let maxRank = -Infinity;
    for (const row of candidates) {
      const r = Number.isFinite(row.ftsRank) ? row.ftsRank : 0;
      if (r < minRank) minRank = r;
      if (r > maxRank) maxRank = r;
    }
    const rankSpan = maxRank - minRank;

    const scored = candidates.map((row) => {
      const r = Number.isFinite(row.ftsRank) ? row.ftsRank : 0;
      const baseRel = rankSpan > 0 ? 0.75 + 0.25 * ((maxRank - r) / rankSpan) : 1.0;
      const decayFactor = recencyDecay === false ? 1.0 : (
        row.ts > 0 ? 0.65 + 0.35 * Math.pow(0.5, Math.max(0, (nowMs - row.ts) / DAY_MS) / HALF_LIFE_DAYS) : 0.8
      );
      return { row, score: baseRel * decayFactor };
    });
    scored.sort((a, b) => (b.score - a.score) || (b.row.ts - a.row.ts) || (b.row.id - a.row.id));
    return { ok: true, items: scored.slice(offset, offset + limit).map((e) => mapHistoryRow(e.row)), total, watermarks };
  }

  readHistory(validatedParams) {
    const db = this.#assertOpen();
    const { projectId, conversationId, deviceId = '', step, limit = 20 } = validatedParams;
    const where = ['project_id = ?', 'conversation_id = ?', 'deleted = 0'];
    const args = [projectId, conversationId];
    if (deviceId) { where.push('device_id = ?'); args.push(deviceId); }
    if (Number.isInteger(step)) { where.push('step = ?'); args.push(step); }

    const whereSql = where.join(' AND ');
    const countRow = db.prepare(`SELECT COUNT(*) AS total FROM history_events WHERE ${whereSql}`).get(...args);
    const rows = db.prepare(
      `SELECT * FROM history_events WHERE ${whereSql} ORDER BY step ASC, ts ASC, id ASC LIMIT ?`
    ).all(...args, limit);
    return { ok: true, items: rows.map(mapHistoryRow), total: countRow ? countRow.total : 0, watermarks: this.#readProjectWatermarks(db, projectId) };
  }

  getAnchorLease({ projectId, conversationId }) {
    const row = this.#assertOpen().prepare(
      'SELECT * FROM anchor_leases WHERE project_id = ? AND conversation_id = ?'
    ).get(projectId, conversationId);
    return { ok: true, lease: mapAnchorRow(row) };
  }

  handoffAnchorLease(validatedPayload, { now } = {}) {
    const ts = Number.isFinite(now) ? Math.floor(now) : this.nowFn();
    const { projectId, conversationId, toDeviceId, expectedRevision, anchors } = validatedPayload;
    const anchorsJson = JSON.stringify(Array.isArray(anchors) ? anchors : []);

    return this.#txImmediate((db) => {
      const existing = db.prepare(
        'SELECT * FROM anchor_leases WHERE project_id = ? AND conversation_id = ?'
      ).get(projectId, conversationId);

      if (!existing) {
        if (expectedRevision !== 0) return { ok: false, conflict: true, error: 'revision_conflict', current: null };
        db.prepare(`
          INSERT INTO anchor_leases(project_id, conversation_id, owner_device_id, revision, anchors_json, updated_at)
          VALUES(?, ?, ?, 1, ?, ?)
        `).run(projectId, conversationId, toDeviceId, anchorsJson, ts);
        return { ok: true, lease: { projectId, conversationId, ownerDeviceId: toDeviceId, revision: 1, anchors, updatedAt: ts } };
      }

      if (existing.revision !== expectedRevision) {
        return { ok: false, conflict: true, error: 'revision_conflict', current: mapAnchorRow(existing) };
      }

      const nextRevision = existing.revision + 1;
      db.prepare(`
        UPDATE anchor_leases SET owner_device_id = ?, revision = ?, anchors_json = ?, updated_at = ?
        WHERE project_id = ? AND conversation_id = ?
      `).run(toDeviceId, nextRevision, anchorsJson, ts, projectId, conversationId);
      return { ok: true, lease: { projectId, conversationId, ownerDeviceId: toDeviceId, revision: nextRevision, anchors, updatedAt: ts } };
    });
  }

  recordVerification(validatedRecord, { now } = {}) {
    const fallbackTs = Number.isFinite(now) ? Math.floor(now) : this.nowFn();
    const ts = Number.isInteger(validatedRecord.ts) && validatedRecord.ts > 0 ? validatedRecord.ts : fallbackTs;
    const {
      projectId, commitSha, branch = '', platform, deviceId,
      hostVersion = '', diffHash = '', command, status, summary = '', artifactRef = '',
    } = validatedRecord;

    return this.#txImmediate((db) => {
      const info = db.prepare(`
        INSERT INTO verification_ledger(
          project_id, commit_sha, branch, platform, device_id,
          host_version, diff_hash, command, status, summary, artifact_ref, ts
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(projectId, commitSha, branch, platform, deviceId, hostVersion, diffHash, command, status, summary, artifactRef, ts);

      const id = Number(info.lastInsertRowid);
      return {
        ok: true,
        id,
        record: { id, projectId, commitSha, branch, platform, deviceId, hostVersion, diffHash, command, status, summary, artifactRef, ts },
      };
    });
  }

  queryVerifications(validatedQuery) {
    const db = this.#assertOpen();
    const { projectId, commitSha = '', platform = '', limit = 20 } = validatedQuery;
    const where = ['project_id = ?'];
    const args = [projectId];
    if (platform) { where.push('platform = ?'); args.push(platform); }

    const rows = db.prepare(
      `SELECT * FROM verification_ledger WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ?`
    ).all(...args, limit);
    const latestRows = db.prepare(`
      SELECT l.* FROM verification_ledger l
      INNER JOIN (SELECT platform, MAX(ts) AS max_ts FROM verification_ledger WHERE project_id = ? GROUP BY platform) m
        ON l.platform = m.platform AND l.ts = m.max_ts
      WHERE l.project_id = ? ORDER BY l.ts DESC, l.id DESC
    `).all(projectId, projectId);

    const latestMap = new Map();
    for (const row of latestRows) {
      if (!latestMap.has(row.platform)) latestMap.set(row.platform, mapLedgerRow(row, commitSha));
    }

    const latestByPlatform = {};
    const missingPlatforms = [];
    const stalePlatforms = [];
    for (const plat of TRACKED_PLATFORMS) {
      const entry = latestMap.get(plat);
      if (entry) {
        latestByPlatform[plat] = entry;
        if (entry.stale) stalePlatforms.push(plat);
      } else {
        missingPlatforms.push(plat);
      }
    }
    return { ok: true, items: rows.map((r) => mapLedgerRow(r, commitSha)), latestByPlatform, missingPlatforms, stalePlatforms };
  }
}

export function createHubMemoryStore(options) {
  return new HubMemoryStore(options);
}
