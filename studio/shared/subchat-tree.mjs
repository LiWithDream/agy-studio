/**
 * Pure L0 Sub-Conversation Hierarchy Logic (`studio/shared/subchat-tree.mjs`).
 * Isomorphic: zero `node:*` imports, zero DOM side-effects on import.
 */

export const SUBCHAT_TAG = 'subchat';
export const SUBCHAT_PARENT_TAG_PREFIX = 'subchat:parent:';
export const SUBCHAT_TRACK_TAG_PREFIX = 'subchat:track:';
export const SUBCHAT_UNLINKED_TAG = 'subchat:unlinked';
export const SUBCHAT_SAFE_CID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/;

const STATUS_RANK = Object.freeze({ pending: 4, waiting: 4, running: 3, unread: 2, idle: 1, archived: 0 });
const RUNNING_SUBKIND_RANK = Object.freeze({ orbit: 5, subagent: 4, command: 3, timer: 2, 'bg-wait': 1 });

export function normalizeSubchatCid(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return SUBCHAT_SAFE_CID_RE.test(trimmed) ? trimmed : '';
}

export function normalizeSubchatTrack(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f:]/g, '').trim().replace(/\s+/g, '-').slice(0, 24);
}

export function parseSubchatTags(tags) {
  let parentCid = '';
  let track = '';
  let unlinked = false;
  let isSubchat = false;
  if (!Array.isArray(tags)) return { parentCid, track, unlinked, isSubchat };
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const tag = raw.trim();
    if (!tag) continue;
    if (tag === SUBCHAT_TAG) {
      isSubchat = true;
    } else if (tag === SUBCHAT_UNLINKED_TAG) {
      unlinked = true;
    } else if (tag.startsWith(SUBCHAT_PARENT_TAG_PREFIX)) {
      const cid = normalizeSubchatCid(tag.slice(SUBCHAT_PARENT_TAG_PREFIX.length));
      if (cid) {
        parentCid = cid;
        isSubchat = true;
      }
    } else if (tag.startsWith(SUBCHAT_TRACK_TAG_PREFIX)) {
      const parsedTrack = normalizeSubchatTrack(tag.slice(SUBCHAT_TRACK_TAG_PREFIX.length));
      if (parsedTrack) track = parsedTrack;
    }
  }
  return { parentCid, track, unlinked, isSubchat };
}

export function buildSubchatTags(existingTags, parentCid, track = '') {
  const cleanParent = normalizeSubchatCid(parentCid);
  const cleanTrack = normalizeSubchatTrack(track);
  const kept = [];
  const seen = new Set();
  for (const raw of Array.isArray(existingTags) ? existingTags : []) {
    if (typeof raw !== 'string') continue;
    const tag = raw.trim();
    if (!tag) continue;
    if (
      tag === SUBCHAT_TAG ||
      tag === SUBCHAT_UNLINKED_TAG ||
      tag.startsWith(SUBCHAT_PARENT_TAG_PREFIX) ||
      tag.startsWith(SUBCHAT_TRACK_TAG_PREFIX)
    ) {
      continue;
    }
    if (!seen.has(tag)) {
      seen.add(tag);
      kept.push(tag);
    }
  }
  if (cleanParent) {
    kept.push(SUBCHAT_TAG, SUBCHAT_PARENT_TAG_PREFIX + cleanParent);
    if (cleanTrack) kept.push(SUBCHAT_TRACK_TAG_PREFIX + cleanTrack);
  } else {
    kept.push(SUBCHAT_UNLINKED_TAG);
  }
  return kept;
}

export function extractSubchatTrackBadge(title, tags = []) {
  const fromTags = parseSubchatTags(tags).track;
  if (fromTags) return fromTags;
  const text = typeof title === 'string' ? title.trim() : '';
  const match = text.match(/^\[([^\]]{1,48})\]/);
  if (!match) return '';
  const token = match[1].trim().split(/\s+/)[0] || '';
  return token.slice(0, 16);
}

export function stripSubchatTrackTitle(title, track = '') {
  const text = typeof title === 'string' ? title.trim() : '';
  const tok = typeof track === 'string' ? track.trim() : '';
  if (!text || !tok) return text;
  const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = text.match(new RegExp(`^\\[${escaped}(?:\\s+([^\\]]*))?\\]\\s*(.*)$`));
  if (!m) return text;
  const rest = (m[1] || '').trim();
  const tail = (m[2] || '').trim();
  if (rest && tail) return `${rest} · ${tail}`;
  return tail || rest || text;
}

