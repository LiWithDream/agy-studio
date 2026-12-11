/**
 * AGY Studio Remote PWA — Activity Groups, Tool Call Formatting & Live Execution Panel
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import {
  appendNodes,
  btn,
  copyTextWithFeedback,
  el,
  formatTime,
  isRunningStatus,
  normalizeStepStatus,
} from './ui-helpers.mjs';
import {
  getChecklistStatusIcon,
  isNonEmptyToolArgs as hasUsefulArgs,
  parseChecklistSteps,
  parseToolArgsObject,
  unwrapNestedString,
} from '../../shared/step-normalize.mjs';

const TOOL_CATEGORY_LABELS = [
  [/^(?:read_file|view_file|viewFile|view_file_outline|view_code_item|read_resource)$/i, '读取'],
  [/^(?:edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|codeAction)$/i, '代码编辑'],
  [/^(?:run_command|runCommand|command_status|send_command_input|manage_task)$/i, '命令'],
  [/^(?:grep|grep_search|find_by_name|list_dir|list_resources)$/i, '搜索'],
  [/^(?:search_web|read_url_content|search_marketplace|mcpTool|call_mcp_tool)$/i, '外部工具'],
  [/^(?:enter_plan_mode|exit_plan_mode)$/i, '规划'],
  [/^(?:update_steps|update_focus)$/i, '进度'],
  [/^(?:schedule)$/i, '定时'],
  [/^(?:read_board|post_message|swarm|swarm_wait|invoke_subagent|send_message|run_workflow)$/i, '协作'],
];

const openDetailKeysByCid = new Map(); // cid -> Set<string>

function getOpenDetailKeySet(cid) {
  const key = String(cid || '__default__');
  let set = openDetailKeysByCid.get(key);
  if (!set) {
    set = new Set();
    openDetailKeysByCid.set(key, set);
    if (openDetailKeysByCid.size > 32) {
      const oldest = openDetailKeysByCid.keys().next().value;
      if (oldest !== undefined) openDetailKeysByCid.delete(oldest);
    }
  }
  return set;
}

export function captureOpenDetailsFromDom(container, cid) {
  if (!container || !cid) return;
  const set = getOpenDetailKeySet(cid);
  const nodes = container.querySelectorAll?.('details[data-detail-key]');
  if (!nodes || nodes.length === 0) return;
  for (const node of nodes) {
    const dk = node.getAttribute('data-detail-key');
    if (!dk) continue;
    if (node.open) set.add(dk);
    else set.delete(dk);
  }
}

export function makeTrackedDetails(props, detailKey, cid, ...children) {
  const openSet = cid ? getOpenDetailKeySet(cid) : null;
  const isOpen = detailKey && openSet ? openSet.has(detailKey) : Boolean(props?.open);
  const lazyIdx = children.findIndex((ch) => typeof ch === 'function');
  const lazyFn = lazyIdx !== -1 ? children[lazyIdx] : null;
  const staticChildren = lazyIdx !== -1 ? children.filter((_, i) => i !== lazyIdx) : children;
  const detailsEl = el(
    'details',
    { ...props, ...(detailKey ? { 'data-detail-key': detailKey } : {}), ...(isOpen ? { open: true } : {}) },
    ...staticChildren
  );
  let hydrated = !lazyFn;
  const hydrate = () => {
    if (hydrated || !lazyFn) return;
    hydrated = true;
    const built = lazyFn();
    if (Array.isArray(built)) appendNodes(detailsEl, ...built);
    else if (built) appendNodes(detailsEl, built);
  };
  if (isOpen) hydrate();
  if ((detailKey && openSet) || lazyFn) {
    detailsEl.addEventListener('toggle', () => {
      if (detailsEl.open) {
        hydrate();
        if (detailKey && openSet) openSet.add(detailKey);
      } else if (detailKey && openSet) {
        openSet.delete(detailKey);
      }
    });
  }
  return detailsEl;
}

function shortenDisplayPath(rawPath) {
  const line = unwrapNestedString(rawPath).split('\n')[0];
  if (!line) return '';
  const norm = line.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[A-Za-z]:\//.test(norm)) {
    const parts = norm.split('/').filter(Boolean);
    return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : norm;
  }
  return line;
}

export function humanizeToolCategory(toolName) {
  const clean = String(toolName || '').trim();
  if (!clean) return '操作';
  for (const [re, label] of TOOL_CATEGORY_LABELS) {
    if (re.test(clean)) return label;
  }
  return clean;
}

const PREVIEW_KEYS = [
  'toolSummary',
  'focus',
  'CommandLine',
  'commandLine',
  'command',
  'Path',
  'path',
  'AbsolutePath',
  'TargetFile',
  'Query',
  'query',
  'Description',
  'Prompt',
  'Action',
];
const isToolType = (t) => t === 'TOOL_CALL' || t === 'GENERIC' || t === '132';
const isActiveStepLabel = (l) => l === 'RUNNING' || l === 'QUEUED' || l === 'WAITING';

function extractToolPreview(tc, fallbackText = '') {
  const name = String(tc?.name || tc?.toolName || '').trim();
  const parsed = parseToolArgsObject(tc?.args ?? tc?.arguments ?? tc?.argumentsJson ?? '');
  if (parsed) {
    if (/^update_steps$/i.test(name)) {
      const cl = parseChecklistSteps(parsed);
      if (cl) {
        const active = cl.items.find((x) => x.status === 'in_progress');
        return active ? `${cl.done}/${cl.total} · ${active.title}`.slice(0, 72) : `已完成 ${cl.done}/${cl.total} 项`;
      }
    }
    if (/^invoke_subagent$/i.test(name)) {
      const combined = [
        unwrapNestedString(String(parsed.Role || parsed.role || parsed.TypeName || '')),
        unwrapNestedString(String(parsed.Prompt || parsed.prompt || '')),
      ]
        .filter(Boolean)
        .join(' · ');
      if (combined) return combined.slice(0, 72);
    }
    for (const k of PREVIEW_KEYS) {
      const candidate = parsed[k];
      if (typeof candidate === 'string' && candidate.trim()) {
        const unq = unwrapNestedString(candidate);
        if (unq) {
          return (/path|file/i.test(k) || /^[A-Za-z]:[\\/]|^\//.test(unq) ? shortenDisplayPath(unq) : unq.split('\n')[0]).slice(0, 72);
        }
        break;
      }
    }
  }
  const direct = unwrapNestedString(String(fallbackText || ''));
  if (direct) return direct.split('\n')[0].slice(0, 72);
  const rawArgs = tc?.args ?? tc?.arguments ?? tc?.argumentsJson ?? '';
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed && trimmed !== '{}' && trimmed !== 'null' && trimmed !== '[]') return trimmed.split('\n')[0].slice(0, 72);
  }
  return '';
}

export function isInternalSystemStep(step) {
  const t = String(step?.type || '');
  return t === 'SYSTEM_MESSAGE' || t === '101';
}

export function isActivityStep(step) {
  const t = String(step?.type || '');
  if (isToolType(t)) return !step?.error || (Array.isArray(step?.toolCalls) && step.toolCalls.length > 0);
  if (t === 'PLANNER_RESPONSE' || t === '15') return !String(step?.text || '').trim() && !step?.error;
  return false;
}

export function isVisibleActivityStep(step, hideThinkingProse = true) {
  if (!step || !isActivityStep(step)) return false;
  if (Array.isArray(step.toolCalls) && step.toolCalls.length > 0) return true;
  if (isToolType(String(step.type || '')) && String(step.text || '').trim()) return true;
  return !hideThinkingProse && Boolean(String(step.thinking || '').trim());
}

export function buildToolExecutionIndex(steps) {
  const execById = new Map();
  const planArgsById = new Map();
  if (!Array.isArray(steps)) return { execById, planArgsById };
  for (const step of steps) {
    if (!step) continue;
    const t = String(step.type || '');
    const tcs = Array.isArray(step.toolCalls) ? step.toolCalls : [];
    if (t === 'PLANNER_RESPONSE' || t === '15') {
      for (const tc of tcs) {
        if (tc?.id && hasUsefulArgs(tc.args)) planArgsById.set(String(tc.id), { name: tc.name || '', args: tc.args });
      }
    } else if (isToolType(t)) {
      for (const tc of tcs) {
        if (!tc?.id) continue;
        execById.set(String(tc.id), {
          tc,
          stepIdx: step.idx,
          status: step.status,
          createdAt: step.createdAt || '',
          fallbackText: tcs.length === 1 ? step.text || '' : '',
        });
      }
    }
  }
  return { execById, planArgsById };
}

function buildChecklistNode(cl) {
  return el(
    'div.rc-checklist',
    ...cl.items.map((item) =>
      el('div.rc-checklist-item', { 'data-status': item.status }, el('span.rc-checklist-icon', getChecklistStatusIcon(item.status)), el('span.rc-checklist-text', item.title))
    )
  );
}

function buildFormattedToolBody(tc, fallbackText = '') {
  const name = String(tc?.name || tc?.toolName || 'tool').trim();
  const rawArgs = tc?.args ?? tc?.arguments ?? tc?.argumentsJson ?? '';
  const parsed = parseToolArgsObject(rawArgs);
  const outText = typeof tc?.output === 'string' ? tc.output : tc?.output ? JSON.stringify(tc.output, null, 2) : '';
  const bodyNodes = [];

  if (parsed && /^(?:run_command|runCommand)$/i.test(name)) {
    const cmd = unwrapNestedString(String(parsed.CommandLine || parsed.commandLine || parsed.command || fallbackText || ''));
    const summary = unwrapNestedString(String(parsed.toolSummary || ''));
    const metaTags = [
      parsed.IsDaemon === true || parsed.IsDaemon === 'true' ? '后台守护' : '',
      parsed.NotificationTimeoutSeconds ? `超时 ${parsed.NotificationTimeoutSeconds}s` : '',
    ].filter(Boolean);
    if (summary && summary !== cmd) bodyNodes.push(el('div.rc-tool-kv-note', summary));
    if (metaTags.length > 0) bodyNodes.push(el('div.rc-tool-tags', ...metaTags.map((t) => el('span.rc-pill', { 'data-tone': 'info' }, t))));
    if (cmd) {
      const copyBtn = btn('rc-code-copy', '复制', () => copyTextWithFeedback(copyBtn, cmd));
      bodyNodes.push(el('div.rc-tool-section', el('div.rc-tool-sec-head', el('span', '命令'), copyBtn), el('pre.rc-pre', cmd)));
    }
  } else if (parsed && /^update_focus$/i.test(name)) {
    const focus = unwrapNestedString(String(parsed.focus || fallbackText || ''));
    if (focus) bodyNodes.push(el('div.rc-tool-kv-note', focus));
  } else if (parsed && /^update_steps$/i.test(name)) {
    const cl = parseChecklistSteps(parsed);
    if (cl) bodyNodes.push(buildChecklistNode(cl));
  } else if (parsed && /^(?:read_file|view_file|edit_file|write_file|replace_file_content)$/i.test(name)) {
    const filePath = unwrapNestedString(String(parsed.Path || parsed.path || parsed.AbsolutePath || parsed.TargetFile || ''));
    const startLine = parsed.StartLine ?? parsed.startLine;
    const endLine = parsed.EndLine ?? parsed.endLine;
    if (filePath) bodyNodes.push(el('div.rc-tool-kv-mono', `${filePath}${startLine || endLine ? ` (L${startLine || 1}–${endLine || 'EOF'})` : ''}`));
    const targetSnippet = unwrapNestedString(String(parsed.Target || parsed.Replacement || parsed.Content || ''));
    if (targetSnippet) bodyNodes.push(el('pre.rc-pre', targetSnippet.slice(0, 1200)));
  } else if (parsed && /^invoke_subagent$/i.test(name)) {
    const role = unwrapNestedString(String(parsed.Role || parsed.TypeName || ''));
    const prompt = unwrapNestedString(String(parsed.Prompt || ''));
    if (role) bodyNodes.push(el('div.rc-tool-kv-note', `子代理角色：${role}`));
    if (prompt) bodyNodes.push(el('pre.rc-pre', prompt.slice(0, 1600)));
  } else if (parsed) {
    bodyNodes.push(el('pre.rc-pre', JSON.stringify(parsed, null, 2)));
  } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
    bodyNodes.push(el('pre.rc-pre', rawArgs));
  }

  if (outText) bodyNodes.push(el('div.rc-tool-section', el('div.rc-tool-sec-head', el('span', '输出')), el('pre.rc-pre', outText)));
  return bodyNodes;
}

export function buildToolDetailsRow(tc, fallbackText = '', { status = '', stepIdx = null, detailKey = '', cid = '' } = {}) {
  const name = tc?.name || tc?.toolName || 'tool';
  const preview = extractToolPreview(tc, fallbackText);
  const normSt = status ? normalizeStepStatus(status) : null;
  const isActive = Boolean(normSt && isActiveStepLabel(normSt.label));
  const isError = normSt?.label === 'ERROR';

  const summary = el(
    'summary.rc-tool-row-sum',
    isActive ? el('span.rc-pulse.rc-tool-pulse') : null,
    el('span.rc-tool-row-name', name),
    preview ? el('span.rc-tool-row-preview', preview) : null,
    isActive
      ? el('span.rc-pill.rc-tool-status-pill', { 'data-tone': normSt.tone }, normSt.label === 'RUNNING' ? '执行中' : normSt.label)
      : isError
        ? el('span.rc-pill.rc-tool-status-pill', { 'data-tone': 'danger' }, '失败')
        : null,
    stepIdx != null ? el('span.rc-tool-step-idx', `#${stepIdx}`) : null
  );

  return makeTrackedDetails({ className: `rc-tool-row${isActive ? ' is-running' : ''}` }, detailKey, cid, summary, () => {
    const bodyNodes = buildFormattedToolBody(tc, fallbackText);
    return el('div.rc-details-body', ...(bodyNodes.length > 0 ? bodyNodes : [el('span.rc-convo-meta', '无更多参数输出')]));
  });
}

export function renderActivityGroup(stepsBatch, { hideThinkingProse = true, execById = null, planArgsById = null, cid = '', groupKey = '' } = {}) {
  const tools = [];
  const thinkingList = [];
  const seenIds = new Set();

  for (const step of stepsBatch) {
    if (!step) continue;
    const t = String(step.type || '');
    const stepTools = Array.isArray(step.toolCalls) ? step.toolCalls : [];
    if (stepTools.length > 0) {
      for (let ti = 0; ti < stepTools.length; ti++) {
        const tc = stepTools[ti];
        const tcId = String(tc?.id || '');
        if (tcId && seenIds.has(tcId)) continue;
        if (tcId) seenIds.add(tcId);

        let mergedTc = tc;
        let status = step.status || '';
        let stepIdx = step.idx ?? null;
        let fallbackText = stepTools.length === 1 ? step.text || '' : '';

        if ((t === 'PLANNER_RESPONSE' || t === '15') && tcId && execById?.has(tcId)) {
          const ex = execById.get(tcId);
          mergedTc = {
            ...tc,
            name: tc.name || ex.tc?.name || 'tool',
            args: hasUsefulArgs(tc.args) ? tc.args : hasUsefulArgs(ex.tc?.args) ? ex.tc.args : '',
            output: ex.tc?.output || tc.output || '',
          };
          status = ex.status || status;
          stepIdx = ex.stepIdx ?? stepIdx;
          fallbackText = ex.fallbackText || fallbackText;
        } else if (tcId && planArgsById?.has(tcId) && !hasUsefulArgs(tc.args)) {
          const pl = planArgsById.get(tcId);
          mergedTc = { ...tc, name: tc.name || pl.name || 'tool', args: pl.args };
        }
        tools.push({ tc: mergedTc, fallbackText, status, stepIdx, rowKey: `${groupKey}:t:${tcId || `${step.idx ?? 'x'}-${ti}`}` });
      }
    } else if (isToolType(t) && step.text) {
      tools.push({ tc: { name: 'runCommand', args: step.text }, fallbackText: step.text, status: step.status || '', stepIdx: step.idx ?? null, rowKey: `${groupKey}:raw:${step.idx ?? 'x'}` });
    }
    if (!hideThinkingProse && step.thinking && String(step.thinking).trim()) thinkingList.push(String(step.thinking).trim());
  }

  if (tools.length === 0 && thinkingList.length === 0) return null;

  const runningCount = tools.filter((it) => isActiveStepLabel(normalizeStepStatus(it.status).label)).length;
  let summaryText = '';
  if (tools.length > 0) {
    const cats = Array.from(new Set(tools.map((it) => humanizeToolCategory(it.tc?.name || it.tc?.toolName))));
    const verb = runningCount > 0 ? '正在执行' : '已执行';
    if (tools.length === 1) {
      const preview = extractToolPreview(tools[0].tc, tools[0].fallbackText);
      summaryText = preview ? `${verb} ${cats[0]} · ${preview}` : `${verb} 1 项操作 · ${cats[0]}`;
    } else {
      summaryText = `${verb} ${tools.length} 项操作 · ${cats.slice(0, 3).join('、')}${cats.length > 3 ? ' 等' : ''}`;
    }
  } else {
    summaryText = `思考过程 (${thinkingList.reduce((acc, s) => acc + s.length, 0)} 字)`;
  }

  const body = el(
    'div.rc-activity-body',
    ...thinkingList.map((t) => el('pre.rc-pre.rc-activity-thinking', t)),
    ...tools.map((it) => buildToolDetailsRow(it.tc, it.fallbackText, { status: it.status, stepIdx: it.stepIdx, detailKey: it.rowKey, cid }))
  );

  return makeTrackedDetails(
    { className: `rc-activity-group${runningCount > 0 ? ' is-running' : ''}` },
    groupKey,
    cid,
    el(
      'summary.rc-activity-summary',
      runningCount > 0 ? el('span.rc-pulse.rc-tool-pulse') : null,
      el('span', summaryText),
      runningCount > 0 ? el('span.rc-pill.rc-tool-status-pill', { 'data-tone': 'info' }, `${runningCount} 运行中`) : null
    ),
    body
  );
}

export function collectLiveExecutionState({ steps, snap = null, execById, planArgsById, state, convo, cid }) {
  const runningTasks = [];
  const seenTaskKeys = new Set();
  let latestFocus = '';
  let latestChecklist = null;
  const authoritativeActiveSet = Array.isArray(snap?.activeStepIndices)
    ? new Set(snap.activeStepIndices.map((n) => Number(n)).filter((n) => Number.isInteger(n)))
    : null;
  const scanSteps = Array.isArray(steps) ? steps.slice() : [];
  if (Array.isArray(snap?.activeOlderTasks) && snap.activeOlderTasks.length > 0) {
    const existingIdxs = new Set(scanSteps.map((s) => s?.idx).filter((n) => Number.isInteger(n)));
    for (const older of snap.activeOlderTasks) {
      if (older && Number.isInteger(older.idx) && !existingIdxs.has(older.idx)) {
        scanSteps.unshift(older);
      }
    }
  }

  for (const step of scanSteps) {
    if (!step) continue;
    const t = String(step.type || '');
    const stepSt = normalizeStepStatus(step.status).label;
    const isAuthoritativelyActive =
      !authoritativeActiveSet || !Number.isInteger(step.idx) || authoritativeActiveSet.has(step.idx);
    const tcs = Array.isArray(step.toolCalls) ? step.toolCalls : [];

    for (let ti = 0; ti < tcs.length; ti++) {
      const tc = tcs[ti];
      const name = String(tc?.name || tc?.toolName || '').trim();
      const tcId = String(tc?.id || '');
      const mergedArgs = hasUsefulArgs(tc?.args) ? tc.args : (tcId && planArgsById.get(tcId)?.args) || '';
      const parsed = parseToolArgsObject(mergedArgs);

      if (/^update_focus$/i.test(name) && parsed?.focus) {
        const f = unwrapNestedString(String(parsed.focus));
        if (f) latestFocus = f;
      }
      if (/^update_steps$/i.test(name) && parsed) {
        const cl = parseChecklistSteps(parsed);
        if (cl) latestChecklist = cl;
      }

      if (isAuthoritativelyActive && (t === 'TOOL_CALL' || t === 'GENERIC' || t === '132') && (stepSt === 'RUNNING' || stepSt === 'QUEUED')) {
        const dedupKey = tcId || `step:${step.idx}:${ti}`;
        if (!seenTaskKeys.has(dedupKey)) {
          seenTaskKeys.add(dedupKey);
          runningTasks.push({
            key: dedupKey,
            stepIdx: step.idx,
            status: step.status,
            createdAt: step.createdAt || '',
            tc: { ...tc, name: name || 'tool', args: mergedArgs },
            fallbackText: tcs.length === 1 ? step.text || '' : '',
          });
        }
      }
    }

    if (isAuthoritativelyActive && tcs.length === 0 && (t === 'TOOL_CALL' || t === 'GENERIC' || t === '132') && (stepSt === 'RUNNING' || stepSt === 'QUEUED')) {
      const dedupKey = `raw:${step.idx}`;
      if (!seenTaskKeys.has(dedupKey)) {
        seenTaskKeys.add(dedupKey);
        runningTasks.push({
          key: dedupKey,
          stepIdx: step.idx,
          status: step.status,
          createdAt: step.createdAt || '',
          tc: { name: 'runCommand', args: step.text || '' },
          fallbackText: step.text || '',
        });
      }
    }
  }

  const runningSubagents = [];
  const seenSubIds = new Set();
  if (Array.isArray(convo?.runningSubagents)) {
    for (const sub of convo.runningSubagents) {
      if (sub?.id && !seenSubIds.has(sub.id)) {
        seenSubIds.add(sub.id);
        runningSubagents.push(sub);
      }
    }
  }
  if (Array.isArray(state?.conversations)) {
    for (const c of state.conversations) {
      if (c && c.parentConversationId === cid && isRunningStatus(c.status) && !seenSubIds.has(c.id)) {
        seenSubIds.add(c.id);
        runningSubagents.push({
          id: c.id,
          title: c.title || c.summary || c.id.slice(0, 8),
          status: c.status,
          stepCount: c.stepCount || 0,
        });
      }
    }
  }

  return { runningTasks, runningSubagents, latestFocus, latestChecklist };
}

export function renderLiveExecutionPanel({
  cid,
  isLiveRunning,
  backgroundRunning = false,
  lastToolCategory,
  runningTasks,
  runningSubagents,
  latestFocus,
  latestChecklist,
  onSelectConversation,
}) {
  const activeCount = runningTasks.length + runningSubagents.length;
  const hasChecklist = Boolean(latestChecklist && latestChecklist.items.length > 0);
  const hasDetails = activeCount > 0 || Boolean(latestFocus) || hasChecklist;
  if (!isLiveRunning && !backgroundRunning && activeCount === 0) return null;

  let headline = '';
  if (!isLiveRunning && (activeCount > 0 || backgroundRunning)) {
    headline = activeCount > 0 ? `后台运行中 · ${activeCount} 个任务` : '后台任务运行中';
  } else if (activeCount > 0) {
    headline = `正在执行 ${activeCount} 个任务`;
  } else if (lastToolCategory) {
    headline = `正在执行中 · ${lastToolCategory}`;
  } else {
    headline = '正在执行中，等待宿主返回步骤…';
  }

  const subHint = latestFocus
    ? latestFocus
    : hasChecklist
      ? `进度 ${latestChecklist.done}/${latestChecklist.total}`
      : '';

  if (!hasDetails) {
    return el('div.rc-live-status-row', el('span.rc-pulse'), el('span.rc-live-status-text', headline));
  }

  const body = el(
    'div.rc-live-tasks-body',
    latestFocus ? el('div.rc-live-focus-row', el('span.rc-live-focus-label', '当前焦点'), el('span.rc-live-focus-text', latestFocus)) : null,
    runningTasks.length > 0
      ? el(
          'div.rc-live-task-list',
          ...runningTasks.map((task) => {
            const cat = humanizeToolCategory(task.tc?.name);
            const preview = extractToolPreview(task.tc, task.fallbackText) || task.tc?.name || '执行中';
            return makeTrackedDetails(
              { className: 'rc-live-task-item' },
              `live-task:${task.key}`,
              cid,
              el(
                'summary.rc-live-task-sum',
                el('span.rc-pulse.rc-tool-pulse'),
                el('span.rc-pill.rc-live-task-cat', { 'data-tone': 'info' }, cat),
                el('span.rc-live-task-title', preview),
                task.stepIdx != null ? el('span.rc-tool-step-idx', `#${task.stepIdx}`) : null,
                task.createdAt ? el('span.rc-step-time', formatTime(task.createdAt)) : null
              ),
              () => {
                const detailNodes = buildFormattedToolBody(task.tc, task.fallbackText);
                return el('div.rc-live-task-detail', ...(detailNodes.length > 0 ? detailNodes : [el('span.rc-convo-meta', '任务正在后台运行，等待输出…')]));
              }
            );
          })
        )
      : null,
    runningSubagents.length > 0
      ? el(
          'div.rc-live-sub-list',
          ...runningSubagents.map((sub) =>
            el(
              'div.rc-live-sub-row',
              el('span.rc-pulse.rc-tool-pulse'),
              el('span.rc-pill', { 'data-tone': 'info' }, '子代理'),
              el('span.rc-live-task-title', sub.title || sub.id.slice(0, 8)),
              el('span.rc-convo-meta', `${sub.stepCount ?? 0} 步`),
              btn('rc-btn is-sm', '跟踪', () => onSelectConversation?.(sub.id))
            )
          )
        )
      : null,
    hasChecklist
      ? el(
          'div.rc-live-checklist-wrap',
          el('div.rc-live-checklist-head', el('span', '执行进度清单'), el('span.rc-pill', { 'data-tone': 'info' }, `${latestChecklist.done}/${latestChecklist.total}`)),
          buildChecklistNode(latestChecklist)
        )
      : null
  );

  return makeTrackedDetails(
    { className: 'rc-live-tasks-panel' },
    'live-tasks-panel',
    cid,
    el(
      'summary.rc-live-tasks-summary',
      el('span.rc-live-tasks-sum-left', el('span.rc-pulse'), el('span.rc-live-tasks-headline', headline), subHint ? el('span.rc-live-tasks-sub', subHint) : null),
      el(
        'span.rc-live-tasks-sum-right',
        activeCount > 0 ? el('span.rc-pill', { 'data-tone': 'info' }, `${activeCount} 项详情`) : el('span.rc-live-tasks-toggle-hint', '详情'),
        el('span.rc-live-tasks-chevron', '▸')
      )
    ),
    body
  );
}
