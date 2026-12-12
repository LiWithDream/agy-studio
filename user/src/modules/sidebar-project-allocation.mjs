import { pickDominantRunningSubkind } from './sidebar-status.mjs';

const RECENT_ACTIVE_WINDOW_SEC = 24 * 3600;
function getChatPriorityTier(chat, activeId) {
  if (!chat) return 0;
  const kind = chat.status && chat.status.kind;
  if (kind === 'pending') return 5;
  if (activeId && chat.id === activeId) return 4;
  if (kind === 'running') return 3;
  if (kind === 'unread') return 2;
  return 0;
}

function summarizeChatStatuses(chats, pickDominant = pickDominantRunningSubkind) {
  let pending = 0, running = 0, unread = 0;
  let pendingSubkind = null;
  const runSubkinds = [];
  for (const c of chats || []) {
    const kind = c?.status?.kind;
    if (kind === 'pending') {
      pending += 1;
      if (!pendingSubkind) pendingSubkind = c.status.subkind || null;
    } else if (kind === 'running') {
      running += 1;
      runSubkinds.push(c.status.subkind || 'orbit');
    } else if (kind === 'unread') {
      unread += 1;
    }
  }
  return { pending, pendingSubkind, running, runningSubkind: running > 0 ? pickDominant(runSubkinds) : '', unread };
}

const emptyStatus = () => ({ pending: 0, pendingSubkind: null, running: 0, runningSubkind: '', unread: 0 });

function selectVisibleChatsWithPriority(chats, limit, activeId) {
  const list = Array.isArray(chats) ? chats : [];
  const k = Math.min(list.length, Math.max(0, limit));
  if (k <= 0) return [];
  if (k >= list.length) return list.slice();
  const ranked = list.map((chat, idx) => ({ idx, tier: getChatPriorityTier(chat, activeId) }));
  ranked.sort((a, b) => (b.tier !== a.tier ? b.tier - a.tier : a.idx - b.idx));
  const chosenIdx = new Set(ranked.slice(0, k).map((r) => r.idx));
  return list.filter((_, idx) => chosenIdx.has(idx));
}

