import { execFileSync } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { findGitRootsNoSpawn, isInsideDir } from './git-paths.mjs';

const kinds = ['prompt', 'answer', 'tool_call', 'tool_result', 'system'];
const fields = new Set(['workspace', 'scope', 'conversationIds', 'conversationId', 'parentCid',
  'query', 'kind', 'file', 'fromDate', 'toDate', 'sort', 'limit', 'cursor', 'step', 'full', 'recencyDecay']);
const MAX_BYTES = 32 * 1024;
const DEFAULT_SEARCH_LIMIT = 5;
const RECALL_MIN_CANDIDATES = 30;
const HALF_LIFE_DAYS = 14;
const DAY_MS = 86_400_000;

const DIAGNOSTIC_RE = new RegExp([
  '\\b(?:error|err|enoent|eacces|econnrefused|eperm|etimedout|exception|traceback|stack(?:trace)?|panic|segfault|crash|fail(?:ed|ure)?|exit\\s*code|stderr|stdout|typeerror|referenceerror|syntaxerror|assertionerror|fatal|timeout|oom)\\b',
  '(?:报错|错误|异常|失败|崩溃|堆栈|退出码|超时)',
  '(?:^|[\\s\'"(])(?:\\.{0,2}\\/)?[\\w@.-]+\\/[\\w@./-]+',
  '\\b[\\w.-]+\\.(?:mjs|cjs|js|ts|tsx|jsx|py|rs|go|java|rb|sh|ps1|json|yaml|yml|toml|md|css|html|sql|sqlite|db|log|txt)\\b',
  '(?:^|\\s)--?[a-z][\\w-]*\\b',
  '\\b(?:npm|npx|node|git|rg|grep|pytest|cargo|pip|python|curl|ssh|docker|kubectl|launchctl)\\b',
  '[a-z0-9]_[a-z0-9]|`[^`]+`|\\w+\\(\\)',
].join('|'), 'i');

const DIAGNOSTIC_CASE_RE = /[a-z][A-Z]|\b[A-Z]{2,}_[A-Z0-9_]+\b/;

const DECISION_RE = new RegExp([
  '\\b(?:why|decision|decided|reason|rationale|constraint|veto|dead_end|dead[\\s-]end|never|forbid(?:den)?|prohibit(?:ed)?|must\\s+not|do\\s+not|don\'t|prefer(?:ence)?|policy|rule|invariant|convention|architecture|design|trade-?off)\\b',
  '(?:为什么|为何|原因|决策|决定|约束|红线|禁令|禁止|严禁|不得|不要|偏好|原则|规范|规则|架构|设计|取舍|死胡同)',
].join('|'), 'i');

