/**
 * Orchestrator Plan/Execute Phase Markers & Click-to-Preview Plan Drawer
 * (`desktop/modules/plan-mode-markers.mjs`):
 * - Single-observer MagaKernel citizen (zero standalone MutationObserver).
 * - Renders explicit `[data-maga-own="1"]` phase transition strips outside
 *   `tool-group-collapsible` / collapsed `worked-for-collapsible` wrappers.
 * - Supports click-to-preview pure-DOM Markdown drawer for `exit_plan_mode` plans
 *   and `enter_plan_mode` hand-back reports.
 * - Merges the active Plan/Execute phase indicator into the model selector capsule
 *   (`#agy-capsule-picker-host`) while running, auto-hiding when idle, with floating
 *   plan preview popover (`#agy-plan-preview-popover`).
 */
import { getMainComposerBox, makeOwnEl } from '../core/composer-dom.mjs';
import {
  markOwn, setAttr, setLeafText, appendNode, bindEvent, dropAttr, elementById, findOne, newElement, pageElement,
  pageElements, readAttr, rectOf, stopEvent, unbindEvent, writeAttr, ATTR_AG_I18N_IGNORE, ATTR_ARIA_EXPANDED,
  ATTR_ARIA_LABEL, ATTR_NO_DRAG, ATTR_SIG, SEL_BUTTON_MODEL_SELECTOR_TRIGGER,
  UI_AGY_CAPSULE_PICKER_HOST, UI_AGY_PLAN_PREVIEW_POPOVER,
} from '../core/dom.mjs';
import {
  getActiveRouteCid, isComposerRunning, isHandoffBusy, isZhUi, visitHostFibers, hasDocument, hasWindow, isArray,
  isCallable, trimText,
} from '../core/env.mjs';
import { findTrajectorySlice, isTrajectorySliceAtTail } from '../core/trajectory-reader.mjs';
import { copyTextToClipboard, rpcReady, setBoundedMapEntry } from '../core/ui-helpers.mjs';
import { h, svgEl, text } from '../../studio/shared/dom-kit.mjs';
import {
  buildPlanDigestCacheKey, deriveOrchestratorPhaseState, extractPlanModeEventsFromSteps,
  parseMarkdownPreviewBlocks, shouldAutoDigestToZh,
} from '../../studio/shared/plan-mode-parse.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';

const TOOL_GROUP_BTN_SEL = 'button[data-testid="tool-group-collapsible"]';
const WORKED_COLLAPSED_BTN_SEL = 'button[data-testid="worked-for-collapsible"][aria-expanded="false"]';
const ORCH_LABEL_RE = /^(?:Select model,\s*current:\s*)?(?:Orchestrator\b|编排器)/i;

const ICON_PATHS = {
  plan: [
    ['circle', { cx: '8', cy: '8', r: '6' }],
    ['polygon', { points: '10.6,5.4 9.1,9.1 5.4,10.6 6.9,6.9' }],
  ],
  exec: [
    ['path', { d: 'M9 1.8L3.6 9h4.2L7 14.2 12.4 7H8.2L9 1.8z' }],
  ],
  chevron: [
    ['path', { d: 'M4.5 6.25L8 9.75l3.5-3.5' }],
  ],
  disclosure: [
    ['polygon', { points: '5.5,3.5 11.5,8 5.5,12.5', fill: 'currentColor', stroke: 'none' }],
  ],
  copy: [
    ['rect', { x: '5.5', y: '5.5', width: '7.5', height: '7.5', rx: '1.4' }],
    ['path', { d: 'M3.5 10.5H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h6.5a1 1 0 0 1 1 1v.5' }],
  ],
  jump: [
    ['path', { d: 'M8 3v10M4.5 9.5L8 13l3.5-3.5' }],
  ],
  close: [
    ['path', { d: 'M4.5 4.5l7 7M11.5 4.5l-7 7' }],
  ],
  refresh: [
    ['path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.35-3.6M13.5 2.5v2.9h-2.9' }],
  ],
};

function createIconSvg(kind, { size = 13, className = 'agy-pm-svg', doc = hasDocument() ? document : null } = {}) {
  if (!doc || !isCallable(doc.createElementNS)) return null;
  const shapes = ICON_PATHS[kind] || ICON_PATHS.plan;
  return markOwn(
    svgEl(
      'svg',
      {
        doc, className, width: String(size), height: String(size), viewBox: '0 0 16 16',
        fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5',
        'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
      },
      shapes.map(([tag, attrs]) => svgEl(tag, { doc, ...attrs }))
    )
  );
}

function appendInlineRuns(parent, runs, doc) {
  for (let i = 0; i < runs.length; i += 1) {
    const r = runs[i];
    if (!r || !r.text) continue;
    if (r.kind === 'code') appendNode(parent, markOwn(h('code', { doc, className: 'agy-pm-md-code' }, r.text)));
    else if (r.kind === 'strong') appendNode(parent, markOwn(h('strong', { doc, className: 'agy-pm-md-strong' }, r.text)));
    else appendNode(parent, text(r.text, doc));
  }
}

export function renderMarkdownPreviewNodes(rawText, doc = hasDocument() ? document : null) {
  if (!doc) return [];
  const blocks = parseMarkdownPreviewBlocks(rawText);
  const nodes = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b.type === 'heading') {
      const tag = b.level === 1 ? 'h4' : b.level === 2 ? 'h5' : 'h6';
      const el = markOwn(h(tag, { doc, className: `agy-pm-md-h agy-pm-md-h${b.level}` }));
      appendInlineRuns(el, b.runs, doc);
      nodes.push(el);
    } else if (b.type === 'code') {
      const pre = markOwn(h('pre', { doc, className: 'agy-pm-md-pre' }, markOwn(h('code', { doc }, b.text))));
      nodes.push(pre);
    } else if (b.type === 'quote') {
      const q = markOwn(h('blockquote', { doc, className: 'agy-pm-md-quote' }));
      for (let j = 0; j < b.lines.length; j += 1) {
        const lineEl = markOwn(h('p', { doc, className: 'agy-pm-md-quote-line' }));
        appendInlineRuns(lineEl, b.lines[j].runs, doc);
        appendNode(q, lineEl);
      }
      nodes.push(q);
    } else if (b.type === 'list') {
      const listClass = b.ordered ? 'agy-pm-md-list agy-pm-md-ol' : 'agy-pm-md-list agy-pm-md-ul';
      const listEl = markOwn(h(b.ordered ? 'ol' : 'ul', { doc, className: listClass }));
      for (let j = 0; j < b.items.length; j += 1) {
        const li = markOwn(h('li', { doc, className: 'agy-pm-md-li' }));
        appendInlineRuns(li, b.items[j].runs, doc);
        appendNode(listEl, li);
      }
      nodes.push(listEl);
    } else if (b.type === 'paragraph') {
      const p = markOwn(h('p', { doc, className: 'agy-pm-md-p' }));
      appendInlineRuns(p, b.runs, doc);
      nodes.push(p);
    }
  }
  return nodes;
}