function allocateExpandedProjects(eligible, { perCap, totCap, activeId = '', nowSec = 0 }) {
  const allocMap = new Map();
  if (!eligible.length) return allocMap;
  const isRecent = (chat) => {
    const ts = Number(chat?.updatedAt || 0);
    return ts > 0 && nowSec > 0 && nowSec - ts <= RECENT_ACTIVE_WINDOW_SEC;
  };
  // Compute intrinsic project profiles completely independent of `activeId` so switching
  // between already-visible conversations never shifts slot counts or causes sidebar jumps.
  const profiles = eligible.map((p, displayIdx) => {
    let pendingCount = 0, runningCount = 0, unreadCount = 0, recentIdleCount = 0, latestUpdatedAt = 0;
    let hasActiveId = false;
    for (const c of p.chats) {
      const ts = Number(c?.updatedAt || 0);
      if (ts > latestUpdatedAt) latestUpdatedAt = ts;
      if (activeId && c?.id === activeId) hasActiveId = true;
      const kind = c?.status?.kind;
      if (kind === 'pending') pendingCount += 1;
      else if (kind === 'running') runningCount += 1;
      else if (kind === 'unread') unreadCount += 1;
      else if (isRecent(c)) recentIdleCount += 1;
    }
    const maxForProj = Math.min(p.chats.length, perCap);
    const urgentCount = pendingCount + runningCount;
    return {
      id: p.id,
      displayIdx,
      maxForProj,
      pendingCount,
      urgentCount,
      hasActiveId,
      unreadCount,
      recentIdleCount,
      attentionCount: urgentCount + unreadCount,
      recentTotal: Math.min(maxForProj, urgentCount + unreadCount + recentIdleCount),
      latestUpdatedAt,
      activityScore: pendingCount * 100 + runningCount * 60 + unreadCount * 35 + recentIdleCount * 10,
    };
  });

  const byUrgency = profiles.slice().sort(
    (a, b) =>
      (b.pendingCount > 0 ? 1 : 0) - (a.pendingCount > 0 ? 1 : 0) ||
      b.urgentCount - a.urgentCount ||
      b.unreadCount - a.unreadCount ||
      b.latestUpdatedAt - a.latestUpdatedAt ||
      a.displayIdx - b.displayIdx
  );
  const byActivity = profiles.slice().sort(
    (a, b) => b.activityScore - a.activityScore || b.latestUpdatedAt - a.latestUpdatedAt || a.displayIdx - b.displayIdx
  );
  const byRecency = profiles.slice().sort((a, b) => b.latestUpdatedAt - a.latestUpdatedAt || a.displayIdx - b.displayIdx);

  let used = 0;
  const grantOne = (ordered, pred, bounded = true) => {
    for (const p of ordered) {
      if (bounded && used >= totCap) break;
      if (pred(p) && !(allocMap.get(p.id) || 0)) {
        allocMap.set(p.id, 1);
        used += 1;
      }
    }
  };
  const roundRobinFill = (ordered, targetOf) => {
    while (used < totCap) {
      let progressed = false;
      for (const p of ordered) {
        if (used >= totCap) break;
        const cur = allocMap.get(p.id) || 0;
        const target = Math.min(p.maxForProj, targetOf(p));
        if (cur < target) {
          allocMap.set(p.id, cur + 1);
          used += 1;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
  };

  // Pass 1a/1b: mandatory floor + round-robin for pending/running chats.
  grantOne(byUrgency, (p) => p.urgentCount > 0, false);
  roundRobinFill(byUrgency, (p) => p.urgentCount);
  // Pass 2: unread chats by activity score.
  roundRobinFill(byActivity, (p) => p.urgentCount + p.unreadCount);
  // Pass 3a/3b: recently active (<=24h) projects before dormant ones.
  grantOne(byActivity, (p) => p.recentIdleCount > 0);
  roundRobinFill(byActivity, (p) => p.recentTotal);
  // Pass 4: baseline 1-row for remaining expanded dormant projects.
  grantOne(byRecency, () => true);
  // Pass 5a/5b: priority headroom for active/unread projects, then fair water-fill.
  roundRobinFill(byActivity, (p) => (p.attentionCount > 0 ? p.maxForProj : 0));
  roundRobinFill(byRecency, (p) => p.maxForProj);

  // Post-pass: guarantee visibility for `activeId` only when its project received 0 rows.
  if (activeId) {
    const activeProj = profiles.find((p) => p.hasActiveId);
    if (activeProj && !(allocMap.get(activeProj.id) || 0)) {
      if (used >= totCap && Number.isFinite(totCap)) {
        const donor = profiles
          .filter((p) => p.id !== activeProj.id && (allocMap.get(p.id) || 0) > p.urgentCount)
          .sort(
            (a, b) =>
              a.activityScore - b.activityScore ||
              a.latestUpdatedAt - b.latestUpdatedAt ||
              (allocMap.get(b.id) || 0) - (allocMap.get(a.id) || 0) ||
              b.displayIdx - a.displayIdx
          )[0];
        if (donor) {
          allocMap.set(donor.id, (allocMap.get(donor.id) || 0) - 1);
          used -= 1;
        }
      }
      allocMap.set(activeProj.id, 1);
      used += 1;
    }
  }
  return allocMap;
}

/**
 * Pure priority-weighted allocator for expanded sidebar projects.
 * Prioritizes pending, running (including subagent/command/timer/bg-wait), activeId, unread,
 * and recently active (<=24h) projects over dormant ones, falling back to fair water-filling
 * when projects have equal activity.
 */

export { summarizeChatStatuses, emptyStatus, selectVisibleChatsWithPriority, allocateExpandedProjects };