const VETO_IMMUNITY_RE = /\b(?:veto|dead_end|dead[\s-]end)\b|严禁|禁止|不得/i;
const BODY_FILE_RE = /(?:^|[\s'"`(])((?:\.{0,2}\/)?(?:[\w@.-]+\/)+[\w@.-]+\.[a-z0-9]{1,8}|[\w@.-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|rs|go|java|rb|sh|ps1|json|yaml|yml|toml|md|css|html|sql))\b/gi;

const INTENT_WEIGHTS = {
  diagnostic: { tool_result: 1.45, tool_call: 1.25, answer: 0.95, prompt: 0.90, system: 0.75 },
  decision: { prompt: 1.35, answer: 1.30, system: 0.95, tool_result: 0.85, tool_call: 0.80 },
  neutral: { prompt: 1.05, answer: 1.05, tool_result: 1.05, tool_call: 1.00, system: 0.85 },
};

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

export function detectQueryIntent(query) {
  if (typeof query !== 'string' || !query.trim()) return 'neutral';
  const hasDiag = DIAGNOSTIC_RE.test(query) || DIAGNOSTIC_CASE_RE.test(query);
  const hasDec = DECISION_RE.test(query);
  if (hasDiag && !hasDec) return 'diagnostic';
  if (hasDec && !hasDiag) return 'decision';
  return 'neutral';
}

function detectCurrentBranch(workspaceDir) {
  if (!workspaceDir) return '';
  try {
    const git = findGitRootsNoSpawn(workspaceDir);
    if (!git?.gitDir) return '';
    const head = fs.readFileSync(path.join(git.gitDir, 'HEAD'), 'utf8').trim();
    const match = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return match ? match[1].trim() : '';
  } catch {
    return '';
  }
}

function normalizeBodyKey(body) {
  return String(body || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 160);
}

function parseTouchedFiles(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw.split('\n').map(s => s.trim()).filter(Boolean);
}

function extractBodyFiles(body) {
  if (!body || typeof body !== 'string') return [];
  const found = [];
  const seen = new Set();
  BODY_FILE_RE.lastIndex = 0;
  let match;
  while ((match = BODY_FILE_RE.exec(body)) && found.length < 5) {
    const candidate = match[1].replace(/\\/g, '/');
    if (!seen.has(candidate)) {
      seen.add(candidate);
      found.push(candidate);
    }
  }
  return found;
}

function extractQueryFileTokens(query) {
  const tokens = [];
  if (typeof query !== 'string') return tokens;
  BODY_FILE_RE.lastIndex = 0;
  let match;
  while ((match = BODY_FILE_RE.exec(query)) && tokens.length < 5) {
    tokens.push(match[1].replace(/\\/g, '/').toLowerCase());
  }
  return tokens;
}

function rankAndDedup(candidates, { query, file, recencyDecay, branch, conversationId, offset, limit }) {
  if (!candidates.length) return { page: [], hasMore: false };
  const intent = detectQueryIntent(query);
  const weights = INTENT_WEIGHTS[intent];
  const now = Date.now();
  const fileFilter = typeof file === 'string' ? file.replace(/\\/g, '/').toLowerCase() : '';
  const queryFileTokens = extractQueryFileTokens(query);
  const branchLower = branch ? branch.toLowerCase() : '';

  let minRank = Infinity;
  let maxRank = -Infinity;
  for (const row of candidates) {
    const r = Number.isFinite(row.ftsRank) ? row.ftsRank : 0;
    if (r < minRank) minRank = r;
    if (r > maxRank) maxRank = r;
  }
  const rankSpan = maxRank - minRank;

  const scored = candidates.map((row, idx) => {
    // SQLite FTS5 rank is negative (more negative = more relevant).
    const r = Number.isFinite(row.ftsRank) ? row.ftsRank : 0;
    const baseRel = rankSpan > 0 ? 0.75 + 0.25 * ((maxRank - r) / rankSpan) : 1.0;
    const kindWeight = weights[row.kind] ?? 1.0;

    let decayFactor = 1.0;
    if (recencyDecay && !VETO_IMMUNITY_RE.test(row.body || '')) {
      if (row.ts > 0) {
        const ageDays = Math.max(0, (now - row.ts) / DAY_MS);
        decayFactor = 0.65 + 0.35 * Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
      } else {
        decayFactor = 0.80;
      }
    }

    const touched = parseTouchedFiles(row.touchedFiles);
    let affinity = 1.0;
    if (touched.length) {
      const touchedLower = touched.map(f => f.replace(/\\/g, '/').toLowerCase());
      const fileHit = (fileFilter && touchedLower.some(f => f.includes(fileFilter)))
        || queryFileTokens.some(tok => touchedLower.some(f => f.includes(tok) || f.endsWith('/' + tok)));
      if (fileHit) affinity *= 1.12;
    }
    if (branchLower && String(row.body || '').toLowerCase().includes(branchLower)) {
      affinity *= 1.08;
    }

    return {
      row,
      touched,
      idx,
      score: baseRel * kindWeight * decayFactor * affinity,
    };
  });

  scored.sort((a, b) => (b.score - a.score) || ((b.row.ts || 0) - (a.row.ts || 0)) || (a.idx - b.idx));

  // Step 4a: Near-duplicate text dedup.
  const seenTexts = new Set();
  const unique = [];
  for (const item of scored) {
    const key = normalizeBodyKey(item.row.body);
    if (key && seenTexts.has(key)) continue;
    if (key) seenTexts.add(key);
    unique.push(item);
  }

  // Step 4b: Soft per-conversation diversity when multiple conversations match.
  const distinctCids = new Set(unique.map(item => item.row.conversationId));
  let ordered = unique;
  if (distinctCids.size > 1 && !conversationId) {
    const perCid = new Map();
    const primary = [];
    const overflow = [];
    for (const item of unique) {
      const cid = item.row.conversationId;
      const count = perCid.get(cid) ?? 0;
      if (count < 2) {
        perCid.set(cid, count + 1);
        primary.push(item);
      } else {
        overflow.push(item);
      }
    }
    ordered = primary.concat(overflow);
  }

  const page = ordered.slice(offset, offset + limit);
  const hasMore = ordered.length > offset + page.length;
  return { page, hasMore };
}

function resolveContainedFiles(rawFiles, scope) {
  const active = scope?.active;
  if (!active || typeof active !== 'string') return [];
  const roots = Array.isArray(scope.roots) && scope.roots.length ? scope.roots : [active];
  try {
    if (!fs.existsSync(active)) return [];
  } catch {
    return [];
  }
  const resolved = [];
  const seen = new Set();
  for (const raw of rawFiles) {
    if (!raw || typeof raw !== 'string' || raw.includes('\0')) continue;
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(active, raw);
    if (!roots.some(root => isInsideDir(candidate, root))) continue;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      resolved.push(candidate);
    }
    if (resolved.length >= 5) break;
  }
  return resolved;
}

function queryGitDirtyFiles(gitRoot, absFiles) {
  const dirty = new Set();
  if (!gitRoot || !absFiles.length) return dirty;
  const rels = [];
  for (const abs of absFiles) {
    const rel = path.relative(gitRoot, abs).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) rels.push(rel);
  }
  if (!rels.length) return dirty;
  try {
    const out = execFileSync('git', ['-C', gitRoot, 'status', '--porcelain=v1', '-z', '--', ...rels], {
      timeout: 500,
      maxBuffer: 64 * 1024,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    const tokens = out.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok || tok.length < 4) continue;
      const status = tok.slice(0, 2);
      const relPath = tok.slice(3);
      if (status !== '??' && relPath) {
        dirty.add(path.resolve(gitRoot, relPath));
      }
      if (status[0] === 'R' || status[0] === 'C') i++;
    }
  } catch {
    // Fail-safe: fall back to mtime checks.
  }
  return dirty;
}