export function detectSubchatSeriesPrefix(title) {
  const text = typeof title === 'string' ? title.trim() : '';
  const m = text.match(/^(\[[A-Za-z0-9_\u4e00-\u9fa5]{2,20}[-_])/);
  return m ? m[1] : '';
}

export function formatSubchatAge(updatedAt, nowLabel = 'now') {
  if (!updatedAt) return '';
  const diff = Math.max(0, Date.now() / 1000 - updatedAt);
  if (diff < 60) return nowLabel;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

export function formatSubchatPillTooltip(counts, L) {
  const tr = typeof L === 'function' ? L : (zh) => zh;
  const parts = [tr(`${counts.total} 个子对话`, `${counts.total} sub-chats`)];
  if (counts.pending > 0) parts.push(tr(`${counts.pending} 待处理`, `${counts.pending} pending`));
  if (counts.running > 0) parts.push(tr(`${counts.running} 运行中`, `${counts.running} running`));
  return parts.join(' · ');
}

export function detectProjectSeriesGroups(items, { parentCid = '', projectId = '', parentByChild = null } = {}) {
  const cands = matchBatchSubchatCandidates(items, { parentCid, projectId, query: '', parentByChild });
  const groups = new Map();
  for (const item of cands) {
    if (parentByChild?.has(item.id)) continue;
    const prefix = detectSubchatSeriesPrefix(item.title);
    if (!prefix) continue;
    const key = prefix.toLowerCase();
    let entry = groups.get(key);
    if (!entry) {
      entry = { prefix, items: [], latest: 0 };
      groups.set(key, entry);
    }
    entry.items.push(item);
    if (item.updatedAt > entry.latest) entry.latest = item.updatedAt;
  }
  return [...groups.values()]
    .filter((g) => g.items.length >= 2)
    .sort((a, b) => b.items.length - a.items.length || b.latest - a.latest)
    .map((g) => ({ prefix: g.prefix, count: g.items.length, items: g.items }));
}

function readRelation(relationMap, id) {
  if (!relationMap || !id) return null;
  if (typeof relationMap.get === 'function') return relationMap.get(id) || null;
  if (typeof relationMap === 'object' && Object.prototype.hasOwnProperty.call(relationMap, id)) {
    return relationMap[id] || null;
  }
  return null;
}

function relationEntries(relationMap) {
  if (!relationMap) return [];
  if (typeof relationMap.entries === 'function') return [...relationMap.entries()];
  if (typeof relationMap === 'object') return Object.entries(relationMap);
  return [];
}

function summaryEntriesList(summaries) {
  if (!summaries) return [];
  if (typeof summaries.entries === 'function') return [...summaries.entries()];
  if (typeof summaries === 'object') return Object.entries(summaries);
  return [];
}

function getSummary(summaries, id) {
  if (!summaries || !id) return null;
  if (typeof summaries.get === 'function') return summaries.get(id) || null;
  if (typeof summaries === 'object' && Object.prototype.hasOwnProperty.call(summaries, id)) return summaries[id] || null;
  return null;
}

function toEpochSec(raw) {
  if (!raw) return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) ? (raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw)) : 0;
  if (typeof raw === 'string') {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num > 1e11 ? Math.floor(num / 1000) : Math.floor(num);
    const ms = Date.parse(raw);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  }
  if (typeof raw === 'object' && raw.seconds !== undefined) {
    const sec = Number(raw.seconds);
    return Number.isFinite(sec) ? Math.floor(sec) : 0;
  }
  return 0;
}

export function resolveSubchatParentId(id, summary, relationMap = null) {
  const selfId = normalizeSubchatCid(id);
  if (!selfId) return '';
  const ann = parseSubchatTags(summary?.annotations?.tags);
  if (ann.unlinked) return '';
  if (ann.parentCid && ann.parentCid !== selfId) return ann.parentCid;

  const rel = readRelation(relationMap, selfId);
  if (rel?.unlinked) return '';
  const relParent = normalizeSubchatCid(rel?.parentCid);
  if (relParent && relParent !== selfId) return relParent;

  const meta = parseSubchatTags(summary?.trajectoryMetadata?.tags || summary?.metadata?.tags);
  if (meta.parentCid && meta.parentCid !== selfId) return meta.parentCid;
  return '';
}

function createsCycle(childId, parentId, parentByChild) {
  let cur = parentId;
  const seen = new Set([childId]);
  for (let steps = 0; cur && steps < 32; steps += 1) {
    if (seen.has(cur)) return true;
    seen.add(cur);
    cur = parentByChild.get(cur) || '';
  }
  return false;
}

