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
  resolveProjectName = null,
  getSnapshot = null,
  getActiveViewedCid = null,
  completionSettleMs = 4500,
  completionCooldownMs = 20_000,
} = {}) {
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
    if (sendNativeNotification({ title, body, tag, category, cascadeId })) return;
    try {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      new Notification(title, { body, tag, silent: false });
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
      fireWebNotification(formatted.title, formatted.body, `agy-done-${convo.id}`, {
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
      const running = typeof c.turnActive === 'boolean' ? c.turnActive : isRunningStatus(c.status);
      const stepCount = Number(c.stepCount || 0);
      const isSubagent = Boolean(c.parentConversationId);
      let waitingCount = Array.isArray(c.waitingSteps) ? c.waitingSteps.length : 0;
      if (Array.isArray(c.waitingSubagents)) {
        for (const sub of c.waitingSubagents) {
          if (Array.isArray(sub?.waitingSteps)) waitingCount += sub.waitingSteps.length;
        }
      }
      const waitingSig = waitingCount > 0 ? buildWaitingSig(c) : '';
      if (running || waitingCount > 0) {
        cancelPendingCompletion(c.id);
      }
      const prev = prevStateById.get(c.id);
      if (!seeded) {
        if (waitingCount > 0 && c.id !== activeCid && !isSubagent) {
          unreadIds.add(c.id);
        }
      } else if (prev) {
        if (waitingCount > 0 && (waitingCount > prev.waitingCount || waitingSig !== prev.waitingSig)) {
          approvals.push({
            id: c.id,
            title: c.title || c.summary || c.id.slice(0, 8),
            count: waitingCount,
            convo: c,
          });
          if (c.id !== activeCid && !isSubagent) unreadIds.add(c.id);
        } else if (!isSubagent && prev.running && !running && waitingCount === 0) {
          completed.push({
            id: c.id,
            title: c.title || c.summary || c.id.slice(0, 8),
            convo: c,
          });
          if (c.id !== activeCid) unreadIds.add(c.id);
        } else if (!isSubagent && !running && stepCount > prev.stepCount && c.id !== activeCid) {
          unreadIds.add(c.id);
        }
      }
      prevStateById.set(c.id, { running, waitingCount, waitingSig, stepCount });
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
        fireWebNotification(formatted.title, formatted.body, `agy-wait-${first.id}`, {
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
          if (!curState || curState.running || curState.waitingCount > 0) return;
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
    markNativeConversationRead(id);
    return unreadIds.delete(id);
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

export function buildKeepAliveState(state, { unreadIds = [] } = {}) {
  const list = Array.isArray(state?.conversations) ? state.conversations.filter((c) => c && c.id && !c.parentConversationId) : [];
  const unreadSet = new Set(Array.isArray(unreadIds) ? unreadIds : []);
  const sortNewest = (a, b) => {
    const wa = countConvoWaiting(a) > 0 ? 1 : 0;
    const wb = countConvoWaiting(b) > 0 ? 1 : 0;
    if (wa !== wb) return wb - wa;
    return String(b.lastModifiedTime || '').localeCompare(String(a.lastModifiedTime || ''));
  };
  const runningList = list
    .filter((c) => isConversationTurnActive(c) || isRunningStatus(c.status) || hasBackgroundTasks(c))
    .sort(sortNewest);
  const unreadList = list.filter((c) => unreadSet.has(c.id) || countConvoWaiting(c) > 0).sort(sortNewest);
  const defaultList = list.slice().sort(sortNewest);

  const runningCount = runningList.length;
  const unreadCount = unreadList.length;
  let waitingCount = 0;
  for (const c of list) waitingCount += countConvoWaiting(c);

  const firstDefaultId = unreadList[0]?.id || runningList[0]?.id || defaultList[0]?.id || '';
  const firstRunningId = runningList[0]?.id || firstDefaultId;
  const firstUnreadId = unreadList[0]?.id || firstDefaultId;

  let connHint = '';
  const ws = state?.wsStatus || '';
  if (ws === 'offline') connHint = '离线';
  else if (ws === 'reconnecting') connHint = '重连中';
  else if (ws === 'auth_expired') connHint = '需重登';
  else if (ws === 'revoked') connHint = '需配对';
  else if (ws && ws !== 'connected') connHint = '连接中';

  const summary = `进行中 ${runningCount} · 未读 ${unreadCount}`;
  return {
    statusText: connHint ? `${summary} · ${connHint}` : summary,
    connHint,
    runningCount,
    unreadCount,
    waitingCount,
    firstRunningId,
    firstUnreadId,
    firstDefaultId,
  };
}

export function resolveKeepAliveFocusTarget(state, target, unreadIds = []) {
  if (!Array.isArray(state?.conversations) || state.conversations.length === 0) return '';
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
