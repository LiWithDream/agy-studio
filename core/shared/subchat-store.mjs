import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeSubchatCid, normalizeSubchatTrack } from '../../studio/shared/subchat-tree.mjs';
import { withFileLock, writeJsonAtomic } from './fs-atomic.mjs';

export {
  buildSubchatTags, extractSubchatTrackBadge, formatSubchatDigestPrompt,
  parseSubchatTags, normalizeSubchatCid, normalizeSubchatTrack,
} from '../../studio/shared/subchat-tree.mjs';

const MAX_RELATIONS = 1000;
const text = value => typeof value === 'string' ? value.trim() : '';

export function resolveSubchatRelationsPath({ stateDir } = {}) {
  const root = stateDir || process.env.ANTI_CLAUDE_STATE_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude');
  return path.join(root, 'conv-relations.json');
}

function readRelations(file) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return Object.create(null);
    throw err;
  }
  if (doc?.schema !== 1 || !doc.relations || typeof doc.relations !== 'object' || Array.isArray(doc.relations)) {
    throw new Error('invalid_subchat_store');
  }
  const relations = Object.create(null);
  for (const [cid, row] of Object.entries(doc.relations)) {
    if (normalizeSubchatCid(cid) && cid === cid.trim() && row && typeof row === 'object') relations[cid] = row;
  }
  return relations;
}

export function loadSubchatRelations(opts = {}) {
  try { return readRelations(resolveSubchatRelationsPath(opts)); }
  catch { return Object.create(null); }
}

function updateRelations({ parentCid: rawParent, parentTitle, projectId, children }, opts, unlink) {
  const parentCid = unlink ? '' : normalizeSubchatCid(rawParent);
  if (!unlink && !parentCid) return { ok: false, error: 'invalid_parent_cid' };
  if (!Array.isArray(children) || !children.length || children.length > MAX_RELATIONS) {
    return { ok: false, error: 'invalid_children' };
  }
  const batch = new Map();
  for (const child of children) {
    const cid = normalizeSubchatCid(child?.cid);
    if (!cid) return { ok: false, error: 'invalid_child_cid' };
    if (cid === parentCid) return { ok: false, error: 'subchat_self_link' };
    batch.set(cid, child);
  }

  const file = resolveSubchatRelationsPath(opts);
  const lock = withFileLock(file, () => {
    // Fail closed on unreadable state. A degraded read must never replace the graph.
    const relations = readRelations(file);
    // All new edges point to the same parent. Walk its entire chain once under the lock.
    const seen = new Set();
    for (let id = parentCid; id; ) {
      if (batch.has(id) || seen.has(id)) return { ok: false, error: 'subchat_cycle' };
      seen.add(id);
      const row = relations[id];
      id = row?.unlinked ? '' : normalizeSubchatCid(row?.parentCid);
    }

    const now = Date.now();
    for (const [cid, child] of batch) {
      const prev = relations[cid];
      if (opts.requireLinked && (prev?.unlinked || prev?.parentCid !== parentCid)) {
        return { ok: false, error: 'subchat_parent_changed' };
      }
      relations[cid] = {
        parentCid,
        projectId: text(child.projectId ?? projectId ?? prev?.projectId),
        title: text(child.title ?? prev?.title).slice(0, 500),
        parentTitle: unlink ? '' : text(parentTitle ?? (prev?.parentCid === parentCid ? prev.parentTitle : '')).slice(0, 500),
        track: unlink ? '' : normalizeSubchatTrack(child.track ?? prev?.track),
        worktreePath: text(child.worktreePath ?? prev?.worktreePath),
        branch: text(child.branch ?? prev?.branch),
        archived: (child.archived ?? prev?.archived) === true,
        unlinked: unlink,
        createdAt: prev?.createdAt || now,
        updatedAt: now,
      };
    }
    const sorted = Object.entries(relations).sort(([a, x], [b, y]) =>
      y.updatedAt - x.updatedAt || Number(batch.has(b)) - Number(batch.has(a)));
    const kept = Object.fromEntries(sorted.slice(0, MAX_RELATIONS));
    writeJsonAtomic(file, { schema: 1, relations: kept }, { mode: 0o600 });
    return {
      ok: true, parentCid, linkedCount: unlink ? 0 : batch.size,
      unlinkedCount: unlink ? batch.size : 0, relations: kept,
    };
  });
  return lock.ok ? lock.value : lock;
}

export function upsertSubchatRelations(payload, opts = {}) {
  return updateRelations(payload, opts, false);
}

export function unlinkSubchatRelations(payload, opts = {}) {
  return updateRelations(payload, opts, true);
}
