/**
 * Composer Context Ring (`#ag-claude-ctx-ring`), Plan Usage Quota Popover (`#ag-claude-quota-popover`),
 * and quota display/reset formatting helpers.
 * Imported by `desktop/modules/metrics-quota.mjs`.
 */
import {
  consumeAction, h, setChildren, strokeSvg, renderIcon, setAttr, setStyle, appendNode, bindEvent, dropAttr, elementById,
  findOne, nearest, newElement, pageElement, pageElements, readAttr, rectOf, unbindEvent, writeAttr, actionButton,
  classDiv, classSpan, ATTR_AG_I18N_IGNORE, ATTR_ARIA_HIDDEN, ATTR_ARIA_LABEL, ATTR_NO_DRAG, ATTR_OPEN,
  SEL_BUTTON_MODEL_SELECTOR_TRIGGER, UI_AG_CLAUDE_CTX_RING, UI_AG_CLAUDE_QUOTA_POPOVER, UI_AG_LIVE_METRICS_PILL,
} from '../core/dom.mjs';
import { asList, asText, isArray, isNumeric, lowerText, trimText } from '../core/env.mjs';
import { RING_CIRC, applyQuotaPosition } from '../core/metrics-bus.mjs';

const ATTR_LOADING_HOLD = 'data-loading-hold';

function compactedUnknown(summaryLabel, L) {
  return L(`已完成压缩 (${summaryLabel} 摘要) · 上限未知`, `Compacted (${summaryLabel} summary) · limit unknown`);
}

export function contextMessage(ctx, L) {
  return ctx?.hasData ? ctx.usedLabel + ' tokens · ' + L('上限未知', 'Limit unknown') : L('无法获取当前上下文', 'Context unavailable');
}

export function readBucketRemaining(b, fallback = 1) {
  if (b?.remaining?.case === 'remainingFraction' && isNumeric(b.remaining.value)) { return b.remaining.value; }
  return isNumeric(b?.remainingFraction) ? b.remainingFraction : fallback;
}

function formatQuotaUsedPctStr(val) {
  const clamped = Math.max(0, Math.min(100, val));
  if (clamped <= 0) return '0';
  if (clamped >= 99.95) return '100';
  return clamped.toFixed(1).replace(/\.0$/, '');
}

export function sortBuckets(list) {
  const rank = b => {
    const windowName = asText(b.window).toLowerCase();
    return windowName === '5h' ? 0 : windowName === 'daily' ? 1 : 2;
  };
  return (list || []).slice().sort((a, b) => rank(a) - rank(b));
}

function bucketPercentages(bucket, remaining) {
  const usedRaw = Math.max(0, Math.min(100, (1 - readBucketRemaining(bucket)) * 100));
  const remRaw = Math.max(0, Math.min(100, 100 - usedRaw)), barRaw = remaining ? remRaw : usedRaw;
  return { usedRaw, remRaw, barRaw, displayPctStr: formatQuotaUsedPctStr(barRaw) };
}

export function quotaLabels(bucket, remaining, L, showUsed = false) {
  const values = bucketPercentages(bucket, remaining);
  const used = formatQuotaUsedPctStr(values.usedRaw), left = formatQuotaUsedPctStr(values.remRaw);
  const tipBase = remaining
    ? L(`可用 ${left}% · 已用 ${used}%`, `${left}% left · ${used}% used`)
    : L(`已用 ${used}% · 剩余 ${left}%`, `${used}% used · ${left}% left`);
  const unit = remaining ? L('可用', 'left') : showUsed ? L('已用', 'used') : '';
  return { ...values, tipBase, pctLabel: values.displayPctStr + '%' + (unit ? ' ' + unit : '') };
}