export function findPlanModeEventsForButton(btn, { workedFallback = false } = {}) {
  if (!btn) return [];
  try {
    const steps = workedFallback
      ? visitHostFibers(8, (f) => (isArray(f.memoizedProps?.segment?.steps) ? f.memoizedProps.segment.steps : undefined), btn, { ancestors: true })
      : visitHostFibers(10, (f) => (isArray(f.memoizedProps?.steps) ? f.memoizedProps.steps : undefined), btn, { ancestors: true });
    return extractPlanModeEventsFromSteps(steps);
  } catch {
    return [];
  }
}

export function buildPhasePillModel(phaseState, { isZh = false, isRunning = false, isOrch = true, keepWhilePopoverOpen = false } = {}) {
  if (!phaseState || !phaseState.visible || phaseState.phase === 'none') return null;
  if (!isRunning && !keepWhilePopoverOpen) return null;
  const isExec = phaseState.phase === 'executing';
  const label = isExec
    ? (isZh ? '执行中' : 'Executing')
    : (isZh ? '规划中' : (isOrch ? 'Orchestrating' : 'Planning'));
  const previewSource = isExec
    ? (phaseState.latestPlan ? { kind: 'plan', item: phaseState.latestPlan } : null)
    : (phaseState.latestPlan ? { kind: 'plan', item: phaseState.latestPlan } : phaseState.latestReason ? { kind: 'reason', item: phaseState.latestReason } : null);
  const transitionHint =
    phaseState.lastTransition === 'plan_review' ? (isZh ? '（阶段复核）' : ' (plan review)')
      : phaseState.lastTransition === 'enter' ? (isZh ? '（已切回规划）' : ' (handed back)')
      : phaseState.lastTransition === 'exit' ? (isZh ? '（已移交执行）' : ' (handed off)')
      : '';
  const actionHint = previewSource
    ? (isZh ? ' · 点击预览计划' : ' · Click to preview plan')
    : (isZh ? ' · 尚无交接计划' : ' · No handoff plan yet');
  const tooltip = `${isExec ? (isZh ? '当前处于执行阶段' : 'Execution phase') : (isZh ? '当前处于规划阶段' : 'Planning phase')}${transitionHint}${actionHint}`;
  return {
    phase: phaseState.phase,
    iconKind: isExec ? 'exec' : 'plan',
    label,
    tooltip,
    isOrch: Boolean(isOrch),
    isRunning: Boolean(isRunning),
    hasPreview: Boolean(previewSource),
    previewSource,
    sig: `${phaseState.phase}|${isRunning ? 1 : 0}|${isOrch ? 1 : 0}|${isZh ? 'zh' : 'en'}|${phaseState.lastTransition}|${previewSource?.item?.key || ''}`,
  };
}

function findMainModelPickerBtn() {
  if (!hasDocument()) return null;
  const pickerHost = elementById(UI_AGY_CAPSULE_PICKER_HOST);
  return pickerHost?.shadowRoot?.querySelector?.('button.dk-pill[data-el="modelPicker"]') || null;
}

function detectOrchestratorSelected(mainBox, modelApi) {
  const dkBtn = findMainModelPickerBtn();
  const isOrchAttr = dkBtn ? readAttr(dkBtn, 'data-is-orch') : null;
  if (isOrchAttr === '1' || isOrchAttr === 'true') return true;
  if (dkBtn && ORCH_LABEL_RE.test(trimText(dkBtn.dataset?.label || dkBtn.textContent || ''))) return true;
  const nativeBtn = (mainBox && findOne(mainBox, SEL_BUTTON_MODEL_SELECTOR_TRIGGER)) || (hasDocument() ? pageElement(SEL_BUTTON_MODEL_SELECTOR_TRIGGER) : null);
  if (nativeBtn) {
    const raw = readAttr(nativeBtn, ATTR_ARIA_LABEL) || nativeBtn.textContent || '';
    if (ORCH_LABEL_RE.test(trimText(raw))) return true;
  }
  try {
    const live = modelApi?.getLiveModelApi?.();
    const curOpt = live?.modelOptions?.find?.((o) => o && (o.value === live.currentModel || o.modelId === live.currentModel));
    if (curOpt && modelApi?.isOrchestratorModelOpt?.(curOpt)) return true;
  } catch {}
  return false;
}