function attachStaleness(items, scope) {
  const active = scope?.active;
  let gitRoot = '';
  if (active) {
    try {
      gitRoot = findGitRootsNoSpawn(active)?.topLevel || '';
    } catch {
      gitRoot = '';
    }
  }

  const perItemFiles = items.map(item => {
    const rawFiles = item.touched.length ? item.touched : extractBodyFiles(item.row.body);
    return resolveContainedFiles(rawFiles, scope);
  });

  const allExisting = [];
  const stats = new Map();
  for (const files of perItemFiles) {
    for (const abs of files) {
      if (stats.has(abs)) continue;
      try {
        const st = fs.statSync(abs, { throwIfNoEntry: false });
        stats.set(abs, st || null);
        if (st) allExisting.push(abs);
      } catch {
        stats.set(abs, null);
      }
    }
  }

  const dirtySet = gitRoot ? queryGitDirtyFiles(gitRoot, allExisting) : new Set();

  for (let i = 0; i < items.length; i++) {
    const files = perItemFiles[i];
    const row = items[i].row;
    if (!files.length) {
      row.staleness = 'unknown';
      continue;
    }
    let hasMissing = false;
    let hasChanged = false;
    let hasKnown = false;
    for (const abs of files) {
      const st = stats.get(abs);
      if (!st) {
        hasMissing = true;
        break;
      }
      if (dirtySet.has(abs)) {
        hasChanged = true;
      } else if (row.ts > 0) {
        hasKnown = true;
        if (st.mtimeMs > row.ts + 1000) hasChanged = true;
      } else if (gitRoot) {
        hasKnown = true;
      }
    }
    if (hasMissing) row.staleness = 'missing';
    else if (hasChanged) row.staleness = 'changed';
    else if (hasKnown) row.staleness = 'unchanged';
    else row.staleness = 'unknown';
  }
}

