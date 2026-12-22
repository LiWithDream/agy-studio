import path from 'node:path';
import { HISTORY_SUMMARIES } from '../../../studio/host/contracts.mjs';
import { readLocalHistoryBrief } from '../../shared/history-brief.mjs';
import { withReadOnlySqlite } from '../../shared/sqlite.mjs';
import { ANTIGRAVITY_BRAIN_DIR, STATE_DIR } from '../../shared/state-paths.mjs';
import {
  extractSubchatTrackBadge, formatSubchatDigestPrompt, loadSubchatRelations, normalizeSubchatCid,
  normalizeSubchatTrack, unlinkSubchatRelations, upsertSubchatRelations,
} from '../../shared/subchat-store.mjs';
import { loadConversationWorktreeMap } from '../worktrees.mjs';
import { collectBackgroundTaskStates } from './bg-task-status.mjs';

function locations(opts) {
  const stateDir = opts.stateDir || STATE_DIR;
  const brainDir = opts.brainDir || (opts.stateDir ? path.join(path.dirname(stateDir), 'brain') : ANTIGRAVITY_BRAIN_DIR);
  const root = path.dirname(brainDir);
  return {
    stateDir, brainDir,
    summariesDbPath: opts.summariesDbPath ?? path.join(root, 'conversation_summaries.db'),
    conversationsDir: opts.conversationsDir || path.join(root, 'conversations'),
    convWtDir: opts.convWtDir || path.join(stateDir, 'conv-worktrees'),
    lsAddress: opts.lsAddress !== undefined ? opts.lsAddress : process.env.ANTIGRAVITY_LS_ADDRESS,
  };
}

function summariesFor(ids, file) {
  const { sqlTable, optionalColumns } = HISTORY_SUMMARIES;
  try {
    return withReadOnlySqlite(file, db => {
      const cols = new Set(db.prepare(`PRAGMA table_info(${sqlTable})`).all().map(row => row.name));
      const fields = ['conversation_id', ...optionalColumns.filter(col => cols.has(col))];
      const rows = db.prepare(`SELECT ${fields.join(',')} FROM ${sqlTable}
        WHERE conversation_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...ids]));
      return new Map(rows.map(row => [row.conversation_id, row]));
    }, { timeoutMs: 60, walTolerant: true });
  } catch { return new Map(); }
}

function enrich(relations, paths) {
  const ids = Object.keys(relations);
  if (!ids.length) return;
  const wanted = new Set(ids);
  for (const rel of Object.values(relations)) if (rel.parentCid) wanted.add(rel.parentCid);
  const summaries = summariesFor(wanted, paths.summariesDbPath);
  const { entries } = loadConversationWorktreeMap(paths);
  // The background inspector accepts at most 40 IDs per call.
  for (let i = 0; i < ids.length; i += 40) {
    const cascadeIds = ids.slice(i, i + 40);
    const { states } = collectBackgroundTaskStates({ cascadeIds }, paths);
    for (const cid of cascadeIds) {
      const rel = relations[cid];
      const row = summaries.get(cid);
      const stamp = Number(row?.last_modified_time) || Date.parse(row?.last_modified_time) || 0;
      const bg = states[cid];
      rel.title = row?.title || rel.title || cid;
      rel.parentTitle = summaries.get(rel.parentCid)?.title || rel.parentTitle || '';
      rel.updatedAt = Math.max(Number(rel.updatedAt) || 0, stamp > 1e11 ? stamp : stamp * 1000);
      rel.track = normalizeSubchatTrack(rel.track) || extractSubchatTrackBadge(rel.title);
      rel.branch = entries[cid]?.branch ?? rel.branch ?? '';
      rel.worktreePath = entries[cid]?.worktreePath || rel.worktreePath || '';
      rel.bgState = bg || null;
      rel.status = rel.archived ? 'archived' : !bg || bg.degraded ? 'unknown' : bg.count ? bg.kind : 'idle';
    }
  }
}

function selectRelations(paths, parentCid, projectId) {
  const relations = loadSubchatRelations(paths);
  for (const [cid, rel] of Object.entries(relations)) {
    if ((parentCid && (rel.unlinked || rel.parentCid !== parentCid)) ||
        (projectId && rel.projectId !== projectId)) delete relations[cid];
  }
  return relations;
}

export function listSubchatRelations(payload = {}, opts = {}) {
  const parentCid = normalizeSubchatCid(payload.parentCid);
  if (payload.parentCid && !parentCid) return { ok: false, error: 'invalid_parent_cid' };
  const paths = locations(opts);
  const relations = selectRelations(paths, parentCid, payload.projectId);
  enrich(relations, paths);
  return { ok: true, relations };
}

export function linkSubchatRelations(payload = {}, opts = {}) {
  const write = payload.unlink === true || !payload.parentCid ? unlinkSubchatRelations : upsertSubchatRelations;
  return write(payload, { stateDir: opts.stateDir || STATE_DIR });
}

export function collectSubchatBriefs(payload = {}, opts = {}) {
  const parentCid = normalizeSubchatCid(payload.parentCid);
  if (!parentCid) return { ok: false, error: 'invalid_parent_cid' };
  const paths = locations(opts);
  const relations = selectRelations(paths, parentCid);
  for (const child of Array.isArray(payload.children) ? payload.children : []) {
    const cid = normalizeSubchatCid(child?.cid || child?.id);
    if (!cid || cid === parentCid) continue;
    const prev = relations[cid];
    relations[cid] = {
      ...prev, parentCid, title: child.title || prev?.title, track: child.track || prev?.track,
      archived: child.archived ?? prev?.archived ?? false,
    };
  }
  enrich(relations, paths);
  const children = Object.entries(relations).map(([cid, rel]) => ({
    cid, ...rel,
    brief: readLocalHistoryBrief({ conversationId: cid, brainDir: paths.brainDir, workspaceRoot: rel.worktreePath }),
  }));
  const parentTitle = payload.parentTitle || children.find(child => child.parentTitle)?.parentTitle;
  const digestPrompt = formatSubchatDigestPrompt({ parentTitle, parentCid, children, lang: payload.lang });
  return { ok: true, parentCid, children, digestPrompt };
}
