import { isCodexQuestion } from './codex-store.mjs';
import { codexInboxFilter } from './inbox-filters.mjs';
import { formatWriteError } from './mobile-enhancements.mjs';

const OFFLINE_MSG = 'Codex 桌面未连接 · 仅只读查看', isArr = Array.isArray, S = (v) => String(v ?? '').trim();
const CODEX_SLASH_COMMANDS = [{ cmd: '/compact', desc: '压缩 Codex 上下文', trailingSpace: false }];
const CODEX_ERR_MAP = {
  codex_not_running: 'Codex 桌面尚未挂载 CDP，仅可只读浏览',
  codex_desktop_offline: OFFLINE_MSG,
  codex_process_exited: 'Codex 桌面连接已断开，请尝试重新挂载 CDP',
  no_active_turn: '当前没有正在运行的 Codex 轮次',
  queue_start_in_flight: '待发队列正在启动，请勿重复操作',
  queued_message_not_found: '这条消息已经发出或移除',
  turn_already_ended: '当前轮次已结束，无法立即引导',
  thread_cwd_missing: '该线程缺少工作目录，无法上传附件',
  invalid_upload_size: '附件体积无效或超过 25 MB 限制',
};
const STEP_STATUS_MAP = { COMPLETED: 'DONE', DONE: 'DONE', INPROGRESS: 'RUNNING', RUNNING: 'RUNNING', FAILED: 'ERROR', ERROR: 'ERROR', INTERRUPTED: 'CANCELED', CANCELED: 'CANCELED', DECLINED: 'CANCELED' };
const THREAD_OBJ_KEYS = ['planByThread', 'diffByThread', 'tokenUsageByThread', 'permissionModeByThread', 'clientMsgIdByThread', 'uncertainSendByThread', 'pendingGuardByThread'];
const formatCodexErr = (err) => {
  const code = String(err?.code || err?.message || '');
  if (CODEX_ERR_MAP[code]) return CODEX_ERR_MAP[code];
  const detail = S(err?.detail || err?.data?.detail);
  if (code === 'codex_rpc_error') return detail ? `Codex 桌面返回错误：${detail}` : 'Codex 桌面 RPC 调用失败，请重试';
  return formatWriteError(err);
};
const formatEffortDisplay = (e) => { const s = S(e).toLowerCase(); return !s ? '' : /^(x|extra)/.test(s) ? 'Extra High' : s === 'med' ? 'Medium' : s === 'min' ? 'Minimal' : `${s[0].toUpperCase()}${s.slice(1)}`; };
const mapStepStatus = (raw) => STEP_STATUS_MAP[String(raw || '').toUpperCase()] || raw || 'DONE';
const isHiddenSystemStep = (s) => ['SYSTEM_MESSAGE', '101'].includes(String(s?.type || ''));
const isCodexQuestionItem = (it) => Boolean(isCodexQuestion(it) || String(it?.method || '') === 'item/plan/requestImplementation');
const isBusyFlag = (o) => Boolean(o?.turnActive || o?.isRunning || o?.activeTurnId || String(o?.status || '').toUpperCase() === 'RUNNING');
const isTimeoutErr = (err) => ['outcome_unknown', 'request_timeout', 'codex_request_timeout', 'cdp_timeout', 'eval_timeout'].includes(String(err?.code || '').toLowerCase()) || /请求超时|codex_request_timeout|cdp_timeout|eval_timeout/i.test(String(err?.message || ''));
const isDisconnectErr = (err, wsOn) => !wsOn || isTimeoutErr(err) || ['ws_not_connected', 'ws_send_failed', 'connection_closed', 'network_error'].includes(String(err?.code || '').toLowerCase()) || /网络已断开|连接中断|连接已关闭|ws_not_connected|ws_send_failed/i.test(String(err?.message || ''));
const sortProjsByOrder = (list) => {
  const arr = isArr(list) ? list.slice() : [];
  if (!arr.some((p) => p && Number.isFinite(Number(p.sidebarOrder)))) return arr;
  return arr.map((p, idx) => ({ p, idx, ord: Number.isFinite(Number(p?.sidebarOrder)) ? Number(p.sidebarOrder) : idx + 1e6 })).sort((a, b) => (a.ord - b.ord) || (a.idx - b.idx)).map((x) => x.p);
};
const mapProjs = (list, extra) => (list || []).map((p) => ({ ...p, id: p.id, name: p.name, shortPath: p.shortPath || p.rootPath || '', ...extra }));