export function resolveSubchatHierarchy(summaries, relationMap = null) {
  const parentByChild = new Map();
  const childrenByParent = new Map();
  const allIds = new Set();
  for (const [id] of summaryEntriesList(summaries)) {
    const cid = normalizeSubchatCid(id);
    if (cid) allIds.add(cid);
  }
  for (const [id] of relationEntries(relationMap)) {
    const cid = normalizeSubchatCid(id);
    if (cid) allIds.add(cid);
  }
  for (const cid of allIds) {
    const sum = getSummary(summaries, cid);
    const parentId = resolveSubchatParentId(cid, sum, relationMap);
    if (!parentId || createsCycle(cid, parentId, parentByChild)) continue;
    parentByChild.set(cid, parentId);
    if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, new Set());
    childrenByParent.get(parentId).add(cid);
  }
  return { parentByChild, childrenByParent };
}

function getStatus(statuses, id) {
  if (!statuses || !id) return null;
  if (typeof statuses.get === 'function') return statuses.get(id) || null;
  return statuses[id] || null;
}

function getProjectLabel(projectLabels, projectId) {
  if (!projectLabels || !projectId) return '';
  if (typeof projectLabels.get === 'function') return projectLabels.get(projectId) || '';
  return projectLabels[projectId] || '';
}

export function buildSubchatTrees({ summaries, relationMap = null, statuses = null, activeCid = '', projectLabels = null } = {}) {
  const { parentByChild, childrenByParent } = resolveSubchatHierarchy(summaries, relationMap);
  const trees = [];
  const treeByParent = new Map();

  for (const [parentId, childIds] of childrenByParent.entries()) {
    const parentSum = getSummary(summaries, parentId);
    const parentStatus = getStatus(statuses, parentId);
    let parentTitle = String(parentSum?.annotations?.title || parentSum?.summary || '').trim();
    let projectId = String(parentSum?.trajectoryMetadata?.projectId || parentSum?.projectId || '').trim();
    let updatedAt = Math.max(toEpochSec(parentSum?.lastModifiedTime), toEpochSec(parentSum?.createdTime));
    const counts = { total: 0, active: 0, archived: 0, pending: 0, running: 0, unread: 0, idle: 0 };
    let dominantKind = 'idle';
    let dominantSubkind = '';
    const children = [];

    for (const childId of childIds) {
      const sum = getSummary(summaries, childId);
      const rel = readRelation(relationMap, childId);
      if (!parentTitle && rel?.parentTitle) parentTitle = String(rel.parentTitle).trim();
      if (!projectId && rel?.projectId) projectId = String(rel.projectId).trim();
      const archived = Boolean(sum ? (sum.annotations?.archived || sum.archived) : (rel?.archived ?? true));
      const allTags = [
        ...(Array.isArray(sum?.annotations?.tags) ? sum.annotations.tags : []),
        ...(Array.isArray(sum?.trajectoryMetadata?.tags) ? sum.trajectoryMetadata.tags : []),
      ];
      const title = String(sum?.annotations?.title || sum?.summary || rel?.title || childId).trim();
      const track = normalizeSubchatTrack(rel?.track || '') || extractSubchatTrackBadge(title, allTags);
      const childStatus = archived ? null : getStatus(statuses, childId);
      const kind = archived ? 'archived' : (childStatus?.kind === 'waiting' ? 'pending' : (childStatus?.kind || 'idle'));
      const subkind = childStatus?.subkind || '';
      const childUpdated = Math.max(
        toEpochSec(sum?.lastModifiedTime),
        toEpochSec(sum?.createdTime),
        toEpochSec(rel?.updatedAt)
      );
      if (childUpdated > updatedAt) updatedAt = childUpdated;

      counts.total += 1;
      if (archived) {
        counts.archived += 1;
      } else {
        counts.active += 1;
        if (kind === 'pending') counts.pending += 1;
        else if (kind === 'running') counts.running += 1;
        else if (kind === 'unread') counts.unread += 1;
        else counts.idle += 1;
      }

      const curRank = STATUS_RANK[kind] || 0;
      const domRank = STATUS_RANK[dominantKind] || 0;
      if (curRank > domRank) {
        dominantKind = kind === 'archived' ? dominantKind : kind;
        dominantSubkind = subkind;
      } else if (kind === 'running' && dominantKind === 'running') {
        if ((RUNNING_SUBKIND_RANK[subkind] || 0) > (RUNNING_SUBKIND_RANK[dominantSubkind] || 0)) {
          dominantSubkind = subkind;
        }
      }

      children.push({
        id: childId,
        parentId,
        title,
        track,
        projectId: String(sum?.trajectoryMetadata?.projectId || sum?.projectId || rel?.projectId || projectId || '').trim(),
        archived,
        status: childStatus,
        statusKind: kind,
        updatedAt: childUpdated,
        branch: String(rel?.branch || '').trim(),
        worktreePath: String(rel?.worktreePath || '').trim(),
      });
    }

    children.sort((a, b) => {
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      if (a.track && b.track && a.track !== b.track) return a.track.localeCompare(b.track, undefined, { numeric: true });
      const rankDiff = (STATUS_RANK[b.statusKind] || 0) - (STATUS_RANK[a.statusKind] || 0);
      if (rankDiff) return rankDiff;
      return b.updatedAt - a.updatedAt;
    });

    const parentKind = parentStatus?.kind === 'waiting' ? 'pending' : (parentStatus?.kind || 'idle');
    if ((STATUS_RANK[parentKind] || 0) > (STATUS_RANK[dominantKind] || 0)) {
      dominantKind = parentKind;
      dominantSubkind = parentStatus?.subkind || dominantSubkind;
    }

    const tree = {
      id: parentId,
      title: parentTitle || parentId,
      projectId,
      project: getProjectLabel(projectLabels, projectId),
      status: parentStatus,
      dominantKind,
      dominantSubkind,
      updatedAt,
      active: parentId === activeCid || children.some((c) => c.id === activeCid),
      counts,
      children,
    };
    trees.push(tree);
    treeByParent.set(parentId, tree);
  }

  trees.sort((a, b) => {
    const rankDiff = (STATUS_RANK[b.dominantKind] || 0) - (STATUS_RANK[a.dominantKind] || 0);
    if (rankDiff) return rankDiff;
    return b.updatedAt - a.updatedAt;
  });

  return { trees, parentByChild, treeByParent };
}

