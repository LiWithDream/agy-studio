import { createHmac, timingSafeEqual } from 'node:crypto';

const kinds = ['prompt', 'answer', 'tool_call', 'tool_result', 'system'];
const fields = new Set(['workspace', 'scope', 'conversationIds', 'conversationId', 'parentCid',
  'query', 'kind', 'file', 'fromDate', 'toDate', 'sort', 'limit', 'cursor', 'step', 'full']);
const MAX_BYTES = 32 * 1024;

function invalid() { throw new Error('invalid_request'); }

function text(value, length) {
  if (typeof value !== 'string' || !value.trim() || value.length > length || value.includes('\0')) invalid();
  return value;
}

function like(term) {
  return '%' + term.replace(/[\\%_]/g, '\\$&') + '%';
}

function dateBound(value, end) {
  const ms = Date.parse(text(value, 40));
  if (!Number.isFinite(ms)) invalid();
  return ms + (end && /^\d{4}-\d{2}-\d{2}$/.test(value) ? 86_399_999 : 0);
}

export function buildHistoryQuery(op, params, ids) {
  if (!['list', 'search', 'read'].includes(op) || Object.keys(params).some(key => !fields.has(key))) invalid();
  const { sort = op === 'search' ? 'relevance' : op === 'read' ? 'oldest' : 'newest',
    limit = 20, query, kind, file, step, fromDate, toDate, parentCid, full } = params;
  if (!['relevance', 'oldest', 'newest'].includes(sort) || !Number.isSafeInteger(limit) || limit < 1) invalid();
  if (full !== undefined && (typeof full !== 'boolean' || op !== 'read')) invalid();
  const where = ['e.cid IN (SELECT value FROM json_each(?))'];
  const values = [JSON.stringify(ids)];
  const add = (sql, ...args) => { where.push(sql); values.push(...args); };
  let join = '';
  let score = '';
  if (op === 'search') {
    const term = text(query, 512);
    if ([...term].length >= 3) {
      join = 'JOIN events_fts ON events_fts.rowid=e.id';
      add('events_fts MATCH ?', '"' + term.replaceAll('"', '""') + '"');
      score = 'events_fts.rank ASC, ';
    } else {
      add("e.body LIKE ? ESCAPE '\\'", like(term));
    }
  } else if (query !== undefined) invalid();
  if (kind !== undefined) {
    if (!kinds.includes(kind)) invalid();
    add('e.kind=?', kind);
  }
  if (step !== undefined) {
    if (op !== 'read' || !Number.isSafeInteger(step) || step < 0) invalid();
    add('e.step=?', step);
  }
  if (file !== undefined) {
    add("EXISTS (SELECT 1 FROM file_touches f WHERE f.cid=e.cid AND f.step=e.step AND f.file LIKE ? ESCAPE '\\')",
      like(text(file, 2048).replace(/\\/g, '/')));
  }
  if (parentCid !== undefined) {
    add('(s.parentCid=? OR EXISTS (SELECT 1 FROM links l WHERE l.cid=e.cid AND l.parentCid=?))', parentCid, parentCid);
  }
  if (fromDate !== undefined) add('e.ts>=?', dateBound(fromDate, false));
  if (toDate !== undefined) add('e.ts<=?', dateBound(toDate, true));
  const direction = sort === 'oldest' ? 'ASC' : 'DESC';
  const rank = sort === 'relevance' && op === 'search'
    ? "CASE e.kind WHEN 'prompt' THEN 0 WHEN 'answer' THEN 1 ELSE 2 END, " + score : '';
  const select = op === 'list'
    ? 's.cid AS conversationId, s.title, s.parentCid, MAX(e.ts) AS ts, MAX(e.step) AS step'
    : 'e.cid AS conversationId, e.step, e.kind, e.body, e.ts';
  const order = op === 'list' ? 'ts ' + direction + ', s.cid'
    : op === 'read' ? 'e.step ' + direction
      : rank + 'e.ts ' + direction + ', e.id ' + direction;
  const sql = 'SELECT ' + select + ' FROM events e JOIN sessions s ON s.cid=e.cid ' + join
    + ' WHERE ' + where.join(' AND ') + (op === 'list' ? ' GROUP BY s.cid' : '')
    + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?';
  return { sql, values, limit: Math.min(50, limit) };
}

// Cursors carry only a signed offset. Recompute authorization and bind the
// complete selection (including its allowed cids) before accepting each page.
function pager(key, op, params, scope) {
  const { cursor, ...filters } = params;
  const context = JSON.stringify([op, scope.active, scope.ids, Object.keys(filters).sort().map(k => [k, filters[k]])]);
  const sign = n => n + '.' + createHmac('sha256', key).update(context + ':' + n).digest('hex');
  let offset = 0;
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || !/^\d{1,10}\.[0-9a-f]{64}$/.test(cursor)) invalid();
    const digits = cursor.split('.')[0];
    if (!timingSafeEqual(Buffer.from(cursor), Buffer.from(sign(digits)))) invalid();
    offset = Number(digits);
  }
  return { offset, sign };
}

export function queryHistory(store, op, params, scope, key) {
  const { sql, values, limit } = buildHistoryQuery(op, params, scope.ids);
  const { offset, sign } = pager(key, op, params, scope);
  const results = store.db.prepare(sql).all(...values, limit + 1, offset);
  const rows = [];
  let room = MAX_BYTES - 512;
  for (const row of results) {
    if (rows.length === limit) break;
    if (row.parentCid && !scope.allowed.has(row.parentCid)) delete row.parentCid;
    if (params.full) {
      const body = store.readFull(row.conversationId, row.step);
      if (typeof body !== 'string') throw new Error('stale_source');
      row.body = body;
    }
    const size = () => Buffer.byteLength(JSON.stringify(row)) + 1;
    if (size() > room && rows.length) break;
    if (size() > room) {
      const field = op === 'list' ? 'title' : 'body';
      row.truncated = true;
      let hi = Math.min(room, row[field].length), lo = 0;
      const original = row[field];
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        row[field] = original.slice(0, mid);
        if (size() <= room) lo = mid;
        else hi = mid - 1;
      }
      row[field] = original.slice(0, lo);
    }
    rows.push(row);
    room -= size();
  }
  const cursor = results.length > rows.length ? sign(offset + rows.length) : null;
  return { rows, cursor };
}