export function createQuotaPopoverController(rt, deps) {
  const { FEAT, L, state: rtState, frame, later, cancelLater } = rt;
  const {
    SVG_COMPACT_ICON, SVG_COMPACT_DONE, getActiveCascadeId, getActiveInputBox, isPaneCurrentlyRunning,
    detectCompactStatus, extractCompactLabels, triggerConversationCompact, discoverQuotaService, fetchQuotaSummary,
  } = deps;
  let quotaHoldTimer = 0, quotaWarmupDone = false, selectedQuotaGroupIdx = -1;
  let lastQuotaBodySig = '';

  function formatResetLabel(bucket, usedPct) {
    const win = lowerText(bucket.window);
    const secStr = bucket.resetTime && bucket.resetTime.seconds !== undefined ? String(bucket.resetTime.seconds) : '';
    const resetMs = secStr ? Number(secStr) * 1000 : 0;
    if (win === '5h' && usedPct === 0 && !bucket.description) { return L('从发送第一条消息时起算', 'Starts on first message'); }
    if (!resetMs || Number.isNaN(resetMs)) { return usedPct === 0 ? L('从发送第一条消息时起算', 'Starts on first message') : ''; }
    const diffMs = resetMs - Date.now();
    if (diffMs <= 60000) return L('即将重置', 'Resets soon');
    if (win === 'weekly') {
      const dt = new Date(resetMs);
      const weekdaysZh = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
      const weekdaysEn = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      const hh = String(dt.getHours()).padStart(2, '0'), mm = String(dt.getMinutes()).padStart(2, '0');
      return FEAT.i18n ? `${weekdaysZh[dt.getDay()]} ${hh}:${mm} 重置` : `Resets ${weekdaysEn[dt.getDay()]} ${hh}:${mm}`;
    }
    const totalMins = Math.floor(diffMs / 60000), hrs = Math.floor(totalMins / 60), mins = totalMins % 60;
    if (hrs > 0) {
      if (FEAT.i18n) return mins > 0 ? `${hrs} 小时 ${mins} 分后重置` : `${hrs} 小时后重置`;
      return mins > 0 ? `Resets in ${hrs}h ${mins}m` : `Resets in ${hrs}h`;
    }
    const m = Math.max(1, mins);
    return FEAT.i18n ? `${m} 分钟后重置` : `Resets in ${m}m`;
  }

  function localizeGroupShortName(name) {
    const s = trimText(name);
    if (!s) return L('全部模型', 'All models');
    if (/^gemini(?:\s+models?)?$/i.test(s)) return L('Gemini 模型', 'Gemini');
    if (/claude/i.test(s) && /gpt/i.test(s)) return L('Claude 模型', 'Claude');
    if (/^claude(?:\s+models?)?$/i.test(s)) return L('Claude 模型', 'Claude');
    if (/^gpt(?:\s*\([^)]+\))?$/i.test(s)) return s;
    if (/^codex(?:\s*\([^)]+\))?$/i.test(s)) return s.replace(/^codex/i, 'GPT');
    if (/^codex\b/i.test(s)) return 'GPT';
    return s;
  }

  function detectDefaultGroupIndex(groups) {
    if (!groups || groups.length <= 1) return 0;
    const inputBox = elementById('antigravity.agentSidePanelInputBox');
    const trigger = inputBox && findOne(inputBox, SEL_BUTTON_MODEL_SELECTOR_TRIGGER);
    const txt = ((trigger ? trigger.textContent : inputBox ? inputBox.textContent : '') || '').trim().toLowerCase();
    if (/\bcodex\b|\bgpt\b/i.test(txt)) {
      const codexIdx = groups.findIndex((g) => g?.source === 'codex');
      if (codexIdx >= 0) return codexIdx;
    }
    const specificIdx = groups.findIndex((g) => {
      if (g?.source === 'codex') return false;
      const dn = lowerText(g?.displayName);
      return (
        dn && !/^gemini(?:\s+models?)?$/.test(dn) && !/^claude(?:\s+models?)?$/.test(dn) &&
        !(/claude/.test(dn) && /gpt/.test(dn)) &&
        txt.includes(dn)
      );
    });
    if (specificIdx >= 0) return specificIdx;
    const wantClaude = /claude|sonnet|opus/i.test(txt);
    const exactFamilyIdx = groups.findIndex((g) => {
      if (g?.source === 'codex') return false;
      const dn = trimText(g?.displayName);
      return wantClaude
        ? /^claude(?:\s+models?)?$/i.test(dn) || (/claude/i.test(dn) && /gpt/i.test(dn))
        : /^gemini(?:\s+models?)?$/i.test(dn);
    });
    if (exactFamilyIdx >= 0) return exactFamilyIdx;
    const broadIdx = groups.findIndex((g) => {
      if (g?.source === 'codex') return false;
      const dn = asText(g?.displayName);
      return wantClaude ? /claude|opus|sonnet/i.test(dn) : /gemini/i.test(dn);
    });
    return broadIdx >= 0 ? broadIdx : 0;
  }

  function barColorForPct(pct, warnAt = 70, critAt = 85) {
    if (pct >= critAt) return '#DC2626';
    if (pct >= warnAt) return '#D97706';
    return 'var(--primary, #2F75C3)';
  }

  function barColorForPoolPct(pct, displayName = '', warnAt = 75, critAt = 90) {
    if (pct >= critAt) return '#DC2626';
    if (pct >= warnAt) return '#D97706';
    const dn = trimText(displayName);
    if (/^gpt\b|\bcodex\b/i.test(dn)) return '#10A37F';
    if (/claude|opus|sonnet/i.test(dn)) return '#D97757';
    return 'var(--primary, #2F75C3)';
  }

  function ensureQuotaPopover() {
    let pop = elementById(UI_AG_CLAUDE_QUOTA_POPOVER);
    if (pop) return pop;
    pop = newElement('div', { id: UI_AG_CLAUDE_QUOTA_POPOVER, [ATTR_AG_I18N_IGNORE]: '1', [ATTR_OPEN]: 'false' });
    bindEvent(pop, 'click', (e) => {
      const compactBtn = consumeAction(e, '[data-ag-qp-compact]');
      if (compactBtn) {
        if (!compactBtn.disabled) triggerConversationCompact();
        return;
      }
      const handoffBtn = consumeAction(e, '[data-ag-qp-handoff]');
      if (handoffBtn) {
        if (!handoffBtn.disabled) {
          const cid = readAttr(handoffBtn, 'data-ag-qp-cid') || getActiveCascadeId() || '';
          closeQuotaPopover();
          if (cid) void rt.anchors?.executeHandoff({ cid });
        }
        return;
      }
      const tabBtn = nearest(e.target, '[data-ag-quota-tab]');
      if (tabBtn) {
        e.stopPropagation();
        selectedQuotaGroupIdx = Number(readAttr(tabBtn, 'data-ag-quota-tab')) || 0;
        renderQuotaPopoverBody();
        return;
      }
      const viewAll = nearest(e.target, '[data-ag-quota-view-all]');
      if (viewAll) {
        e.stopPropagation();
        closeQuotaPopover();
        const settingsBtn = pageElement('button[data-testid="settings-button"]');
        if (settingsBtn) {
          settingsBtn.click();
          let tries = 0;
          const jumpModels = () => {
            const modelsBtn = pageElement('button[data-testid="settings-nav-item-Models"]');
            if (modelsBtn) { modelsBtn.click(); } else if (++tries < 12) { frame(jumpModels); }
          };
          frame(jumpModels);
        }
      }
    });
    appendNode(document.body, pop);
    return pop;
  }

  function readQuotaPopoverPos() {
    const ring = elementById(UI_AG_CLAUDE_CTX_RING);
    if (!ring) return null;
    const r = rectOf(ring), popW = 344;
    const left = Math.max(12, Math.min(Math.round(r.left - 84), window.innerWidth - popW - 14));
    const bottom = Math.max(12, Math.round(window.innerHeight - r.top + 10));
    return { left, bottom };
  }

  function positionQuotaPopover(preReadPos = null) {
    const pop = elementById(UI_AG_CLAUDE_QUOTA_POPOVER);
    if (!pop) return;
    applyQuotaPosition(pop, preReadPos || readQuotaPopoverPos());
  }

  function getQuotaDisplayMode() { return rtState.quotaDisplayMode || 'used'; }

  function renderQuotaPopoverBody(opts = null) {
    const skipPosition = Boolean(opts && opts.skipPosition);
    const prePos = skipPosition ? null : readQuotaPopoverPos();
    const isRemainingMode = getQuotaDisplayMode() === 'remaining';
    const curCid = getActiveCascadeId();
    const ctx = rtState.latestCtxState;
    const hasCtx = curCid && ctx.cascadeId === curCid && ctx.hasData;
    const known = hasCtx && ctx.hasLimit;
    const compactStatus = detectCompactStatus(curCid), paneRunning = isPaneCurrentlyRunning();
    const { preUsed, limitLabel, summaryLabel, summaryPct } = extractCompactLabels(rtState.latestCtxState, curCid);
    let ctxPct = known ? ctx.pct : 0, ctxPctLabel = known ? ctxPct + '%' : '—';
    let ctxSub = known ? ctx.ratioText + (ctx.outText ? ' · ' + ctx.outText : '') : contextMessage(hasCtx && ctx, L);
    let ctxColor = barColorForPct(ctxPct, 70, 85), fillCompacting = false, compactState = 'ready';
    let compactUrgent = '';
    if (compactStatus === 'compacting') {
      ctxPct = 14;
      ctxPctLabel = '…';
      ctxSub = preUsed ? L(`正在压缩 ${preUsed}…`, `Compacting ${preUsed}…`) : L('正在生成压缩摘要…', 'Summarizing context…');
      ctxColor = 'var(--primary, #2F75C3)';
      fillCompacting = true;
      compactState = 'compacting';
    } else if (compactStatus === 'compacted') {
      if (summaryLabel && limitLabel) {
        ctxPct = Math.max(2, summaryPct);
        ctxPctLabel = `${summaryPct}%`;
        ctxSub = `${summaryLabel} / ${limitLabel}`;
      } else {
        ctxPct = 0;
        ctxPctLabel = '—';
        ctxSub = summaryLabel
          ? compactedUnknown(summaryLabel, L)
          : L('已完成压缩 · 下轮刷新', 'Compacted · refreshes next turn');
      }
      ctxColor = 'var(--primary, #2F75C3)';
      compactState = 'compacted';
    } else if (!hasCtx) { compactState = 'empty'; } else if (paneRunning) { compactState = 'busy'; } else { compactUrgent = ctxPct >= 85 ? 'crit' : ctxPct >= 70 ? 'warn' : ''; }
    discoverQuotaService();
    const tierShort = rtState.cachedUserTierName
      ? rtState.cachedUserTierName.replace(/^Google\s+AI\s+/i, '').trim() || rtState.cachedUserTierName
      : '';
    const tierSuffix = tierShort ? ` · ${tierShort}` : '', groups = rtState.cachedQuotaGroups || [];
    if (groups.length > 0 && (selectedQuotaGroupIdx < 0 || selectedQuotaGroupIdx >= groups.length)) {
      selectedQuotaGroupIdx = detectDefaultGroupIndex(groups);
    }
    let quotaStateTag = 'ok', quotaRowData = [];
    if (!rtState.cachedQuotaGroups && rtState.quotaFetchInFlight) { quotaStateTag = 'loading'; } else if (groups.length === 0) { quotaStateTag = 'empty'; } else {
      const grp = groups[selectedQuotaGroupIdx] || groups[0];
      const grpShort = localizeGroupShortName(grp.displayName), sortedBuckets = sortBuckets(grp.buckets);
      quotaRowData = sortedBuckets.map((b) => {
        const { usedRaw, barRaw, pctLabel, tipBase: itemTip } = quotaLabels(b, isRemainingMode, L);
        const win = lowerText(b.window);
        const title =
          win === '5h'
            ? L('5 小时限额', '5-hour limit')
            : win === 'weekly'
              ? L(`每周 · ${grpShort}`, `Weekly · ${grpShort}`)
              : win === 'daily' ? L(`每日 · ${grpShort}`, `Daily · ${grpShort}`) : b.displayName || L('使用限额', 'Usage limit');
        const resetTxt = formatResetLabel(b, usedRaw);
        const fillCol = barColorForPoolPct(usedRaw, grp.displayName, 75, 90);
        return { title, resetTxt, pctLabel, itemTip, barW: `${barRaw.toFixed(1)}%`, fillCol };
      });
    }
    const handoffDisabled = compactState === 'empty' || compactState === 'busy' || !curCid;
    const tabsSig = groups.length > 1 ? groups.map((g) => localizeGroupShortName(g.displayName)).join('\x1f') : '';
    const rowsSig = quotaRowData.map((r) => `${r.title}|${r.resetTxt}|${r.pctLabel}|${r.barW}|${r.fillCol}`).join('\x1e');
    const bodySig = [
      FEAT.i18n ? 1 : 0, isRemainingMode ? 1 : 0, curCid, ctxPct, ctxPctLabel, ctxSub, ctxColor,
      fillCompacting ? 1 : 0, compactState, compactUrgent, handoffDisabled ? 1 : 0, preUsed || '',
      summaryLabel || '', tierSuffix, selectedQuotaGroupIdx, quotaStateTag, tabsSig, rowsSig,
    ].join('\x1d');
    const pop = ensureQuotaPopover();
    if (pop.childElementCount > 0 && bodySig === lastQuotaBodySig) {
      if (!skipPosition) applyQuotaPosition(pop, prePos);
      return;
    }
    lastQuotaBodySig = bodySig;

    const mkCompactBtn = (stateVal, disabled, title, icon, label, urgent) =>
      h(
        'button',
        {
          type: 'button', className: 'ag-qp-compact-btn', 'data-ag-qp-compact': 'true', 'data-state': stateVal,
          ...(urgent ? { 'data-urgent': urgent } : {}),
          disabled, title,
        },
        renderIcon(icon), h('span', null, label)
      );
    let compactBtnNode = null;
    if (compactState === 'compacting') {
      compactBtnNode = mkCompactBtn(
        'compacting', true, L('正在总结历史并压缩上下文…', 'Summarizing history and compacting context…'), SVG_COMPACT_ICON,
        L('压缩中…', 'Compacting…')
      );
    } else if (compactState === 'compacted') {
      const doneTitle =
        preUsed && summaryLabel
          ? L(
              `已将 ${preUsed} 上下文压缩为 ${summaryLabel} 摘要，发下一条消息即按新上下文计费`,
              `Compacted ${preUsed} into a ${summaryLabel} summary; refreshes on next message`
            )
          : L('当前对话历史已完成压缩，发下一条消息即按新上下文计费', 'Context compacted; refreshes on next message');
      compactBtnNode = mkCompactBtn('compacted', true, doneTitle, SVG_COMPACT_DONE, L('已压缩', 'Compacted'));
    } else if (compactState === 'empty') {
      compactBtnNode = mkCompactBtn(
        'empty', true, L('当前会话暂无可压缩上下文', 'No context to compact yet'), SVG_COMPACT_ICON, L('压缩', 'Compact')
      );
    } else if (compactState === 'busy') {
      compactBtnNode = mkCompactBtn(
        'busy', true,
        L('请等待当前回复结束后再压缩上下文', 'Wait for the current response to finish before compacting'),
        SVG_COMPACT_ICON, L('压缩', 'Compact')
      );
    } else {
      compactBtnNode = mkCompactBtn(
        'ready', false,
        L('立即执行 /compact 压缩当前对话上下文', 'Run /compact to compress this conversation context'),
        SVG_COMPACT_ICON, L('压缩', 'Compact'), compactUrgent
      );
    }

    const handoffBtnNode = h(
      'button',
      {
        type: 'button', className: 'ag-qp-handoff-btn', 'data-ag-qp-handoff': 'true',
        'data-ag-qp-cid': curCid || '', disabled: handoffDisabled,
        title: handoffDisabled
          ? L('当前会话暂不可在新对话继续', 'Cannot continue in a new chat right now')
          : L('携带当前上下文摘要在新对话继续', 'Carry context over and continue in a new chat'),
      },
      L('在新对话继续', 'Continue in new chat')
    );

    const tabsNode =
      groups.length > 1
        ? classDiv(h, 'ag-qp-tabs', null,
            groups.map((g, idx) =>
              h(
                'button',
                {
                  type: 'button', className: 'ag-qp-tab', 'data-ag-quota-tab': String(idx),
                  ...(idx === selectedQuotaGroupIdx ? { 'data-active': 'true' } : {}),
                },
                localizeGroupShortName(g.displayName)
              )
            )
          )
        : null;
    let quotaRowNodes = [];
    if (quotaStateTag === 'loading') {
      quotaRowNodes = [classDiv(h, 'ag-qp-empty', null, L('正在读取实时套餐限额…', 'Loading plan usage…'))];
    } else if (quotaStateTag === 'empty') {
      quotaRowNodes = [classDiv(h, 'ag-qp-empty', null, L('暂无可用套餐限额数据', 'No plan usage data available'))];
    } else {
      quotaRowNodes = quotaRowData.map((r) =>
        h(
          'div', { className: 'ag-qp-item', title: r.itemTip },
          classDiv(h, 'ag-qp-row', null, classSpan(h, 'ag-qp-title', null, r.title),
            classSpan(h, 'ag-qp-meta', null, classSpan(h, 'ag-qp-reset', null, r.resetTxt),
              classSpan(h, 'ag-qp-pct', null, r.pctLabel)
            )
          ),
          classDiv(h, 'ag-qp-track', null,
            h('div', { className: 'ag-qp-fill', style: { width: r.barW, background: r.fillCol } })
          )
        )
      );
    }

    setChildren(
      pop,
      classDiv(h, 'ag-qp-hdr', null,
        classSpan(h, 'ag-qp-tier', null,
          `${isRemainingMode ? L('套餐可用额度', 'Plan quota left') : L('套餐使用限额', 'Plan usage')}${tierSuffix}`
        ),
        actionButton(h, { className: 'ag-qp-all', 'data-ag-quota-view-all': 'true' },
          h('span', null, L('查看全部', 'View all')),
          strokeSvg(12, ['M3.5 8h9m0 0L8.8 4.3M12.5 8l-3.7 3.7'], { 'stroke-width': '1.5' }, '0 0 16 16')
        )
      ),
      h(
        'div', { className: 'ag-qp-item' },
        classDiv(h, 'ag-qp-row', null,
          classSpan(h, 'ag-qp-title-group', null, classSpan(h, 'ag-qp-title', null, L('当前上下文', 'Context window')),
            compactBtnNode, handoffBtnNode
          ),
          classSpan(h, 'ag-qp-meta', null, classSpan(h, 'ag-qp-reset', null, ctxSub),
            classSpan(h, 'ag-qp-pct', null, ctxPctLabel)
          )
        ),
        classDiv(h, 'ag-qp-track', null,
          h('div', {
            className: 'ag-qp-fill',
            ...(fillCompacting ? { 'data-compacting': 'true' } : {}),
            style: { width: `${ctxPct}%`, background: ctxColor },
          })
        )
      ),
      classDiv(h, 'ag-qp-divider', null), tabsNode, classDiv(h, 'ag-qp-group-list', null, quotaRowNodes)
    );
    if (!skipPosition) applyQuotaPosition(pop, prePos);
    rt.scheduleSync?.('composer', true);
  }

  function openQuotaPopover() {
    const prePos = readQuotaPopoverPos();
    rtState.quotaPopoverOpen = true;
    selectedQuotaGroupIdx = -1;
    discoverQuotaService(true);
    const needForce = !rtState.cachedQuotaGroups || Date.now() - rtState.lastForceQuotaFetchTs > 5000;
    fetchQuotaSummary(needForce);
    const ring = elementById(UI_AG_CLAUDE_CTX_RING);
    if (ring && readAttr(ring, ATTR_OPEN) !== 'true') writeAttr(ring, ATTR_OPEN, 'true');
    const pop = ensureQuotaPopover();
    applyQuotaPosition(pop, prePos);
    if (!rtState.cachedQuotaGroups && rtState.quotaFetchInFlight) {
      writeAttr(pop, ATTR_LOADING_HOLD, 'true');
      cancelLater(quotaHoldTimer);
      quotaHoldTimer = later(() => { quotaHoldTimer = 0; dropAttr(pop, ATTR_LOADING_HOLD); }, 90);
    } else { dropAttr(pop, ATTR_LOADING_HOLD); }
    renderQuotaPopoverBody({ skipPosition: true });
    setAttr(pop, ATTR_OPEN, 'true');
  }

  function closeQuotaPopover() {
    rtState.quotaPopoverOpen = false;
    cancelLater(quotaHoldTimer);
    quotaHoldTimer = 0;
    const ring = elementById(UI_AG_CLAUDE_CTX_RING);
    if (ring) writeAttr(ring, ATTR_OPEN, 'false');
    const pop = elementById(UI_AG_CLAUDE_QUOTA_POPOVER);
    if (pop) { dropAttr(pop, ATTR_LOADING_HOLD); writeAttr(pop, ATTR_OPEN, 'false'); }
  }

  function formatRingQuotaSummary(groups) {
    if (!isArray(groups) || groups.length === 0) return '';
    const isRemainingMode = getQuotaDisplayMode() === 'remaining';
    const parts = [];
    for (const g of groups) {
      const buckets = asList(g?.buckets);
      if (!buckets.length) continue;
      const gShort = localizeGroupShortName(g.displayName);
      const winParts = sortBuckets(buckets).map((b) => {
          const { displayPctStr: pctStr } = bucketPercentages(b, isRemainingMode);
          const win = lowerText(b.window);
          const winLbl = win === '5h' ? '5h' : win === 'weekly' ? L('周', 'Wk') : win === 'daily' ? L('日', 'Day') : '';
          const suffix = isRemainingMode ? L('可用', ' left') : '';
          return `${winLbl ? `${winLbl} ` : ''}${pctStr}%${suffix}`;
        });
      if (winParts.length) parts.push(`${gShort} ${winParts.join(', ')}`);
    }
    return parts.join(' · ');
  }

  function updateComposerRingVisuals() {
    const ring = elementById(UI_AG_CLAUDE_CTX_RING);
    if (!ring) return;
    const curCid = getActiveCascadeId();
    const ctx = rtState.latestCtxState;
    const hasCtx = curCid && ctx.cascadeId === curCid && ctx.hasData;
    const compactStatus = detectCompactStatus(curCid);
    const { preUsed, limitLabel, summaryLabel, summaryPct } = extractCompactLabels(rtState.latestCtxState, curCid);
    const arc = findOne(ring, '.ag-ctx-ring-arc');
    const quotaSummary = formatRingQuotaSummary(rtState.cachedQuotaGroups);
    const quotaSuffix = quotaSummary ? ` · ${quotaSummary}` : '';
    const busy = compactStatus === 'compacting', done = compactStatus === 'compacted';
    const used = done ? summaryLabel : hasCtx ? ctx.usedLabel : '';
    const known = done ? summaryPct != null : hasCtx && ctx.hasLimit;
    const pct = busy ? 18 : known ? done ? Math.max(2, summaryPct) : ctx.pct : 0;
    setAttr(ring, 'data-ctx-state', known ? 'known' : used ? 'unknown-limit' : 'unavailable');
    setAttr(ring, 'data-ctx-used', used || null);
    setAttr(ring, 'data-ctx-ratio', known ? done ? used + ' / ' + limitLabel : ctx.ratioText : null);
    setAttr(ring, 'data-ctx-pct', known ? done ? summaryPct : ctx.pct : null);
    if (arc) {
      setStyle(arc, 'strokeDashoffset', (RING_CIRC * (1 - pct / 100)).toFixed(2));
      setStyle(arc, 'strokeOpacity', pct <= 0 ? '0' : '1');
    }
    setAttr(ring, 'data-level', busy || done ? 'normal' : pct >= 85 ? 'crit' : pct >= 70 ? 'warn' : 'normal');
    setAttr(ring, 'data-compact-state', busy || done ? compactStatus : null);
    if (busy) {
      const nextTitle = preUsed
        ? L(`正在压缩上下文 (原 ${preUsed})… · 点击查看状态`, `Compacting context (was ${preUsed})… · Click for status`)
        : L('正在压缩上下文… · 点击查看状态', 'Compacting context… · Click for status');
      if (ring.title !== nextTitle) ring.title = nextTitle;
      return;
    }

    const anchorGen = rt.anchors?.getCompactionCount ? rt.anchors.getCompactionCount(curCid) : rt.anchors?.getSignal?.(curCid)?.compactionCount;
    const gen = Math.max(0, Number(anchorGen || (hasCtx ? rtState.latestCtxState.compactionCount : 0) || 0));
    const genLabel = gen > 0 ? L(`已压缩 ${gen} 次 · `, `Compacted ${gen}x · `) : '';
    const actionLabel = L('点击查看限额、压缩或在新对话继续', 'Click for usage, compact, or continue in new chat');
    const titleSuffix = ` · ${genLabel}${actionLabel}${quotaSuffix}`;
    if (done) {
      const nextTitle =
        (summaryLabel && limitLabel
          ? L(
              `当前上下文 ${summaryLabel} / ${limitLabel} (${summaryPct}%${preUsed ? ` · 原 ${preUsed} 已压缩` : ''})`,
              `Context ${summaryLabel} / ${limitLabel} (${summaryPct}%${preUsed ? ` · compacted from ${preUsed}` : ''})`
            )
          : summaryLabel
            ? compactedUnknown(summaryLabel, L)
            : L('当前上下文已压缩', 'Context compacted')) + titleSuffix;
      if (ring.title !== nextTitle) ring.title = nextTitle;
      return;
    }

    const label = known ? ctx.ratioText + ' (' + pct + '%)' : contextMessage(ctx, L);
    const title = hasCtx ? L('当前上下文 ', 'Context ') + label : L('当前上下文：—（无法获取当前上下文）', 'Context: — (Context unavailable)');
    if (ring.title !== title + titleSuffix) ring.title = title + titleSuffix;
  }

  function createContextRingSvg() {
    const svgNs = 'http://www.w3.org/2000/svg', svg = document.createElementNS(svgNs, 'svg');
    writeAttr(svg, 'width', '15');
    writeAttr(svg, 'height', '15');
    writeAttr(svg, 'viewBox', '0 0 20 20');
    writeAttr(svg, ATTR_ARIA_HIDDEN, 'true');
    const track = document.createElementNS(svgNs, 'circle');
    writeAttr(track, 'class', 'ag-ctx-ring-track');
    writeAttr(track, 'cx', '10');
    writeAttr(track, 'cy', '10');
    writeAttr(track, 'r', '7');
    writeAttr(track, 'fill', 'none');
    writeAttr(track, 'stroke-width', '2.15');
    const arc = document.createElementNS(svgNs, 'circle');
    writeAttr(arc, 'class', 'ag-ctx-ring-arc');
    writeAttr(arc, 'cx', '10');
    writeAttr(arc, 'cy', '10');
    writeAttr(arc, 'r', '7');
    writeAttr(arc, 'fill', 'none');
    writeAttr(arc, 'stroke-width', '2.15');
    writeAttr(arc, 'stroke-linecap', 'round');
    const circStr = RING_CIRC.toFixed(2);
    writeAttr(arc, 'stroke-dasharray', circStr);
    writeAttr(arc, 'stroke-dashoffset', circStr);
    svg.append(track, arc);
    return svg;
  }

  function ensureComposerContextRing() {
    const inputBox = getActiveInputBox();
    if (!inputBox) return;

    /* On the Home `/` screen, the composer has a top project/location row that ALSO matches
       `div.flex.min-w-0.flex-1.items-center`; anchor off `model-selector-trigger` first so the
       ring always mounts beside the model picker in the bottom toolbar instead of top-right. */
    const modelBtn = findOne(inputBox, SEL_BUTTON_MODEL_SELECTOR_TRIGGER);
    let modelWrap = null;
    if (modelBtn) {
      const bar = nearest(modelBtn, 'div.flex.min-w-0.flex-1.items-center') || modelBtn.parentElement;
      if (bar) {
        let cur = modelBtn;
        while (cur && cur.parentElement && cur.parentElement !== bar) cur = cur.parentElement;
        if (cur && cur.parentElement === bar) modelWrap = cur;
      }
    }
    if (!modelWrap) {
      const leftGroup = findOne(inputBox, 'div.flex.min-w-0.flex-1.items-center');
      if (leftGroup) {
        modelWrap = Array.from(leftGroup.children).find(
          (ch) => ch.tagName === 'DIV' && ch.id !== UI_AG_LIVE_METRICS_PILL && findOne(ch, 'button')
        );
      }
    }
    if (!modelWrap) return;
    let ring = elementById(UI_AG_CLAUDE_CTX_RING), newlyInserted = false;
    if (!ring) {
      newlyInserted = true;
      ring = newElement('button', { id: UI_AG_CLAUDE_CTX_RING, type: 'button', [ATTR_NO_DRAG]: '', [ATTR_AG_I18N_IGNORE]: '1' });
      writeAttr(ring, ATTR_OPEN, rtState.quotaPopoverOpen ? 'true' : 'false');
      writeAttr(ring, ATTR_ARIA_LABEL, L('上下文与套餐使用限额', 'Context window & plan usage'));
      appendNode(ring, createContextRingSvg());
      bindEvent(ring, 'pointerenter', () => {
        if (!rtState.quotaPopoverOpen && (!rtState.cachedQuotaGroups || Date.now() - rtState.lastForceQuotaFetchTs > 10000)) {
          fetchQuotaSummary(true);
        }
      });
      bindEvent(ring, 'click', (e) => {
        e.stopPropagation();
        if (rtState.quotaPopoverOpen) { closeQuotaPopover(); } else { openQuotaPopover(); }
      });
    }
    if (modelWrap.nextElementSibling !== ring) { modelWrap.insertAdjacentElement('afterend', ring); newlyInserted = true; }
    updateComposerRingVisuals();
    if (!quotaWarmupDone && discoverQuotaService(false)) {
      quotaWarmupDone = true;
      later(() => {
        if (!rtState.disposed && FEAT.contextRing && (!rtState.cachedQuotaGroups || Date.now() - rtState.lastForceQuotaFetchTs > 10000)) {
          fetchQuotaSummary(true);
        }
      }, 120);
    }
    if (newlyInserted) frame(() => rt.metrics?.ensurePill(true));
  }

  function clearLoadingHold() {
    if (quotaHoldTimer) { cancelLater(quotaHoldTimer); quotaHoldTimer = 0; }
    const popEl = elementById(UI_AG_CLAUDE_QUOTA_POPOVER);
    if (popEl) dropAttr(popEl, ATTR_LOADING_HOLD);
  }

  function resetSelectedGroup() { selectedQuotaGroupIdx = -1; }

  const onOutsidePopoverPointerDown = (e) => {
    if (!rtState.quotaPopoverOpen) return;
    const pop = elementById(UI_AG_CLAUDE_QUOTA_POPOVER), ring = elementById(UI_AG_CLAUDE_CTX_RING);
    if ((pop && pop.contains(e.target)) || (ring && ring.contains(e.target))) return;
    closeQuotaPopover();
  };
  const onPopoverKeyDown = (e) => { if (rtState.quotaPopoverOpen && e.key === 'Escape') { closeQuotaPopover(); } };
  const onWindowResizePopover = () => { if (rtState.quotaPopoverOpen) positionQuotaPopover(); };
  const onQuotaDisplayModeChanged = () => {
    if (rtState.disposed) return;
    updateComposerRingVisuals();
    if (rtState.quotaPopoverOpen) renderQuotaPopoverBody();
  };
  bindEvent(document, 'pointerdown', onOutsidePopoverPointerDown, true);
  bindEvent(document, 'keydown', onPopoverKeyDown, true);
  bindEvent(window, 'resize', onWindowResizePopover);

  function dispose() {
    cancelLater(quotaHoldTimer);
    quotaHoldTimer = 0;
    lastQuotaBodySig = '';
    unbindEvent(document, 'pointerdown', onOutsidePopoverPointerDown, true);
    unbindEvent(document, 'keydown', onPopoverKeyDown, true);
    unbindEvent(window, 'resize', onWindowResizePopover);
    pageElements('#ag-claude-ctx-ring, #ag-claude-quota-popover').forEach((el) => el.remove());
  }

  return {
    onQuotaDisplayModeChanged, formatResetLabel, localizeGroupShortName, detectDefaultGroupIndex, getQuotaDisplayMode,
    formatQuotaUsedPctStr, renderQuotaPopoverBody, openQuotaPopover, closeQuotaPopover, formatRingQuotaSummary,
    updateComposerRingVisuals, ensureComposerContextRing, clearLoadingHold, resetSelectedGroup, dispose,
  };
}
