/**
 * MAGA Remote Gateway — Isolated Codex Decision & Interactive Request Inbox (PendingRequestStore)
 * Strictly preserves raw JSON-RPC request IDs (number or string) and prevents stale answers.
 * Zero third-party dependencies (Node >= 22 built-ins only).
 */

import { inboxOutcome } from './inbox-history.mjs';

const DEFAULT_RETENTION_MS = 5 * 60 * 1000;

const SUPPORTED_METHODS = new Set([
  'item/tool/requestUserInput',
  'item/agentMessage/asyncQuestion',
  'item/tool/requestOptionPicker',
  'item/plan/requestImplementation',
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
]);

function normalizeOptionList(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  return rawOptions
    .filter((o) => o !== null && o !== undefined)
    .map((o) => {
      if (typeof o === 'string') return { label: o, description: '' };
      if (typeof o === 'object') {
        const label = String(o.label ?? o.name ?? o.title ?? o.value ?? '');
        const description = String(o.description ?? '');
        return { label, description, ...(o.value !== undefined ? { value: String(o.value) } : {}) };
      }
      return { label: String(o), description: '' };
    })
    .filter((o) => o.label);
}

function normalizeQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions)) return [];
  return rawQuestions
    .filter((q) => q && typeof q === 'object')
    .map((q, idx) => ({
      id: String(q.id || `q_${idx}`),
      header: String(q.header || ''),
      question: String(q.question || q.title || q.prompt || q.text || ''),
      options: Array.isArray(q.options) ? normalizeOptionList(q.options) : null,
      isOther: q.isOther !== undefined ? Boolean(q.isOther) : true,
      isSecret: Boolean(q.isSecret),
      ...(q.otherPlaceholder !== undefined && q.otherPlaceholder !== null && String(q.otherPlaceholder)
        ? { otherPlaceholder: String(q.otherPlaceholder) }
        : {}),
    }));
}

function normalizeOptionPickerQuestions(params = {}) {
  const opts = normalizeOptionList(params.options);
  const question = String(params.question || params.prompt || '请选择操作');
  const header = String(params.header || params.title || '选项选择');
  return [
    {
      id: 'option_picker',
      header,
      question,
      options: opts.length > 0 ? opts : null,
      isOther: Boolean(params.allowFreeform ?? true),
      isSecret: Boolean(params.isSecret),
    },
  ];
}

function summarizeEntry(method, params, questions) {
  if (method === 'item/tool/requestUserInput' || method === 'item/agentMessage/asyncQuestion') {
    const first = questions[0];
    return first ? `${first.header ? `${first.header}: ` : ''}${first.question}` : '等待用户输入';
  }
  if (method === 'item/tool/requestOptionPicker') {
    const q = String(params?.question || params?.prompt || questions[0]?.question || '').trim();
    return q || '等待选项选择';
  }
  if (method === 'item/plan/requestImplementation') {
    const firstLine = String(params?.planContent || '')
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*#+\s*/, '').trim())
      .find(Boolean) || '';
    const heading = firstLine.length > 48 ? `${firstLine.slice(0, 47)}…` : firstLine;
    return heading ? `实施计划：${heading}` : '实施此计划？';
  }
  if (method === 'item/commandExecution/requestApproval') {
    return params.command ? `命令审批: ${params.command}` : (params.reason || '命令执行需要审批');
  }
  if (method === 'item/fileChange/requestApproval') {
    return params.reason || (params.grantRoot ? `请求写入权限: ${params.grantRoot}` : '文件变更需要审批');
  }
  if (method === 'item/permissions/requestApproval') {
    return params.reason || (params.cwd ? `权限申请 (${params.cwd})` : '请求额外权限');
  }
  return '待处理请求';
}

