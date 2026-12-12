/**
 * AGY Studio Remote PWA — Notifications, Keep-Alive & Connection Notice Bar
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { clearNode, el, hasBackgroundTasks, isConversationTurnActive, isRunningStatus } from './ui-helpers.mjs';
import {
  isNativeAndroidApp,
  markNativeConversationRead,
  requestNativeNotificationPermission,
  sendNativeNotification,
  syncNativeWatcherConfig,
  updateNativeKeepAliveState,
  vibrateNative,
} from './native-bridge.mjs';

const ALERTS_STORAGE_KEY = 'rc:alertsEnabled';
const ALERTS_PROJECT_STORAGE_KEY = 'rc:alertsIncludeProject';
const AUTH_RELOAD_TS_KEY = 'agy_remote_auth_reload_ts';

function readBoolPref(key) {
  try {
    return window.localStorage.getItem(key) !== 'false';
  } catch {
    return true;
  }
}

function writeBoolPref(key, enabled) {
  try {
    window.localStorage.setItem(key, enabled ? 'true' : 'false');
  } catch {}
}

const readAlertsPref = () => readBoolPref(ALERTS_STORAGE_KEY);
const writeAlertsPref = (v) => writeBoolPref(ALERTS_STORAGE_KEY, v);
const readAlertsProjectPref = () => readBoolPref(ALERTS_PROJECT_STORAGE_KEY);
const writeAlertsProjectPref = (v) => writeBoolPref(ALERTS_PROJECT_STORAGE_KEY, v);

function truncateAlertChars(raw, maxChars, suffix) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, maxChars).join('')}${suffix}`;
}

function cleanNotificationSnippet(raw, maxChars = 88) {
  const clean = String(raw || '')
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#*_>`~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateAlertChars(clean, maxChars, '…');
}

function extractResultFromSnapshot(snapshot, statusUpper = '') {
  const steps = Array.isArray(snapshot?.steps) ? snapshot.steps : [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i];
    if (!s) continue;
    const t = String(s.type || '');
    if (statusUpper.includes('ERROR') && (t === 'ERROR_MESSAGE' || t === '17')) {
      const msg = String(s.text || s.error?.message || '').trim();
      if (msg) return cleanNotificationSnippet(msg, 88);
    }
    if (t === 'PLANNER_RESPONSE' || t === '15') {
      const txt = String(s.text || '').trim();
      if (txt) return cleanNotificationSnippet(txt, 88);
    }
  }
  return '';
}

export function formatAlertNotificationContent({
  kind = 'completed',
  conversation = null,
  projectName = '',
  includeProject = true,
  snapshot = null,
} = {}) {
  const c = conversation || {};
  const rawTitle = String(c.title || c.summary || (c.id ? c.id.slice(0, 8) : '') || '会话').trim();
  const shortSession = truncateAlertChars(rawTitle, 5, '..');
  const cleanProj = String(projectName || '').trim();
  const useProj = Boolean(includeProject && cleanProj && cleanProj !== '独立会话');
  const targetLabel = useProj ? `${shortSession}(${truncateAlertChars(cleanProj, 5, '.')})` : shortSession;

  if (kind === 'approval') {
    const ownWaiting = Array.isArray(c.waitingSteps) ? c.waitingSteps : [];
    const subWaiting = Array.isArray(c.waitingSubagents)
      ? c.waitingSubagents.flatMap((s) => (Array.isArray(s?.waitingSteps) ? s.waitingSteps : []))
      : [];
    const allWaiting = ownWaiting.concat(subWaiting);
    const first = allWaiting[0] || null;
    let detail = '需要确认桌面端操作';
    if (first) {
      if (first.interactionCase === 'askQuestion' && first.questions?.[0]?.question) {
        detail = `等待回答：${cleanNotificationSnippet(first.questions[0].question, 72)}`;
      } else if (first.commandLine) {
        detail = `等待执行：${cleanNotificationSnippet(first.commandLine, 72)}`;
      } else if (first.toolName || first.action) {
        detail = `等待确认：${[first.toolName, first.action].filter(Boolean).join(' · ')}`;
      }
    }
    const isQuestion = first?.interactionCase === 'askQuestion';
    const countSuffix = allWaiting.length > 1 ? `（共 ${allWaiting.length} 项）` : '';
    return {
      title: isQuestion ? '❓ 等待你的回复' : '⏳ 等待桌面端审批',
      body: `${targetLabel} · ${detail}${countSuffix}`,
      targetLabel,
    };
  }

  const stUpper = String(c.status || '').toUpperCase();
  const title = stUpper.includes('ERROR')
    ? '⚠ 执行出错'
    : stUpper.includes('CANCEL')
      ? '⏹ 任务已取消'
      : '✓ 任务已完成';

  let resultText = extractResultFromSnapshot(snapshot, stUpper);
  if (!resultText && c.lastReplyPreview) {
    resultText = cleanNotificationSnippet(c.lastReplyPreview, 88);
  }
  if (!resultText) {
    const stepCount = Number(c.stepCount || 0);
    if (stUpper.includes('ERROR')) {
      resultText = stepCount > 0 ? `执行遇到错误（共 ${stepCount} 步）` : '执行遇到错误，点击查看详情';
    } else if (stUpper.includes('CANCEL')) {
      resultText = stepCount > 0 ? `任务已取消（共 ${stepCount} 步）` : '任务已取消';
    } else {
      resultText = stepCount > 0 ? `本轮处理已完成（共 ${stepCount} 步）` : '本轮处理已完成';
    }
  }
  return {
    title,
    body: `${targetLabel} · ${resultText}`,
    targetLabel,
  };
}

export function createAlertManager({
  baseTitle = 'AGY Studio Remote',
  engine = 'agy',
  onOpenNotification = null,
  resolveProjectName = null,
  getSnapshot = null,
  getActiveViewedCid = null,
  completionSettleMs = 4500,
  completionCooldownMs = 20_000,
} = {}) {
  const eng = engine === 'codex' ? 'codex' : 'agy';
  let enabled = readAlertsPref();
  let includeProject = readAlertsProjectPref();
  let seeded = false;
  const prevStateById = new Map();
  const pendingCompletions = new Map();
  const lastCompletedNotifAt = new Map();
  const latestConvoById = new Map();
  const unreadIds = new Set();

  const cancelPendingCompletion = (cid) => {
    const t = pendingCompletions.get(cid);
    if (t) {
      clearTimeout(t);
      pendingCompletions.delete(cid);
    }
  };

  const buildWaitingSig = (c) => {
    const parts = [];
    for (const w of Array.isArray(c?.waitingSteps) ? c.waitingSteps : []) {
      parts.push(`${w?.stepIndex ?? ''}:${w?.interactionCase || ''}:${w?.toolName || ''}:${w?.commandLine || ''}`);
    }
    for (const sub of Array.isArray(c?.waitingSubagents) ? c.waitingSubagents : []) {
      for (const w of Array.isArray(sub?.waitingSteps) ? sub.waitingSteps : []) {
        parts.push(`s:${sub?.id || ''}:${w?.stepIndex ?? ''}:${w?.interactionCase || ''}:${w?.commandLine || ''}`);
      }
    }
    return parts.join('|');
  };

  const isDocHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

  const vibratePattern = (pattern) => {
    if (vibrateNative(pattern)) return;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(pattern);
      }
    } catch {}
  };

  const fireWebNotification = (title, body, tag, { category = 'completed', cascadeId = '' } = {}) => {
    if (sendNativeNotification({ title, body, tag, category, cascadeId, engine: eng })) return;
    try {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      const n = new Notification(title, { body, tag, silent: false, data: { cid: cascadeId, engine: eng } });
      if (n && typeof n === 'object') {
        n.onclick = () => {
          try { if (typeof window !== 'undefined') window.focus?.(); } catch {}
          try { n.close?.(); } catch {}
          onOpenNotification?.({ id: cascadeId, engine: eng });
        };
      }
    } catch {}
  };

  const setDocTitle = (nextTitle) => {
    try {
      if (typeof document !== 'undefined') document.title = nextTitle;
    } catch {}
  };

  const clearTitleBadge = () => {
    setDocTitle(baseTitle);
  };

  const emitCompletionAlert = (convo) => {
    if (!enabled || !convo || !convo.id) return;
    const nowTs = Date.now();
    const lastTs = lastCompletedNotifAt.get(convo.id) || 0;
    if (completionCooldownMs > 0 && nowTs - lastTs < completionCooldownMs) return;
    lastCompletedNotifAt.set(convo.id, nowTs);
    const proj = typeof resolveProjectName === 'function' ? resolveProjectName(convo) : convo?.projectName || '';
    const formatted = formatAlertNotificationContent({
      kind: 'completed',
      conversation: convo,
      projectName: proj,
      includeProject,
      snapshot: typeof getSnapshot === 'function' ? getSnapshot(convo.id) : null,
    });
    if (isDocHidden() || isNativeAndroidApp()) {
      setDocTitle(`${formatted.title} · ${baseTitle}`);
      fireWebNotification(formatted.title, formatted.body, `${eng}-done-${convo.id}`, {
        category: 'completed',
        cascadeId: convo.id,
      });
    }
    vibratePattern([35, 50, 35]);
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!isDocHidden()) clearTitleBadge();
    });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', () => clearTitleBadge());
  }

  function observeConversations(conversations = []) {
    if (!Array.isArray(conversations)) return { completed: [], approvals: [] };
    const completed = [];
    const approvals = [];
    const seenIds = new Set();

    const activeCid =
      !isDocHidden() && typeof getActiveViewedCid === 'function' ? String(getActiveViewedCid() || '') : '';
    if (activeCid) unreadIds.delete(activeCid);

    for (const c of conversations) {
      if (!c || !c.id) continue;
      seenIds.add(c.id);
      latestConvoById.set(c.id, c);
      const fgRunning = typeof c.turnActive === 'boolean' ? c.turnActive : isRunningStatus(c.status);
      const bgActive = eng !== 'codex' && !fgRunning && hasBackgroundTasks(c, null, conversations);
      const busy = fgRunning || bgActive;
      const stepCount = Number(c.stepCount || 0);
      const isSubagent = Boolean(c.parentConversationId);
      let waitingCount = Array.isArray(c.waitingSteps) ? c.waitingSteps.length : 0;
      if (Array.isArray(c.waitingSubagents)) {
        for (const sub of c.waitingSubagents) {
          if (Array.isArray(sub?.waitingSteps)) waitingCount += sub.waitingSteps.length;
        }
      }
      const waitingSig = waitingCount > 0 ? buildWaitingSig(c) : '';
      if (busy || waitingCount > 0) {
        cancelPendingCompletion(c.id);
        unreadIds.delete(c.id);
      }
      const prev = prevStateById.get(c.id);
      if (seeded && prev && prev.unread && c.unread === false) {
        unreadIds.delete(c.id);
      }
      if (seeded && prev) {
        if (waitingCount > 0 && (waitingCount > prev.waitingCount || waitingSig !== prev.waitingSig)) {
          approvals.push({
            id: c.id,
            title: c.title || c.summary || c.id.slice(0, 8),
            count: waitingCount,
            convo: c,
          });
        } else if (!isSubagent && !c.queueContinuing && prev.busy && !busy && waitingCount === 0) {
          completed.push({
            id: c.id,
            title: c.title || c.summary || c.id.slice(0, 8),
            convo: c,
          });
          if (c.id !== activeCid) unreadIds.add(c.id);
        } else if (!isSubagent && !c.queueContinuing && !busy && waitingCount === 0 && stepCount > prev.stepCount && c.id !== activeCid) {
          unreadIds.add(c.id);
        }
      }
      prevStateById.set(c.id, { running: fgRunning, busy, waitingCount, waitingSig, stepCount, unread: Boolean(c.unread) });
    }

    for (const id of Array.from(prevStateById.keys())) {
      if (!seenIds.has(id)) {
        cancelPendingCompletion(id);
        prevStateById.delete(id);
        latestConvoById.delete(id);
        unreadIds.delete(id);
      }
    }

    if (!seeded) {
      seeded = true;
      return { completed: [], approvals: [] };
    }

    if (!enabled) return { completed, approvals };

    if (approvals.length > 0) {
      const total = approvals.reduce((acc, a) => acc + a.count, 0);
      const first = approvals[0];
      const proj = typeof resolveProjectName === 'function' ? resolveProjectName(first.convo) : first.convo?.projectName || '';
      const formatted = formatAlertNotificationContent({
        kind: 'approval',
        conversation: first.convo,
        projectName: proj,
        includeProject,
        snapshot: typeof getSnapshot === 'function' ? getSnapshot(first.id) : null,
      });
      setDocTitle(`${formatted.title} (${total}) · ${baseTitle}`);
      vibratePattern([80, 60, 80]);
      if (isDocHidden() || isNativeAndroidApp()) {
        fireWebNotification(formatted.title, formatted.body, `${eng}-wait-${first.id}`, {
          category: 'approval',
          cascadeId: first.id,
        });
      }
    } else if (completed.length > 0) {
      const first = completed[0];
      const stUpper = String(first.convo?.status || '').toUpperCase();
      const isImmediateStatus = stUpper.includes('ERROR') || stUpper.includes('CANCEL');
      if (completionSettleMs <= 0 || isImmediateStatus) {
        cancelPendingCompletion(first.id);
        emitCompletionAlert(first.convo);
      } else if (!pendingCompletions.has(first.id)) {
        const cid = first.id;
        const timerId = setTimeout(() => {
          pendingCompletions.delete(cid);
          const curState = prevStateById.get(cid);
          if (!curState || curState.busy || curState.running || curState.waitingCount > 0) return;
          const latestConvo = latestConvoById.get(cid) || first.convo;
          emitCompletionAlert(latestConvo);
        }, completionSettleMs);
        pendingCompletions.set(cid, timerId);
      }
    }
    return { completed, approvals };
  }

  function toggleAlerts() {
    enabled = !enabled;
    writeAlertsPref(enabled);
    syncNativeWatcherConfig({ alertsEnabled: enabled, alertIncludeProject: includeProject });
    if (!enabled) {
      clearTitleBadge();
    } else {
      requestNativeNotificationPermission();
      try {
        if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
          Promise.resolve(Notification.requestPermission()).catch(() => {});
        }
      } catch {}
    }
    return enabled;
  }

  function toggleIncludeProject() {
    includeProject = !includeProject;
    writeAlertsProjectPref(includeProject);
    syncNativeWatcherConfig({ alertsEnabled: enabled, alertIncludeProject: includeProject });
    return includeProject;
  }

  function getAlertLabel() {
    return enabled ? '完成与审批提醒：已开启' : '完成与审批提醒：已关闭';
  }

  function getAlertProjectLabel() {
    return includeProject ? '通知显示项目名：已开启' : '通知显示项目名：已关闭';
  }

  function markRead(cid) {
    const id = String(cid || '').trim();
    if (!id) return false;
    cancelPendingCompletion(id);
    markNativeConversationRead(eng === 'codex' ? `codex:${id}` : id);
    return unreadIds.delete(id);
  }

  function markUnread(cid, { convo = null, notify = false } = {}) {
    const id = String(cid || '').trim();
    if (!id) return false;
    const added = !unreadIds.has(id);
    unreadIds.add(id);
    if (notify && convo) emitCompletionAlert(convo);
    return added;
  }

  function getUnreadIds() {
    return Array.from(unreadIds);
  }

  function getUnreadCount() {
    return unreadIds.size;
  }

  function reset() {
    seeded = false;
    for (const cid of Array.from(pendingCompletions.keys())) cancelPendingCompletion(cid);
    prevStateById.clear();
    latestConvoById.clear();
    lastCompletedNotifAt.clear();
    unreadIds.clear();
    clearTitleBadge();
  }

  return {
    isEnabled: () => enabled,
    isIncludeProjectEnabled: () => includeProject,
    getAlertLabel,
    getAlertProjectLabel,
    toggleAlerts,
    toggleIncludeProject,
    markRead,
    markUnread,
    getUnreadIds,
    getUnreadCount,
    observeConversations,
    clearTitleBadge,
    reset,
  };
}

export function navigateToReauth(ts = Date.now()) {
  if (typeof window === 'undefined' || !window.location) return false;
  const target = `/?reauth=${ts}`;
  if (typeof window.location.assign === 'function') {
    try {
      window.location.assign(target);
      return true;
    } catch {
      // Fall back to reload when assign is unavailable or throws
    }
  }
  if (typeof window.location.reload === 'function') {
    try {
      window.location.reload();
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function triggerGuardedAuthReload({ hasUnsentDraft = false } = {}) {
  if (hasUnsentDraft || typeof window === 'undefined') return false;
  try {
    const now = Date.now();
    const last = Number(window.sessionStorage?.getItem(AUTH_RELOAD_TS_KEY) || 0);
    if (Number.isFinite(last) && now - last < 60_000) return false;
    window.sessionStorage?.setItem(AUTH_RELOAD_TS_KEY, String(now));
    return navigateToReauth(now);
  } catch {
    return false;
  }
}

function countConvoWaiting(c) {
  let n = Array.isArray(c?.waitingSteps) ? c.waitingSteps.length : 0;
  if (Array.isArray(c?.waitingSubagents)) {
    for (const s of c.waitingSubagents) {
      if (Array.isArray(s?.waitingSteps)) n += s.waitingSteps.length;
    }
  }
  return n;
}

const WS_CONN_HINTS = { offline: '离线', reconnecting: '重连中', auth_expired: '需重登', revoked: '需配对' };

export function buildKeepAliveState(state, { unreadIds = [], codexUnreadIds = null } = {}) {
  const agyList = Array.isArray(state?.conversations) ? state.conversations.filter((c) => c && c.id && !c.parentConversationId) : [];
  const codexList = Array.isArray(state?.codex?.threads) ? state.codex.threads.filter((t) => t && t.id && !t.archived) : [];
  const unreadSet = new Set(Array.isArray(unreadIds) ? unreadIds : []);
  const agyUnreadSet = state?.activeEngine === 'codex' && codexUnreadIds == null ? new Set() : unreadSet;
  const codexUnreadSet = new Set(
    Array.isArray(codexUnreadIds) ? codexUnreadIds : state?.activeEngine === 'codex' ? unreadSet : []
  );
  const toMs = (v) => {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v))) return Number(v);
    const p = Date.parse(String(v || ''));
    return Number.isFinite(p) ? p : 0;
  };
  const sortNewest = (a, b) =>
    (b.wait > 0 ? 1 : 0) - (a.wait > 0 ? 1 : 0) ||
    (b.ms - a.ms) ||
    String(b.ts || '').localeCompare(String(a.ts || ''));

  const entries = [];
  for (const c of agyList) {
    const busy = isConversationTurnActive(c) || isRunningStatus(c.status) || hasBackgroundTasks(c, null, state?.conversations);
    const wait = countConvoWaiting(c);
    entries.push({
      id: c.id,
      busy,
      wait,
      unread: wait === 0 && !busy && agyUnreadSet.has(c.id),
      ts: c.lastModifiedTime,
      ms: toMs(c.lastModifiedTime),
    });
  }
  const pendingCodexByTid = new Map();
  for (const it of Array.isArray(state?.codex?.inbox?.items) ? state.codex.inbox.items : []) {
    if (it?.state === 'pending' && it.threadId) pendingCodexByTid.set(it.threadId, (pendingCodexByTid.get(it.threadId) || 0) + 1);
  }
  for (const t of codexList) {
    const busy = Boolean(t.turnActive || t.isRunning || t.activeTurnId || isRunningStatus(t.status));
    const wait = Math.max(Number(t.waitingCount ?? t.pendingCount ?? 0), pendingCodexByTid.get(t.id) || 0);
    const unread = wait === 0 && !busy && (Boolean(t.unread) || codexUnreadSet.has(t.id) || unreadSet.has(`codex:${t.id}`));
    const ts = t.lastModifiedTime || t.updatedAtMs || t.createdAtMs || 0;
    entries.push({ id: `codex:${t.id}`, busy, wait, unread, ts, ms: toMs(ts) });
  }

  const runningList = entries.filter((e) => e.busy).sort(sortNewest);
  const unreadList = entries.filter((e) => e.unread).sort(sortNewest);
  const defaultList = entries.slice().sort(sortNewest);

  const runningCount = runningList.length;
  const unreadCount = unreadList.length;
  let waitingCount = 0;
  for (const e of entries) waitingCount += e.wait;

  const firstDefaultId = unreadList[0]?.id || runningList[0]?.id || defaultList[0]?.id || '';
  const ws = state?.wsStatus || '';
  const connHint = WS_CONN_HINTS[ws] || (ws && ws !== 'connected' ? '连接中' : '');
  const summary = `进行中 ${runningCount} · 未读 ${unreadCount}`;
  return {
    statusText: connHint ? `${summary} · ${connHint}` : summary,
    connHint,
    runningCount,
    unreadCount,
    waitingCount,
    firstRunningId: runningList[0]?.id || firstDefaultId,
    firstUnreadId: unreadList[0]?.id || firstDefaultId,
    firstDefaultId,
  };
}

export function resolveKeepAliveFocusTarget(state, target, unreadIds = []) {
  const hasAgy = Array.isArray(state?.conversations) && state.conversations.length > 0;
  const hasCodex = Array.isArray(state?.codex?.threads) && state.codex.threads.length > 0;
  if (!hasAgy && !hasCodex) return '';
  const ka = buildKeepAliveState(state, { unreadIds });
  if (target === '__first_running__') return ka.firstRunningId;
  if (target === '__first_unread__') return ka.firstUnreadId;
  return ka.firstDefaultId;
}

export function renderConnectionNoticeBar(noticeBar, { state, alertManager = null, onRepair, onReconnect, onRelogin } = {}) {
  if (state && isNativeAndroidApp()) {
    updateNativeKeepAliveState(buildKeepAliveState(state, { unreadIds: alertManager?.getUnreadIds?.() || [] }));
  }
  if (!noticeBar || !state) return;
  clearNode(noticeBar);
  if (state.wsStatus === 'revoked') {
    noticeBar.classList.remove('rc-hidden');
    noticeBar.setAttribute('data-tone', 'danger');
    noticeBar.append(
      el('span', { text: `当前设备密钥已吊销或网关身份已变更（${state.wsDetail || '请重新配对'}）。` }),
      el('button', {
        type: 'button',
        className: 'rc-btn is-sm is-primary',
        text: '重新配对',
        onClick: () => onRepair?.(),
      })
    );
  } else if (state.wsStatus === 'auth_expired') {
    noticeBar.classList.remove('rc-hidden');
    noticeBar.setAttribute('data-tone', 'danger');
    noticeBar.append(
      el('span', { text: 'Cloudflare Access 登录会话已过期，需要重新验证后恢复连接。' }),
      el('button', {
        type: 'button',
        className: 'rc-btn is-sm is-primary',
        text: '重新登录',
        onClick: () => onRelogin?.(),
      })
    );
  } else if (state.wsStatus === 'offline') {
    noticeBar.classList.remove('rc-hidden');
    noticeBar.setAttribute('data-tone', 'warn');
    noticeBar.append(
      el('span', { text: '当前网络已断开，网络恢复后将自动重连。' }),
      el('button', {
        type: 'button',
        className: 'rc-btn is-sm',
        text: '立即重试',
        onClick: () => onReconnect?.(),
      })
    );
  } else if (state.wsStatus === 'reconnecting' || state.wsStatus === 'error') {
    noticeBar.classList.remove('rc-hidden');
    noticeBar.setAttribute('data-tone', state.wsStatus === 'error' ? 'danger' : 'warn');
    noticeBar.append(
      el('span', { text: `远程连接中断（${state.wsDetail || '正在自动重连…'}）。` }),
      el('button', {
        type: 'button',
        className: 'rc-btn is-sm',
        text: '立即重连',
        onClick: () => onReconnect?.(),
      })
    );
  } else if (!state.hostAttached && state.wsStatus === 'connected') {
    noticeBar.classList.remove('rc-hidden');
    noticeBar.setAttribute('data-tone', 'warn');
    noticeBar.append(
      el('span', {
        text: 'Antigravity 桌面窗口当前未挂载 CDP，已自动降级为 SQLite / Transcript 只读历史模式（无实时流与审批态）。',
      })
    );
  } else if (state.swUpdateAvailable) {
    noticeBar.classList.remove('rc-hidden');
    noticeBar.setAttribute('data-tone', 'info');
    noticeBar.append(
      el('span', { text: '应用已更新到最新版，刷新即可生效。' }),
      el('button', {
        type: 'button',
        className: 'rc-btn is-sm is-primary',
        text: '立即刷新',
        onClick: () => {
          try {
            window.location.reload();
          } catch {}
        },
      })
    );
  } else {
    noticeBar.classList.add('rc-hidden');
  }
}
