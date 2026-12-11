/**
 * Composer Context Ring, Plan Usage Quota Popover & Metrics Pill wrapper.
 */
import { createCompactController } from './compact-controller.mjs';
import { createQuotaPopoverController } from './quota-popover.mjs';
import { strokeSvg } from '../core/dom-svg.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';

export function createMetricsQuotaModule(rt) {
  const { FEAT, L, state: rtState, later, cancelLater, hooks } = rt;
  const renderOverviewPanel = (...args) => hooks.renderOverviewPanel?.(...args);

  /* ==========================================================================
   * 5. Claude-Style Composer Context Ring + Live Plan Quota Popover + Slim Pill
   *    - Strips `Ctx ...`, `Out ...` & `+N sub` from `#ag-live-metrics-pill` while keeping `tok/s · TTFT`
   *    - Transforms `#ag-live-metrics-tooltip` into a compact 272px two-section Claude popover (with TTFT)
   *    - Mounts radial context progress ring right beside the Model Selector
   *    - Clicking opens real-time Usage Popover (`retrieveUserQuotaSummary` 5h & weekly buckets)
   * ========================================================================== */
  const SVG_COMPACT_ICON = (doc) =>
    strokeSvg(11, ['M4.5 2.75L8 6.25L11.5 2.75M4.5 13.25L8 9.75L11.5 13.25'], { 'stroke-width': '1.55' }, '0 0 16 16', doc);
  const SVG_COMPACT_DONE = (doc) =>
    strokeSvg(11, ['M3.5 8.3L6.6 11.4L12.6 4.8'], { 'stroke-width': '1.65' }, '0 0 16 16', doc);
  const QUOTA_CACHE_STORAGE_KEY = 'ag_claude_ux_quota_cache_v1';
  function loadPersistedQuotaSnapshot() {
    try {
      const raw = typeof localStorage === 'object' && localStorage ? localStorage.getItem(QUOTA_CACHE_STORAGE_KEY) : null;
      const parsed = raw ? JSON.parse(raw) : null;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.groups) || parsed.groups.length === 0) return null;
      return parsed;
    } catch {
      return null;
    }
  }
  function serializeQuotaGroups(groups) {
    if (!Array.isArray(groups)) return [];
    return groups.map((g) => ({
      displayName: String(g.displayName || ''),
      ...(g.source ? { source: String(g.source) } : {}),
      ...(g.planType ? { planType: String(g.planType) } : {}),
      buckets: Array.isArray(g.buckets)
        ? g.buckets.map((b) => ({
            displayName: b && b.displayName ? String(b.displayName) : '',
            window: b && b.window ? String(b.window) : '',
            description: b && b.description ? String(b.description) : '',
            remainingFraction:
              b && b.remaining && b.remaining.case === 'remainingFraction' && typeof b.remaining.value === 'number'
                ? b.remaining.value
                : b && typeof b.remainingFraction === 'number'
                  ? b.remainingFraction
                  : 1,
            resetTime:
              b && b.resetTime && b.resetTime.seconds !== undefined
                ? { seconds: String(b.resetTime.seconds) }
                : undefined
          }))
        : []
    }));
  }
  function buildCodexQuotaGroup(officialQuota) {
    if (!officialQuota || officialQuota.available !== true) return null;
    const mapWin = (win, defaultWindow) => {
      if (!win || typeof win !== 'object') return null;
      const hasRem =
        win.remainingPct !== null &&
        win.remainingPct !== undefined &&
        win.remainingPct !== '' &&
        Number.isFinite(Number(win.remainingPct));
      const hasUsed =
        win.usedPercent !== null &&
        win.usedPercent !== undefined &&
        win.usedPercent !== '' &&
        Number.isFinite(Number(win.usedPercent));
      if (!hasRem && !hasUsed) return null;
      const remPct = hasRem ? Number(win.remainingPct) : 100 - Number(win.usedPercent);
      const remainingFraction = Math.max(0, Math.min(1, remPct / 100));
      const durMins = Number(win.windowDurationMins);
      const windowName =
        Number.isFinite(durMins) && durMins > 0
          ? durMins >= 1440
            ? 'weekly'
            : '5h'
          : defaultWindow;
      const resetsAt = Number(win.resetsAt);
      return {
        displayName: windowName === 'weekly' ? 'Weekly' : '5h',
        window: windowName,
        remainingFraction,
        ...(Number.isFinite(resetsAt) && resetsAt > 0 ? { resetTime: { seconds: String(Math.floor(resetsAt)) } } : {}),
      };
    };
    const buckets = [
      mapWin(officialQuota.primary, '5h'),
      mapWin(officialQuota.secondary, 'weekly'),
    ].filter(Boolean);
    if (buckets.length === 0) return null;
    const rawPlan = typeof officialQuota.planType === 'string' ? officialQuota.planType.trim() : '';
    const capPlan = rawPlan ? rawPlan.charAt(0).toUpperCase() + rawPlan.slice(1).toLowerCase() : '';
    const displayName = capPlan ? `GPT (${capPlan})` : 'GPT (Codex)';
    return {
      displayName,
      source: 'codex',
      planType: rawPlan,
      buckets,
    };
  }
  function mergeCodexIntoGroups(groups, codexGroup) {
    const base = Array.isArray(groups) ? groups.filter((g) => g && g.source !== 'codex') : [];
    return codexGroup ? [...base, codexGroup] : base;
  }
  const initialQuotaSnap = loadPersistedQuotaSnapshot();
  let cachedQuotaSvc = null;
  rtState.cachedUserTierName = initialQuotaSnap ? String(initialQuotaSnap.tierName || '') : '';
  let cachedUserAccountKey = initialQuotaSnap ? String(initialQuotaSnap.accountKey || '') : '';
  rtState.cachedQuotaGroups = initialQuotaSnap ? initialQuotaSnap.groups : null;
  rtState.cachedCodexQuotaGroup =
    (initialQuotaSnap?.groups || []).find((g) => g && g.source === 'codex') || null;
  let lastQuotaFetchTs = 0;
  let lastCodexQuotaFetchTs = 0;
  let codexQuotaFetchInFlight = null;
  let codexQuotaReqGen = 0;
  rtState.lastForceQuotaFetchTs = 0;
  let autoQuotaRefreshTimer = 0;
  let lastQuotaUsageSig = '';
  const lastQuotaUsageSigByCid = new Map();
  const ctxStateByCid = new Map();
  let lastSyncedCid = '';
  function setBoundedQuotaMap(map, key, val, max = 64) {
    if (!key) return;
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    if (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }
  rtState.wasOvPaneGenerating = false;
  rtState.quotaFetchInFlight = null;
  rtState.quotaPopoverOpen = false;
  let lastSyncedQuotaStateSig = '';
  let hasSyncedNonEmptyQuotaState = false;
  function syncQuotaStateToDaemon(groups, tierName) {
    if (!desktopRpc.isAvailable()) return;
    const list = Array.isArray(groups) ? groups : [];
    if (list.length === 0 && !hasSyncedNonEmptyQuotaState) return;
    const readRem = (b) =>
      b?.remaining?.case === 'remainingFraction' && typeof b.remaining.value === 'number'
        ? b.remaining.value
        : typeof b?.remainingFraction === 'number'
          ? b.remainingFraction
          : null;
    const pickPool = (matcher) => {
      const grp = list.find((g) => matcher(String(g?.displayName || ''), g));
      const buckets = Array.isArray(grp?.buckets) ? grp.buckets : [];
      const b5h = buckets.find((b) => String(b?.window || '').toLowerCase() === '5h');
      const bw = buckets.find((b) => String(b?.window || '').toLowerCase() === 'weekly');
      const r5 = readRem(b5h);
      const rw = readRem(bw);
      return {
        fiveHourRemainingPct: r5 !== null ? Math.round(r5 * 1000) / 10 : null,
        fiveHourResetSec: b5h?.resetTime?.seconds ? Number(b5h.resetTime.seconds) || null : null,
        weeklyRemainingPct: rw !== null ? Math.round(rw * 1000) / 10 : null,
        weeklyResetSec: bw?.resetTime?.seconds ? Number(bw.resetTime.seconds) || null : null,
      };
    };
    const poolSig = (p) =>
      `${p.fiveHourRemainingPct}:${p.fiveHourResetSec}:${p.weeklyRemainingPct}:${p.weeklyResetSec}`;
    const claude = pickPool((n, g) => g?.source !== 'codex' && /claude|opus|sonnet/i.test(n));
    const gemini = pickPool((n, g) => g?.source !== 'codex' && /^gemini/i.test(n));
    const codex = pickPool((_n, g) => g?.source === 'codex');
    const codexPlanType = String(list.find((g) => g?.source === 'codex')?.planType || '');
    const sig = `${tierName || ''}|${poolSig(claude)}|${poolSig(gemini)}|${poolSig(codex)}|${codexPlanType}`;
    if (sig === lastSyncedQuotaStateSig) return;
    lastSyncedQuotaStateSig = sig;
    hasSyncedNonEmptyQuotaState = list.length > 0;
    desktopRpc.opus.quota.save(
      { updatedAt: Date.now(), tierName: tierName || '', claude, gemini, codex, codexPlanType },
      { timeoutMs: 3000 }
    );
  }
  function persistQuotaSnapshot() {
    if (!Array.isArray(rtState.cachedQuotaGroups) || rtState.cachedQuotaGroups.length === 0) return;
    try {
      if (typeof localStorage === 'object' && localStorage) {
        localStorage.setItem(
          QUOTA_CACHE_STORAGE_KEY,
          JSON.stringify({
            accountKey: cachedUserAccountKey || '',
            tierName: rtState.cachedUserTierName || '',
            ts: Date.now(),
            groups: serializeQuotaGroups(rtState.cachedQuotaGroups)
          })
        );
      }
    } catch {}
  }
  rtState.latestCtxState = { pct: 0, ratioText: '', outText: '', hasData: false, cascadeId: '' };
  rtState.manualCompactPending = { cascadeId: '', startedAt: 0 };

  function fmtCompactTokens(n) {
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1000) return String(Math.round(n));
    const k = n / 1000;
    return (k >= 100 ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/, '')) + 'k';
  }

  let quotaPopoverCtl = null;
  const compactCtl = createCompactController(rt, {
    fmtCompactTokens,
    onRingVisuals: () => quotaPopoverCtl?.updateComposerRingVisuals(),
    onPopoverBody: () => quotaPopoverCtl?.renderQuotaPopoverBody(),
  });
  const {
    getActiveCascadeId,
    getActiveInputBox,
    discoverAgentInputProps,
    isPaneCurrentlyRunning,
    detectCompactStatus,
    extractCompactLabels,
    syncCompactVisualState,
    triggerConversationCompact,
  } = compactCtl;

  function fmtDurationSec(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '';
    if (sec >= 60) {
      const total = Math.round(sec);
      const mins = Math.floor(total / 60);
      const rem = total % 60;
      return `${mins}m ${rem}s`;
    }
    return `${sec.toFixed(1)}s`;
  }

  function cacheTierForRate(rate) {
    if (!Number.isFinite(rate)) return '';
    const pct = Math.round(rate);
    if (pct >= 90) return 'high';
    if (pct >= 85) return 'mid';
    return 'low';
  }

  function decodeHtmlText(raw) {
    return String(raw || '')
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&');
  }

  function extractWarnDivHtml(rawTooltip) {
    if (!rawTooltip || !rawTooltip.includes('ag-tt-warn')) return '';
    const openRe = /<div\b[^>]*\bclass=(?:"[^"]*\bag-tt-warn\b[^"]*"|'[^']*\bag-tt-warn\b[^']*')[^>]*>/i;
    const m = openRe.exec(rawTooltip);
    if (!m) return '';
    const start = m.index;
    const tagRe = /<\/?div\b[^>]*>/gi;
    tagRe.lastIndex = start;
    let depth = 0;
    let hit;
    while ((hit = tagRe.exec(rawTooltip))) {
      if (hit[0].startsWith('</')) depth -= 1;
      else depth += 1;
      if (depth === 0) return rawTooltip.slice(start, tagRe.lastIndex);
    }
    return '';
  }

  function splitTopLevelSpans(html) {
    const out = [];
    const tagRe = /<\/?span\b([^>]*)>/gi;
    let depth = 0;
    let startIdx = -1;
    let innerStart = -1;
    let openAttrs = '';
    let m;
    while ((m = tagRe.exec(html))) {
      const isClose = m[0].startsWith('</');
      if (!isClose) {
        if (depth === 0) {
          startIdx = m.index;
          openAttrs = m[1] || '';
          innerStart = tagRe.lastIndex;
        }
        depth += 1;
      } else if (depth > 0) {
        depth -= 1;
        if (depth === 0 && startIdx >= 0) {
          const clsM = openAttrs.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
          const classes = new Set(String(clsM ? clsM[1] ?? clsM[2] ?? '' : '').split(/\s+/).filter(Boolean));
          out.push({
            raw: html.slice(startIdx, tagRe.lastIndex),
            attrs: openAttrs,
            classes,
            text: decodeHtmlText(html.slice(innerStart, m.index)).trim(),
          });
          startIdx = -1;
        }
      }
    }
    return out;
  }

  function parseMetricsTooltipData(rawTooltip) {
    if (!rawTooltip || typeof rawTooltip !== 'string') return null;
    const data = {
      streamTps: NaN,
      isBuffered: false,
      ttftSec: NaN,
      isHold: false,
      stepDur: NaN,
      lastCacheRate: NaN,
      stepOut: NaN,
      turnSteps: 1,
      turnOut: NaN,
      turnDur: NaN,
      sessionTurns: 1,
      sessionCalls: 1,
      ctxRatio: '',
      ctxPct: '',
      sessionCacheRate: NaN,
      sessionTotalOut: '',
      subLabel: '',
      subSub: '',
      warnHtml: ''
    };

    const hdrRe = /<div\b[^>]*\bclass=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/div>/gi;
    let hm;
    while ((hm = hdrRe.exec(rawTooltip))) {
      const cls = String(hm[1] ?? hm[2] ?? '');
      if (/\bag-tt-hdr\b/.test(cls) && /\bag-tt-sec\b/.test(cls)) {
        const m = decodeHtmlText(hm[3]).match(/(\d+)\s*轮提问\s*\/\s*(\d+)\s*次/);
        if (m) {
          data.sessionTurns = Number(m[1]) || 1;
          data.sessionCalls = Number(m[2]) || 1;
        }
        break;
      }
    }

    const rowRe = /<div\b[^>]*\bclass=(?:"[^"]*\bag-tt-row\b[^"]*"|'[^']*\bag-tt-row\b[^']*')[^>]*>([\s\S]*?)<\/div>/gi;
    let rm;
    while ((rm = rowRe.exec(rawTooltip))) {
      const body = rm[1];
      const lblM = body.match(/<span\b[^>]*\bclass=(?:"[^"]*\bag-tt-lbl\b[^"]*"|'[^']*\bag-tt-lbl\b[^']*')[^>]*>([\s\S]*?)<\/span>/i);
      const valM = body.match(/<span\b[^>]*\bclass=(?:"[^"]*\bag-tt-val\b[^"]*"|'[^']*\bag-tt-val\b[^']*')[^>]*>([\s\S]*?)<\/span>/i);
      const lbl = lblM ? decodeHtmlText(lblM[1]).trim() : '';
      const val = valM ? decodeHtmlText(valM[1]).trim() : '';
      if (!lbl) continue;

      if (lbl === '生成速度') {
        const sm = val.match(/流式\s*([\d.]+)\s*tok\/s/i);
        if (sm) {
          data.streamTps = Number(sm[1]);
          data.isBuffered = false;
        } else {
          const em = val.match(/([\d.]+)\s*tok\/s/i);
          if (em) {
            data.streamTps = Number(em[1]);
            data.isBuffered = true;
          }
        }
      } else if (lbl === '响应耗时') {
        const fm = val.match(/(TTFT|等待)\s*([\d.]+)s/i);
        if (fm) {
          data.isHold = fm[1] === '等待';
          data.ttftSec = Number(fm[2]);
        }
        const tm = val.match(/总计\s*([\d.]+)s/i);
        if (tm) data.stepDur = Number(tm[1]);
      } else if (lbl === '当前上下文') {
        const cm = val.match(/,\s*([\d.]+)%\)/);
        if (cm) data.lastCacheRate = Number(cm[1]);
      } else if (lbl === '本步输出量') {
        const om = val.match(/^([\d,]+)/);
        if (om) data.stepOut = Number(om[1].replace(/,/g, ''));
      } else if (/^本轮合计/.test(lbl)) {
        const sm = lbl.match(/\((\d+)\s*步\)/);
        if (sm) data.turnSteps = Number(sm[1]) || 1;
        const om = val.match(/^输出\s*([\d,]+)/);
        if (om) data.turnOut = Number(om[1].replace(/,/g, ''));
        const dm = val.match(/耗时\s*([\d.]+)s/i);
        if (dm) data.turnDur = Number(dm[1]);
      } else if (lbl === '压缩水位线') {
        const wm = val.match(/^(.+?)\s*\((\d+%)\)/);
        if (wm) {
          data.ctxRatio = wm[1].trim();
          data.ctxPct = wm[2];
        }
      } else if (lbl === '累计输入量') {
        const hitM = val.match(/命中率\s*([\d.]+)%/);
        if (hitM) data.sessionCacheRate = Number(hitM[1]);
      } else if (/^子\s*Agent/i.test(lbl)) {
        const cm = lbl.match(/\((\d+)/);
        const syncing = lbl.includes('同步中');
        if (cm) {
          data.subLabel = `+${cm[1]} 个`;
          const outM = val.match(/输出\s*([^\s·]+)/);
          if (outM) data.subSub = `输出 ${outM[1]}`;
          else if (syncing) data.subSub = '同步中';
        } else if (syncing) {
          data.subLabel = '同步中';
        }
      } else if (lbl === '累计输出量') {
        const om = val.match(/总计\s*([^\s(]+)/);
        if (om) data.sessionTotalOut = om[1];
      }
    }

    data.warnHtml = extractWarnDivHtml(rawTooltip);

    if (!Number.isFinite(data.streamTps) && !data.ctxRatio) return null;
    return data;
  }

  function buildSlimMetricsTooltipHtml(d, ctxFallback, compactStatus) {
    const esc = (s) =>
      String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    const row = (lbl, valHtml) =>
      `<div class="ag-ux-tt-row"><span class="ag-ux-tt-lbl">${esc(lbl)}</span><span class="ag-ux-tt-val">${valHtml}</span></div>`;

    const steps = d.turnSteps > 1 ? d.turnSteps : 1;
    const durVal = Number.isFinite(d.turnDur) ? d.turnDur : d.stepDur;
    const outVal = Number.isFinite(d.turnOut) ? d.turnOut : d.stepOut;
    const tpsText =
      Number.isFinite(d.streamTps) && d.streamTps > 0
        ? d.streamTps < 1
          ? d.streamTps.toFixed(1)
          : String(Math.round(d.streamTps))
        : '';
    const speedHtml = tpsText
      ? `${tpsText} tok/s${d.isBuffered ? `<span class="ag-ux-tt-sub">${L('缓冲', 'buffered')}</span>` : ''}`
      : '—';
    const ttftHtml = Number.isFinite(d.ttftSec) ? fmtDurationSec(d.ttftSec) : '';
    const durHtml = fmtDurationSec(durVal) || '—';
    const outHtml = fmtCompactTokens(outVal) || '—';

    const ctxRatio = d.ctxRatio || ctxFallback.ratioText || '';
    const ctxPct = d.ctxPct || (ctxFallback.hasData ? `${ctxFallback.pct}%` : '');
    const { preUsed, limitLabel, summaryLabel } = extractCompactLabels(
      { ratioText: ctxRatio },
      ctxFallback && ctxFallback.cascadeId
    );
    let ctxHtml = '—';
    if (compactStatus === 'compacting') {
      ctxHtml = `${L('压缩中…', 'Compacting…')}${preUsed ? `<span class="ag-ux-tt-sub">${L('原 ', 'was ')}${esc(preUsed)}</span>` : ''}`;
    } else if (compactStatus === 'compacted') {
      ctxHtml =
        summaryLabel && limitLabel
          ? `${esc(summaryLabel)} / ${esc(limitLabel)}<span class="ag-ux-tt-sub">${L('已压缩', 'Compacted')}${preUsed ? ` · ${L('原 ', 'was ')}${esc(preUsed)}` : ''}</span>`
          : `${L('已压缩', 'Compacted')}${preUsed ? `<span class="ag-ux-tt-sub">${L('原 ', 'was ')}${esc(preUsed)}</span>` : ''}`;
    } else if (ctxRatio) {
      ctxHtml = `${esc(ctxRatio)}${ctxPct ? `<span class="ag-ux-tt-sub">${esc(ctxPct)}</span>` : ''}`;
    }

    const lastCache = Number.isFinite(d.lastCacheRate) ? `${Math.round(d.lastCacheRate)}%` : '';
    const lastTier = cacheTierForRate(d.lastCacheRate);
    const sessCache = Number.isFinite(d.sessionCacheRate) ? `${Math.round(d.sessionCacheRate)}%` : '';
    const sessTier = cacheTierForRate(d.sessionCacheRate);
    const cacheHtml = lastCache
      ? `<span class="ag-ux-tt-cache" data-cache-tier="${lastTier}">${lastCache}</span>${sessCache ? `<span class="ag-ux-tt-sub">${L('累计 ', 'avg ')}${sessCache}</span>` : ''}`
      : sessCache
        ? `<span class="ag-ux-tt-cache" data-cache-tier="${sessTier}">${sessCache}</span>`
        : '—';

    const sec1List = [row(L('生成速度', 'Speed'), speedHtml)];
    if (ttftHtml) {
      sec1List.push(row(d.isHold ? L('首包等待', 'Hold') : L('首字耗时', 'TTFT'), ttftHtml));
    }
    sec1List.push(row(L('本轮耗时', 'Duration'), durHtml), row(L('本轮输出', 'Output'), outHtml));

    const sec2List = [row(L('上下文', 'Context'), ctxHtml), row(L('缓存命中', 'Cache hit'), cacheHtml)];
    if ((d.sessionTurns > 1 || d.subLabel) && d.sessionTotalOut) {
      sec2List.push(row(L('累计输出', 'Total out'), esc(d.sessionTotalOut)));
    }
    if (d.subLabel) {
      const subDisplay = FEAT.i18n ? d.subLabel : d.subLabel.replace(/\s*个$/, '').replace('同步中', 'syncing');
      const subSubDisplay = FEAT.i18n ? d.subSub : String(d.subSub || '').replace(/^输出\s+/, 'out ').replace('同步中', 'syncing');
      sec2List.push(
        row(
          L('子 Agent', 'Subagents'),
          `${esc(subDisplay)}${subSubDisplay ? `<span class="ag-ux-tt-sub">${esc(subSubDisplay)}</span>` : ''}`
        )
      );
    }

    return (
      `<div class="ag-ux-tt">` +
      `<div class="ag-ux-tt-sec">` +
      `<div class="ag-ux-tt-hdr"><span class="ag-ux-tt-title">${L('本轮响应', 'This turn')}</span><span class="ag-ux-tt-badge">${FEAT.i18n ? `${steps} 步` : `${steps} ${steps === 1 ? 'step' : 'steps'}`}</span></div>` +
      sec1List.join('') +
      `</div>` +
      `<div class="ag-ux-tt-div"></div>` +
      `<div class="ag-ux-tt-sec">` +
      `<div class="ag-ux-tt-hdr"><span class="ag-ux-tt-title">${L('当前会话', 'Session')}</span><span class="ag-ux-tt-badge">${FEAT.i18n ? `${d.sessionTurns} 轮` : `${d.sessionTurns} ${d.sessionTurns === 1 ? 'turn' : 'turns'}`}</span></div>` +
      sec2List.join('') +
      `</div>` +
      (d.warnHtml || '') +
      `</div>`
    );
  }

  function parseAndSlimMetricsPayload(payload) {
    if (!payload || typeof payload !== 'object') return payload;
    const rawInline = payload.__agOrigInlineHtml || payload.inlineHtml || '';
    const rawTooltip = payload.__agOrigTooltipHtml || payload.tooltipHtml || '';
    const curCid = getActiveCascadeId();

    /* Fast structured path (zero DOM innerHTML parsing) when daemon provides payload.metrics */
    if (
      payload.hasData &&
      payload.metrics &&
      typeof payload.metrics === 'object' &&
      (!curCid || payload.cascadeId === curCid)
    ) {
      const m = payload.metrics;
      const ratioText = String(m.ctxRatioStr || '');
      const pct = Math.max(0, Math.min(100, Number(m.ctxPct || 0)));
      const outTokNum = Number(m.outTok || 0);
      const outText = Number.isFinite(outTokNum) && outTokNum > 0 ? `Out ${fmtCompactTokens(outTokNum)}` : '';
      const useStream = Boolean(m.useStream);
      const dispTps = Number(m.displayTps);
      const streamTpsVal = useStream ? Number(m.rawStreamTps) : Number(m.e2eTps);
      const ttftNum = Number(m.ttft);
      const totDurNum = Number(m.totDur);
      const hasTurn = Number(m.turnSteps) > 1;
      const totalOutCombined = Number(m.childCount) > 0 ? Number(m.totalOut || 0) + Number(m.childOut || 0) : Number(m.totalOut || 0);
      const warnHtml = extractWarnDivHtml(rawTooltip);

      const parsedTt = {
        streamTps: Number.isFinite(streamTpsVal) ? Number(streamTpsVal.toFixed(1)) : NaN,
        isBuffered: !useStream,
        ttftSec: Number.isFinite(ttftNum) ? Number(ttftNum.toFixed(2)) : NaN,
        isHold: !useStream,
        stepDur: Number.isFinite(totDurNum) ? Number(totDurNum.toFixed(2)) : NaN,
        lastCacheRate: Number(m.lastCacheRate),
        stepOut: outTokNum,
        turnSteps: hasTurn ? Number(m.turnSteps) : 1,
        turnOut: hasTurn ? Number(m.turnOut) : NaN,
        turnDur: hasTurn && Number.isFinite(Number(m.turnDur)) ? Number(Number(m.turnDur).toFixed(1)) : NaN,
        sessionTurns: Number(payload.stats?.turns) || 1,
        sessionCalls: Number(payload.stats?.calls) || 1,
        ctxRatio: ratioText,
        ctxPct: `${pct}%`,
        sessionCacheRate: Number(m.sessionCacheRate),
        sessionTotalOut: totalOutCombined > 0 ? fmtCompactTokens(totalOutCombined) : '',
        subLabel: Number(m.childCount) > 0 ? `+${Number(m.childCount)} 个` : '',
        subSub: Number(m.childCount) > 0 ? `输出 ${fmtCompactTokens(Number(m.childOut || 0))}` : '',
        warnHtml
      };

      const inlineSegs = [];
      if (Number.isFinite(dispTps) && dispTps > 0) {
        if (Math.round(dispTps) > 0) {
          inlineSegs.push(`<span>${Math.round(dispTps)} tok/s</span>`);
        } else if (parsedTt.streamTps > 0 && parsedTt.streamTps < 1) {
          inlineSegs.push(`<span>${parsedTt.streamTps.toFixed(1)} tok/s</span>`);
        }
      }
      if (Number.isFinite(ttftNum) && ttftNum >= 0) {
        const label = useStream ? 'TTFT' : 'Hold';
        const durStr = ttftNum >= 60 ? fmtDurationSec(ttftNum) : `${ttftNum.toFixed(1)}s`;
        inlineSegs.push(`<span>${label} ${durStr}</span>`);
      }

      const nextCtx = {
        pct,
        ratioText,
        outText,
        hasData: Boolean(ratioText),
        cascadeId: payload.cascadeId || curCid
      };
      if (nextCtx.cascadeId) setBoundedQuotaMap(ctxStateByCid, nextCtx.cascadeId, nextCtx, 64);
      rtState.latestCtxState = nextCtx;

      const compactStatus = detectCompactStatus(curCid);
      const nextTooltipHtml = buildSlimMetricsTooltipHtml(parsedTt, rtState.latestCtxState, compactStatus);
      return Object.assign({}, payload, {
        __agOrigInlineHtml: rawInline,
        __agOrigTooltipHtml: rawTooltip,
        inlineHtml: inlineSegs.join('<span class="ag-sep">·</span>'),
        tooltipHtml: nextTooltipHtml
      });
    }

    if (payload.hasData && rawInline && (!curCid || payload.cascadeId === curCid)) {
      const parsedTt = parseMetricsTooltipData(rawTooltip);
      const tokens = splitTopLevelSpans(rawInline).map((tok) => ({ ...tok, removed: false }));
      let ratioText = '';
      let pct = 0;
      let outText = '';

      const findAdjacent = (idx, dir) => {
        for (let j = idx + dir; j >= 0 && j < tokens.length; j += dir) {
          if (!tokens[j].removed) return tokens[j];
        }
        return null;
      };

      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (tok.removed) continue;
        const txt = tok.text;
        if (/^0(?:\.0+)?\s*tok\/s$/i.test(txt)) {
          if (parsedTt && Number.isFinite(parsedTt.streamTps) && parsedTt.streamTps > 0 && parsedTt.streamTps < 1) {
            tok.raw = `<span${tok.attrs}>${parsedTt.streamTps.toFixed(1)} tok/s</span>`;
          } else {
            const next = findAdjacent(i, 1);
            if (next && next.classes.has('ag-sep')) next.removed = true;
            else {
              const prev = findAdjacent(i, -1);
              if (prev && prev.classes.has('ag-sep')) prev.removed = true;
            }
            tok.removed = true;
          }
        } else if (/^(TTFT|Hold)\s+([\d.]+)s$/i.test(txt)) {
          const dm = txt.match(/^(TTFT|Hold)\s+([\d.]+)s$/i);
          const sec = dm ? Number(dm[2]) : NaN;
          if (Number.isFinite(sec) && sec >= 60) {
            tok.raw = `<span${tok.attrs}>${dm[1]} ${fmtDurationSec(sec)}</span>`;
          }
        } else if (/^Ctx\b/i.test(txt)) {
          const m = txt.match(/Ctx\s+([^\s(]+)\s*(?:\((\d+)%\))?/i);
          if (m) {
            ratioText = m[1].replace('/', ' / ');
            pct = Math.max(0, Math.min(100, Number(m[2] || 0)));
          }
          const prev = findAdjacent(i, -1);
          if (prev && prev.classes.has('ag-sep')) prev.removed = true;
          tok.removed = true;
        } else if (/^Out\b/i.test(txt)) {
          outText = txt;
          const prev = findAdjacent(i, -1);
          if (prev && prev.classes.has('ag-sep')) prev.removed = true;
          tok.removed = true;
        } else if (tok.classes.has('ag-sub-badge') || /^\+?\d+\s*sub\b/i.test(txt)) {
          const prev = findAdjacent(i, -1);
          if (prev && prev.classes.has('ag-sep')) prev.removed = true;
          tok.removed = true;
        }
      }
      const kept = tokens.filter((t) => !t.removed);
      while (kept.length && kept[0].classes.has('ag-sep')) kept.shift();
      const slimInlineHtml = tokens.length ? kept.map((t) => t.raw).join('') : rawInline;

      const nextCtx = {
        pct,
        ratioText,
        outText,
        hasData: Boolean(ratioText),
        cascadeId: payload.cascadeId || curCid
      };
      if (nextCtx.cascadeId) setBoundedQuotaMap(ctxStateByCid, nextCtx.cascadeId, nextCtx, 64);
      rtState.latestCtxState = nextCtx;

      const compactStatus = detectCompactStatus(curCid);
      const nextTooltipHtml = parsedTt
        ? buildSlimMetricsTooltipHtml(parsedTt, rtState.latestCtxState, compactStatus)
        : rawTooltip;
      const slimmed = Object.assign({}, payload, {
        __agOrigInlineHtml: rawInline,
        __agOrigTooltipHtml: rawTooltip,
        inlineHtml: slimInlineHtml,
        tooltipHtml: nextTooltipHtml
      });
      return slimmed;
    }

    if (!curCid) {
      rtState.latestCtxState = { pct: 0, ratioText: '', outText: '', hasData: false, cascadeId: '' };
    } else if (payload.cascadeId && payload.cascadeId !== curCid) {
      if (ctxStateByCid.has(curCid)) {
        rtState.latestCtxState = ctxStateByCid.get(curCid);
      } else if (rtState.latestCtxState.cascadeId !== curCid) {
        rtState.latestCtxState = { pct: 0, ratioText: '', outText: '', hasData: false, cascadeId: curCid };
      }
    } else if (!payload.hasData) {
      rtState.latestCtxState = { pct: 0, ratioText: '', outText: '', hasData: false, cascadeId: curCid };
    }
    return payload;
  }

  function positionMetricsTooltip(pill, tt) {
    if (!pill || !tt || !tt.querySelector('.ag-ux-tt')) return;
    const textEl = pill.querySelector('#ag-live-metrics-text');
    const anchor = textEl && textEl.offsetWidth > 0 ? textEl : pill;
    const r = anchor.getBoundingClientRect();
    const pillRect = pill.getBoundingClientRect();
    const ttWidth = 272;
    const isBottomRow = pill.getAttribute('data-ag-row-mode') === 'bottom';
    const idealLeft = isBottomRow ? r.left + r.width / 2 - ttWidth / 2 : r.left;
    const left = Math.round(Math.max(12, Math.min(idealLeft, window.innerWidth - ttWidth - 16)));
    const bottomPx = Math.round(
      Math.max(8, Math.min(window.innerHeight - pillRect.top + 8, window.innerHeight - (tt.offsetHeight || 220) - 12))
    );
    tt.style.left = `${left}px`;
    tt.style.bottom = `${bottomPx}px`;
  }

  const onMetricsPillMouseEnter = (e) => {
    if (rtState.disposed || !FEAT.contextRing) return;
    const pill = e.target && e.target.closest && e.target.closest('#ag-live-metrics-pill');
    if (!pill) return;
    const syncPos = () => {
      const tt = document.getElementById('ag-live-metrics-tooltip');
      if (tt) positionMetricsTooltip(pill, tt);
    };
    syncPos();
    queueMicrotask(syncPos);
  };

  const onMetricsPillMouseLeave = (e) => {
    if (rtState.disposed) return;
    const pill = e.target && e.target.closest && e.target.closest('#ag-live-metrics-pill');
    if (!pill) return;
    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (tt && tt.getAttribute('data-ag-pinned') === '1') {
      tt.setAttribute('data-visible', '1');
    }
  };

  const onMetricsPillClick = (e) => {
    if (rtState.disposed || !FEAT.contextRing) return;
    const pill = e.target && e.target.closest && e.target.closest('#ag-live-metrics-pill');
    const tt = document.getElementById('ag-live-metrics-tooltip');
    if (!tt) return;
    if (pill) {
      e.preventDefault();
      e.stopPropagation();
      const willPin = tt.getAttribute('data-ag-pinned') !== '1';
      if (willPin) {
        positionMetricsTooltip(pill, tt);
        tt.setAttribute('data-ag-pinned', '1');
        tt.setAttribute('data-visible', '1');
      } else {
        tt.removeAttribute('data-ag-pinned');
        tt.removeAttribute('data-visible');
      }
      return;
    }
    if (tt.getAttribute('data-ag-pinned') === '1' && !tt.contains(e.target)) {
      tt.removeAttribute('data-ag-pinned');
      tt.removeAttribute('data-visible');
    }
  };

  document.addEventListener('mouseenter', onMetricsPillMouseEnter, true);
  document.addEventListener('mouseleave', onMetricsPillMouseLeave, true);
  document.addEventListener('click', onMetricsPillClick, true);

  let lastQuotaSvcMissTs = 0;
  function discoverQuotaService(refreshAccount = false) {
    if (!refreshAccount && cachedQuotaSvc && rtState.cachedUserTierName && cachedUserAccountKey) return cachedQuotaSvc;
    if (!refreshAccount && !cachedQuotaSvc && lastQuotaSvcMissTs && Date.now() - lastQuotaSvcMissTs < 5000) {
      return null;
    }
    const inputBox = getActiveInputBox();
    const fk = inputBox ? Object.keys(inputBox).find((k) => k.startsWith('__reactFiber$')) : null;
    let f = fk ? inputBox[fk] : null;
    const seen = new Set();
    let foundSvc = null;
    let foundTierName = '';
    let foundTierId = '';
    let foundEmail = '';

    const walkObj = (obj, depth) => {
      if (!obj || typeof obj !== 'object' || depth > 4 || seen.has(obj)) return;
      seen.add(obj);
      try {
        if (!foundSvc && typeof obj.retrieveUserQuotaSummary === 'function') {
          foundSvc = obj;
        }
        if (!foundTierName && obj.userTier && typeof obj.userTier.name === 'string' && obj.userTier.name.trim()) {
          foundTierName = obj.userTier.name.trim();
          foundTierId = typeof obj.userTier.id === 'string' ? obj.userTier.id.trim() : '';
          foundEmail = typeof obj.email === 'string' ? obj.email : typeof obj.userEmail === 'string' ? obj.userEmail : '';
        }
      } catch {}
      let keys = [];
      try {
        keys = Object.keys(obj).slice(0, 40);
      } catch {}
      for (const k of keys) {
        try {
          const v = obj[k];
          if (v && typeof v === 'object') walkObj(v, depth + 1);
        } catch {}
      }
    };

    for (let n = 0; n < 45 && f; n++, f = f.return) {
      walkObj(f.memoizedProps, 0);
      walkObj(f.memoizedState, 0);
      let dep = f.dependencies ? f.dependencies.firstContext : null;
      while (dep) {
        walkObj(dep.memoizedValue, 0);
        dep = dep.next;
      }
      if ((!foundSvc || !foundTierName) && f.alternate) {
        walkObj(f.alternate.memoizedProps, 0);
        walkObj(f.alternate.memoizedState, 0);
        let altDep = f.alternate.dependencies ? f.alternate.dependencies.firstContext : null;
        while (altDep) {
          walkObj(altDep.memoizedValue, 0);
          altDep = altDep.next;
        }
      }
      if (foundSvc && foundTierName) break;
    }

    if (!foundSvc || !foundTierName) {
      const root = document.getElementById('root');
      const rfk = root && Object.keys(root).find((k) => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'));
      if (rfk && root[rfk]) {
        const rq = [root[rfk]];
        const rSeen = new Set();
        while (rq.length && rSeen.size < 320 && (!foundSvc || !foundTierName)) {
          const rf = rq.shift();
          if (!rf || rSeen.has(rf)) continue;
          rSeen.add(rf);
          walkObj(rf.memoizedProps, 0);
          for (let dep = rf.dependencies && rf.dependencies.firstContext; dep; dep = dep.next) {
            walkObj(dep.memoizedValue, 0);
          }
          if (rf.child) rq.push(rf.child);
          if (rf.sibling) rq.push(rf.sibling);
        }
      }
    }

    if (foundSvc) {
      cachedQuotaSvc = foundSvc;
      lastQuotaSvcMissTs = 0;
    } else {
      lastQuotaSvcMissTs = Date.now();
    }
    if (foundTierName) {
      const nextAccountKey = `${foundEmail}|${foundTierId}|${foundTierName}`;
      if (cachedUserAccountKey && cachedUserAccountKey !== nextAccountKey) {
        rtState.cachedQuotaGroups = null;
        lastQuotaFetchTs = 0;
        quotaPopoverCtl?.resetSelectedGroup();
      }
      rtState.cachedUserTierName = foundTierName;
      cachedUserAccountKey = nextAccountKey;
    }
    return cachedQuotaSvc;
  }

  function invokeQuotaSummaryRpc(svc, forceRefresh) {
    const fn = svc && svc.retrieveUserQuotaSummary;
    if (typeof fn !== 'function') return Promise.resolve(null);
    let wantsBool = Boolean(
      typeof svc.loadCodeAssist === 'function' || typeof svc.getUserAccountSettings === 'function'
    );
    if (!wantsBool && typeof svc.getUserStatus !== 'function') {
      try {
        const src = Function.prototype.toString.call(fn).trim();
        wantsBool =
          fn.length === 1 &&
          !/\.forceRefresh\b/.test(src) &&
          /^(?:async\s+)?(?:function\s*\w*\s*\(\s*forceRefresh\s*\)|(?:\(\s*)?forceRefresh(?:\s*\))?\s*=>)/.test(src);
      } catch {}
    }
    const arg = wantsBool ? Boolean(forceRefresh) : { forceRefresh: Boolean(forceRefresh) };
    return new Promise((resolve) => resolve(svc.retrieveUserQuotaSummary(arg)));
  }

  function isOverviewPanelVisible() {
    if (!FEAT.overviewPanel) return false;
    const panel = document.querySelector('[data-testid="overview-panel"]');
    return Boolean(panel && !panel.hidden && panel.getAttribute('aria-hidden') !== 'true');
  }

  function scheduleAutoQuotaRefresh(delayMs = 650, minGapMs = 5000) {
    if (rtState.disposed) return;
    if (autoQuotaRefreshTimer) {
      cancelLater(autoQuotaRefreshTimer);
      autoQuotaRefreshTimer = 0;
    }
    const sinceLast = Date.now() - rtState.lastForceQuotaFetchTs;
    const waitMs = Math.max(delayMs, rtState.lastForceQuotaFetchTs > 0 ? minGapMs - sinceLast : delayMs);
    autoQuotaRefreshTimer = later(() => {
      autoQuotaRefreshTimer = 0;
      if (rtState.disposed) return;
      if (typeof document.visibilityState === 'string' && document.visibilityState === 'hidden') return;
      if (discoverQuotaService(false)) {
        fetchQuotaSummary(true);
      }
    }, Math.max(60, waitMs));
  }

  function fetchCodexQuotaGroup(force = false) {
    if (rtState.disposed || !desktopRpc.isAvailable()) {
      return Promise.resolve(rtState.cachedCodexQuotaGroup || null);
    }
    const now = Date.now();
    if (!force && lastCodexQuotaFetchTs > 0 && now - lastCodexQuotaFetchTs < 60_000) {
      return Promise.resolve(rtState.cachedCodexQuotaGroup || null);
    }
    if (!force && codexQuotaFetchInFlight) return codexQuotaFetchInFlight;

    const gen = ++codexQuotaReqGen;
    const reqPromise = Promise.resolve(
      desktopRpc.codex.status({ includeQuota: true, forceRefresh: Boolean(force) }, { timeoutMs: 15000 })
    )
      .then((res) => {
        if (rtState.disposed || gen !== codexQuotaReqGen) return rtState.cachedCodexQuotaGroup || null;
        lastCodexQuotaFetchTs = Date.now();
        if (!res || res.ok === false) return rtState.cachedCodexQuotaGroup || null;
        const nextCodex = buildCodexQuotaGroup(res.officialQuota);
        const hadCodex =
          Array.isArray(rtState.cachedQuotaGroups) && rtState.cachedQuotaGroups.some((g) => g?.source === 'codex');
        rtState.cachedCodexQuotaGroup = nextCodex;
        if (rtState.cachedQuotaGroups !== null || nextCodex !== null) {
          rtState.cachedQuotaGroups = mergeCodexIntoGroups(rtState.cachedQuotaGroups, nextCodex);
        }
        if (hadCodex && !nextCodex && Array.isArray(rtState.cachedQuotaGroups) && rtState.cachedQuotaGroups.length === 0) {
          try {
            if (typeof localStorage === 'object' && localStorage) localStorage.removeItem(QUOTA_CACHE_STORAGE_KEY);
          } catch {}
        } else {
          persistQuotaSnapshot();
        }
        syncQuotaStateToDaemon(rtState.cachedQuotaGroups, rtState.cachedUserTierName);
        quotaPopoverCtl?.updateComposerRingVisuals();
        if (rtState.quotaPopoverOpen) quotaPopoverCtl?.renderQuotaPopoverBody();
        if (FEAT.overviewPanel) renderOverviewPanel(false);
        return nextCodex;
      })
      .catch(() => rtState.cachedCodexQuotaGroup || null)
      .finally(() => {
        if (codexQuotaFetchInFlight === reqPromise) {
          codexQuotaFetchInFlight = null;
        }
      });
    codexQuotaFetchInFlight = reqPromise;
    return reqPromise;
  }

  const onCodexStatusUpdated = () => {
    if (!rtState.disposed) fetchCodexQuotaGroup(true);
  };
  if (typeof window === 'object' && typeof window.addEventListener === 'function') {
    window.addEventListener('agy:codex-status-updated', onCodexStatusUpdated);
  }

  function fetchQuotaSummary(forceRefresh = false) {
    void fetchCodexQuotaGroup(Boolean(forceRefresh));
    const svc = discoverQuotaService();
    if (!svc) return Promise.resolve(rtState.cachedQuotaGroups || []);
    const now = Date.now();
    if (!forceRefresh && rtState.cachedQuotaGroups && now - lastQuotaFetchTs < 5000) {
      return Promise.resolve(rtState.cachedQuotaGroups);
    }
    if (rtState.quotaFetchInFlight) return rtState.quotaFetchInFlight;

    rtState.quotaFetchInFlight = invokeQuotaSummaryRpc(svc, forceRefresh)
      .then((res) => {
        if (rtState.disposed) return [];
        const rawGroups = (res && res.response && res.response.groups) || (res && res.groups) || [];
        const nativeGroups = rawGroups.filter(
          (g) => g && Array.isArray(g.buckets) && g.buckets.length > 0 && g.source !== 'codex'
        );
        rtState.cachedQuotaGroups = mergeCodexIntoGroups(nativeGroups, rtState.cachedCodexQuotaGroup);
        lastQuotaFetchTs = Date.now();
        if (forceRefresh) rtState.lastForceQuotaFetchTs = lastQuotaFetchTs;
        persistQuotaSnapshot();
        syncQuotaStateToDaemon(rtState.cachedQuotaGroups, rtState.cachedUserTierName);
        quotaPopoverCtl?.clearLoadingHold();
        if (rtState.quotaPopoverOpen) quotaPopoverCtl?.renderQuotaPopoverBody();
        if (FEAT.overviewPanel) renderOverviewPanel(false);
        quotaPopoverCtl?.updateComposerRingVisuals();
        return rtState.cachedQuotaGroups;
      })
      .catch(() => {
        cachedQuotaSvc = null; /* service object may belong to an unmounted tree: rediscover next time */
        quotaPopoverCtl?.clearLoadingHold();
        return rtState.cachedQuotaGroups || [];
      })
      .finally(() => {
        rtState.quotaFetchInFlight = null;
      });
    return rtState.quotaFetchInFlight;
  }

  quotaPopoverCtl = createQuotaPopoverController(rt, {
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
  });

  const {
    formatResetLabel,
    localizeGroupShortName,
    detectDefaultGroupIndex,
    getQuotaDisplayMode,
    formatQuotaUsedPctStr,
    renderQuotaPopoverBody,
    closeQuotaPopover,
    formatRingQuotaSummary,
    updateComposerRingVisuals,
    ensureComposerContextRing,
  } = quotaPopoverCtl;

  /* Wrapped lazily (retried every sync) so load order vs. the upstream runtime does not matter.
     A stale wrapper left by an older instance is unwrapped first; after dispose or feature toggle-off ours restores original HTML. */
  let ownMetricsWrapper = null;
  function ensureMetricsWrapped() {
    let cur = window.__ag_render_metrics;
    if (typeof cur !== 'function' || cur === ownMetricsWrapper) return;
    while (cur && cur.__agSlimWrapped && typeof cur.__agOrig === 'function') cur = cur.__agOrig;
    const origRenderMetrics = cur;
    const wrappedRender = function (payload) {
      if (rtState.disposed || !FEAT.contextRing) {
        const rawPayload =
          payload && typeof payload === 'object'
            ? Object.assign({}, payload, {
                inlineHtml: payload.__agOrigInlineHtml !== undefined ? payload.__agOrigInlineHtml : payload.inlineHtml,
                tooltipHtml: payload.__agOrigTooltipHtml !== undefined ? payload.__agOrigTooltipHtml : payload.tooltipHtml
              })
            : payload;
        const ret = origRenderMetrics.call(this, rawPayload);
        if (!rtState.disposed && FEAT.overviewPanel) renderOverviewPanel(false);
        return ret;
      }
      const slimPayload = parseAndSlimMetricsPayload(payload);
      const ret = origRenderMetrics.call(this, slimPayload);
      const ttNow = document.getElementById('ag-live-metrics-tooltip');
      if (ttNow) {
        const hasUxTt = Boolean(ttNow.querySelector(':scope > .ag-ux-tt'));
        if (hasUxTt) {
          if (ttNow.getAttribute('data-ag-ux-tt') !== '1') ttNow.setAttribute('data-ag-ux-tt', '1');
        } else if (ttNow.hasAttribute('data-ag-ux-tt')) {
          ttNow.removeAttribute('data-ag-ux-tt');
        }
      }
      if (payload && payload.__agOrigInlineHtml === undefined && window.__ag_last_metrics === slimPayload) {
        window.__ag_last_metrics.__agOrigInlineHtml = payload.inlineHtml;
      }
      if (payload && payload.__agOrigTooltipHtml === undefined && window.__ag_last_metrics === slimPayload) {
        window.__ag_last_metrics.__agOrigTooltipHtml = payload.tooltipHtml;
      }
      updateComposerRingVisuals();
      if (rtState.quotaPopoverOpen) renderQuotaPopoverBody();
      if (FEAT.overviewPanel) renderOverviewPanel(false);
      if (payload && payload.hasData && payload.stats) {
        const curCidSig = String(payload.cascadeId || '');
        const nextUsageSig = `${curCidSig}:${payload.stats.calls || 0}:${payload.stats.turns || 0}:${payload.stats.childCalls || 0}`;
        const prevUsageSig = curCidSig ? lastQuotaUsageSigByCid.get(curCidSig) || '' : lastQuotaUsageSig;
        if (curCidSig) setBoundedQuotaMap(lastQuotaUsageSigByCid, curCidSig, nextUsageSig, 64);
        else lastQuotaUsageSig = nextUsageSig;
        if (prevUsageSig && nextUsageSig !== prevUsageSig) {
          if (FEAT.overviewPanel || FEAT.contextRing) {
            scheduleAutoQuotaRefresh(650, 4500);
          }
        } else if (!prevUsageSig) {
          if ((isOverviewPanelVisible() || rtState.quotaPopoverOpen) && Date.now() - rtState.lastForceQuotaFetchTs >= 8000) {
            scheduleAutoQuotaRefresh(250, 5000);
          }
        }
      }
      return ret;
    };
    wrappedRender.__agSlimWrapped = true;
    wrappedRender.__agOrig = origRenderMetrics;
    ownMetricsWrapper = wrappedRender;
    window.__ag_render_metrics = wrappedRender;

    if (window.__ag_last_metrics) {
      window.__ag_render_metrics(window.__ag_last_metrics);
    }
  }
  ensureMetricsWrapped();

  function sync() {
    if (rtState.disposed) return;
    const curCid = getActiveCascadeId();
    if (curCid !== lastSyncedCid) {
      lastSyncedCid = curCid;
      if (rtState.quotaPopoverOpen) closeQuotaPopover();
      const ttEl = document.getElementById('ag-live-metrics-tooltip');
      if (ttEl) {
        ttEl.removeAttribute('data-ag-pinned');
        ttEl.removeAttribute('data-visible');
      }
      if (curCid && ctxStateByCid.has(curCid)) {
        rtState.latestCtxState = ctxStateByCid.get(curCid);
      } else if (rtState.latestCtxState.cascadeId !== curCid) {
        rtState.latestCtxState = { pct: 0, ratioText: '', outText: '', hasData: false, cascadeId: curCid };
      }
    }
    if (rtState.cachedQuotaGroups) {
      syncQuotaStateToDaemon(rtState.cachedQuotaGroups, rtState.cachedUserTierName);
    }
    if (FEAT.contextRing || FEAT.overviewPanel) {
      ensureMetricsWrapped();
      syncCompactVisualState(false);
    }
    if (FEAT.contextRing) {
      ensureComposerContextRing();
    } else {
      const oldRing = document.getElementById('ag-claude-ctx-ring');
      if (oldRing) oldRing.remove();
      closeQuotaPopover();
    }
  }

  function dispose() {
    codexQuotaReqGen += 1;
    codexQuotaFetchInFlight = null;
    compactCtl.dispose();
    quotaPopoverCtl.dispose();
    ctxStateByCid.clear();
    lastQuotaUsageSigByCid.clear();
    lastSyncedCid = '';
    document.removeEventListener('mouseenter', onMetricsPillMouseEnter, true);
    document.removeEventListener('mouseleave', onMetricsPillMouseLeave, true);
    document.removeEventListener('click', onMetricsPillClick, true);
    if (typeof window === 'object' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('agy:codex-status-updated', onCodexStatusUpdated);
    }
    if (autoQuotaRefreshTimer) {
      cancelLater(autoQuotaRefreshTimer);
      autoQuotaRefreshTimer = 0;
    }
    const ttEl = document.getElementById('ag-live-metrics-tooltip');
    if (ttEl) {
      ttEl.removeAttribute('data-ag-pinned');
      ttEl.removeAttribute('data-visible');
    }
    if (ownMetricsWrapper && window.__ag_render_metrics === ownMetricsWrapper) {
      window.__ag_render_metrics = ownMetricsWrapper.__agOrig;
      if (window.__ag_last_metrics && typeof window.__ag_last_metrics === 'object') {
        if (window.__ag_last_metrics.__agOrigInlineHtml !== undefined) {
          window.__ag_last_metrics.inlineHtml = window.__ag_last_metrics.__agOrigInlineHtml;
        }
        if (window.__ag_last_metrics.__agOrigTooltipHtml !== undefined) {
          window.__ag_last_metrics.tooltipHtml = window.__ag_last_metrics.__agOrigTooltipHtml;
        }
      }
      if (typeof window.__ag_render_metrics === 'function' && window.__ag_last_metrics) {
        try {
          window.__ag_render_metrics(window.__ag_last_metrics);
        } catch {}
      }
    }
  }

  return {
    SVG_COMPACT_ICON,
    SVG_COMPACT_DONE,
    sync,
    parseAndSlimMetricsPayload,
    cacheTierForRate,
    detectCompactStatus,
    triggerConversationCompact,
    ensureMetricsWrapped,
    syncCompactVisualState,
    ensureComposerContextRing,
    closeQuotaPopover,
    renderQuotaPopoverBody,
    formatRingQuotaSummary,
    updateComposerRingVisuals,
    discoverAgentInputProps,
    getActiveCascadeId,
    isPaneCurrentlyRunning,
    extractCompactLabels,
    fmtCompactTokens,
    discoverQuotaService,
    isOverviewPanelVisible,
    scheduleAutoQuotaRefresh,
    fetchQuotaSummary,
    buildCodexQuotaGroup,
    fetchCodexQuotaGroup,
    formatResetLabel,
    localizeGroupShortName,
    detectDefaultGroupIndex,
    getQuotaDisplayMode,
    formatQuotaUsedPctStr,
    dispose,
  };
}