export function buildHistoryQuery(op, params, ids) {
  if (!['list', 'search', 'read'].includes(op) || Object.keys(params).some(key => !fields.has(key))) invalid();
  const {
    sort = op === 'search' ? 'relevance' : op === 'read' ? 'oldest' : 'newest',
    limit = op === 'search' ? DEFAULT_SEARCH_LIMIT : 20,
    query, kind, file, step, fromDate, toDate, parentCid, full, recencyDecay,
  } = params;
  if (!['relevance', 'oldest', 'newest'].includes(sort) || !Number.isSafeInteger(limit) || limit < 1) invalid();
  if (full !== undefined && (typeof full !== 'boolean' || op !== 'read')) invalid();
  if (recencyDecay !== undefined && (typeof recencyDecay !== 'boolean' || op !== 'search')) invalid();
  const where = ['e.cid IN (SELECT value FROM json_each(?))'];
  const values = [JSON.stringify(ids)];
  const add = (sql, ...args) => { where.push(sql); values.push(...args); };
  let join = '';
  let ftsSelect = '0 AS ftsRank';
  let score = '';
  if (op === 'search') {
    const term = text(query, 512);
    if ([...term].length >= 3) {
      join = 'JOIN events_fts ON events_fts.rowid=e.id';
      add('events_fts MATCH ?', '"' + term.replaceAll('"', '""') + '"');
      ftsSelect = 'events_fts.rank AS ftsRank';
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
  const select = op === 'list'
    ? 's.cid AS conversationId, s.title, s.parentCid, MAX(e.ts) AS ts, MAX(e.step) AS step'
    : op === 'search'
      ? `e.id, ${ftsSelect}, e.ts`
      : 'e.cid AS conversationId, e.step, e.kind, e.body, e.ts';
  const order = op === 'list' ? 'ts ' + direction + ', s.cid'
    : op === 'read' ? 'e.step ' + direction
      : (sort === 'relevance' ? score : '') + 'e.ts ' + direction + ', e.id ' + direction;
  const needsSessionJoin = op === 'list' || parentCid !== undefined;
  const from = needsSessionJoin
    ? 'FROM events e JOIN sessions s ON s.cid=e.cid '
    : 'FROM events e ';
  const sql = 'SELECT ' + select + ' ' + from + join
    + ' WHERE ' + where.join(' AND ') + (op === 'list' ? ' GROUP BY s.cid' : '')
    + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?';
  return { sql, values, limit: Math.min(50, limit), sort };
}

const HYDRATE_SEARCH_SQL = `SELECT e.id, e.cid AS conversationId, e.step, e.kind, e.body, e.ts,
  (SELECT GROUP_CONCAT(f.file, char(10)) FROM file_touches f WHERE f.cid=e.cid AND f.step=e.step) AS touchedFiles
  FROM events e
  WHERE e.id IN (SELECT value FROM json_each(?))`;

function hydrateSearchHits(db, hits) {
  if (!hits.length) return [];
  const rows = db.prepare(HYDRATE_SEARCH_SQL).all(JSON.stringify(hits.map(hit => hit.id)));
  const byId = new Map(rows.map(row => [row.id, row]));
  const ordered = [];
  for (const hit of hits) {
    const row = byId.get(hit.id);
    if (!row) continue;
    ordered.push({
      conversationId: row.conversationId,
      step: row.step,
      kind: row.kind,
      body: row.body,
      ts: row.ts,
      ftsRank: hit.ftsRank,
      touchedFiles: row.touchedFiles,
    });
  }
  return ordered;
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
  // Step 1: Empty/whitespace search query routes cleanly to recent-sessions listing.
  if (op === 'search' && (params.query === undefined || (typeof params.query === 'string' && !params.query.trim()))) {
    if (Object.keys(params).some(k => !fields.has(k))) invalid();
    if (params.recencyDecay !== undefined && typeof params.recencyDecay !== 'boolean') invalid();
    const listParams = { ...params };
    delete listParams.query;
    delete listParams.recencyDecay;
    if (listParams.sort === undefined || listParams.sort === 'relevance') listParams.sort = 'newest';
    if (listParams.limit === undefined) listParams.limit = DEFAULT_SEARCH_LIMIT;
    return queryHistory(store, 'list', listParams, scope, key);
  }

  const { sql, values, limit, sort } = buildHistoryQuery(op, params, scope.ids);
  const { offset, sign } = pager(key, op, params, scope);

  let pageRows;
  let hasMore = false;
  const touchedByRow = new WeakMap();
  if (op === 'search' && sort === 'relevance') {
    // Fixed recall pool independent of offset/limit so cross-page diversity ranking stays 100% stable.
    const RECALL_POOL_SIZE = 500;
    const phase1Hits = store.db.prepare(sql).all(...values, RECALL_POOL_SIZE, 0);
    const candidates = hydrateSearchHits(store.db, phase1Hits);
    const branch = detectCurrentBranch(scope?.active);
    const ranked = rankAndDedup(candidates, {
      query: params.query,
      file: params.file,
      recencyDecay: params.recencyDecay ?? true,
      branch,
      conversationId: params.conversationId,
      offset,
      limit,
    });
    pageRows = ranked.page.map(item => {
      const { ftsRank, touchedFiles, ...clean } = item.row;
      touchedByRow.set(clean, item.touched);
      return clean;
    });
    hasMore = ranked.hasMore;
  } else {
    const results = store.db.prepare(sql).all(...values, limit + 1, offset);
    hasMore = results.length > limit;
    const sliced = results.slice(0, limit);
    if (op === 'search') {
      const hydrated = hydrateSearchHits(store.db, sliced);
      pageRows = hydrated.map(row => {
        const touched = parseTouchedFiles(row.touchedFiles);
        const { ftsRank, touchedFiles, ...clean } = row;
        touchedByRow.set(clean, touched);
        return clean;
      });
    } else {
      pageRows = sliced;
    }
  }

  const rows = [];
  let room = MAX_BYTES - 512;
  for (const row of pageRows) {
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
  if (op === 'search' && rows.length) {
    const MAX_STALENESS_ROWS = 5;
    const items = rows.map(row => ({ row, touched: touchedByRow.get(row) || [] }));
    attachStaleness(items.slice(0, MAX_STALENESS_ROWS), scope);
    for (let i = MAX_STALENESS_ROWS; i < items.length; i++) items[i].row.staleness = 'unknown';
  }
  const cursor = (hasMore || pageRows.length > rows.length) ? sign(offset + rows.length) : null;
  return { rows, cursor };
}