function ensureUi(c) {
  for (const k of THREAD_OBJ_KEYS) c[k] ??= Object.create(null);
  for (const k of ['collapsedProjects', 'expandedProjectGroups']) if (!(c[k] instanceof Set)) c[k] = new Set();
  for (const [k, d] of [['lastDesktopCollapsed', Map], ['lastDesktopExpanded', Map], ['pendingDesktopCollapsed', Map], ['pendingDesktopExpanded', Map], ['visibleLimitByProject', Map], ['pendingVisibleLimit', Map], ['draftMediaByThread', Map], ['stepPlanToggleByThread', Map], ['stepPlanDismissedByThread', Map]]) {
    if (d === Map && !(c[k] instanceof Map) && (k === 'visibleLimitByProject' || k.startsWith('last') || k.startsWith('pending'))) c[k] = new Map();
    else c[k] ??= new d();
  }
  if (!isArr(c.draftMedia)) c.draftMedia = [];
  if (typeof c.draftText !== 'string') c.draftText = '';
  c.inboxFilter ||= codexInboxFilter.load();
  return c;
}
function adaptStep(step) {
  if (!step || typeof step !== 'object') return step;
  const next = { ...step, status: mapStepStatus(step.status) }, ch = step.toolCalls?.[0]?.args?.changes;
  if (step.codexKind === 'commandExecution' && !step.toolCalls?.length && step.output) {
    next.toolCalls = [{ id: step.itemId, name: 'commandExecution', args: {}, output: step.output, status: next.status }];
  }
  if (isArr(step.toolCalls) && step.toolCalls.length) {
    next.toolCalls = step.toolCalls.map((tc) => {
      if (!tc || typeof tc !== 'object') return tc;
      const args = tc.args && typeof tc.args === 'object' ? { ...tc.args } : tc.args;
      if (step.codexKind === 'commandExecution') {
        return { ...tc, name: 'commandExecution', status: next.status, output: step.output || tc.output, args };
      }
      if (step.codexKind === 'fileChange' && isArr(args?.changes) && !args.Path) args.Path = args.changes.map((c) => c?.path).filter(Boolean).join(', ');
      return { ...tc, status: mapStepStatus(tc.status || next.status), args };
    });
  }
  if (step.codexKind === 'fileChange' && !next.codexDiff && isArr(ch)) next.codexDiff = ch.map((c) => c?.diff).filter(Boolean).join('\n') || undefined;
  return next;
}
function normalizeTurnPlan(planEntry) {
  let done = 0, inProgress = 0, firstInP = '', firstPend = '';
  const items = [], sig = [];
  for (const r of isArr(planEntry?.plan) ? planEntry.plan : []) {
    const title = S(r?.step || r?.title), raw = String(r?.status || '').toLowerCase();
    if (!title) continue;
    const status = raw === 'completed' || raw === 'done' ? 'done' : raw === 'inprogress' || raw === 'in_progress' ? 'in_progress' : 'pending';
    if (status === 'done') done += 1;
    else if (status === 'in_progress') { inProgress += 1; firstInP ||= title; }
    else firstPend ||= title;
    items.push({ title, status }); sig.push(`${status}:${title}`);
  }
  return items.length ? { items, done, inProgress, failed: 0, skipped: 0, total: items.length, activeTitle: firstInP || firstPend, allDone: done === items.length, signature: sig.join('|') } : null;
}
/** Normalize Codex `model/list` payload into the AGY footer popover shape. */
export function normalizeCodexModelsCatalog(codex) {
  const rawList = isArr(codex?.models) ? codex.models : [], active = codex?.selectedThreadId ? (codex.threads || []).find((t) => t?.id === codex.selectedThreadId) : null;
  const mid = (m) => S(m?.model || m?.id), effs = (m) => (isArr(m?.supportedReasoningEfforts) ? m.supportedReasoningEfforts.map((e) => (typeof e === 'string' ? e : e?.reasoningEffort)).filter(Boolean) : []);
  const activeId = S(active?.model || codex?.preferredModel || codex?.defaultModel);
  const visible = rawList.filter((m) => m && (m.hidden !== true || m.model === activeId || m.id === activeId));
  const families = visible.map((m) => {
    const id = mid(m), baseName = S(m.displayName || id) || 'Codex', es = effs(m);
    return { baseName, group: m.hidden ? 'other' : 'primary', isOrchestrator: false, variants: es.length ? es.map((e) => { const d = formatEffortDisplay(e); return { value: `${id}::${e}`, effort: e, displayEffort: d, customLabel: `${baseName} (${d})` }; }) : [{ value: id, effort: '', displayEffort: '' }] };
  });
  const selObj = visible.find((m) => mid(m) === activeId) || visible[0] || null, selId = mid(selObj) || activeId, selEffs = effs(selObj);
  const rawEff = S(active?.reasoningEffort || codex?.preferredEffort || selObj?.defaultReasoningEffort), selEff = selEffs.length ? (selEffs.includes(rawEff) ? rawEff : selEffs[0]) : '';
  return { selected: { value: selEff ? `${selId}::${selEff}` : selId, baseName: S(selObj?.displayName || selId) || '选择模型', effort: selEff, displayEffort: formatEffortDisplay(selEff) }, families };
}
/** Convert `ThreadTokenUsage` updates into `renderComposerFooterBar` context metrics. */
export function buildCodexContextMetrics(usage) {
  const limit = Number(usage?.modelContextWindow ?? usage?.model_context_window ?? 0);
  if (!usage || !Number.isFinite(limit) || limit <= 0) return null;
  const last = usage.last || usage.last_token_usage || {}, total = usage.total || usage.total_token_usage || {};
  const inOf = (o) => Number(o.inputTokens ?? o.input_tokens ?? 0), outOf = (o) => Number(o.outputTokens ?? o.output_tokens ?? 0);
  const totOf = (o) => o.totalTokens ?? o.total_tokens, cacheOf = (o) => Number(o.cachedInputTokens ?? o.cached_input_tokens ?? 0);
  const used = Number(totOf(last) ?? ((inOf(last) + outOf(last)) || totOf(total) || 0));
  const fmtK = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)));
  const cachePct = (o) => (inOf(o) > 0 ? (cacheOf(o) / inOf(o)) * 100 : 0);
  return { ctxLimit: limit, ctxPct: Math.max(0, Math.min(100, Math.round((used / limit) * 100))), ctxRatioStr: `${fmtK(used)} / ${fmtK(limit)}`, lastCacheRate: cachePct(last), sessionCacheRate: cachePct(total), turns: 0, calls: 0, displayTps: 0, ttft: 0, useStream: true };
}
/** Create the isolated Codex engine controller wired into the PWA shell. */

export { OFFLINE_MSG, isArr, S, CODEX_SLASH_COMMANDS, THREAD_OBJ_KEYS, formatCodexErr, isHiddenSystemStep, isCodexQuestionItem, isBusyFlag, isTimeoutErr, isDisconnectErr, sortProjsByOrder, mapProjs, ensureUi, adaptStep, normalizeTurnPlan };
