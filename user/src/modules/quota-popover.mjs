/**
 * Composer Context Ring (`#ag-claude-ctx-ring`), Plan Usage Quota Popover (`#ag-claude-quota-popover`),
 * and quota display/reset formatting helpers.
 * Imported by `user/src/modules/metrics-quota.mjs`.
 */
import { h, setChildren, strokeSvg, renderIcon } from '../core/dom-svg.mjs';

export function createQuotaPopoverController(rt, deps) {
  const { FEAT, L, state: rtState, frame, later, cancelLater } = rt;
  const {
    SVG_COMPACT_ICON,
    SVG_COMPACT_DONE,
    getActiveCascadeId,
    getActiveInputBox,
    isPaneCurrentlyRunning,
    detectCompactStatus,
    extractCompactLabels,
    triggerConversationCompact,
    discoverQuotaService,
    fetchQuotaSummary,
  } = deps;

  const RING_CIRC = 2 * Math.PI * 7;
  let quotaHoldTimer = 0;
  let quotaWarmupDone = false;
  let selectedQuotaGroupIdx = -1;

  function formatResetLabel(bucket, usedPct) {
    const win = String(bucket.window || '').trim().toLowerCase();
    const secStr = bucket.resetTime && bucket.resetTime.seconds !== undefined ? String(bucket.resetTime.seconds) : '';
    const resetMs = secStr ? Number(secStr) * 1000 : 0;

    if (win === '5h' && usedPct === 0 && !bucket.description) {
      return L('从发送第一条消息时起算', 'Starts on first message');
    }
    if (!resetMs || Number.isNaN(resetMs)) {
      return usedPct === 0 ? L('从发送第一条消息时起算', 'Starts on first message') : '';
    }
    const diffMs = resetMs - Date.now();
    if (diffMs <= 60000) return L('即将重置', 'Resets soon');

    if (win === 'weekly') {
      const dt = new Date(resetMs);
      const weekdaysZh = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
      const weekdaysEn = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      const hh = String(dt.getHours()).padStart(2, '0');
      const mm = String(dt.getMinutes()).padStart(2, '0');
      return FEAT.i18n ? `${weekdaysZh[dt.getDay()]} ${hh}:${mm} 重置` : `Resets ${weekdaysEn[dt.getDay()]} ${hh}:${mm}`;
    }

    const totalMins = Math.floor(diffMs / 60000);
    const hrs = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    if (hrs > 0) {
      if (FEAT.i18n) return mins > 0 ? `${hrs} 小时 ${mins} 分后重置` : `${hrs} 小时后重置`;
      return mins > 0 ? `Resets in ${hrs}h ${mins}m` : `Resets in ${hrs}h`;
    }
    const m = Math.max(1, mins);
    return FEAT.i18n ? `${m} 分钟后重置` : `Resets in ${m}m`;
  }

  function localizeGroupShortName(name) {
    const s = String(name || '').trim();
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
    const inputBox = document.getElementById('antigravity.agentSidePanelInputBox');
    const trigger = inputBox && inputBox.querySelector('button[data-testid="model-selector-trigger"]');
    const txt = ((trigger ? trigger.textContent : inputBox ? inputBox.textContent : '') || '').trim().toLowerCase();
    if (/\bcodex\b|\bgpt\b/i.test(txt)) {
      const codexIdx = groups.findIndex((g) => g?.source === 'codex');
      if (codexIdx >= 0) return codexIdx;
    }
    const specificIdx = groups.findIndex((g) => {
      if (g?.source === 'codex') return false;
      const dn = String(g?.displayName || '').trim().toLowerCase();
      return (
        dn &&
        !/^gemini(?:\s+models?)?$/.test(dn) &&
        !/^claude(?:\s+models?)?$/.test(dn) &&
        !(/claude/.test(dn) && /gpt/.test(dn)) &&
        txt.includes(dn)
      );
    });
    if (specificIdx >= 0) return specificIdx;
    const wantClaude = /claude|sonnet|opus/i.test(txt);
    const exactFamilyIdx = groups.findIndex((g) => {
      if (g?.source === 'codex') return false;
      const dn = String(g?.displayName || '').trim();
      return wantClaude
        ? /^claude(?:\s+models?)?$/i.test(dn) || (/claude/i.test(dn) && /gpt/i.test(dn))
        : /^gemini(?:\s+models?)?$/i.test(dn);
    });
    if (exactFamilyIdx >= 0) return exactFamilyIdx;
    const broadIdx = groups.findIndex((g) => {
      if (g?.source === 'codex') return false;
      const dn = String(g?.displayName || '');
      return wantClaude ? /claude|opus|sonnet/i.test(dn) : /gemini/i.test(dn);
    });
    return broadIdx >= 0 ? broadIdx : 0;
  }

  function readBucketRemaining(b) {
    if (b?.remaining?.case === 'remainingFraction' && typeof b.remaining.value === 'number') {
      return b.remaining.value;
    }
    return typeof b?.remainingFraction === 'number' ? b.remainingFraction : 1;
  }

  function barColorForPct(pct, warnAt = 70, critAt = 85) {
    if (pct >= critAt) return '#DC2626';
    if (pct >= warnAt) return '#D97706';
    return 'var(--primary, #2F75C3)';
  }

  function barColorForPoolPct(pct, displayName = '', warnAt = 75, critAt = 90) {
    if (pct >= critAt) return '#DC2626';
    if (pct >= warnAt) return '#D97706';
    const dn = String(displayName || '').trim();
    if (/^gpt\b|\bcodex\b/i.test(dn)) return '#10A37F';
    if (/claude|opus|sonnet/i.test(dn)) return '#D97757';
    return 'var(--primary, #2F75C3)';
  }

  function ensureQuotaPopover() {
    let pop = document.getElementById('ag-claude-quota-popover');
    if (pop) return pop;
    pop = document.createElement('div');
    pop.id = 'ag-claude-quota-popover';
    pop.setAttribute('data-ag-i18n-ignore', '1');
    pop.setAttribute('data-open', 'false');
    pop.addEventListener('click', (e) => {
      const compactBtn = e.target.closest('[data-ag-qp-compact]');
      if (compactBtn) {
        e.preventDefault();
        e.stopPropagation();
        if (!compactBtn.disabled) triggerConversationCompact();
        return;
      }
      const tabBtn = e.target.closest('[data-ag-quota-tab]');
      if (tabBtn) {
        e.stopPropagation();
        selectedQuotaGroupIdx = Number(tabBtn.getAttribute('data-ag-quota-tab')) || 0;
        renderQuotaPopoverBody();
        return;
      }
      const viewAll = e.target.closest('[data-ag-quota-view-all]');
      if (viewAll) {
        e.stopPropagation();
        closeQuotaPopover();
        const settingsBtn = document.querySelector('button[data-testid="settings-button"]');
        if (settingsBtn) {
          settingsBtn.click();
          let tries = 0;
          const jumpModels = () => {
            const modelsBtn = document.querySelector('button[data-testid="settings-nav-item-Models"]');
            if (modelsBtn) {
              modelsBtn.click();
            } else if (++tries < 12) {
              frame(jumpModels);
            }
          };
          frame(jumpModels);
        }
      }
    });
    document.body.appendChild(pop);
    return pop;
  }

  function positionQuotaPopover() {
    const ring = document.getElementById('ag-claude-ctx-ring');
    const pop = document.getElementById('ag-claude-quota-popover');
    if (!ring || !pop) return;
    const r = ring.getBoundingClientRect();
    const popW = 344;
    const left = Math.max(12, Math.min(Math.round(r.left - 84), window.innerWidth - popW - 14));
    const bottom = Math.max(12, Math.round(window.innerHeight - r.top + 10));
    pop.style.left = `${left}px`;
    pop.style.bottom = `${bottom}px`;
  }

  function getQuotaDisplayMode() {
    try {
      const attr =
        typeof document === 'object' && document?.documentElement
          ? document.documentElement.getAttribute('data-agy-quota-display')
          : null;
      if (attr === 'remaining' || attr === 'used') return attr;
      if (typeof localStorage === 'object' && localStorage) {
        const raw = localStorage.getItem('agy_studio_prefs_cache_v1');
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.quotaDisplayMode === 'remaining') return 'remaining';
        }
      }
    } catch {}
    return 'used';
  }

  function formatQuotaUsedPctStr(val) {
    const clamped = Math.max(0, Math.min(100, val));
    if (clamped <= 0) return '0';
    if (clamped >= 99.95) return '100';
    return clamped.toFixed(1).replace(/\.0$/, '');
  }

  function renderQuotaPopoverBody() {
    const pop = ensureQuotaPopover();
    const isRemainingMode = getQuotaDisplayMode() === 'remaining';
    const curCid = getActiveCascadeId();
    const hasCtx = Boolean(curCid && rtState.latestCtxState.cascadeId === curCid && rtState.latestCtxState.hasData);
    const compactStatus = detectCompactStatus(curCid);
    const paneRunning = isPaneCurrentlyRunning();
    const { preUsed, limitLabel, summaryLabel, summaryPct } = extractCompactLabels(rtState.latestCtxState, curCid);

    let ctxPct = hasCtx ? rtState.latestCtxState.pct : 0;
    let ctxPctLabel = `${ctxPct}%`;
    let ctxSub = hasCtx
      ? `${rtState.latestCtxState.ratioText}${rtState.latestCtxState.outText ? ` · ${rtState.latestCtxState.outText}` : ''}`
      : L('当前会话暂无消耗', 'No usage yet');
    let ctxColor = barColorForPct(ctxPct, 70, 85);
    let fillCompacting = false;
    let compactBtnNode = null;
    const mkCompactBtn = (stateVal, disabled, title, icon, label, urgent) =>
      h(
        'button',
        {
          type: 'button',
          className: 'ag-qp-compact-btn',
          'data-ag-qp-compact': 'true',
          'data-state': stateVal,
          ...(urgent ? { 'data-urgent': urgent } : {}),
          disabled,
          title,
        },
        renderIcon(icon),
        h('span', null, label)
      );

    if (compactStatus === 'compacting') {
      ctxPct = 14;
      ctxPctLabel = '…';
      ctxSub = preUsed ? L(`正在压缩 ${preUsed}…`, `Compacting ${preUsed}…`) : L('正在生成压缩摘要…', 'Summarizing context…');
      ctxColor = 'var(--primary, #2F75C3)';
      fillCompacting = true;
      compactBtnNode = mkCompactBtn(
        'compacting',
        true,
        L('正在总结历史并压缩上下文…', 'Summarizing history and compacting context…'),
        SVG_COMPACT_ICON,
        L('压缩中…', 'Compacting…')
      );
    } else if (compactStatus === 'compacted') {
      if (summaryLabel && limitLabel) {
        ctxPct = Math.max(2, summaryPct);
        ctxPctLabel = `${summaryPct}%`;
        ctxSub = `${summaryLabel} / ${limitLabel}`;
      } else {
        ctxPct = hasCtx ? 2 : 0;
        ctxPctLabel = '—';
        ctxSub = L('已完成压缩 · 下轮刷新', 'Compacted · refreshes next turn');
      }
      ctxColor = 'var(--primary, #2F75C3)';
      const doneTitle =
        preUsed && summaryLabel
          ? L(
              `已将 ${preUsed} 上下文压缩为 ${summaryLabel} 摘要，发下一条消息即按新上下文计费`,
              `Compacted ${preUsed} into a ${summaryLabel} summary; refreshes on next message`
            )
          : L('当前对话历史已完成压缩，发下一条消息即按新上下文计费', 'Context compacted; refreshes on next message');
      compactBtnNode = mkCompactBtn('compacted', true, doneTitle, SVG_COMPACT_DONE, L('已压缩', 'Compacted'));
    } else if (!hasCtx) {
      compactBtnNode = mkCompactBtn(
        'empty',
        true,
        L('当前会话暂无可压缩上下文', 'No context to compact yet'),
        SVG_COMPACT_ICON,
        L('压缩', 'Compact')
      );
    } else if (paneRunning) {
      compactBtnNode = mkCompactBtn(
        'busy',
        true,
        L('请等待当前回复结束后再压缩上下文', 'Wait for the current response to finish before compacting'),
        SVG_COMPACT_ICON,
        L('压缩', 'Compact')
      );
    } else {
      const urgent = ctxPct >= 85 ? 'crit' : ctxPct >= 70 ? 'warn' : '';
      compactBtnNode = mkCompactBtn(
        'ready',
        false,
        L('立即执行 /compact 压缩当前对话上下文', 'Run /compact to compress this conversation context'),
        SVG_COMPACT_ICON,
        L('压缩', 'Compact'),
        urgent
      );
    }

    discoverQuotaService();
    const tierShort = rtState.cachedUserTierName
      ? rtState.cachedUserTierName.replace(/^Google\s+AI\s+/i, '').trim() || rtState.cachedUserTierName
      : '';
    const tierSuffix = tierShort ? ` · ${tierShort}` : '';

    const groups = rtState.cachedQuotaGroups || [];
    if (groups.length > 0 && (selectedQuotaGroupIdx < 0 || selectedQuotaGroupIdx >= groups.length)) {
      selectedQuotaGroupIdx = detectDefaultGroupIndex(groups);
    }

    const tabsNode =
      groups.length > 1
        ? h(
            'div',
            { className: 'ag-qp-tabs' },
            groups.map((g, idx) =>
              h(
                'button',
                {
                  type: 'button',
                  className: 'ag-qp-tab',
                  'data-ag-quota-tab': String(idx),
                  ...(idx === selectedQuotaGroupIdx ? { 'data-active': 'true' } : {}),
                },
                localizeGroupShortName(g.displayName)
              )
            )
          )
        : null;

    let quotaRowNodes = [];
    if (!rtState.cachedQuotaGroups && rtState.quotaFetchInFlight) {
      quotaRowNodes = [h('div', { className: 'ag-qp-empty' }, L('正在读取实时套餐限额…', 'Loading plan usage…'))];
    } else if (groups.length === 0) {
      quotaRowNodes = [h('div', { className: 'ag-qp-empty' }, L('暂无可用套餐限额数据', 'No plan usage data available'))];
    } else {
      const grp = groups[selectedQuotaGroupIdx] || groups[0];
      const grpShort = localizeGroupShortName(grp.displayName);
      const sortBuckets = (list) =>
        (list || []).slice().sort((a, b) => {
          const rank = (w) => (w === '5h' ? 0 : w === 'daily' ? 1 : 2);
          return rank(String(a.window || '').toLowerCase()) - rank(String(b.window || '').toLowerCase());
        });
      const sortedBuckets = sortBuckets(grp.buckets);

      quotaRowNodes = sortedBuckets.map((b) => {
        const rem = readBucketRemaining(b);
        const usedRaw = Math.max(0, Math.min(100, (1 - rem) * 100));
        const remRaw = Math.max(0, Math.min(100, 100 - usedRaw));
        const usedPctStr = formatQuotaUsedPctStr(usedRaw);
        const remPctStr = formatQuotaUsedPctStr(remRaw);
        const barRaw = isRemainingMode ? remRaw : usedRaw;
        const pctLabel = isRemainingMode ? `${remPctStr}% ${L('可用', 'left')}` : `${usedPctStr}%`;
        const itemTip = isRemainingMode
          ? L(`可用 ${remPctStr}% · 已用 ${usedPctStr}%`, `${remPctStr}% left · ${usedPctStr}% used`)
          : L(`已用 ${usedPctStr}% · 剩余 ${remPctStr}%`, `${usedPctStr}% used · ${remPctStr}% left`);
        const win = String(b.window || '').trim().toLowerCase();
        const title =
          win === '5h'
            ? L('5 小时限额', '5-hour limit')
            : win === 'weekly'
              ? L(`每周 · ${grpShort}`, `Weekly · ${grpShort}`)
              : win === 'daily'
                ? L(`每日 · ${grpShort}`, `Daily · ${grpShort}`)
                : b.displayName || L('使用限额', 'Usage limit');
        const resetTxt = formatResetLabel(b, usedRaw);
        const fillCol = barColorForPoolPct(usedRaw, grp.displayName, 75, 90);
        return h(
          'div',
          { className: 'ag-qp-item', title: itemTip },
          h(
            'div',
            { className: 'ag-qp-row' },
            h('span', { className: 'ag-qp-title' }, title),
            h(
              'span',
              { className: 'ag-qp-meta' },
              h('span', { className: 'ag-qp-reset' }, resetTxt),
              h('span', { className: 'ag-qp-pct' }, pctLabel)
            )
          ),
          h(
            'div',
            { className: 'ag-qp-track' },
            h('div', {
              className: 'ag-qp-fill',
              style: { width: `${barRaw.toFixed(1)}%`, background: fillCol },
            })
          )
        );
      });
    }

    setChildren(
      pop,
      h(
        'div',
        { className: 'ag-qp-hdr' },
        h(
          'span',
          { className: 'ag-qp-tier' },
          `${isRemainingMode ? L('套餐可用额度', 'Plan quota left') : L('套餐使用限额', 'Plan usage')}${tierSuffix}`
        ),
        h(
          'button',
          { type: 'button', className: 'ag-qp-all', 'data-ag-quota-view-all': 'true' },
          h('span', null, L('查看全部', 'View all')),
          strokeSvg(12, ['M3.5 8h9m0 0L8.8 4.3M12.5 8l-3.7 3.7'], { 'stroke-width': '1.5' }, '0 0 16 16')
        )
      ),
      h(
        'div',
        { className: 'ag-qp-item' },
        h(
          'div',
          { className: 'ag-qp-row' },
          h(
            'span',
            { className: 'ag-qp-title-group' },
            h('span', { className: 'ag-qp-title' }, L('当前上下文', 'Context window')),
            compactBtnNode
          ),
          h(
            'span',
            { className: 'ag-qp-meta' },
            h('span', { className: 'ag-qp-reset' }, ctxSub),
            h('span', { className: 'ag-qp-pct' }, ctxPctLabel)
          )
        ),
        h(
          'div',
          { className: 'ag-qp-track' },
          h('div', {
            className: 'ag-qp-fill',
            ...(fillCompacting ? { 'data-compacting': 'true' } : {}),
            style: { width: `${ctxPct}%`, background: ctxColor },
          })
        )
      ),
      h('div', { className: 'ag-qp-divider' }),
      tabsNode,
      h('div', { className: 'ag-qp-group-list' }, quotaRowNodes)
    );
    positionQuotaPopover();
    if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      try { window.dispatchEvent(new CustomEvent('agy:quota-popover-rendered')); } catch {}
    }
  }

  function openQuotaPopover() {
    rtState.quotaPopoverOpen = true;
    selectedQuotaGroupIdx = -1;
    discoverQuotaService(true);
    const needForce = !rtState.cachedQuotaGroups || Date.now() - rtState.lastForceQuotaFetchTs > 5000;
    fetchQuotaSummary(needForce);
    const ring = document.getElementById('ag-claude-ctx-ring');
    if (ring) ring.setAttribute('data-open', 'true');
    const pop = ensureQuotaPopover();
    if (!rtState.cachedQuotaGroups && rtState.quotaFetchInFlight) {
      pop.setAttribute('data-loading-hold', 'true');
      cancelLater(quotaHoldTimer);
      quotaHoldTimer = later(() => {
        quotaHoldTimer = 0;
        pop.removeAttribute('data-loading-hold');
      }, 90);
    } else {
      pop.removeAttribute('data-loading-hold');
    }
    renderQuotaPopoverBody();
    pop.setAttribute('data-open', 'true');
    positionQuotaPopover();
  }

  function closeQuotaPopover() {
    rtState.quotaPopoverOpen = false;
    cancelLater(quotaHoldTimer);
    quotaHoldTimer = 0;
    const ring = document.getElementById('ag-claude-ctx-ring');
    if (ring) ring.setAttribute('data-open', 'false');
    const pop = document.getElementById('ag-claude-quota-popover');
    if (pop) {
      pop.removeAttribute('data-loading-hold');
      pop.setAttribute('data-open', 'false');
    }
  }

  function formatRingQuotaSummary(groups) {
    if (!Array.isArray(groups) || groups.length === 0) return '';
    const isRemainingMode = getQuotaDisplayMode() === 'remaining';
    const sortRank = (w) => (w === '5h' ? 0 : w === 'daily' ? 1 : 2);
    const parts = [];
    for (const g of groups) {
      const buckets = Array.isArray(g?.buckets) ? g.buckets : [];
      if (!buckets.length) continue;
      const gShort = localizeGroupShortName(g.displayName);
      const winParts = buckets
        .slice()
        .sort((a, b) => sortRank(String(a.window || '').toLowerCase()) - sortRank(String(b.window || '').toLowerCase()))
        .map((b) => {
          const usedRaw = Math.max(0, Math.min(100, (1 - readBucketRemaining(b)) * 100));
          const displayRaw = isRemainingMode ? Math.max(0, Math.min(100, 100 - usedRaw)) : usedRaw;
          const pctStr = formatQuotaUsedPctStr(displayRaw);
          const win = String(b.window || '').trim().toLowerCase();
          const winLbl = win === '5h' ? '5h' : win === 'weekly' ? L('周', 'Wk') : win === 'daily' ? L('日', 'Day') : '';
          const suffix = isRemainingMode ? L('可用', ' left') : '';
          return `${winLbl ? `${winLbl} ` : ''}${pctStr}%${suffix}`;
        });
      if (winParts.length) parts.push(`${gShort} ${winParts.join(', ')}`);
    }
    return parts.join(' · ');
  }

  function updateComposerRingVisuals() {
    const ring = document.getElementById('ag-claude-ctx-ring');
    if (!ring) return;
    const curCid = getActiveCascadeId();
    const hasCtx = Boolean(curCid && rtState.latestCtxState.cascadeId === curCid && rtState.latestCtxState.hasData);
    const compactStatus = detectCompactStatus(curCid);
    const { preUsed, limitLabel, summaryLabel, summaryPct } = extractCompactLabels(rtState.latestCtxState, curCid);
    const arc = ring.querySelector('.ag-ctx-ring-arc');
    const quotaSummary = formatRingQuotaSummary(rtState.cachedQuotaGroups);
    const quotaSuffix = quotaSummary ? ` · ${quotaSummary}` : '';

    if (compactStatus === 'compacting') {
      const pct = 18;
      if (arc) {
        const nextOff = (RING_CIRC * (1 - pct / 100)).toFixed(2);
        if (arc.style.strokeDashoffset !== nextOff) arc.style.strokeDashoffset = nextOff;
        if (arc.style.strokeOpacity !== '1') arc.style.strokeOpacity = '1';
      }
      if (ring.getAttribute('data-level') !== 'normal') ring.setAttribute('data-level', 'normal');
      if (ring.getAttribute('data-compact-state') !== 'compacting') ring.setAttribute('data-compact-state', 'compacting');
      const nextTitle = preUsed
        ? L(`正在压缩上下文 (原 ${preUsed})… · 点击查看状态`, `Compacting context (was ${preUsed})… · Click for status`)
        : L('正在压缩上下文… · 点击查看状态', 'Compacting context… · Click for status');
      if (ring.title !== nextTitle) ring.title = nextTitle;
      return;
    }

    if (compactStatus === 'compacted') {
      const pct = summaryPct > 0 ? Math.max(2, summaryPct) : hasCtx ? 2 : 0;
      if (arc) {
        const nextOff = (RING_CIRC * (1 - pct / 100)).toFixed(2);
        const nextOp = pct <= 0 ? '0' : '1';
        if (arc.style.strokeDashoffset !== nextOff) arc.style.strokeDashoffset = nextOff;
        if (arc.style.strokeOpacity !== nextOp) arc.style.strokeOpacity = nextOp;
      }
      if (ring.getAttribute('data-level') !== 'normal') ring.setAttribute('data-level', 'normal');
      if (ring.getAttribute('data-compact-state') !== 'compacted') ring.setAttribute('data-compact-state', 'compacted');
      const nextTitle =
        (summaryLabel && limitLabel
          ? L(
              `当前上下文 ${summaryLabel} / ${limitLabel} (${summaryPct}%${preUsed ? ` · 原 ${preUsed} 已压缩` : ''}) · 点击查看套餐限额`,
              `Context ${summaryLabel} / ${limitLabel} (${summaryPct}%${preUsed ? ` · compacted from ${preUsed}` : ''}) · Click for plan usage`
            )
          : L('当前上下文已压缩 · 点击查看套餐限额', 'Context compacted · Click for plan usage')) + quotaSuffix;
      if (ring.title !== nextTitle) ring.title = nextTitle;
      return;
    }

    if (ring.hasAttribute('data-compact-state')) ring.removeAttribute('data-compact-state');
    const pct = hasCtx ? rtState.latestCtxState.pct : 0;
    if (arc) {
      const offset = (RING_CIRC * (1 - pct / 100)).toFixed(2);
      const nextOp = pct <= 0 ? '0' : '1';
      if (arc.style.strokeDashoffset !== offset) arc.style.strokeDashoffset = offset;
      if (arc.style.strokeOpacity !== nextOp) arc.style.strokeOpacity = nextOp;
      let level = 'normal';
      if (pct >= 85) level = 'crit';
      else if (pct >= 70) level = 'warn';
      if (ring.getAttribute('data-level') !== level) ring.setAttribute('data-level', level);
    }
    const nextTitle =
      (hasCtx
        ? L(
            `当前上下文 ${rtState.latestCtxState.ratioText} (${pct}%) · 点击查看套餐限额`,
            `Context ${rtState.latestCtxState.ratioText} (${pct}%) · Click for plan usage`
          )
        : L('当前会话暂无上下文消耗 · 点击查看套餐限额', 'No context usage yet · Click for plan usage')) + quotaSuffix;
    if (ring.title !== nextTitle) ring.title = nextTitle;
  }

  function createContextRingSvg() {
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.setAttribute('aria-hidden', 'true');

    const track = document.createElementNS(svgNs, 'circle');
    track.setAttribute('class', 'ag-ctx-ring-track');
    track.setAttribute('cx', '10');
    track.setAttribute('cy', '10');
    track.setAttribute('r', '7');
    track.setAttribute('fill', 'none');
    track.setAttribute('stroke-width', '2.15');

    const arc = document.createElementNS(svgNs, 'circle');
    arc.setAttribute('class', 'ag-ctx-ring-arc');
    arc.setAttribute('cx', '10');
    arc.setAttribute('cy', '10');
    arc.setAttribute('r', '7');
    arc.setAttribute('fill', 'none');
    arc.setAttribute('stroke-width', '2.15');
    arc.setAttribute('stroke-linecap', 'round');
    const circStr = RING_CIRC.toFixed(2);
    arc.setAttribute('stroke-dasharray', circStr);
    arc.setAttribute('stroke-dashoffset', circStr);

    svg.append(track, arc);
    return svg;
  }

  function ensureComposerContextRing() {
    const inputBox = getActiveInputBox();
    if (!inputBox) return;

    /* On the Home `/` screen, the composer has a top project/location row that ALSO matches
       `div.flex.min-w-0.flex-1.items-center`; anchor off `model-selector-trigger` first so the
       ring always mounts beside the model picker in the bottom toolbar instead of top-right. */
    const modelBtn = inputBox.querySelector('button[data-testid="model-selector-trigger"]');
    let modelWrap = null;
    if (modelBtn) {
      const bar = modelBtn.closest('div.flex.min-w-0.flex-1.items-center') || modelBtn.parentElement;
      if (bar) {
        let cur = modelBtn;
        while (cur && cur.parentElement && cur.parentElement !== bar) cur = cur.parentElement;
        if (cur && cur.parentElement === bar) modelWrap = cur;
      }
    }
    if (!modelWrap) {
      const leftGroup = inputBox.querySelector('div.flex.min-w-0.flex-1.items-center');
      if (leftGroup) {
        modelWrap = Array.from(leftGroup.children).find(
          (ch) => ch.tagName === 'DIV' && ch.id !== 'ag-live-metrics-pill' && ch.querySelector('button')
        );
      }
    }
    if (!modelWrap) return;

    let ring = document.getElementById('ag-claude-ctx-ring');
    let newlyInserted = false;
    if (!ring) {
      newlyInserted = true;
      ring = document.createElement('button');
      ring.id = 'ag-claude-ctx-ring';
      ring.type = 'button';
      ring.setAttribute('data-no-drag', '');
      ring.setAttribute('data-ag-i18n-ignore', '1');
      ring.setAttribute('data-open', rtState.quotaPopoverOpen ? 'true' : 'false');
      ring.setAttribute('aria-label', L('上下文与套餐使用限额', 'Context window & plan usage'));
      ring.appendChild(createContextRingSvg());
      ring.addEventListener('pointerenter', () => {
        if (!rtState.quotaPopoverOpen && (!rtState.cachedQuotaGroups || Date.now() - rtState.lastForceQuotaFetchTs > 10000)) {
          fetchQuotaSummary(true);
        }
      });
      ring.addEventListener('click', (e) => {
        e.stopPropagation();
        if (rtState.quotaPopoverOpen) {
          closeQuotaPopover();
        } else {
          openQuotaPopover();
        }
      });
    }

    if (modelWrap.nextElementSibling !== ring) {
      modelWrap.insertAdjacentElement('afterend', ring);
      newlyInserted = true;
    }

    updateComposerRingVisuals();

    if (!quotaWarmupDone && discoverQuotaService(false)) {
      quotaWarmupDone = true;
      later(() => {
        if (!rtState.disposed && FEAT.contextRing && (!rtState.cachedQuotaGroups || Date.now() - rtState.lastForceQuotaFetchTs > 10000)) {
          fetchQuotaSummary(true);
        }
      }, 120);
    }

    if (newlyInserted && typeof window.__ag_ensure_metrics_pill_fn === 'function') {
      frame(() => {
        if (typeof window.__ag_ensure_metrics_pill_fn === 'function') {
          window.__ag_ensure_metrics_pill_fn(true);
        }
      });
    }
  }

  function clearLoadingHold() {
    if (quotaHoldTimer) {
      cancelLater(quotaHoldTimer);
      quotaHoldTimer = 0;
    }
    const popEl = document.getElementById('ag-claude-quota-popover');
    if (popEl) popEl.removeAttribute('data-loading-hold');
  }

  function resetSelectedGroup() {
    selectedQuotaGroupIdx = -1;
  }

  const onOutsidePopoverPointerDown = (e) => {
    if (!rtState.quotaPopoverOpen) return;
    const pop = document.getElementById('ag-claude-quota-popover');
    const ring = document.getElementById('ag-claude-ctx-ring');
    if ((pop && pop.contains(e.target)) || (ring && ring.contains(e.target))) return;
    closeQuotaPopover();
  };
  const onPopoverKeyDown = (e) => {
    if (rtState.quotaPopoverOpen && e.key === 'Escape') {
      closeQuotaPopover();
    }
  };
  const onWindowResizePopover = () => {
    if (rtState.quotaPopoverOpen) positionQuotaPopover();
  };
  const onQuotaDisplayModeChanged = () => {
    if (rtState.disposed) return;
    updateComposerRingVisuals();
    if (rtState.quotaPopoverOpen) renderQuotaPopoverBody();
  };
  document.addEventListener('pointerdown', onOutsidePopoverPointerDown, true);
  document.addEventListener('keydown', onPopoverKeyDown, true);
  window.addEventListener('resize', onWindowResizePopover);
  window.addEventListener('agy:quota-display-mode-changed', onQuotaDisplayModeChanged);

  function dispose() {
    cancelLater(quotaHoldTimer);
    quotaHoldTimer = 0;
    document.removeEventListener('pointerdown', onOutsidePopoverPointerDown, true);
    document.removeEventListener('keydown', onPopoverKeyDown, true);
    window.removeEventListener('resize', onWindowResizePopover);
    window.removeEventListener('agy:quota-display-mode-changed', onQuotaDisplayModeChanged);
    document.querySelectorAll('#ag-claude-ctx-ring, #ag-claude-quota-popover').forEach((el) => el.remove());
  }

  return {
    formatResetLabel,
    localizeGroupShortName,
    detectDefaultGroupIndex,
    getQuotaDisplayMode,
    formatQuotaUsedPctStr,
    renderQuotaPopoverBody,
    openQuotaPopover,
    closeQuotaPopover,
    formatRingQuotaSummary,
    updateComposerRingVisuals,
    ensureComposerContextRing,
    clearLoadingHold,
    resetSelectedGroup,
    dispose,
  };
}
