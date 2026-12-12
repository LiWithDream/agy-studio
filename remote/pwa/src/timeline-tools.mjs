/**
 * AGY Studio Remote PWA — Activity Groups, Tool Call Formatting & Live Execution Panel
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import {
  appendNodes,
  copyTextWithFeedback,
  el,
  formatTime,
  isSubagentActive,
  normalizeStepStatus,
  toRunningSubagent,
} from './ui-helpers.mjs';
import { commandBody, commandPreview, commandSummary } from './codex-command.mjs';

const TOOL_CATEGORY_LABELS = [
  [/^(?:read_file|view_file|viewFile|view_file_outline|view_code_item|read_resource)$/i, '读取'],
  [/^(?:edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|codeAction)$/i, '代码编辑'],
  [/^(?:run_command|runCommand|commandExecution|command_status|send_command_input|manage_task)$/i, '命令'],
  [/^fileChange$/, '文件修改'],
  [/^webSearch$/, '网页搜索'],
  [/^(?:mcpToolCall|dynamicToolCall)$/, '工具调用'],
  [/^(?:collabAgentToolCall|subAgentActivity)$/, '协作'],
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

function unwrapNestedString(val) {
  if (typeof val !== 'string') return '';
  let s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const unq = JSON.parse(s);
      if (typeof unq === 'string') s = unq.trim();
    } catch {}
  }
  return s;
}

function parseToolArgsObject(rawArgs) {
  if (!rawArgs) return null;
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs !== 'string') return null;
  const trimmed = rawArgs.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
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

function parseChecklistSteps(parsed) {
  const rawSteps = parsed?.steps ?? parsed?.Steps;
  let arr = Array.isArray(rawSteps) ? rawSteps : null;
  if (!arr && typeof rawSteps === 'string') {
    try {
      const dec = JSON.parse(rawSteps);
      if (Array.isArray(dec)) arr = dec;
    } catch {}
  }
  if (!arr || arr.length === 0) return null;
  const items = [];
  for (const s of arr) {
    if (!s || typeof s !== 'object') continue;
    const title = unwrapNestedString(String(s.title || s.Title || '')).trim();
    const status = unwrapNestedString(String(s.status || s.Status || 'pending')).toLowerCase();
    if (title) items.push({ title, status });
  }
  if (items.length === 0) return null;
  const done = items.filter((x) => x.status === 'done').length;
  const inProgress = items.filter((x) => x.status === 'in_progress').length;
  return { items, done, inProgress, total: items.length };
}

function extractToolPreview(tc, fallbackText = '') {
  const name = String(tc?.name || tc?.toolName || '').trim();
  const parsed = parseToolArgsObject(tc?.args ?? tc?.arguments ?? tc?.argumentsJson ?? '');
  if (name === 'commandExecution') return commandPreview(parsed?.command);
  if (parsed) {
    if (/^update_steps$/i.test(name)) {
      const cl = parseChecklistSteps(parsed);
      if (cl) {
        const active = cl.items.find((x) => x.status === 'in_progress');
        return active ? `${cl.done}/${cl.total} · ${active.title}`.slice(0, 72) : `已完成 ${cl.done}/${cl.total} 项`;
      }
    }
    if (/^invoke_subagent$/i.test(name)) {
      const role = unwrapNestedString(String(parsed.Role || parsed.role || parsed.TypeName || ''));
      const prompt = unwrapNestedString(String(parsed.Prompt || parsed.prompt || ''));
      const combined = [role, prompt].filter(Boolean).join(' · ');
      if (combined) return combined.slice(0, 72);
    }
    const candidate =
      parsed.toolSummary ||
      parsed.focus ||
      parsed.CommandLine ||
      parsed.commandLine ||
      parsed.command ||
      parsed.Path ||
      parsed.path ||
      parsed.AbsolutePath ||
      parsed.TargetFile ||
      parsed.Query ||
      parsed.query ||
      parsed.Description ||
      parsed.Prompt ||
      parsed.Action ||
      '';
    if (typeof candidate === 'string' && candidate.trim()) {
      const unq = unwrapNestedString(candidate);
      if (unq) {
        if (/path|file/i.test(Object.keys(parsed).find((k) => parsed[k] === candidate) || '') || /^[A-Za-z]:[\\/]|^\//.test(unq)) {
          return shortenDisplayPath(unq).slice(0, 72);
        }
        return unq.split('\n')[0].slice(0, 72);
      }
    }
  }
  const direct = unwrapNestedString(String(fallbackText || ''));
  if (direct) return direct.split('\n')[0].slice(0, 72);
  const rawArgs = tc?.args ?? tc?.arguments ?? tc?.argumentsJson ?? '';
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed && trimmed !== '{}' && trimmed !== 'null' && trimmed !== '[]') {
      return trimmed.split('\n')[0].slice(0, 72);
    }
  }
  return '';
}

export function isInternalSystemStep(step) {
  const t = String(step?.type || '');
  return t === 'SYSTEM_MESSAGE' || t === '101';
}

export function isActivityStep(step) {
  if (Array.isArray(step?.images) && step.images.length > 0) return false;
  if (step?.codexKind === 'userInputResponse' && Array.isArray(step?.codexAnsweredQuestions) && step.codexAnsweredQuestions.length > 0) {
    return false;
  }
  const t = String(step?.type || '');
  if (t === 'TOOL_CALL' || t === 'GENERIC' || t === '132') {
    return !step?.error || (Array.isArray(step?.toolCalls) && step.toolCalls.length > 0);
  }
  if (t === 'PLANNER_RESPONSE' || t === '15') {
    const hasVisibleText = Boolean(String(step?.text || '').trim());
    return !hasVisibleText && !step?.error;
  }
  return false;
}

export function isThinkingOnlyStep(step) {
  if (!step) return false;
  if (step.codexKind === 'reasoning') return true;
  const t = String(step.type || '');
  return Boolean(
    (t === 'TOOL_CALL' || t === 'GENERIC' || t === '132') &&
      !(Array.isArray(step.toolCalls) && step.toolCalls.length > 0) &&
      !String(step.text || '').trim() &&
      Boolean(String(step.thinking || '').trim())
  );
}

export function isVisibleActivityStep(step, hideThinkingProse = true) {
  if (!step || !isActivityStep(step)) return false;
  if (Array.isArray(step.toolCalls) && step.toolCalls.length > 0) return true;
  const t = String(step.type || '');
  if ((t === 'TOOL_CALL' || t === 'GENERIC' || t === '132') && String(step.text || '').trim()) {
    return true;
  }
  if (!hideThinkingProse && String(step.thinking || '').trim()) {
    return true;
  }
  return false;
}

function hasUsefulArgs(raw) {
  if (!raw) return false;
  if (typeof raw === 'object') return Object.keys(raw).length > 0;
  const s = String(raw).trim();
  return Boolean(s && s !== '{}' && s !== 'null' && s !== '[]');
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
    } else if (t === 'TOOL_CALL' || t === 'GENERIC' || t === '132') {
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
    'div',
    { className: 'rc-checklist' },
    ...cl.items.map((item) => {
      const icon =
        item.status === 'done'
          ? '✓'
          : item.status === 'in_progress'
            ? '●'
            : item.status === 'failed'
              ? '✕'
              : item.status === 'skipped'
                ? '–'
                : '○';
      return el(
        'div',
        { className: 'rc-checklist-item', 'data-status': item.status },
        el('span', { className: 'rc-checklist-icon', text: icon }),
        el('span', { className: 'rc-checklist-text', text: item.title })
      );
    })
  );
}

function buildFormattedToolBody(tc, fallbackText = '') {
  const name = String(tc?.name || tc?.toolName || 'tool').trim();
  const rawArgs = tc?.args ?? tc?.arguments ?? tc?.argumentsJson ?? '';
  const parsed = parseToolArgsObject(rawArgs);
  if (name === 'commandExecution') return [commandBody({ ...tc, args: parsed || { command: rawArgs } })];
  const outText =
    typeof tc?.output === 'string' ? tc.output : tc?.output ? JSON.stringify(tc.output, null, 2) : '';
  const bodyNodes = [];

  if (parsed && /^(?:run_command|runCommand)$/i.test(name)) {
    const cmd = unwrapNestedString(String(parsed.CommandLine || parsed.commandLine || parsed.command || fallbackText || ''));
    const summary = unwrapNestedString(String(parsed.toolSummary || ''));
    const metaTags = [];
    if (parsed.IsDaemon === true || parsed.IsDaemon === 'true') metaTags.push('后台守护');
    if (parsed.NotificationTimeoutSeconds) metaTags.push(`超时 ${parsed.NotificationTimeoutSeconds}s`);
    if (summary && summary !== cmd) {
      bodyNodes.push(el('div', { className: 'rc-tool-kv-note', text: summary }));
    }
    if (metaTags.length > 0) {
      bodyNodes.push(
        el('div', { className: 'rc-tool-tags' }, ...metaTags.map((t) => el('span', { className: 'rc-pill', 'data-tone': 'info', text: t })))
      );
    }
    if (cmd) {
      const copyBtn = el('button', {
        type: 'button',
        className: 'rc-code-copy',
        text: '复制',
        onClick: () => copyTextWithFeedback(copyBtn, cmd),
      });
      bodyNodes.push(
        el(
          'div',
          { className: 'rc-tool-section' },
          el('div', { className: 'rc-tool-sec-head' }, el('span', { text: '命令' }), copyBtn),
          el('pre', { className: 'rc-pre', text: cmd })
        )
      );
    }
  } else if (parsed && /^update_focus$/i.test(name)) {
    const focus = unwrapNestedString(String(parsed.focus || fallbackText || ''));
    if (focus) bodyNodes.push(el('div', { className: 'rc-tool-kv-note', text: focus }));
  } else if (parsed && /^update_steps$/i.test(name)) {
    const cl = parseChecklistSteps(parsed);
    if (cl) bodyNodes.push(buildChecklistNode(cl));
  } else if (parsed && /^(?:read_file|view_file|edit_file|write_file|replace_file_content)$/i.test(name)) {
    const filePath = unwrapNestedString(String(parsed.Path || parsed.path || parsed.AbsolutePath || parsed.TargetFile || ''));
    const startLine = parsed.StartLine ?? parsed.startLine;
    const endLine = parsed.EndLine ?? parsed.endLine;
    if (filePath) {
      const rangeStr = startLine || endLine ? ` (L${startLine || 1}–${endLine || 'EOF'})` : '';
      bodyNodes.push(el('div', { className: 'rc-tool-kv-mono', text: `${filePath}${rangeStr}` }));
    }
    const targetSnippet = unwrapNestedString(String(parsed.Target || parsed.Replacement || parsed.Content || ''));
    if (targetSnippet) {
      bodyNodes.push(el('pre', { className: 'rc-pre', text: targetSnippet.slice(0, 1200) }));
    }
  } else if (parsed && /^invoke_subagent$/i.test(name)) {
    const role = unwrapNestedString(String(parsed.Role || parsed.TypeName || ''));
    const prompt = unwrapNestedString(String(parsed.Prompt || ''));
    if (role) bodyNodes.push(el('div', { className: 'rc-tool-kv-note', text: `子代理角色：${role}` }));
    if (prompt) bodyNodes.push(el('pre', { className: 'rc-pre', text: prompt.slice(0, 1600) }));
  } else if (parsed) {
    bodyNodes.push(el('pre', { className: 'rc-pre', text: JSON.stringify(parsed, null, 2) }));
  } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
    bodyNodes.push(el('pre', { className: 'rc-pre', text: rawArgs }));
  }

  if (outText) {
    bodyNodes.push(
      el(
        'div',
        { className: 'rc-tool-section' },
        el('div', { className: 'rc-tool-sec-head' }, el('span', { text: '输出' })),
        el('pre', { className: 'rc-pre', text: outText })
      )
    );
  }
  return bodyNodes;
}

export function buildToolDetailsRow(tc, fallbackText = '', { status = '', stepIdx = null, detailKey = '', cid = '' } = {}) {
  const name = tc?.name || tc?.toolName || 'tool';
  const preview = extractToolPreview(tc, fallbackText);
  const normSt = status ? normalizeStepStatus(status) : null;
  const isActive = normSt && (normSt.label === 'RUNNING' || normSt.label === 'QUEUED' || normSt.label === 'WAITING');
  const isError = normSt && normSt.label === 'ERROR';

  const summary = el(
    'summary',
    { className: 'rc-tool-row-sum' },
    isActive ? el('span', { className: 'rc-pulse rc-tool-pulse' }) : null,
    el('span', { className: 'rc-tool-row-name', text: name === 'commandExecution' ? '命令' : name }),
    preview ? el('span', { className: 'rc-tool-row-preview', text: preview }) : null,
    isActive
      ? el('span', { className: 'rc-pill rc-tool-status-pill', 'data-tone': normSt.tone, text: normSt.label === 'RUNNING' ? '执行中' : normSt.label })
      : isError
        ? el('span', { className: 'rc-pill rc-tool-status-pill', 'data-tone': 'danger', text: '失败' })
        : null,
    stepIdx != null ? el('span', { className: 'rc-tool-step-idx', text: `#${stepIdx}` }) : null
  );

  return makeTrackedDetails(
    { className: `rc-tool-row${isActive ? ' is-running' : ''}` },
    detailKey,
    cid,
    summary,
    () => {
      const bodyNodes = buildFormattedToolBody(tc, fallbackText);
      return bodyNodes.length > 0
        ? el('div', { className: 'rc-details-body' }, ...bodyNodes)
        : el('div', { className: 'rc-details-body' }, el('span', { className: 'rc-convo-meta', text: '无更多参数输出' }));
    }
  );
}

function renderCommandGroup(tools, groupKey, cid, running) {
  for (const item of tools) {
    if (item.tc.name === 'commandExecution') {
      const raw = item.tc.args;
      if (typeof raw === 'string') item.tc = { ...item.tc, args: parseToolArgsObject(raw) || { command: raw } };
    } else {
      item.toolLabel = [humanizeToolCategory(item.tc.name), extractToolPreview(item.tc)].filter(Boolean).join(' · ');
    }
  }
  const single = tools.length === 1;
  const className = 'rc-activity-group rc-cmd-group' + (running ? ' is-running' : '') + (single ? ' rc-tool-row' : '');
  const body = single ? () => commandBody(tools[0].tc) : el('div', { className: 'rc-cmd-list' },
    ...tools.map((item, i) => makeTrackedDetails({ className: 'rc-tool-row' }, item.rowKey, cid,
      commandSummary([item], i), () => item.toolLabel
        ? el('div', { className: 'rc-details-body' }, ...buildFormattedToolBody(item.tc, item.fallbackText))
        : commandBody(item.tc))));
  return makeTrackedDetails({ className }, groupKey, cid, commandSummary(tools), body);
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
        if (!tc) continue;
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
    } else if ((t === 'TOOL_CALL' || t === 'GENERIC' || t === '132') && step.text) {
      tools.push({
        tc: { name: 'runCommand', args: step.text },
        fallbackText: step.text,
        status: step.status || '',
        stepIdx: step.idx ?? null,
        rowKey: `${groupKey}:raw:${step.idx ?? 'x'}`,
      });
    }
    if (!hideThinkingProse && step.thinking && String(step.thinking).trim()) {
      thinkingList.push(String(step.thinking).trim());
    }
  }

  if (tools.length === 0 && thinkingList.length === 0) {
    return null;
  }

  const runningCount = tools.filter((it) => {
    const st = normalizeStepStatus(it.status).label;
    return st === 'RUNNING' || st === 'QUEUED' || st === 'WAITING';
  }).length;
  const thinkingRunning =
    tools.length === 0 &&
    thinkingList.length > 0 &&
    stepsBatch.some((s) => ['RUNNING', 'QUEUED', 'WAITING'].includes(normalizeStepStatus(s?.status).label));
  const isGroupRunning = runningCount > 0 || thinkingRunning;
  if (!thinkingList.length && tools.some(({ tc }) => tc?.name === 'commandExecution')) {
    return renderCommandGroup(tools, groupKey, cid, isGroupRunning);
  }

  let summaryText = '';
  if (tools.length > 0) {
    const cats = [];
    const seen = new Set();
    for (const item of tools) {
      const cat = humanizeToolCategory(item.tc?.name || item.tc?.toolName);
      if (!seen.has(cat)) {
        seen.add(cat);
        cats.push(cat);
      }
    }
    const verb = runningCount > 0 ? '正在执行' : '已执行';
    if (tools.length === 1) {
      const preview = extractToolPreview(tools[0].tc, tools[0].fallbackText);
      summaryText = preview ? `${verb} ${cats[0]} · ${preview}` : `${verb} 1 项操作 · ${cats[0]}`;
    } else {
      const catSummary = cats.slice(0, 3).join('、') + (cats.length > 3 ? ' 等' : '');
      summaryText = `${verb} ${tools.length} 项操作 · ${catSummary}`;
    }
  } else {
    const totalChars = thinkingList.reduce((acc, s) => acc + s.length, 0);
    summaryText = thinkingRunning ? `正在思考… (${totalChars} 字)` : `思考过程 (${totalChars} 字)`;
  }

  const body = el('div', { className: 'rc-activity-body' });
  for (const t of thinkingList) {
    body.appendChild(el('pre', { className: 'rc-pre rc-activity-thinking', text: t }));
  }
  for (const item of tools) {
    body.appendChild(
      buildToolDetailsRow(item.tc, item.fallbackText, {
        status: item.status,
        stepIdx: item.stepIdx,
        detailKey: item.rowKey,
        cid,
      })
    );
  }

  return makeTrackedDetails(
    { className: `rc-activity-group${isGroupRunning ? ' is-running' : ''}` },
    groupKey,
    cid,
    el(
      'summary',
      { className: 'rc-activity-summary' },
      isGroupRunning ? el('span', { className: 'rc-pulse rc-tool-pulse' }) : null,
      el('span', { text: summaryText }),
      runningCount > 0 ? el('span', { className: 'rc-pill rc-tool-status-pill', 'data-tone': 'info', text: `${runningCount} 运行中` }) : null
    ),
    body
  );
}

export function collectLiveExecutionState({ steps, snap = null, execById, planArgsById, state, convo, cid }) {
  const runningTasks = [];
  const seenTaskKeys = new Set();
  const codex = state?.activeEngine === 'codex';
  if (codex && Array.isArray(convo?.backgroundTasks)) {
    for (const task of convo.backgroundTasks) {
      if (!task?.id || !task.title || seenTaskKeys.has(task.id)) continue;
      seenTaskKeys.add(task.id);
      runningTasks.push({ key: task.id, terminalTitle: task.title });
    }
  }
  let latestFocus = '';
  let latestChecklist = null;
  let isThinking = false;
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
    const liveTool =
      (!codex || convo?.turnActive !== false) &&
      isAuthoritativelyActive &&
      (t === 'TOOL_CALL' || t === 'GENERIC' || t === '132') &&
      (stepSt === 'RUNNING' || stepSt === 'QUEUED');
    if (liveTool && isThinkingOnlyStep(step)) {
      isThinking = true;
      continue;
    }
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

      if (liveTool) {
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

    if (liveTool && tcs.length === 0) {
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

  const convoById = new Map();
  for (const c of Array.isArray(state?.conversations) ? state.conversations : []) {
    if (c?.id) convoById.set(c.id, c);
  }
  const runningSubagents = [];
  const seenSubIds = new Set();
  if (Array.isArray(convo?.runningSubagents)) {
    for (const sub of convo.runningSubagents) {
      if (!sub?.id || seenSubIds.has(sub.id)) continue;
      const liveChild = convoById.get(sub.id);
      if (liveChild && !isSubagentActive(liveChild)) continue;
      seenSubIds.add(sub.id);
      runningSubagents.push(liveChild ? toRunningSubagent(liveChild, sub.title || liveChild.id.slice(0, 8)) : sub);
    }
  }
  for (const c of convoById.values()) {
    if (c.parentConversationId === cid && isSubagentActive(c) && !seenSubIds.has(c.id)) {
      seenSubIds.add(c.id);
      runningSubagents.push(toRunningSubagent(c, c.id.slice(0, 8)));
    }
  }

  return { runningTasks, runningSubagents, latestFocus, latestChecklist, isThinking };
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
  isThinking = false,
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
  } else if (isThinking) {
    headline = '正在思考…';
  } else if (lastToolCategory) {
    headline = `正在执行中 · ${lastToolCategory}`;
  } else {
    headline = '正在执行中，等待宿主返回步骤…';
  }

  const subagentOnlyBg = !isLiveRunning && runningTasks.length === 0 && runningSubagents.length > 0;
  const subHint = runningTasks[0]?.terminalTitle || (subagentOnlyBg
    ? runningSubagents[0]?.title || ''
    : latestFocus
      ? latestFocus
      : hasChecklist
        ? `进度 ${latestChecklist.done}/${latestChecklist.total}`
        : '');

  if (!hasDetails) {
    return el(
      'div',
      { className: 'rc-live-status-row' },
      el('span', { className: 'rc-pulse' }),
      el('span', { className: 'rc-live-status-text', text: headline })
    );
  }

  const body = el('div', { className: 'rc-live-tasks-body' });

  if (latestFocus && !subagentOnlyBg) {
    body.appendChild(
      el(
        'div',
        { className: 'rc-live-focus-row' },
        el('span', { className: 'rc-live-focus-label', text: '当前焦点' }),
        el('span', { className: 'rc-live-focus-text', text: latestFocus })
      )
    );
  }

  if (runningTasks.length > 0) {
    const taskListEl = el('div', { className: 'rc-live-task-list' });
    for (const task of runningTasks) {
      if (task.terminalTitle) {
        taskListEl.appendChild(el('div', { className: 'rc-live-task-sum' },
          el('span', { className: 'rc-pulse rc-tool-pulse' }),
          el('span', { className: 'rc-pill rc-live-task-cat', 'data-tone': 'info', text: '后台' }),
          el('span', { className: 'rc-live-task-title', text: task.terminalTitle })
        ));
        continue;
      }
      const cat = humanizeToolCategory(task.tc?.name);
      const preview = extractToolPreview(task.tc, task.fallbackText) || cat;
      const taskKey = `live-task:${task.key}`;
      taskListEl.appendChild(
        makeTrackedDetails(
          { className: 'rc-live-task-item' },
          taskKey,
          cid,
          el(
            'summary',
            { className: 'rc-live-task-sum' },
            el('span', { className: 'rc-pulse rc-tool-pulse' }),
            el('span', { className: 'rc-pill rc-live-task-cat', 'data-tone': 'info', text: cat }),
            el('span', { className: 'rc-live-task-title', text: preview }),
            task.stepIdx != null ? el('span', { className: 'rc-tool-step-idx', text: `#${task.stepIdx}` }) : null,
            task.createdAt ? el('span', { className: 'rc-step-time', text: formatTime(task.createdAt) }) : null
          ),
          () => {
            const detailNodes = buildFormattedToolBody(task.tc, task.fallbackText);
            return el(
              'div',
              { className: 'rc-live-task-detail' },
              ...(detailNodes.length > 0
                ? detailNodes
                : [el('span', { className: 'rc-convo-meta', text: '任务正在后台运行，等待输出…' })])
            );
          }
        )
      );
    }
    body.appendChild(taskListEl);
  }

  if (runningSubagents.length > 0) {
    const subWrap = el('div', { className: 'rc-live-sub-list' });
    for (const sub of runningSubagents) {
      subWrap.appendChild(
        el(
          'div',
          { className: 'rc-live-sub-row' },
          el('span', { className: 'rc-pulse rc-tool-pulse' }),
          el('span', { className: 'rc-pill', 'data-tone': 'info', text: '子代理' }),
          el('span', { className: 'rc-live-task-title', text: sub.title || sub.id.slice(0, 8) }),
          el('span', { className: 'rc-convo-meta', text: `${sub.stepCount ?? 0} 步` }),
          el('button', {
            type: 'button',
            className: 'rc-btn is-sm',
            text: '跟踪',
            onClick: () => onSelectConversation?.(sub.id),
          })
        )
      );
    }
    body.appendChild(subWrap);
  }

  if (hasChecklist) {
    body.appendChild(
      el(
        'div',
        { className: 'rc-live-checklist-wrap' },
        el(
          'div',
          { className: 'rc-live-checklist-head' },
          el('span', { text: '执行进度清单' }),
          el('span', { className: 'rc-pill', 'data-tone': 'info', text: `${latestChecklist.done}/${latestChecklist.total}` })
        ),
        buildChecklistNode(latestChecklist)
      )
    );
  }

  return makeTrackedDetails(
    { className: 'rc-live-tasks-panel' },
    'live-tasks-panel',
    cid,
    el(
      'summary',
      { className: 'rc-live-tasks-summary' },
      el(
        'span',
        { className: 'rc-live-tasks-sum-left' },
        el('span', { className: 'rc-pulse' }),
        el('span', { className: 'rc-live-tasks-headline', text: headline }),
        subHint ? el('span', { className: 'rc-live-tasks-sub', text: subHint }) : null
      ),
      el(
        'span',
        { className: 'rc-live-tasks-sum-right' },
        activeCount > 0
          ? el('span', { className: 'rc-pill', 'data-tone': 'info', text: `${activeCount} 项详情` })
          : el('span', { className: 'rc-live-tasks-toggle-hint', text: '详情' }),
        el('span', { className: 'rc-live-tasks-chevron', text: '▸' })
      )
    ),
    body
  );
}