export function matchBatchSubchatCandidates(items, { parentCid = '', projectId = '', query = '', parentByChild = null } = {}) {
  const cleanParent = normalizeSubchatCid(parentCid);
  const needle = String(query || '').trim().toLowerCase();
  const list = Array.isArray(items) ? items : [];
  const out = [];

  for (const item of list) {
    const id = normalizeSubchatCid(item?.id || item?.cid);
    if (!id || id === cleanParent) continue;
    if (item?.archived || item?.isRemote) continue;
    if (projectId && item?.projectId && item.projectId !== projectId) continue;
    if (parentByChild) {
      if (parentByChild.get(id) === cleanParent) continue;
      if (cleanParent && createsCycle(id, cleanParent, parentByChild)) continue;
    }
    const title = String(item?.title || '').trim();
    if (needle && !title.toLowerCase().includes(needle) && !id.toLowerCase().includes(needle)) continue;
    out.push({
      id,
      title: title || id,
      projectId: String(item?.projectId || projectId || '').trim(),
      track: extractSubchatTrackBadge(title, item?.tags),
      updatedAt: Number(item?.updatedAt) || 0,
    });
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title));
  return out;
}

export function formatSubchatDigestPrompt({ parentTitle = '', parentCid = '', children = [], lang = 'zh' } = {}) {
  const isEn = /^en/i.test(String(lang || ''));
  const list = Array.isArray(children) ? children : [];
  const header = isEn
    ? `## Sub-chat Progress Digest (${list.length})`
    : `## 子对话并行进展汇总（共 ${list.length} 项）`;
  const lines = [header];
  if (parentTitle || parentCid) {
    lines.push(isEn
      ? `Parent: ${parentTitle || parentCid}${parentCid ? ` (conversation://${parentCid})` : ''}`
      : `主对话：${parentTitle || parentCid}${parentCid ? ` (conversation://${parentCid})` : ''}`);
  }
  lines.push('');
  for (const child of list) {
    const cid = normalizeSubchatCid(child?.cid || child?.id);
    const title = String(child?.title || cid || 'sub-chat').trim();
    const track = normalizeSubchatTrack(child?.track || '');
    const status = String(child?.status || (child?.archived ? 'archived' : 'idle')).trim();
    const label = track && !title.startsWith(`[${track}`) ? `[${track}] ${title}` : title;
    const meta = [status];
    if (child?.branch) meta.push(`branch:${child.branch}`);
    if (cid) meta.push(`conversation://${cid}`);
    lines.push(`### ${label}`);
    lines.push(`- ${isEn ? 'Status' : '状态'}：${meta.join(' · ')}`);
    const files = Array.isArray(child?.files) ? child.files.filter(Boolean).slice(0, 8) : [];
    if (files.length) lines.push(`- ${isEn ? 'Files' : '涉及文件'}：${files.join(', ')}`);
    const brief = String(child?.brief || child?.summary || '').trim();
    if (brief) {
      const compact = brief.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 6).join('\n  ');
      lines.push(`- ${isEn ? 'Brief' : '摘要'}：\n  ${compact}`);
    }
    lines.push('');
  }
  lines.push(isEn
    ? 'Please review the sub-chat statuses above, identify any conflicts or missing verifications, and integrate the completed results.'
    : '请基于以上各子对话进展检查是否存在冲突或遗漏验证，并对已完成项进行验收与整合。');
  return lines.join('\n').trim();
}