function redactAuditAnswers(entry, rawAnswers) {
  if (!rawAnswers || typeof rawAnswers !== 'object') return undefined;
  const secretIds = new Set(
    (entry.questions || []).filter((q) => q.isSecret && q.id).map((q) => String(q.id))
  );
  const out = {};
  for (const [qid, val] of Object.entries(rawAnswers)) {
    if (secretIds.has(String(qid))) {
      out[qid] = { answers: ['[REDACTED]'] };
    } else if (val && typeof val === 'object' && Array.isArray(val.answers)) {
      out[qid] = { answers: val.answers.map((s) => String(s ?? '').slice(0, 200)) };
    } else if (Array.isArray(val)) {
      out[qid] = { answers: val.map((s) => String(s ?? '').slice(0, 200)) };
    } else {
      out[qid] = { answers: [String(val ?? '').slice(0, 200)] };
    }
  }
  return out;
}

export function createCodexInbox({
  audit = null,
  onChanged = null,
  now = Date.now,
  retentionMs = DEFAULT_RETENTION_MS,
} = {}) {
  const activeByKey = new Map();
  const history = [];
  const resolvedAsyncIds = new Set();

  function rememberResolvedAsync(requestId) {
    const key = String(requestId ?? '');
    if (!key) return;
    if (resolvedAsyncIds.size >= 1000) resolvedAsyncIds.delete(resolvedAsyncIds.values().next().value);
    resolvedAsyncIds.add(key);
  }

  function planDedupKey(threadId, turnId) {
    const tid = String(threadId || '').trim();
    const trId = String(turnId || '').trim();
    return tid && trId ? `plan:${tid}:${trId}` : '';
  }

  function rememberResolvedEntry(entry) {
    if (!entry) return;
    rememberResolvedAsync(entry.requestId);
    if (entry.aliasIds) {
      for (const alias of entry.aliasIds) rememberResolvedAsync(alias);
    }
    if (entry.method === 'item/plan/requestImplementation') {
      const pKey = planDedupKey(entry.threadId, entry.turnId);
      if (pKey) rememberResolvedAsync(pKey);
    }
  }

  function findActiveByKeyOrAlias(key) {
    if (!key) return null;
    const direct = activeByKey.get(key);
    if (direct) return direct;
    for (const entry of activeByKey.values()) {
      if (entry.aliasIds?.has(key)) return entry;
    }
    return null;
  }

  function findActivePlanEntry(threadId, turnId) {
    if (!threadId || !turnId) return null;
    for (const entry of activeByKey.values()) {
      if (entry.method === 'item/plan/requestImplementation' && entry.threadId === threadId && entry.turnId === turnId) {
        return entry;
      }
    }
    return null;
  }

  function pruneHistory(ts = now()) {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const item = history[i];
      if (!item || ts - Number(item.updatedAtMs || 0) > retentionMs) {
        history.splice(i, 1);
      }
    }
  }

  function findEntry(requestId) {
    const key = String(requestId ?? '');
    if (!key) return null;
    const active = findActiveByKeyOrAlias(key);
    if (active) return active;
    pruneHistory();
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i].requestId === key || history[i].aliasIds?.has(key)) return history[i];
    }
    return null;
  }

  function hasRequest(requestId) {
    const key = String(requestId ?? '');
    if (!key) return false;
    if (activeByKey.has(key) || resolvedAsyncIds.has(key)) return true;
    const entry = findEntry(key);
    if (!entry) return false;
    if (entry.state === 'closed' && ['desktop_offline', 'cdp_reconnecting', 'gateway_closed', 'process_exited'].includes(entry.closeReason)) {
      return false;
    }
    return true;
  }

  function toPublicItem(entry) {
    const item = {
      schema: 1,
      provider: 'codex',
      id: `codex:${entry.requestId}`,
      requestId: entry.requestId,
      rawId: entry.rawId,
      method: entry.method,
      kind: entry.kind,
      ...(entry.approvalType ? { approvalType: entry.approvalType } : {}),
      state: entry.state,
      isBlocking: entry.isBlocking,
      cid: entry.threadId,
      threadId: entry.threadId,
      turnId: entry.turnId,
      itemId: entry.itemId,
      projectId: entry.projectId,
      project: entry.projectName,
      projectName: entry.projectName,
      title: entry.threadTitle,
      threadTitle: entry.threadTitle,
      summary: entry.summary,
      updatedAt: entry.updatedAtMs,
      createdAtMs: entry.createdAtMs,
      updatedAtMs: entry.updatedAtMs,
      ...(entry.questions ? { questions: entry.questions } : {}),
      ...(entry.question !== undefined ? { question: entry.question } : {}),
      ...(entry.planContent ? { planContent: entry.planContent } : {}),
      ...(entry.options ? { options: entry.options } : {}),
      ...(entry.allowMultiple !== undefined ? { allowMultiple: entry.allowMultiple } : {}),
      ...(entry.submitLabel !== undefined ? { submitLabel: entry.submitLabel } : {}),
      ...(entry.skipLabel !== undefined ? { skipLabel: entry.skipLabel } : {}),
      ...(entry.autoResolutionMs !== undefined ? { autoResolutionMs: entry.autoResolutionMs } : {}),
      ...(entry.autoResolveAtMs !== undefined ? { autoResolveAtMs: entry.autoResolveAtMs } : {}),
      ...(entry.autoResolutionState !== undefined ? { autoResolutionState: entry.autoResolutionState } : {}),
      ...(entry.command !== undefined ? { command: entry.command } : {}),
      ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
      ...(entry.availableDecisions ? { availableDecisions: entry.availableDecisions } : {}),
      ...(entry.networkApprovalContext !== undefined ? { networkApprovalContext: entry.networkApprovalContext } : {}),
      ...(entry.grantRoot !== undefined ? { grantRoot: entry.grantRoot } : {}),
      ...(entry.permissions !== undefined ? { permissions: entry.permissions } : {}),
      ...(entry.availableScopes ? { availableScopes: entry.availableScopes } : {}),
      ...(entry.closeReason ? { closeReason: entry.closeReason } : {}),
    };
    // The archive consumes this locally. Never include answers in live
    // inbox broadcasts (including observer and background watcher frames).
    if (entry.resultText) Object.defineProperty(item, 'resultText', { value: entry.resultText });
    return item;
  }

  function listItems({ threadId } = {}) {
    const ts = now();
    pruneHistory(ts);
    const filterTid = typeof threadId === 'string' && threadId.trim() ? threadId.trim() : '';
    const activeItems = [];
    const recentItems = [];

    for (const entry of activeByKey.values()) {
      if (filterTid && entry.threadId !== filterTid) continue;
      activeItems.push(entry);
    }
    for (const entry of history) {
      if (filterTid && entry.threadId !== filterTid) continue;
      recentItems.push(entry);
    }

    activeItems.sort((a, b) => {
      if (a.isBlocking !== b.isBlocking) return a.isBlocking ? -1 : 1;
      return b.createdAtMs - a.createdAtMs;
    });
    recentItems.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    const blocking = activeItems.filter((e) => e.isBlocking).length;
    const question = activeItems.filter((e) => e.kind === 'question').length;
    const approval = activeItems.filter((e) => e.kind === 'approval').length;
    const answered = recentItems.filter((e) => e.state === 'answered').length;
    const closed = recentItems.filter((e) => e.state === 'closed').length;

    return {
      ok: true,
      provider: 'codex',
      counts: {
        total: activeItems.length,
        blocking,
        question,
        approval,
        closed,
        answered,
      },
      items: activeItems.concat(recentItems).map(toPublicItem),
    };
  }

  function emitChange() {
    try {
      onChanged?.(listItems());
    } catch {}
  }

  function registerRequest(rawId, method, params = {}, context = {}) {
    if (rawId === undefined || rawId === null || !SUPPORTED_METHODS.has(method)) {
      return null;
    }
    const requestId = String(rawId);
    const ts = now();
    const threadId = String(params?.threadId ?? context.threadId ?? '');
    const turnId = String(params?.turnId ?? context.turnId ?? '');
    const rawItemId = String(params?.itemId ?? context.itemId ?? '').trim();
    const isPlanImpl = method === 'item/plan/requestImplementation';
    const itemId = rawItemId
      || (method === 'item/tool/requestOptionPicker' ? `picker-${requestId}` : '')
      || (isPlanImpl ? `plan-${turnId || requestId}` : '');
    const projectId = String(context.projectId ?? '');
    const projectName = String(context.projectName ?? '');
    const threadTitle = String(context.threadTitle ?? '');

    if (isPlanImpl) {
      const pKey = planDedupKey(threadId, turnId);
      if (resolvedAsyncIds.has(requestId) || (pKey && resolvedAsyncIds.has(pKey))) return null;
      const existingPlan = findActiveByKeyOrAlias(requestId) || findActivePlanEntry(threadId, turnId);
      if (existingPlan) {
        existingPlan.aliasIds ??= new Set([existingPlan.requestId]);
        existingPlan.aliasIds.add(requestId);
        let enriched = false;
        if (!existingPlan.projectId && projectId) { existingPlan.projectId = projectId; enriched = true; }
        if (!existingPlan.projectName && projectName) { existingPlan.projectName = projectName; enriched = true; }
        if (!existingPlan.threadTitle && threadTitle) { existingPlan.threadTitle = threadTitle; enriched = true; }
        const nextPlanText = String(params?.planContent || '');
        if (!existingPlan.planContent && nextPlanText) {
          existingPlan.planContent = nextPlanText;
          existingPlan.summary = summarizeEntry(method, { ...params, planContent: nextPlanText }, existingPlan.questions || []);
          enriched = true;
        }
        if (enriched) {
          existingPlan.updatedAtMs = ts;
          emitChange();
        }
        return toPublicItem(existingPlan);
      }
    }

    const prev = activeByKey.get(requestId);
    if (prev) {
      activeByKey.delete(requestId);
      prev.state = 'closed';
      prev.closeReason = 'superseded';
      prev.updatedAtMs = ts;
      history.push(prev);
    }

    const isUserInput = method === 'item/tool/requestUserInput';
    const isAsyncQuestion = method === 'item/agentMessage/asyncQuestion';
    const isOptionPicker = method === 'item/tool/requestOptionPicker';
    const questions = (isUserInput || isAsyncQuestion)
      ? normalizeQuestions(params?.questions)
      : isOptionPicker
        ? normalizeOptionPickerQuestions(params || {})
        : isPlanImpl
          ? normalizeQuestions([{
              id: 'plan_action',
              header: '实施此计划？',
              question: String(params?.question || '计划已生成，是否开始实施？'),
              options: [{ label: '是，实施此计划', description: '退出计划模式并立即按计划执行', value: 'implement' }],
              isOther: true,
              isSecret: false,
              otherPlaceholder: '否，告诉 Codex 应该如何调整计划…',
            }])
          : null;
    const isBlocking = (isAsyncQuestion || isPlanImpl)
      ? false
      : (isUserInput || isOptionPicker)
        ? (params?.isBlocking !== undefined ? Boolean(params.isBlocking) : true)
        : true;
    const kind = (isUserInput || isAsyncQuestion || isOptionPicker || isPlanImpl) ? 'question' : 'approval';
    const approvalType = method === 'item/commandExecution/requestApproval'
      ? 'commandExecution'
      : method === 'item/fileChange/requestApproval'
        ? 'fileChange'
        : method === 'item/permissions/requestApproval'
          ? 'permissions'
          : '';

    const rawAutoMs = Number(params?.autoResolutionMs);
    const autoResolutionMs = (isUserInput || isOptionPicker)
      ? (params?.autoResolutionMs !== null && params?.autoResolutionMs !== undefined && Number.isFinite(rawAutoMs) && rawAutoMs >= 0 ? Math.round(rawAutoMs) : null)
      : undefined;
    const autoResolveAtMs = (isUserInput || isOptionPicker)
      ? (autoResolutionMs !== null && autoResolutionMs > 0 ? ts + autoResolutionMs : null)
      : undefined;

    const entry = {
      requestId,
      rawId,
      method,
      kind,
      approvalType,
      state: 'pending',
      isBlocking,
      threadId,
      turnId,
      itemId,
      projectId,
      projectName,
      threadTitle,
      summary: summarizeEntry(method, params || {}, questions || []),
      createdAtMs: ts,
      updatedAtMs: ts,
      serverResolvedReason: '',
      ...(isPlanImpl ? {
        planContent: String(params?.planContent || ''),
        aliasIds: new Set([requestId, ...(turnId ? [`implement-plan:${turnId}`] : []), ...(threadId && turnId ? [`implement-plan:${threadId}:${turnId}`] : [])]),
      } : {}),
      ...(questions ? { questions, autoResolutionMs, autoResolveAtMs } : {}),
      ...(isOptionPicker
        ? {
            question: String(params?.question || params?.prompt || ''),
            options: normalizeOptionList(params?.options),
            allowMultiple: Boolean(params?.allowMultiple),
            submitLabel: params?.submitLabel ? String(params.submitLabel) : null,
            skipLabel: params?.skipLabel ? String(params.skipLabel) : null,
          }
        : {}),
      ...(method === 'item/commandExecution/requestApproval'
        ? {
            command: params?.command ?? null,
            cwd: params?.cwd ?? null,
            reason: params?.reason ?? null,
            availableDecisions: Array.isArray(params?.availableDecisions)
              ? params.availableDecisions
              : ['accept', 'acceptForSession', 'decline', 'cancel'],
            networkApprovalContext: params?.networkApprovalContext ?? null,
          }
        : {}),
      ...(method === 'item/fileChange/requestApproval'
        ? {
            grantRoot: params?.grantRoot ?? null,
            reason: params?.reason ?? null,
            availableDecisions: ['accept', 'acceptForSession', 'decline', 'cancel'],
          }
        : {}),
      ...(method === 'item/permissions/requestApproval'
        ? {
            permissions: params?.permissions ?? null,
            cwd: params?.cwd ?? null,
            reason: params?.reason ?? null,
            availableScopes: ['turn', 'session'],
          }
        : {}),
    };

    activeByKey.set(requestId, entry);
    emitChange();
    return toPublicItem(entry);
  }

  function beginAnswer(requestId, { threadId, itemId } = {}) {
    const entry = findEntry(requestId);
    if (!entry) return { ok: false, error: 'request_not_found' };
    if (entry.state === 'answered') return { ok: false, error: 'request_already_answered', entry: toPublicItem(entry) };
    if (entry.state === 'closed') return { ok: false, error: 'request_already_closed', entry: toPublicItem(entry) };
    if (entry.state === 'answering') return { ok: false, error: 'request_already_answering', entry: toPublicItem(entry) };
    if (String(threadId || '') !== entry.threadId || String(itemId || '') !== entry.itemId) {
      return { ok: false, error: 'request_identity_mismatch', entry: toPublicItem(entry) };
    }
    entry.state = 'answering';
    entry.updatedAtMs = now();
    return { ok: true, entry };
  }

  function markAnswered(requestId, auditMeta = {}) {
    const key = String(requestId ?? '');
    const entry = findActiveByKeyOrAlias(key) || findEntry(key);
    if (!entry) return null;
    const ts = now();
    entry.state = 'answered';
    entry.updatedAtMs = ts;
    entry.answeredAtMs = ts;
    activeByKey.delete(entry.requestId);
    if (!history.includes(entry)) history.push(entry);
    if (entry.method === 'item/agentMessage/asyncQuestion' || entry.method === 'item/plan/requestImplementation') {
      rememberResolvedEntry(entry);
    }
    pruneHistory(ts);

    const safeAnswers = (
      entry.method === 'item/tool/requestUserInput' ||
      entry.method === 'item/tool/requestOptionPicker' ||
      entry.method === 'item/agentMessage/asyncQuestion' ||
      entry.method === 'item/plan/requestImplementation'
    )
      ? redactAuditAnswers(entry, auditMeta.answers)
      : undefined;
    entry.resultText = inboxOutcome(entry, { ...auditMeta, answers: safeAnswers });
    audit?.append?.('codex_inbox_responded', {
      requestId: entry.requestId,
      method: entry.method,
      threadId: entry.threadId,
      itemId: entry.itemId,
      ...(safeAnswers ? { answers: safeAnswers } : {}),
      ...(auditMeta.action ? { action: auditMeta.action } : {}),
      ...(Array.isArray(auditMeta.selectedOptions) ? { selectedOptions: auditMeta.selectedOptions } : {}),
      ...(auditMeta.decision ? { decision: auditMeta.decision } : {}),
      ...(auditMeta.scope ? { scope: auditMeta.scope } : {}),
    });

    emitChange();
    return toPublicItem(entry);
  }

  function revertAnswering(requestId) {
    const key = String(requestId ?? '');
    const entry = findActiveByKeyOrAlias(key);
    if (!entry || entry.state !== 'answering') return null;
    const ts = now();
    if (entry.serverResolvedReason) {
      entry.state = 'closed';
      entry.closeReason = entry.serverResolvedReason;
      entry.updatedAtMs = ts;
      activeByKey.delete(entry.requestId);
      history.push(entry);
      if (entry.method === 'item/agentMessage/asyncQuestion' || entry.method === 'item/plan/requestImplementation') {
        rememberResolvedEntry(entry);
      }
      pruneHistory(ts);
    } else {
      entry.state = 'pending';
      entry.updatedAtMs = ts;
    }
    emitChange();
    return toPublicItem(entry);
  }

  function moveEntryClosed(entry, reason, ts) {
    if (entry.state === 'answered') return false;
    if (entry.state === 'answering') {
      entry.serverResolvedReason = reason;
      return false;
    }
    if (entry.state === 'closed') return false;
    entry.state = 'closed';
    entry.closeReason = reason;
    entry.updatedAtMs = ts;
    activeByKey.delete(entry.requestId);
    history.push(entry);
    return true;
  }

  function closeRequest(requestId, reason = 'resolved') {
    const key = String(requestId ?? '');
    const entry = findActiveByKeyOrAlias(key);
    if (!entry) return null;
    const ts = now();
    const changed = moveEntryClosed(entry, reason, ts);
    if (changed) {
      if (
        (entry.method === 'item/agentMessage/asyncQuestion' || entry.method === 'item/plan/requestImplementation') &&
        !['desktop_offline', 'cdp_reconnecting', 'gateway_closed', 'process_exited'].includes(reason)
      ) {
        rememberResolvedEntry(entry);
      }
      pruneHistory(ts);
      emitChange();
    }
    return toPublicItem(entry);
  }

  function closeByTurn(threadId, turnId = '', reason = 'turn_completed') {
    const tid = String(threadId ?? '');
    const trId = String(turnId ?? '');
    if (!tid) return 0;
    const ts = now();
    let count = 0;
    for (const entry of Array.from(activeByKey.values())) {
      if (entry.threadId !== tid) continue;
      if ((entry.method === 'item/agentMessage/asyncQuestion' || entry.method === 'item/plan/requestImplementation') && reason !== 'thread_deleted') continue;
      if (trId && entry.turnId && entry.turnId !== trId) continue;
      if (moveEntryClosed(entry, reason, ts)) count += 1;
    }
    if (count > 0) {
      pruneHistory(ts);
      emitChange();
    }
    return count;
  }

  function closeByThreadAndMethod(threadId, method, reason) {
    const tid = String(threadId ?? '');
    if (!tid) return 0;
    const ts = now();
    let count = 0;
    for (const entry of Array.from(activeByKey.values())) {
      if (entry.threadId !== tid || entry.method !== method) continue;
      if (moveEntryClosed(entry, reason, ts)) {
        rememberResolvedEntry(entry);
        count += 1;
      }
    }
    if (count > 0) {
      pruneHistory(ts);
      emitChange();
    }
    return count;
  }

  function closeAsyncByThread(threadId, reason = 'user_replied') {
    return closeByThreadAndMethod(threadId, 'item/agentMessage/asyncQuestion', reason);
  }

  function closePlanByThread(threadId, reason = 'turn_started') {
    return closeByThreadAndMethod(threadId, 'item/plan/requestImplementation', reason);
  }

  function closeAll(reason = 'process_exited') {
    const ts = now();
    let count = 0;
    for (const entry of Array.from(activeByKey.values())) {
      if (moveEntryClosed(entry, reason, ts)) count += 1;
    }
    if (count > 0) {
      pruneHistory(ts);
      emitChange();
    }
    return count;
  }

  function updateAutoResolution(threadId, data = {}) {
    const payload = data?.change && typeof data.change === 'object' ? data.change : (data && typeof data === 'object' ? data : {});
    const tid = String(threadId ?? payload.conversationId ?? payload.threadId ?? '').trim();
    const reqKey = payload.requestId !== undefined && payload.requestId !== null ? String(payload.requestId) : '';
    const targets = [];
    if (reqKey && activeByKey.has(reqKey)) {
      targets.push(activeByKey.get(reqKey));
    } else if (tid) {
      for (const entry of activeByKey.values()) {
        if (entry.threadId === tid && entry.kind === 'question') targets.push(entry);
      }
    }
    if (targets.length === 0) return [];
    const ts = now();
    const kind = String(payload.kind || '');
    const status = String(payload.resolutionState?.status || payload.status || '');
    const updated = [];
    for (const entry of targets) {
      if (kind === 'timed-out' || status === 'timed-out') {
        if (moveEntryClosed(entry, 'auto_resolution_timeout', ts)) updated.push(toPublicItem(entry));
        continue;
      }
      if (kind === 'removed') {
        entry.autoResolutionMs = null;
        entry.autoResolveAtMs = null;
        entry.autoResolutionState = 'removed';
        entry.updatedAtMs = ts;
        updated.push(toPublicItem(entry));
        continue;
      }
      const rawDeadline = payload.autoResolveAtMs ?? payload.deadlineMs ?? payload.resolutionState?.deadlineMs;
      const rawTimeout = payload.autoResolutionMs ?? payload.timeoutMs;
      const deadlineNum = Number(rawDeadline);
      const timeoutNum = Number(rawTimeout);
      if (rawDeadline !== null && rawDeadline !== undefined && Number.isFinite(deadlineNum) && deadlineNum > 0) {
        entry.autoResolveAtMs = Math.round(deadlineNum);
        entry.autoResolutionMs = Number.isFinite(timeoutNum) && timeoutNum >= 0
          ? Math.round(timeoutNum)
          : Math.max(0, entry.autoResolveAtMs - ts);
      } else if (rawTimeout !== null && rawTimeout !== undefined && Number.isFinite(timeoutNum) && timeoutNum >= 0) {
        entry.autoResolutionMs = Math.round(timeoutNum);
        entry.autoResolveAtMs = entry.autoResolutionMs > 0 ? ts + entry.autoResolutionMs : null;
      }
      if (status) entry.autoResolutionState = status;
      entry.updatedAtMs = ts;
      updated.push(toPublicItem(entry));
    }
    if (updated.length > 0) {
      pruneHistory(ts);
      emitChange();
    }
    return updated;
  }

  return {
    registerRequest,
    hasRequest,
    beginAnswer,
    markAnswered,
    revertAnswering,
    closeRequest,
    closeByTurn,
    closeAsyncByThread,
    closePlanByThread,
    closeAll,
    updateAutoResolution,
    listItems,
  };
}