export function createPlanModeMarkersRuntime({ studioPrefs, modelApi, onLayoutChange } = {}) {
  let disposed = false;
  let currentCid = '';
  let lastCapsuleSig = '';
  let lastPhaseState = null;
  let lastIsOrch = true;
  let boundPickerBtn = null;
  let popoverEl = null;
  let popoverOpen = false;
  let popoverListenersBound = false;
  const expandedKeys = new Set();
  const confirmedPhaseByCid = new Map();
  const digestCache = new Map();
  const viewModeByKey = new Map();
  const anchorToStrip = new WeakMap();
  const managedProcessHandlers = new WeakMap();
  const mountedStrips = new Set();
  const copyTimers = new Set();
  let activePopoverCtx = null;
  let onDigestUpdatedCb = null;

  const isEnabled = () => {
    if (hasDocument() && readAttr(document.documentElement, 'data-agy-plan-mode-markers') === '0') return false;
    try {
      return studioPrefs?.get?.()?.showPlanModeMarkers !== false;
    } catch {
      return true;
    }
  };

  function trackExpandedKey(fullKey) {
    if (expandedKeys.has(fullKey)) {
      expandedKeys.delete(fullKey);
      return false;
    }
    expandedKeys.add(fullKey);
    if (expandedKeys.size > 100) {
      const oldest = expandedKeys.values().next().value;
      if (oldest !== undefined) expandedKeys.delete(oldest);
    }
    return true;
  }

  function scheduleCopyReset(btn, origLabel) {
    const id = setTimeout(() => {
      copyTimers.delete(id);
      if (!disposed && btn?.isConnected) {
        const lbl = findOne(btn, '.agy-pm-btn-lbl');
        if (lbl) setLeafText(lbl, origLabel);
      }
    }, 1400);
    copyTimers.add(id);
  }

  function makeCopyButton(rawText, isZh, doc) {
    const label = isZh ? '复制' : 'Copy';
    const copiedLabel = isZh ? '已复制' : 'Copied';
    const btn = makeOwnEl('button', 'agy-pm-action-btn agy-pm-copy-btn', null, {
      doc, type: 'button', title: label, 'aria-label': label,
      onClick: (ev) => {
        stopEvent(ev);
        void copyTextToClipboard(rawText).then((ok) => {
          if (!ok || disposed || !btn.isConnected) return;
          const lbl = findOne(btn, '.agy-pm-btn-lbl');
          if (lbl) setLeafText(lbl, copiedLabel);
          scheduleCopyReset(btn, label);
        });
      },
    });
    const icon = createIconSvg('copy', { size: 12, doc });
    if (icon) appendNode(btn, icon);
    appendNode(btn, makeOwnEl('span', 'agy-pm-btn-lbl', label, { doc }));
    return btn;
  }

  function notifyDigestUpdated(contentKey) {
    if (disposed) return;
    if (hasDocument()) syncStreamStrips(currentCid, isZhUi());
    try { onDigestUpdatedCb?.(contentKey); } catch {}
    if (popoverOpen && popoverEl?.isConnected && activePopoverCtx && (!contentKey || activePopoverCtx.contentKey === contentKey)) {
      renderPopoverContents(popoverEl, activePopoverCtx.model, activePopoverCtx.cid, activePopoverCtx.isZh);
    }
  }

  function ensureDigestLoaded(contentKey, rawText, kind, { force = false } = {}) {
    if (disposed || !contentKey || !rawText || !rpcReady()) return;
    const prev = digestCache.get(contentKey);
    if (!force && prev && (prev.status === 'loading' || prev.status === 'ok')) return;
    setBoundedMapEntry(digestCache, contentKey, {
      status: 'loading', digest: prev?.digest || '', model: prev?.model || '', error: '', fromCache: false,
    }, 80);
    notifyDigestUpdated(contentKey);
    desktopRpc.studio.planDigest.get({ text: rawText, kind, force }).then(
      (res) => {
        if (disposed) return;
        if (res?.ok && res.status === 'ok' && res.digest) {
          setBoundedMapEntry(digestCache, contentKey, {
            status: 'ok', digest: res.digest, model: res.model || '', error: '', fromCache: Boolean(res.fromCache),
          }, 80);
        } else if (res?.status === 'unconfigured') {
          setBoundedMapEntry(digestCache, contentKey, {
            status: 'unconfigured', digest: '', model: res.model || '', error: '', fromCache: false,
          }, 80);
        } else {
          setBoundedMapEntry(digestCache, contentKey, {
            status: 'error', digest: '', model: res?.model || '', error: res?.detail || res?.error || 'request_failed', fromCache: false,
          }, 80);
        }
        notifyDigestUpdated(contentKey);
      },
      (err) => {
        if (disposed) return;
        setBoundedMapEntry(digestCache, contentKey, {
          status: 'error', digest: '', model: '', error: String(err?.message || err || 'request_failed'), fromCache: false,
        }, 80);
        notifyDigestUpdated(contentKey);
      }
    );
  }

  function resolveEffectiveViewMode(viewKey, rawText, isZh) {
    const chosen = viewModeByKey.get(viewKey);
    if (chosen === 'raw' || chosen === 'digest') return chosen;
    return isZh && shouldAutoDigestToZh(rawText) && rpcReady() ? 'digest' : 'raw';
  }

  function openGeminiSettings() {
    closePopover();
    try { window.__agyStudio?.settings?.openDrawer?.('chat'); } catch {}
  }

  function buildDigestControlsAndBody({ cid, contentKey, rawText, kind, isZh, doc }) {
    const canDigest = shouldAutoDigestToZh(rawText) && rpcReady();
    const viewKey = `${cid}:${contentKey}`;
    const mode = resolveEffectiveViewMode(viewKey, rawText, isZh);
    const entry = digestCache.get(contentKey) || null;
    if (canDigest && mode === 'digest' && !entry) {
      ensureDigestLoaded(contentKey, rawText, kind, { force: false });
    }
    const liveEntry = digestCache.get(contentKey) || null;
    const showingDigest = mode === 'digest' && liveEntry?.status === 'ok' && Boolean(liveEntry.digest);
    const activeText = showingDigest ? liveEntry.digest : rawText;

    let tabsEl = null;
    let refreshBtn = null;
    if (canDigest) {
      tabsEl = makeOwnEl('span', 'agy-pm-mode-tabs', null, { doc, role: 'tablist' });
      const mkTab = (v, lbl) => makeOwnEl('button', 'agy-pm-mode-tab', lbl, {
        doc, type: 'button', role: 'tab', 'data-view': v, 'data-active': mode === v ? '1' : '0',
        onClick: (ev) => {
          stopEvent(ev);
          setBoundedMapEntry(viewModeByKey, viewKey, v, 100);
          if (v === 'digest') ensureDigestLoaded(contentKey, rawText, kind, { force: false });
          notifyDigestUpdated(contentKey);
        },
      });
      tabsEl.append(
        mkTab('digest', isZh ? '精简中文' : 'ZH Digest'),
        mkTab('raw', isZh ? '原文' : 'Original')
      );
      if (showingDigest) {
        refreshBtn = makeOwnEl('button', 'agy-pm-action-btn agy-pm-close-btn', null, {
          doc, type: 'button', title: isZh ? '重新生成精简中文' : 'Regenerate digest',
          'aria-label': isZh ? '重新生成精简中文' : 'Regenerate digest',
          onClick: (ev) => {
            stopEvent(ev);
            ensureDigestLoaded(contentKey, rawText, kind, { force: true });
          },
        });
        const rIcon = createIconSvg('refresh', { size: 12, doc });
        if (rIcon) appendNode(refreshBtn, rIcon);
      }
    }

    let bannerEl = null;
    if (canDigest && mode === 'digest' && liveEntry) {
      if (liveEntry.status === 'loading') {
        bannerEl = makeOwnEl('div', 'agy-pm-digest-banner', null, { doc, 'data-tone': 'loading' });
        appendNode(bannerEl, makeOwnEl('span', '', isZh ? '正在使用 Hydrogen 生成精简中文，下方先展示原文…' : 'Generating concise Chinese digest…', { doc }));
      } else if (liveEntry.status === 'unconfigured') {
        bannerEl = makeOwnEl('div', 'agy-pm-digest-banner', null, { doc, 'data-tone': 'unconfigured' });
        appendNode(bannerEl, makeOwnEl('span', '', isZh ? '未配置 Gemini API Key，当前显示原文' : 'Gemini API Key not configured', { doc }));
        appendNode(bannerEl, makeOwnEl('button', 'agy-pm-link-btn', isZh ? '前往设置' : 'Settings', {
          doc, type: 'button', onClick: (ev) => { stopEvent(ev); openGeminiSettings(); },
        }));
      } else if (liveEntry.status === 'error') {
        bannerEl = makeOwnEl('div', 'agy-pm-digest-banner', null, { doc, 'data-tone': 'error' });
        appendNode(bannerEl, makeOwnEl('span', '', isZh ? `精简汉化失败（${liveEntry.error}）` : `Digest failed (${liveEntry.error})`, { doc }));
        appendNode(bannerEl, makeOwnEl('button', 'agy-pm-link-btn', isZh ? '重试' : 'Retry', {
          doc, type: 'button', onClick: (ev) => {
            stopEvent(ev);
            ensureDigestLoaded(contentKey, rawText, kind, { force: true });
          },
        }));
      }
    }

    return { tabsEl, refreshBtn, bannerEl, activeText, showingDigest };
  }

  function buildEventItemEl(ev, { cid, isZh, doc, rerender, processControl = null }) {
    const fullKey = `${cid}:${ev.key}`;
    const isExpanded = expandedKeys.has(fullKey);
    const isExit = ev.kind === 'exit';
    const hasBody = Boolean(ev.bodyText);
    const hasProcess = Boolean(processControl?.hasNodes);
    const itemEl = makeOwnEl('div', 'agy-pm-item', null, {
      doc, 'data-kind': ev.kind, 'data-status': ev.status,
      'data-expanded': isExpanded ? '1' : '0', 'data-pm-key': ev.key,
      ...(hasProcess ? { 'data-proc-expanded': processControl.expanded ? '1' : '0' } : {}),
    });

    const badgeText = isExit
      ? (ev.status === 'running'
          ? (isZh ? '正在移交执行…' : 'Handing off to Execute…')
          : ev.status === 'error'
            ? (isZh ? '移交执行失败' : 'Handoff Failed')
            : (isZh ? '退出规划 · 移交执行' : 'Exited Plan · Executing'))
      : (ev.status === 'running'
          ? (isZh ? '正在进入规划模式…' : 'Entering Plan Mode…')
          : ev.status === 'error'
            ? (isZh ? '进入规划失败' : 'Plan Mode Failed')
            : (isZh ? '进入规划模式' : 'Entered Plan Mode'));

    const togglePlan = (e) => {
      stopEvent(e);
      if (!hasBody || disposed) return;
      trackExpandedKey(fullKey);
      rerender();
    };
    const toggleProcess = (e) => {
      stopEvent(e);
      if (!hasProcess || disposed) return;
      processControl.onToggle?.();
    };

    const iconWrap = makeOwnEl('span', 'agy-pm-icon', null, { doc, 'aria-hidden': 'true' });
    const iconSvg = createIconSvg(isExit ? 'exec' : 'plan', { size: 13, doc });
    if (iconSvg) appendNode(iconWrap, iconSvg);
    const badge = makeOwnEl('span', 'agy-pm-badge', badgeText, { doc });
    const summaryEl = ev.summaryTitle
      ? makeOwnEl('span', 'agy-pm-summary', ev.summaryTitle, { doc, title: ev.summaryTitle })
      : null;

    if (hasProcess) {
      const row = makeOwnEl('div', 'agy-pm-row agy-pm-row-split', null, { doc });
      const mainTitle = isZh
        ? (processControl.expanded ? '点击收起本阶段过程' : '点击展开本阶段过程')
        : (processControl.expanded ? 'Collapse phase process' : 'Expand phase process');
      const mainBtn = makeOwnEl('button', 'agy-pm-row-main', null, {
        doc, type: 'button',
        'aria-expanded': processControl.expanded ? 'true' : 'false',
        title: mainTitle,
        onClick: toggleProcess,
      });
      const discWrap = makeOwnEl('span', 'agy-pm-disclosure', null, { doc, 'aria-hidden': 'true' });
      const discSvg = createIconSvg('disclosure', { size: 11, className: 'agy-pm-svg', doc });
      if (discSvg) appendNode(discWrap, discSvg);
      appendNode(mainBtn, discWrap);
      appendNode(mainBtn, iconWrap);
      appendNode(mainBtn, badge);
      if (summaryEl) appendNode(mainBtn, summaryEl);
      appendNode(row, mainBtn);

      if (hasBody) {
        const actionsWrap = makeOwnEl('span', 'agy-pm-row-actions', null, { doc });
        const toggleLabel = isExpanded
          ? (isZh ? '收起' : 'Hide')
          : isExit
            ? (isZh ? '预览计划' : 'Preview plan')
            : (isZh ? '查看说明' : 'View report');
        const toggleBtn = makeOwnEl('button', 'agy-pm-toggle agy-pm-toggle-btn', null, {
          doc, type: 'button', 'data-expanded': isExpanded ? '1' : '0',
          'aria-expanded': isExpanded ? 'true' : 'false',
          title: isExit ? (isZh ? '预览交接计划' : 'Preview handoff plan') : (isZh ? '查看交回说明' : 'View hand-back report'),
          onClick: togglePlan,
        });
        appendNode(toggleBtn, makeOwnEl('span', 'agy-pm-toggle-lbl', toggleLabel, { doc }));
        const chev = createIconSvg('chevron', { size: 12, className: 'agy-pm-chev', doc });
        if (chev) appendNode(toggleBtn, chev);
        appendNode(actionsWrap, toggleBtn);
        appendNode(row, actionsWrap);
      }
      appendNode(itemEl, row);
    } else {
      const row = makeOwnEl(hasBody ? 'button' : 'div', 'agy-pm-row', null, {
        doc,
        ...(hasBody ? { type: 'button', 'aria-expanded': isExpanded ? 'true' : 'false', onClick: togglePlan } : {}),
      });
      appendNode(row, iconWrap);
      appendNode(row, badge);
      if (summaryEl) appendNode(row, summaryEl);
      if (hasBody) {
        const toggleLabel = isExpanded
          ? (isZh ? '收起' : 'Hide')
          : isExit
            ? (isZh ? '预览计划' : 'Preview plan')
            : (isZh ? '查看说明' : 'View report');
        const toggleEl = makeOwnEl('span', 'agy-pm-toggle', null, { doc });
        appendNode(toggleEl, makeOwnEl('span', 'agy-pm-toggle-lbl', toggleLabel, { doc }));
        const chev = createIconSvg('chevron', { size: 12, className: 'agy-pm-chev', doc });
        if (chev) appendNode(toggleEl, chev);
        appendNode(row, toggleEl);
      }
      appendNode(itemEl, row);
    }

    if (hasBody && isExpanded) {
      const contentKey = buildPlanDigestCacheKey(ev.kind, ev.bodyText);
      const { tabsEl, refreshBtn, bannerEl, activeText, showingDigest } = buildDigestControlsAndBody({
        cid, contentKey, rawText: ev.bodyText, kind: ev.kind, isZh, doc,
      });
      const drawer = makeOwnEl('div', 'agy-pm-drawer', null, { doc });
      const hdr = makeOwnEl('div', 'agy-pm-drawer-hdr', null, { doc });
      const title = isExit ? (isZh ? '交接计划' : 'Handoff Plan') : (isZh ? '交回规划说明' : 'Hand-back Report');
      const stats = showingDigest
        ? (isZh ? `摘要 ${activeText.length} 字 · 原文 ${ev.charCount} 字` : `Digest ${activeText.length}c · Orig ${ev.charCount}c`)
        : (isZh ? `${ev.lineCount} 行 · ${ev.charCount} 字` : `${ev.lineCount} lines · ${ev.charCount} chars`);
      const left = makeOwnEl('span', 'agy-pm-drawer-meta', null, { doc });
      left.append(makeOwnEl('span', 'agy-pm-drawer-title', title, { doc }), makeOwnEl('span', 'agy-pm-drawer-stats', stats, { doc }));
      const actions = makeOwnEl('span', 'agy-pm-drawer-actions', null, { doc });
      if (tabsEl) appendNode(actions, tabsEl);
      if (refreshBtn) appendNode(actions, refreshBtn);
      const closeBtn = makeOwnEl('button', 'agy-pm-action-btn agy-pm-close-btn', null, {
        doc, type: 'button', title: isZh ? '收起' : 'Close', 'aria-label': isZh ? '收起' : 'Close',
        onClick: togglePlan,
      });
      const closeIcon = createIconSvg('close', { size: 12, doc });
      if (closeIcon) appendNode(closeBtn, closeIcon);
      actions.append(makeCopyButton(activeText, isZh, doc), closeBtn);
      hdr.append(left, actions);

      const body = makeOwnEl('div', 'agy-pm-drawer-body', null, { doc, 'data-view-mode': showingDigest ? 'digest' : 'raw' });
      if (bannerEl) appendNode(body, bannerEl);
      const mdNodes = renderMarkdownPreviewNodes(activeText, doc);
      if (mdNodes.length) body.append(...mdNodes);
      else appendNode(body, makeOwnEl('pre', 'agy-pm-md-pre', activeText, { doc }));

      drawer.append(hdr, body);
      appendNode(itemEl, drawer);
    }
    return itemEl;
  }

  function renderStripInto(strip, events, { cid, isZh, doc }) {
    const sig = `${cid}|${isZh ? 'zh' : 'en'}|${events.map((e) => {
      const ck = buildPlanDigestCacheKey(e.kind, e.bodyText);
      const d = digestCache.get(ck);
      const vm = viewModeByKey.get(`${cid}:${ck}`) || '';
      return `${e.key}:${ck}:${e.status}:${expandedKeys.has(`${cid}:${e.key}`) ? 1 : 0}:${vm}:${d?.status || ''}:${d?.digest?.length || 0}`;
    }).join(';')}`;
    if (readAttr(strip, ATTR_SIG) === sig) return false;
    setAttr(strip, ATTR_SIG, sig);
    const rerender = () => renderStripInto(strip, events, { cid, isZh, doc });
    const items = events.map((ev) => buildEventItemEl(ev, { cid, isZh, doc, rerender }));
    strip.replaceChildren(...items);
    return true;
  }

  function renderManagedEventStrip(strip, ev, { cid, isZh, doc, processControl = null }) {
    if (!strip || !ev) return false;
    managedProcessHandlers.set(strip, processControl?.onToggle || null);
    const stableProcessControl = processControl
      ? { ...processControl, onToggle: () => managedProcessHandlers.get(strip)?.() }
      : null;
    const renderNow = () => {
      const ck = buildPlanDigestCacheKey(ev.kind, ev.bodyText);
      const d = digestCache.get(ck);
      const vm = viewModeByKey.get(`${cid}:${ck}`) || '';
      const pSig = stableProcessControl?.hasNodes ? `p:${stableProcessControl.expanded ? 1 : 0}:${stableProcessControl.nodeCount || 0}` : 'p:0';
      const sig = `m|${cid}|${isZh ? 'zh' : 'en'}|${ev.key}:${ck}:${ev.status}:${expandedKeys.has(`${cid}:${ev.key}`) ? 1 : 0}:${vm}:${d?.status || ''}:${d?.digest?.length || 0}|${pSig}`;
      if (readAttr(strip, ATTR_SIG) === sig) return false;
      setAttr(strip, ATTR_SIG, sig);
      strip.replaceChildren(buildEventItemEl(ev, { cid, isZh, doc, rerender: renderNow, processControl: stableProcessControl }));
      return true;
    };
    return renderNow();
  }

  function mountStripAfter(anchorEl, events, ctx) {
    const parent = anchorEl?.parentElement;
    if (!parent) return null;
    let strip = anchorToStrip.get(anchorEl);
    if (!strip) {
      strip = makeOwnEl('div', 'agy-pm-strip', null, { doc: ctx.doc, [ATTR_AG_I18N_IGNORE]: '1', [ATTR_NO_DRAG]: '' });
      anchorToStrip.set(anchorEl, strip);
    }
    if (strip.parentElement !== parent || anchorEl.nextElementSibling !== strip) {
      parent.insertBefore(strip, anchorEl.nextSibling);
    }
    mountedStrips.add(strip);
    renderStripInto(strip, events, ctx);
    return strip;
  }

  function syncStreamStrips(cid, isZh) {
    if (!hasDocument()) return;
    const doc = document;
    const activeStrips = new Set();
    const coveredWorkedWraps = new Set();

    // 1. Tool-group strips (skip turns managed by turn-phase-fold at turnBody level)
    const toolBtns = pageElements(TOOL_GROUP_BTN_SEL);
    for (let i = 0; i < toolBtns.length; i += 1) {
      const btn = toolBtns[i];
      if (btn.closest?.('[data-testid="agent-response"][data-maga-phase-managed="1"]')) continue;
      const events = findPlanModeEventsForButton(btn, { workedFallback: false });
      if (!events.length) continue;
      const anchor = btn.parentElement;
      if (!anchor?.parentElement) continue;
      const strip = mountStripAfter(anchor, events, { cid, isZh, doc });
      if (strip) activeStrips.add(strip);
      const workedWrap = anchor.closest?.('[data-ag-inline-stream="true"]');
      if (workedWrap) coveredWorkedWraps.add(workedWrap);
    }

    // 2. Collapsed worked-for-collapsible fallback strips (zero duplicates with expanded inner strips)
    const workedBtns = pageElements(WORKED_COLLAPSED_BTN_SEL);
    for (let i = 0; i < workedBtns.length; i += 1) {
      const wBtn = workedBtns[i];
      if (wBtn.closest?.('[data-testid="agent-response"][data-maga-phase-managed="1"]')) continue;
      const wrap = wBtn.closest?.('[data-ag-inline-stream="true"]');
      if (wrap && coveredWorkedWraps.has(wrap)) continue;
      const events = findPlanModeEventsForButton(wBtn, { workedFallback: true });
      if (!events.length) continue;
      const anchor = wBtn.parentElement?.classList?.contains?.('flex') ? wBtn.parentElement : wBtn;
      const strip = mountStripAfter(anchor, events, { cid, isZh, doc });
      if (strip) activeStrips.add(strip);
    }

    // 3. Remove stale strips
    for (const s of Array.from(mountedStrips)) {
      if (!activeStrips.has(s) || !s.isConnected) {
        s.remove();
        mountedStrips.delete(s);
      }
    }
  }

  function clearStreamStrips() {
    for (const s of Array.from(mountedStrips)) s.remove();
    mountedStrips.clear();
  }

  function unbindPopoverListeners() {
    if (!popoverListenersBound || !hasDocument()) return;
    popoverListenersBound = false;
    unbindEvent(document, 'keydown', onPopoverKeydown, true);
    unbindEvent(document, 'pointerdown', onPopoverOutside, true);
  }

  function isConversationActive(cid) {
    const composerRunning = isComposerRunning();
    return composerRunning || isHandoffBusy(cid, { isRunning: composerRunning });
  }

  function closePopover({ syncIdle = true } = {}) {
    popoverOpen = false;
    activePopoverCtx = null;
    unbindPopoverListeners();
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
    if (syncIdle && !disposed && !isConversationActive(currentCid)) {
      clearCapsulePhase(true);
    }
  }

  function onPopoverKeydown(ev) {
    if (ev?.key === 'Escape') {
      stopEvent(ev);
      closePopover();
    }
  }

  function onPopoverOutside(ev) {
    const t = ev?.target;
    if (!t) return;
    if (popoverEl?.contains?.(t)) return;
    const pickerHost = hasDocument() ? elementById(UI_AGY_CAPSULE_PICKER_HOST) : null;
    if (pickerHost && (pickerHost === t || pickerHost.contains?.(t))) return;
    const pickerBtn = boundPickerBtn || findMainModelPickerBtn();
    const path = isCallable(ev.composedPath) ? ev.composedPath() : null;
    if (path && ((pickerBtn && path.includes(pickerBtn)) || (pickerHost && path.includes(pickerHost)))) return;
    closePopover();
  }

  function jumpToEventInStream(eventKey, cid, isZh) {
    if (!eventKey || !hasDocument()) return;
    const item = pageElement(`.agy-pm-item[data-pm-key="${CSS?.escape ? CSS.escape(eventKey) : eventKey.replace(/"/g, '')}"]`);
    if (!item) return;
    const fullKey = `${cid}:${eventKey}`;
    if (!expandedKeys.has(fullKey)) {
      expandedKeys.add(fullKey);
      syncStreamStrips(cid, isZh);
    }
    const freshItem = pageElement(`.agy-pm-item[data-pm-key="${CSS?.escape ? CSS.escape(eventKey) : eventKey.replace(/"/g, '')}"]`) || item;
    try { freshItem.scrollIntoView?.({ behavior: 'smooth', block: 'center' }); } catch {}
    closePopover();
  }

  function renderPopoverContents(pop, model, cid, isZh) {
    const doc = pop.ownerDocument || document;
    const { kind, item } = model.previewSource;
    const evKind = kind === 'reason' ? 'enter' : 'exit';
    const contentKey = buildPlanDigestCacheKey(evKind, item.text);
    if (activePopoverCtx) activePopoverCtx.contentKey = contentKey;
    const { tabsEl, refreshBtn, bannerEl, activeText, showingDigest } = buildDigestControlsAndBody({
      cid, contentKey, rawText: item.text, kind: evKind, isZh, doc,
    });

    const hdr = makeOwnEl('div', 'agy-pmp-pop-hdr', null, { doc });
    const titleWrap = makeOwnEl('span', 'agy-pmp-pop-title-wrap', null, { doc });
    const titleIcon = createIconSvg(model.iconKind, { size: 14, doc });
    if (titleIcon) appendNode(titleWrap, titleIcon);
    const titleText = kind === 'plan'
      ? (isZh ? '当前交接计划' : 'Active Handoff Plan')
      : (isZh ? '最近交回报告' : 'Latest Hand-back');
    const popStats = showingDigest
      ? (isZh ? `摘要 ${activeText.length} 字` : `Digest ${activeText.length}c`)
      : (isZh ? `${item.lineCount} 行` : `${item.lineCount}L`);
    titleWrap.append(
      makeOwnEl('span', 'agy-pmp-pop-title', titleText, { doc }),
      makeOwnEl('span', 'agy-pm-drawer-stats', popStats, { doc })
    );

    const actions = makeOwnEl('span', 'agy-pm-drawer-actions', null, { doc });
    if (tabsEl) appendNode(actions, tabsEl);
    if (refreshBtn) appendNode(actions, refreshBtn);
    if (item.key) {
      const jumpLabel = isZh ? '定位' : 'Jump';
      const jumpBtn = makeOwnEl('button', 'agy-pm-action-btn', null, {
        doc, type: 'button', title: isZh ? '定位到对话位置' : 'Jump to message',
        onClick: (ev) => { stopEvent(ev); jumpToEventInStream(item.key, cid, isZh); },
      });
      const jIcon = createIconSvg('jump', { size: 12, doc });
      if (jIcon) appendNode(jumpBtn, jIcon);
      appendNode(jumpBtn, makeOwnEl('span', 'agy-pm-btn-lbl', jumpLabel, { doc }));
      appendNode(actions, jumpBtn);
    }
    appendNode(actions, makeCopyButton(activeText, isZh, doc));
    const closeBtn = makeOwnEl('button', 'agy-pm-action-btn agy-pm-close-btn', null, {
      doc, type: 'button', title: isZh ? '关闭' : 'Close', 'aria-label': isZh ? '关闭' : 'Close',
      onClick: (ev) => { stopEvent(ev); closePopover(); },
    });
    const cIcon = createIconSvg('close', { size: 12, doc });
    if (cIcon) appendNode(closeBtn, cIcon);
    appendNode(actions, closeBtn);
    hdr.append(titleWrap, actions);

    const body = makeOwnEl('div', 'agy-pm-drawer-body agy-pmp-pop-body', null, { doc, 'data-view-mode': showingDigest ? 'digest' : 'raw' });
    if (bannerEl) appendNode(body, bannerEl);
    const mdNodes = renderMarkdownPreviewNodes(activeText, doc);
    if (mdNodes.length) body.append(...mdNodes);
    else appendNode(body, makeOwnEl('pre', 'agy-pm-md-pre', activeText, { doc }));

    pop.replaceChildren(hdr, body);
  }

  function openPopover(model, cid, isZh, anchorBtn = null) {
    if (!hasDocument() || !document.body || !model?.previewSource?.item) return;
    const doc = document;
    closePopover({ syncIdle: false });
    popoverOpen = true;
    const { kind, item } = model.previewSource;
    const evKind = kind === 'reason' ? 'enter' : 'exit';
    activePopoverCtx = { model, cid, isZh, contentKey: buildPlanDigestCacheKey(evKind, item.text) };
    const pop = newElement('div', { id: UI_AGY_PLAN_PREVIEW_POPOVER, className: UI_AGY_PLAN_PREVIEW_POPOVER, role: 'dialog' });
    markOwn(pop);
    writeAttr(pop, ATTR_AG_I18N_IGNORE, '1');
    writeAttr(pop, ATTR_NO_DRAG, '');
    writeAttr(pop, 'data-phase', model.phase);
    popoverEl = pop;
    renderPopoverContents(pop, model, cid, isZh);
    appendNode(doc.body, pop);

    // Position above model capsule clamped inside viewport
    const anchor = anchorBtn || boundPickerBtn || findMainModelPickerBtn();
    if (anchor && hasWindow()) {
      const r = rectOf(anchor);
      const popW = Math.min(520, Math.max(300, window.innerWidth - 28));
      const left = Math.round(Math.max(14, Math.min(r.left || 14, window.innerWidth - popW - 14)));
      const bottom = Math.round(Math.max(16, (window.innerHeight || 720) - (r.top || 660) + 10));
      pop.style.width = `${popW}px`;
      pop.style.left = `${left}px`;
      pop.style.bottom = `${bottom}px`;
    }
    if (!popoverListenersBound) {
      popoverListenersBound = true;
      bindEvent(doc, 'keydown', onPopoverKeydown, true);
      bindEvent(doc, 'pointerdown', onPopoverOutside, true);
    }
  }

  function onPickerCapsuleClick(ev) {
    if (disposed) return;
    const btn = ev?.currentTarget || boundPickerBtn || findMainModelPickerBtn();
    if (!btn || !readAttr(btn, 'data-pm-phase')) return;
    const target = ev?.target;
    const hitPhase = Boolean(target?.closest?.('.agy-mp-phase, .agy-mp-dot'));
    const isLocked = readAttr(btn, 'data-locked') === '1';
    if (!hitPhase && !isLocked) return;
    const isOrch = readAttr(btn, 'data-is-orch') === '1' || lastIsOrch;
    const curModel = buildPhasePillModel(lastPhaseState, {
      isZh: isZhUi(),
      isRunning: isConversationActive(currentCid),
      isOrch,
      keepWhilePopoverOpen: popoverOpen,
    });
    if (!curModel?.hasPreview) return;
    ev.preventDefault();
    ev.stopImmediatePropagation?.();
    ev.stopPropagation?.();
    if (popoverOpen) closePopover();
    else openPopover(curModel, currentCid, isZhUi(), btn);
  }

  function unbindPickerListener() {
    if (!boundPickerBtn) return;
    try { unbindEvent(boundPickerBtn, 'click', onPickerCapsuleClick, true); } catch {}
    boundPickerBtn = null;
  }

  function clearCapsulePhase(notify = true) {
    if (hasDocument()) elementById('agy-plan-mode-pill')?.remove();
    const btn = boundPickerBtn || findMainModelPickerBtn();
    let changed = false;
    if (btn) {
      if (readAttr(btn, 'data-pm-phase') !== null) { dropAttr(btn, 'data-pm-phase'); changed = true; }
      if (readAttr(btn, 'data-pm-running') !== null) { dropAttr(btn, 'data-pm-running'); changed = true; }
      if (readAttr(btn, 'data-pm-has-plan') !== null) { dropAttr(btn, 'data-pm-has-plan'); changed = true; }
      const badge = btn.querySelector?.('.agy-mp-phase');
      if (badge) { badge.remove(); changed = true; }
    }
    if (lastCapsuleSig) { lastCapsuleSig = ''; changed = true; }
    if (changed && notify) onLayoutChange?.();
  }

  function syncCapsulePhase(plan) {
    if (hasDocument()) elementById('agy-plan-mode-pill')?.remove();
    const { isZh, phaseState, isRunning, isOrchestratorSelected } = plan;
    const pickerBtn = findMainModelPickerBtn();
    const isOrchAttr = pickerBtn ? readAttr(pickerBtn, 'data-is-orch') : null;
    const isOrch = isOrchAttr !== null ? isOrchAttr === '1' : Boolean(isOrchestratorSelected);
    lastIsOrch = isOrch;
    const model = buildPhasePillModel(phaseState, {
      isZh, isRunning, isOrch, keepWhilePopoverOpen: popoverOpen,
    });
    if (!model || !pickerBtn) {
      clearCapsulePhase(true);
      return false;
    }

    if (boundPickerBtn !== pickerBtn) {
      unbindPickerListener();
      bindEvent(pickerBtn, 'click', onPickerCapsuleClick, true);
      boundPickerBtn = pickerBtn;
      lastCapsuleSig = '';
    }

    const doc = pickerBtn.ownerDocument || document;
    const textWrap = pickerBtn.querySelector?.('.dk-mp-text') || pickerBtn;
    let badgeEl = textWrap.querySelector?.('.agy-mp-phase') || null;
    let layoutChanged = false;
    const attrPhase = readAttr(pickerBtn, 'data-pm-phase');
    const attrRun = readAttr(pickerBtn, 'data-pm-running');
    const attrPlan = readAttr(pickerBtn, 'data-pm-has-plan');
    const needsRender =
      !badgeEl || lastCapsuleSig !== model.sig ||
      attrPhase !== model.phase ||
      attrRun !== (model.isRunning ? '1' : '0') ||
      attrPlan !== (model.hasPreview ? '1' : '0');

    if (needsRender) {
      lastCapsuleSig = model.sig;
      setAttr(pickerBtn, 'data-pm-phase', model.phase);
      setAttr(pickerBtn, 'data-pm-running', model.isRunning ? '1' : '0');
      setAttr(pickerBtn, 'data-pm-has-plan', model.hasPreview ? '1' : '0');
      if (!badgeEl) {
        badgeEl = makeOwnEl('span', 'agy-mp-phase', null, { doc });
        textWrap.insertBefore(badgeEl, textWrap.firstChild);
      }
      if (badgeEl.title !== model.tooltip) badgeEl.title = model.tooltip;
      const svg = createIconSvg(model.iconKind, { size: 11.5, className: 'agy-mp-phase-svg', doc });
      const lbl = makeOwnEl('span', 'agy-mp-phase-lbl', model.label, { doc });
      if (svg) badgeEl.replaceChildren(svg, lbl);
      else badgeEl.replaceChildren(lbl);
      layoutChanged = true;
    }

    if (layoutChanged) onLayoutChange?.();
    return layoutChanged;
  }

  function read(snapshot = null) {
    if (disposed) return null;
    const enabled = isEnabled();
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const isZh = snapshot ? snapshot.isZh : isZhUi();
    const mainBox = snapshot ? snapshot.mainBox : getMainComposerBox();
    if (!enabled) {
      return { enabled: false, cid, isZh, mainBox, phaseState: null, isRunning: false, isOrchestratorSelected: false };
    }
    const isOrchestratorSelected = detectOrchestratorSelected(mainBox, modelApi);
    const slice = findTrajectorySlice(cid, { requireCidMatch: Boolean(cid) });
    let phaseState;
    if (slice && isTrajectorySliceAtTail(slice)) {
      phaseState = deriveOrchestratorPhaseState(slice.stepsInSlice, { isOrchestratorSelected });
      if (cid) setBoundedMapEntry(confirmedPhaseByCid, cid, phaseState);
    } else if (cid && confirmedPhaseByCid.has(cid)) {
      phaseState = confirmedPhaseByCid.get(cid);
    } else {
      phaseState = deriveOrchestratorPhaseState([], { isOrchestratorSelected });
    }
    const isRunning = isConversationActive(cid);
    return { enabled: true, cid, isZh, mainBox, phaseState, isRunning, isOrchestratorSelected };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed || !hasDocument()) return false;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return false;
    if (plan.cid !== currentCid) {
      currentCid = plan.cid || '';
      closePopover({ syncIdle: false });
    }
    if (!plan.enabled) {
      lastPhaseState = null;
      clearStreamStrips();
      closePopover({ syncIdle: false });
      clearCapsulePhase(true);
      return false;
    }
    lastPhaseState = plan.phaseState;
    syncStreamStrips(currentCid, plan.isZh);
    return syncCapsulePhase(plan);
  }

  function sync() {
    return disposed ? false : write(null, read(null));
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const id of Array.from(copyTimers)) clearTimeout(id);
    copyTimers.clear();
    clearStreamStrips();
    closePopover({ syncIdle: false });
    clearCapsulePhase(false);
    unbindPickerListener();
    expandedKeys.clear();
    confirmedPhaseByCid.clear();
    digestCache.clear();
    viewModeByKey.clear();
    onDigestUpdatedCb = null;
    lastPhaseState = null;
    currentCid = '';
  }

  return {
    topics: ['stream', 'composer', 'route', 'prefs', 'metrics'],
    read,
    write,
    sync,
    dispose,
    isEnabled,
    renderManagedEventStrip,
    setOnDigestUpdated: (cb) => { onDigestUpdatedCb = typeof cb === 'function' ? cb : null; },
  };
}
