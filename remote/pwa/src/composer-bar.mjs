/**
 * AGY Studio Remote PWA — Conversation Bottom Bar V2 (Model/Effort Capsule, SVG Context Ring,
 * Live Speed Pill, Auto-Growing Composer & Client-Side Image Attachment Compression).
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement / createElementNS + textContent only.
 */
import { appendNodes, btn, clearNode, createSvgIcon, el, readFileAsDataUrl, renderScaledCanvas, svgEl } from './ui-helpers.mjs';
import {
  UPDATE_STEPS_TOOL_RE,
  buildStepPlanSummary,
  getChecklistStatusIcon,
  isNonEmptyToolArgs,
  parseChecklistSteps,
  unwrapNestedString,
} from '../../shared/step-normalize.mjs';

const RING_RADIUS = 7;
const RING_CIRC = 2 * Math.PI * RING_RADIUS;
const MAX_IMAGE_DIM = 1600;
const MAX_B64_CHARS = 600_000;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const ALLOWED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const stopClick = (fn) => (ev) => {
  ev?.stopPropagation?.();
  fn?.();
};
const mkPopHead = (title, onClose) =>
  el('div.rc-model-pop-head', el('strong', title), btn('rc-btn is-sm is-ghost', '关闭', stopClick(onClose)));
const mkFooterPill = (cls, content, onClick, attrs) => btn(`rc-footer-pill ${cls}`, content, stopClick(onClick), attrs);

function parseDataUrlParts(dataUrl) {
  const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || '').trim());
  return m ? { mimeType: m[1].toLowerCase(), dataBase64: m[2] } : null;
}

function encodeCanvasDataUrl(canvas, mime, quality) {
  try {
    return canvas.toDataURL(mime, quality);
  } catch {
    return '';
  }
}

function makeImageRecord(name, parts) {
  return {
    id: `img-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    name,
    mimeType: parts.mimeType,
    dataBase64: parts.dataBase64,
    previewUrl: `data:${parts.mimeType};base64,${parts.dataBase64}`,
    sizeBytes: Math.floor((parts.dataBase64.length * 3) / 4),
  };
}

export async function compressImageFile(file) {
  if (!file || typeof file !== 'object') throw new Error('invalid_image_file');
  const rawType = String(file.type || 'image/png').toLowerCase();
  const safeName = String(file.name || 'pasted-image.png').slice(0, 128);
  const canCanvas =
    typeof createImageBitmap === 'function' &&
    typeof document !== 'undefined' &&
    typeof document.createElement === 'function';

  // Keep small animated GIFs intact if possible; otherwise compress via Canvas
  if (!canCanvas || (rawType === 'image/gif' && Number(file.size || 0) <= 380_000)) {
    const parsed = parseDataUrlParts(await readFileAsDataUrl(file));
    if (!parsed || !ALLOWED_MIME_TYPES.has(parsed.mimeType)) throw new Error('unsupported_image_type');
    if (parsed.dataBase64.length > MAX_B64_CHARS) throw new Error('image_too_large');
    return makeImageRecord(safeName, parsed);
  }

  const bitmap = await createImageBitmap(file);
  try {
    let chosenUrl = '';
    for (const dimFactor of [1, 0.78, 0.58]) {
      const canvas = renderScaledCanvas(bitmap, bitmap.width, bitmap.height, MAX_IMAGE_DIM, dimFactor);
      if (!canvas) throw new Error('canvas_unavailable');
      for (const mime of ['image/webp', 'image/jpeg']) {
        for (const q of [0.82, 0.68, 0.52]) {
          const candidate = encodeCanvasDataUrl(canvas, mime, q);
          const parsed = parseDataUrlParts(candidate);
          if (parsed && ALLOWED_MIME_TYPES.has(parsed.mimeType) && parsed.dataBase64.length <= MAX_B64_CHARS) {
            chosenUrl = candidate;
            break;
          }
        }
        if (chosenUrl) break;
      }
      if (chosenUrl) break;
    }

    const finalParts = parseDataUrlParts(chosenUrl);
    if (!finalParts || finalParts.dataBase64.length > MAX_B64_CHARS) throw new Error('image_too_large');
    return makeImageRecord(safeName, finalParts);
  } finally {
    bitmap.close?.();
  }
}

export function autoResizeTextarea(textarea) {
  if (!textarea || !textarea.style) return;
  const val = String(textarea.value || '');
  if (!val) {
    textarea.style.height = '';
    return;
  }
  textarea.style.height = 'auto';
  const scHeight = Number(textarea.scrollHeight || 0);
  if (scHeight > 0) {
    const nextH = Math.min(180, Math.max(34, scHeight));
    textarea.style.height = `${nextH}px`;
  }
}

export function createSvgContextRing(pct, tone = 'ok') {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const offset = RING_CIRC * (1 - clamped / 100);
  const ringBase = { cx: 10, cy: 10, r: RING_RADIUS, fill: 'none', stroke: 'currentColor', 'stroke-width': 2.5 };
  const svg = svgEl('svg', {
    class: 'rc-ctx-ring',
    'data-tone': tone,
    width: 16,
    height: 16,
    viewBox: '0 0 20 20',
    'aria-hidden': 'true',
  });
  svg.appendChild(svgEl('circle', { ...ringBase, 'stroke-opacity': 0.2 }));
  svg.appendChild(
    svgEl('circle', {
      ...ringBase,
      'stroke-linecap': 'round',
      'stroke-dasharray': RING_CIRC.toFixed(2),
      'stroke-dashoffset': offset.toFixed(2),
      transform: 'rotate(-90 10 10)',
    })
  );
  return svg;
}

export function renderMediaPreviewStrip(container, mediaList = [], { disabled = false, onRemove = null } = {}) {
  if (!container) return;
  clearNode(container);
  const items = Array.isArray(mediaList) ? mediaList : [];
  if (items.length === 0) {
    container.classList.add('rc-hidden');
    return;
  }
  container.classList.remove('rc-hidden');

  for (const item of items) {
    if (!item) continue;
    const isFileItem = item.kind === 'file';
    if (!isFileItem && !SAFE_DATA_IMAGE_RE.test(String(item.previewUrl || ''))) continue;
    const rawBytes = Number(item.sizeBytes || (item.dataBase64?.length || 0) * 0.75);
    const sizeText = item.uploading
      ? '上传中…'
      : rawBytes >= 1024 * 1024
        ? `${(rawBytes / (1024 * 1024)).toFixed(1)} MB`
        : `${Math.max(1, Math.round(rawBytes / 1024))} KB`;
    const leadEl = isFileItem
      ? el('span.rc-media-file-icon', { 'aria-hidden': 'true' }, '📎')
      : el('img.rc-media-thumb', { src: item.previewUrl, alt: String(item.name || 'image') });
    container.appendChild(
      el(
        `div.rc-media-chip${isFileItem ? '.is-file' : ''}${item.uploading ? '.is-uploading' : ''}`,
        leadEl,
        el(
          'div.rc-media-meta',
          el('span.rc-media-name', String(item.name || (isFileItem ? '文件' : '图片'))),
          el('span.rc-media-size', sizeText)
        ),
        btn('rc-media-rm', '×', () => onRemove?.(item.id), {
          disabled: disabled || Boolean(item.uploading),
          'aria-label': `移除 ${item.name || '附件'}`,
        })
      )
    );
  }
}

const MODEL_ACCENT_RULES = [
  [/\bneon\b/i, '#e14d67'],
  [/\bargon\b/i, '#7c5ce6'],
  [/\bhydrogen\b/i, '#38a3c7'],
  [/\bcarbon\b/i, '#c78c3c'],
  [/\bflash\b/i, '#eab308'],
  [/\bopus\b/i, '#e07b53'],
  [/\bsonnet\b/i, '#d47c5d'],
  [/\bhaiku\b/i, '#5ea8a0'],
  [/\bgpt\b|\bcodex\b|\bo[134]\b/i, '#8b5cf6'],
];

const TIER_SUFFIX_RE = /\s*\((?:off|low|medium|high|extra\s*high|extra|xhigh|max|minimal)(?:\s+thinking)?\)\s*$/i;
const TIER_KEY_ALIASES = { extra: 'xhigh', 'extra high': 'xhigh', extra_high: 'xhigh', med: 'medium', min: 'minimal' };

export function stripModelTierSuffix(name) {
  return String(name || '').replace(TIER_SUFFIX_RE, '').trim();
}

export function extractOrchestratorPlanner(baseName = '', plannerLabel = '') {
  const raw = String(baseName || '').trim();
  const m = /^orchestrator\s*(?:[·→\-–:]\s*(.+)|\(([^)]+)\))$/i.exec(raw);
  const hit = (m && (m[1] || m[2])?.trim()) || '';
  if (hit) return stripModelTierSuffix(hit);
  const pLbl = stripModelTierSuffix(plannerLabel);
  return pLbl && !/^orchestrator$/i.test(pLbl) ? pLbl : '';
}

export function resolveModelAccent(name) {
  const raw = String(name || '').trim();
  const target = /^orchestrator/i.test(raw) ? extractOrchestratorPlanner(raw, '') || raw : raw;
  for (const [re, color] of MODEL_ACCENT_RULES) if (re.test(target)) return color;
  return '#7c5ce6';
}

export function shortenModelName(name) {
  const raw = String(name || '').trim();
  if (!raw) return '模型';
  if (/^orchestrator$/i.test(raw)) return '路由';
  const stripped = raw
    .replace(/^(?:Google\s+)?Gemini\s+\d+(?:\.\d+)?\s+/i, '')
    .replace(/^Claude\s+(?:\d+(?:\.\d+)?\s+)?/i, '')
    .replace(/^OpenAI\s+/i, '')
    .trim();
  return stripped && stripped.length >= 2 && stripped.length < raw.length ? stripped : raw;
}

export function shortenEffortBadge(effortText) {
  const raw = String(effortText || '').trim();
  if (!raw) return '';
  return raw
    .replace(/\bExtra(?:\s+High)?\b/i, 'XHigh')
    .replace(/\bMedium\b/i, 'Med')
    .replace(/\bMinimal\b/i, 'Min')
    .trim();
}

export function normalizeTierKey(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s ? TIER_KEY_ALIASES[s] || s : '';
}

function lookupDefaultTierKey(defaultTierByFamily, familyName) {
  if (!defaultTierByFamily || typeof defaultTierByFamily !== 'object' || !familyName) return '';
  if (defaultTierByFamily[familyName]) return normalizeTierKey(defaultTierByFamily[familyName]);
  const want = stripModelTierSuffix(familyName).toLowerCase();
  for (const [k, v] of Object.entries(defaultTierByFamily)) {
    if (stripModelTierSuffix(k).toLowerCase() === want && v) {
      return normalizeTierKey(v);
    }
  }
  return '';
}

function isFamilyHiddenByPrefs(fam, studioPrefs) {
  if (!studioPrefs || studioPrefs.customizeModelList !== true) return false;
  const hidden = Array.isArray(studioPrefs.hiddenModels) ? studioPrefs.hiddenModels : [];
  if (hidden.length === 0) return false;
  const famExact = String(fam?.baseName || '').trim().toLowerCase();
  const famBase = stripModelTierSuffix(fam?.baseName || '').toLowerCase();
  for (const raw of hidden) {
    const hExact = String(raw || '').trim().toLowerCase();
    const hBase = stripModelTierSuffix(raw).toLowerCase();
    if (!hExact) continue;
    if (hExact === famExact || (hBase && hBase === famBase)) return true;
  }
  return false;
}

const createOrchestratorPrismSvg = () => createSvgIcon('orchPrism', { size: 13, className: 'rc-model-orch-icon' });
const createChevronDownSvg = () => createSvgIcon('chevronDown', { size: 12, className: 'rc-model-caret-svg' });

function formatCodexLabel(quota) {
  const plan = typeof quota?.codexPlanType === 'string' ? quota.codexPlanType.trim() : '';
  return plan ? `GPT (${plan.charAt(0).toUpperCase()}${plan.slice(1).toLowerCase()})` : 'GPT (Codex)';
}

function findCurrentFamilyInCatalog(catalog, selected) {
  const families = Array.isArray(catalog?.families) ? catalog.families : [];
  if (families.length === 0) return null;
  if (selected) {
    const byVal = families.find((f) =>
      f.variants.some(
        (v) =>
          v.value === selected.value &&
          (!selected.isOrchestrator || !selected.plannerValue || v.plannerValue === selected.plannerValue)
      )
    );
    if (byVal) return byVal;
    const byName = families.find((f) => f.baseName === selected.baseName);
    if (byName) return byName;
  }
  return families[0];
}

function renderModelPopoverPanel(
  container,
  {
    open = false,
    catalog = null,
    selected = null,
    studioPrefs = null,
    showHiddenModels = false,
    canWrite = false,
    modelBusy = false,
    onSelectModelOption = null,
    onToggleShowHiddenModels = null,
    onClose = null,
  } = {}
) {
  if (!container) return;
  clearNode(container);
  const families = Array.isArray(catalog?.families) ? catalog.families : [];
  if (!open || families.length === 0) {
    container.classList.add('rc-hidden');
    return;
  }
  container.classList.remove('rc-hidden');

  const effectivePrefs = studioPrefs || catalog?.studioPrefs || {};
  const showDots = effectivePrefs.showModelDots !== false;
  const showEffortBar = effectivePrefs.showEffortBar !== false;
  const defaultTiers = effectivePrefs.defaultTierByFamily || {};

  const activeFam = findCurrentFamilyInCatalog(catalog, selected);
  const activePlanner = activeFam?.isOrchestrator
    ? extractOrchestratorPlanner(activeFam.baseName, selected?.plannerLabel || '')
    : '';
  const activeAccent = resolveModelAccent(activePlanner || activeFam?.baseName || selected?.baseName || '');
  if (container.style?.setProperty) {
    container.style.setProperty('--rc-model-accent', activeAccent);
  }

  const children = [mkPopHead(canWrite ? '切换模型与思考深度' : '模型与思考深度（只读预览）', onClose)];

  // Desktop-parity Accent-Tinted Segmented Effort Bar
  const effortVariants = Array.isArray(activeFam?.variants) ? activeFam.variants.filter((v) => v.effort) : [];
  const pickVar = (v) =>
    onSelectModelOption?.({ model: v.value, plannerModel: v.plannerValue ?? null, customLabel: v.customLabel || '' });
  if (showEffortBar && effortVariants.length > 1) {
    children.push(
      el(
        'div.rc-model-pop-section',
        el('div.rc-model-sec-title', '思考深度 (Effort)'),
        el(
          'div.rc-effort-seg',
          ...effortVariants.map((v) => {
            const isActiveVar = Boolean(
              selected &&
                v.value === selected.value &&
                (!activeFam.isOrchestrator || !selected.plannerValue || v.plannerValue === selected.plannerValue)
            );
            return btn('rc-effort-btn', v.displayEffort || v.effort, stopClick(() => pickVar(v)), {
              'aria-pressed': isActiveVar ? 'true' : 'false',
              disabled: !canWrite || modelBusy,
            });
          })
        )
      )
    );
  }

  let hiddenCount = 0;
  const visibleFamilies = families.filter((fam) => {
    const isFamActive = Boolean(activeFam && fam.baseName === activeFam.baseName);
    const hidden = isFamilyHiddenByPrefs(fam, effectivePrefs);
    if (hidden) hiddenCount += 1;
    return !hidden || showHiddenModels || isFamActive;
  });

  const listWrap = el('div.rc-model-fam-list');
  for (const [gid, glabel] of [
    ['primary', '主力模型'],
    ['orch', '编排器 (Orchestrator)'],
    ['other', '其他模型'],
  ]) {
    const groupFams = visibleFamilies.filter((f) => f.group === gid);
    if (groupFams.length === 0) continue;
    listWrap.appendChild(el('div.rc-model-sec-title', glabel));
    for (const fam of groupFams) {
      const isFamActive = Boolean(activeFam && fam.baseName === activeFam.baseName);
      const isOrchFam = Boolean(fam.isOrchestrator || gid === 'orch');
      const famPlanner = isOrchFam ? extractOrchestratorPlanner(fam.baseName, '') : '';
      const famLookupName = famPlanner || fam.baseName;
      const prefTierKey = lookupDefaultTierKey(defaultTiers, famLookupName);
      const desiredEffKey = normalizeTierKey(selected?.effort || selected?.displayEffort || '');
      const findTier = (k) => k && fam.variants.find((v) => normalizeTierKey(v.effort || v.displayEffort) === k);
      const targetVar = findTier(prefTierKey) || findTier(desiredEffKey) || findTier('high') || findTier('medium') || fam.variants[0];
      const badgeText = shortenEffortBadge(isFamActive && selected?.displayEffort ? selected.displayEffort : targetVar?.displayEffort || '');
      const rowBtn = btn(
        'rc-model-fam-btn',
        [
          el(
            'span.rc-model-fam-main',
            isOrchFam ? createOrchestratorPrismSvg() : showDots ? el('span.rc-model-dot', { 'aria-hidden': 'true' }) : null,
            el('span.rc-model-fam-name', isOrchFam && famPlanner ? famPlanner : fam.baseName)
          ),
          badgeText ? el('span.rc-model-row-effort', { 'data-active': isFamActive ? 'true' : 'false' }, badgeText) : null,
        ],
        stopClick(() => targetVar && pickVar(targetVar)),
        {
          'data-selected': isFamActive ? 'true' : 'false',
          'data-is-orch': isOrchFam ? '1' : '0',
          disabled: !canWrite || modelBusy,
        }
      );
      rowBtn.style?.setProperty?.('--rc-row-accent', resolveModelAccent(famLookupName));
      listWrap.appendChild(rowBtn);
    }
  }

  if (hiddenCount > 0 && typeof onToggleShowHiddenModels === 'function') {
    listWrap.appendChild(
      btn('rc-model-hidden-toggle', showHiddenModels ? '收起已隐藏模型' : `显示已隐藏模型 (${hiddenCount})`, stopClick(onToggleShowHiddenModels))
    );
  }

  children.push(listWrap);
  appendNodes(container, ...children);
}

function formatQuotaShort(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const normPct = (v) =>
    v !== null && v !== undefined && Number.isFinite(Number(v)) ? Math.max(0, Math.min(100, Math.round(Number(v)))) : null;
  const h5Pct = normPct(pool.fiveHourRemainingPct);
  const wkPct = normPct(pool.weeklyRemainingPct);
  if (h5Pct === null && wkPct === null) return null;
  const minPct = Math.min(h5Pct ?? 100, wkPct ?? 100);
  return { h5Pct, wkPct, tone: minPct <= 10 ? 'crit' : minPct <= 25 ? 'warn' : 'ok' };
}

function renderContextPopoverPanel(
  container,
  {
    open = false,
    metrics = null,
    quota = null,
    canWrite = false,
    online = false,
    compactBusy = false,
    compactSupported = true,
    onCompact = null,
    onClose = null,
  } = {}
) {
  if (!container) return;
  clearNode(container);
  if (!open) {
    container.classList.add('rc-hidden');
    return;
  }
  container.classList.remove('rc-hidden');

  const hasMetrics = Boolean(metrics && metrics.ctxLimit > 0);
  const ctxPct = hasMetrics ? Math.max(0, Math.min(100, Math.round(Number(metrics.ctxPct || 0)))) : 0;
  const tone = !hasMetrics ? 'neutral' : ctxPct >= 90 ? 'crit' : ctxPct >= 75 ? 'warn' : 'ok';

  const fillEl = el('div.rc-ctx-meter-fill', { 'data-tone': tone });
  if (fillEl.style) fillEl.style.width = `${hasMetrics ? ctxPct : 0}%`;

  const summary = el(
    'div.rc-ctx-pop-summary',
    el(
      'div.rc-ctx-pop-top',
      el('span.rc-ctx-pop-pct', { 'data-tone': tone }, hasMetrics ? `${ctxPct}%` : '--%'),
      el('span.rc-ctx-pop-ratio', hasMetrics ? String(metrics.ctxRatioStr || '') : '暂无上下文计量数据')
    ),
    el('div.rc-meter-track', fillEl)
  );

  const kvRows = [];
  const pushKv = (k, v) => kvRows.push(el('div.rc-ctx-pop-kv', el('span.rc-ctx-pop-k', k), el('span.rc-ctx-pop-v', v)));
  if (hasMetrics) {
    pushKv('本轮缓存命中', `${Number(metrics.lastCacheRate || 0).toFixed(1)}%`);
    pushKv('会话平均缓存', `${Number(metrics.sessionCacheRate || 0).toFixed(1)}%`);
    if (Number(metrics.turns || 0) > 0 || Number(metrics.calls || 0) > 0) {
      pushKv('累计调用', `${metrics.turns || 0} 轮 · ${metrics.calls || 0} 次`);
    }
    if (Number(metrics.ttft || 0) > 0) {
      pushKv(metrics.useStream ? '首字延迟 (TTFT)' : '响应等待 (Hold)', `${Number(metrics.ttft).toFixed(1)}s`);
    }
  }

  for (const [label, pool] of [
    ['Gemini', formatQuotaShort(quota?.gemini)],
    ['Claude', formatQuotaShort(quota?.claude)],
    [formatCodexLabel(quota), formatQuotaShort(quota?.codex)],
  ]) {
    if (!pool) continue;
    pushKv(`${label} 剩余限额`, [pool.h5Pct !== null ? `5h ${pool.h5Pct}%` : '', pool.wkPct !== null ? `周 ${pool.wkPct}%` : ''].filter(Boolean).join(' · '));
  }

  const actionsSection = canWrite
    ? el(
        'div.rc-ctx-pop-actions',
        el(
          'div.rc-ctx-pop-hint',
          !online
            ? '宿主离线，暂无法触发上下文压缩'
            : compactSupported === false
              ? '当前宿主版本暂不支持远程触发 /compact'
              : '整理历史上下文以释放窗口空间'
        ),
        btn('rc-btn is-sm rc-ctx-compact-btn', compactBusy ? '正在压缩上下文…' : '压缩上下文 (/compact)', stopClick(onCompact), {
          disabled: !online || compactBusy || compactSupported === false,
        })
      )
    : null;

  appendNodes(container, mkPopHead('上下文窗口', onClose), summary, kvRows.length > 0 ? el('div.rc-ctx-pop-meta', ...kvRows) : null, actionsSection);
}

const attachPopoverState = new WeakMap();

export function closeAttachPopover(refsOrPopover, { restoreFocus = false } = {}) {
  const attachPopover =
    refsOrPopover && typeof refsOrPopover === 'object' && 'attachPopover' in refsOrPopover
      ? refsOrPopover.attachPopover
      : refsOrPopover;
  if (!attachPopover) return false;
  const wasOpen = attachPopover.dataset?.open === 'true' || !attachPopover.classList.contains('rc-hidden');
  const prev = attachPopoverState.get(attachPopover);
  if (prev?.cleanup) prev.cleanup();
  const triggerBtn =
    (refsOrPopover && refsOrPopover.composerFooter?.querySelector?.('.rc-attach-btn')) ||
    prev?.triggerBtn ||
    (typeof document !== 'undefined' ? document.querySelector?.('.rc-attach-btn') : null);
  attachPopover.classList.add('rc-hidden');
  if (attachPopover.dataset) attachPopover.dataset.open = 'false';
  else attachPopover.setAttribute('data-open', 'false');
  clearNode(attachPopover);
  if (triggerBtn) {
    triggerBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus && wasOpen) {
      try {
        triggerBtn.focus?.();
      } catch {}
    }
  }
  attachPopoverState.delete(attachPopover);
  return wasOpen;
}

export function renderComposerFooterBar(
  refs,
  {
    catalog = null,
    studioPrefs = null,
    modelPopoverOpen = false,
    contextPopoverOpen = false,
    showHiddenModels = false,
    modelBusy = false,
    metrics = null,
    quota = null,
    footerVis = null,
    canWrite = false,
    online = false,
    hasSelection = false,
    sendBusy = false,
    compactBusy = false,
    compactSupported = true,
    mediaCount = 0,
    onToggleModelPopover = null,
    onToggleContextPopover = null,
    onToggleShowHiddenModels = null,
    onSelectModelOption = null,
    onCloseModelPopover = null,
    onCloseContextPopover = null,
    onCompact = null,
    onPickCamera = null,
    onPickImages = null,
    onPickFiles = null,
    onScrollBottom = null,
  } = {}
) {
  const footer = refs?.composerFooter;
  if (!footer) return;
  clearNode(footer);

  const selected = catalog?.selected || null;
  const effectivePrefs = studioPrefs || catalog?.studioPrefs || {};
  if (refs.modelPopover) {
    renderModelPopoverPanel(refs.modelPopover, {
      open: modelPopoverOpen && online,
      catalog,
      selected,
      studioPrefs: effectivePrefs,
      showHiddenModels,
      canWrite,
      modelBusy,
      onSelectModelOption,
      onToggleShowHiddenModels,
      onClose: onCloseModelPopover,
    });
  }
  if (refs.contextPopover) {
    renderContextPopoverPanel(refs.contextPopover, {
      open: contextPopoverOpen && hasSelection,
      metrics,
      quota,
      canWrite,
      online,
      compactBusy,
      compactSupported,
      onCompact,
      onClose: onCloseContextPopover,
    });
  }

  const leftCluster = el('div.rc-footer-left');
  const rightCluster = el('div.rc-footer-right');

  // 1. Single "+" attach trigger with compact popover: Camera / Image / File
  const attachPopover = refs?.attachPopover || null;
  if (attachPopover && (!canWrite || !hasSelection || !online || sendBusy || mediaCount >= 4 || modelPopoverOpen || contextPopoverOpen)) {
    closeAttachPopover(refs);
  }
  if (canWrite && hasSelection) {
    const attachDisabled = !online || sendBusy || mediaCount >= 4;
    const isAttachOpen = Boolean(attachPopover && attachPopover.dataset?.open === 'true');
    const triggerNodes = [el('span.rc-attach-plus', '+'), mediaCount > 0 ? el('span.rc-attach-count', ` ${mediaCount}/4`) : null];
    let attachBtn = null;
    const openAttachPopover = () => {
      if (!attachPopover || attachDisabled) return;
      if (attachPopover.dataset?.open === 'true') {
        closeAttachPopover(refs);
        return;
      }
      onCloseModelPopover?.();
      onCloseContextPopover?.();
      clearNode(attachPopover);
      for (const [key, icon, label, onPick] of [
        ['camera', 'camera', '相机', () => (onPickCamera || onPickImages)?.()],
        ['image', 'image', '图片', () => onPickImages?.()],
        ['file', 'paperclip', '文件', () => (onPickFiles || onPickImages)?.()],
      ]) {
        attachPopover.appendChild(
          btn(
            'rc-attach-menu-item',
            [createSvgIcon(icon, { size: 15, className: 'rc-svg-icon rc-attach-menu-icon' }), el('span', label)],
            stopClick(() => {
              closeAttachPopover(refs);
              onPick();
            }),
            { 'data-attach-kind': key }
          )
        );
      }
      if (attachPopover.dataset) attachPopover.dataset.open = 'true';
      else attachPopover.setAttribute('data-open', 'true');
      attachPopover.classList.remove('rc-hidden');
      attachBtn?.setAttribute('aria-expanded', 'true');
      const prev = attachPopoverState.get(attachPopover);
      if (prev?.cleanup) prev.cleanup();
      const onDocClick = (ev) => {
        const target = ev?.target;
        if (target && (attachPopover.contains(target) || target.closest?.('.rc-attach-btn'))) return;
        closeAttachPopover(refs);
      };
      const onDocKeydown = (ev) => {
        if (ev?.isComposing || ev?.keyCode === 229 || ev?.key !== 'Escape') return;
        ev.preventDefault?.();
        ev.stopPropagation?.();
        closeAttachPopover(refs, { restoreFocus: true });
      };
      const cleanup = () => {
        if (typeof document !== 'undefined') {
          document.removeEventListener('click', onDocClick, true);
          document.removeEventListener('keydown', onDocKeydown, true);
        }
      };
      attachPopoverState.set(attachPopover, { triggerBtn: attachBtn, cleanup });
      if (typeof document !== 'undefined') {
        document.addEventListener('click', onDocClick, true);
        document.addEventListener('keydown', onDocKeydown, true);
      }
    };
    attachBtn = mkFooterPill('rc-attach-btn', triggerNodes, () => (attachPopover ? openAttachPopover() : onPickImages?.()), {
      'data-has-media': mediaCount > 0 ? 'true' : 'false',
      'aria-haspopup': attachPopover ? 'menu' : null,
      'aria-expanded': attachPopover ? (isAttachOpen ? 'true' : 'false') : null,
      disabled: attachDisabled,
      'aria-label': '添加附件（相机、图片、文件）',
      title: '添加附件：相机、图片、文件（最多 4 个）',
    });
    if (attachPopover && isAttachOpen) {
      const prev = attachPopoverState.get(attachPopover);
      if (prev) prev.triggerBtn = attachBtn;
    }
    leftCluster.appendChild(attachBtn);
  }

  // 2. Desktop-parity Model & Effort capsule
  const hasModels = Boolean(catalog && Array.isArray(catalog.families) && catalog.families.length > 0);
  const rawBaseName = selected?.baseName || (hasModels ? '选择模型' : '默认模型');
  const isOrch = Boolean(!modelBusy && (selected?.isOrchestrator || /^orchestrator/i.test(rawBaseName)));
  const plannerBase = isOrch ? extractOrchestratorPlanner(rawBaseName, selected?.plannerLabel || '') : '';
  const accentSource = plannerBase || rawBaseName;
  const showDots = effectivePrefs.showModelDots !== false;

  const modelLabelFull = modelBusy ? '切换中…' : isOrch && plannerBase ? 'Orchestrator' : rawBaseName;
  const modelLabelShort = modelBusy ? '切换中…' : isOrch ? '路由' : shortenModelName(rawBaseName);

  const effortLabelRaw = !modelBusy && selected?.displayEffort ? selected.displayEffort : '';
  const effortShort = shortenEffortBadge(effortLabelRaw);
  const defaultTierKey = lookupDefaultTierKey(effectivePrefs.defaultTierByFamily, accentSource);
  const currentTierKey = normalizeTierKey(selected?.effort || effortLabelRaw);
  const hideDefaultEff = Boolean(effectivePrefs.hideDefaultEffort && defaultTierKey && currentTierKey && defaultTierKey === currentTierKey);

  let effortFullText = '';
  let effortShortText = '';
  if (!modelBusy) {
    if (isOrch && plannerBase) {
      const pShort = shortenModelName(plannerBase);
      effortFullText = effortShort && !hideDefaultEff ? `${pShort} · ${effortShort}` : pShort;
      effortShortText = effortFullText;
    } else if (effortLabelRaw && !hideDefaultEff) {
      effortFullText = effortLabelRaw;
      effortShortText = effortShort;
    }
  }

  const capsuleBtn = mkFooterPill(
    'rc-model-capsule',
    [
      isOrch ? createOrchestratorPrismSvg() : showDots ? el('span.rc-model-dot', { 'aria-hidden': 'true' }) : null,
      el('span.rc-model-capsule-name', el('span.rc-model-name-full', modelLabelFull), el('span.rc-model-name-short', { 'aria-hidden': 'true' }, modelLabelShort)),
      effortShortText
        ? el('span.rc-model-effort-tag', el('span.rc-effort-full', effortFullText), el('span.rc-effort-short', { 'aria-hidden': 'true' }, effortShortText))
        : null,
      createChevronDownSvg(),
    ],
    onToggleModelPopover,
    {
      'data-is-orch': isOrch ? '1' : '0',
      'data-has-effort': effortShortText ? '1' : '0',
      'aria-expanded': modelPopoverOpen ? 'true' : 'false',
      disabled: !online || !hasModels || modelBusy,
      title: `${rawBaseName}${effortLabelRaw ? ` · ${effortLabelRaw}` : ''}${canWrite ? '（点击切换模型与思考深度）' : '（只读模式）'}`,
    }
  );
  capsuleBtn.style?.setProperty?.('--rc-model-accent', resolveModelAccent(accentSource));
  leftCluster.appendChild(capsuleBtn);

  // 3. Context Occupancy Ring
  const showContextPill = footerVis?.context !== false;
  const showSpeedPill = footerVis?.speed !== false;
  const showQuotaPill = footerVis?.quota !== false;

  if (hasSelection && showContextPill) {
    const hasMetrics = Boolean(metrics && metrics.ctxLimit > 0);
    const ctxPct = hasMetrics ? Math.round(Number(metrics.ctxPct || 0)) : 0;
    const tone = hasMetrics ? (ctxPct >= 90 ? 'crit' : ctxPct >= 75 ? 'warn' : 'ok') : 'neutral';
    leftCluster.appendChild(
      mkFooterPill(
        'rc-ctx-pill',
        [createSvgContextRing(ctxPct, tone), el('span', compactBusy ? '压缩中…' : hasMetrics ? `${ctxPct}%` : '--%'), createChevronDownSvg()],
        onToggleContextPopover,
        {
          'data-tone': tone,
          'aria-expanded': contextPopoverOpen ? 'true' : 'false',
          title: hasMetrics
            ? `上下文 ${metrics.ctxRatioStr || ''} (${ctxPct}%) · 本轮缓存 ${Number(metrics.lastCacheRate || 0).toFixed(1)}%（点击查看详情与 /compact）`
            : '查看上下文窗口与 /compact',
        }
      )
    );
  }

  // 4. Token speed micro-pill
  if (hasSelection && showSpeedPill && metrics && (Number(metrics.displayTps) > 0 || Number(metrics.ttft) > 0)) {
    const tpsVal = Number(metrics.displayTps || 0);
    const hasTps = tpsVal > 0;
    const tpsText = hasTps ? `${Math.round(tpsVal)} tok/s` : '';
    const durText = Number(metrics.ttft) > 0 ? `${metrics.useStream ? 'TTFT' : 'Hold'} ${Number(metrics.ttft).toFixed(1)}s` : '';
    if (tpsText || durText) {
      leftCluster.appendChild(
        mkFooterPill(
          'rc-metrics-pill',
          [
            hasTps ? el('span.rc-metrics-dot', { 'aria-hidden': 'true' }) : null,
            tpsText ? el('span.rc-metrics-tps', tpsText) : null,
            durText ? el('span.rc-metrics-ttft', tpsText ? ` · ${durText}` : durText) : null,
          ],
          onToggleContextPopover,
          {
            'data-has-tps': hasTps ? 'true' : 'false',
            'data-tone': !hasTps ? 'neutral' : tpsVal >= 40 ? 'fast' : tpsVal >= 15 ? 'mid' : 'slow',
            title: `输出速度 ${tpsText || '--'}${durText ? ` · ${durText}` : ''} · 累计 ${metrics.turns || 0} 轮 / ${metrics.calls || 0} 次调用 · 会话缓存 ${Number(metrics.sessionCacheRate || 0).toFixed(1)}%`,
          }
        )
      );
    }
  }

  // 5. Quota micro-pill
  const preferCodex = /\bgpt\b|\bcodex\b|\bo[134]\b/i.test(accentSource);
  const preferClaude = !preferCodex && /claude|opus|sonnet|haiku/i.test(accentSource);
  const pools = {
    codex: { q: formatQuotaShort(quota?.codex), tag: 'GPT', name: formatCodexLabel(quota) },
    claude: { q: formatQuotaShort(quota?.claude), tag: 'C', name: 'Claude' },
    gemini: { q: formatQuotaShort(quota?.gemini), tag: 'G', name: 'Gemini' },
  };
  const order = preferCodex ? ['codex', 'gemini', 'claude'] : preferClaude ? ['claude', 'gemini', 'codex'] : ['gemini', 'claude', 'codex'];
  const picked = order.map((k) => pools[k]).find((p) => p.q) || null;

  if (showQuotaPill && picked) {
    const { q: aq, tag, name } = picked;
    const primaryText = aq.h5Pct !== null ? `${tag} 5h ${aq.h5Pct}%` : `${tag} 周 ${aq.wkPct}%`;
    const weeklyExtra = aq.h5Pct !== null && aq.wkPct !== null ? ` · 周 ${aq.wkPct}%` : '';
    const detail = [aq.h5Pct !== null ? `5h ${aq.h5Pct}%` : '', aq.wkPct !== null ? `周 ${aq.wkPct}%` : ''].filter(Boolean).join(' · ');
    leftCluster.appendChild(
      mkFooterPill(
        'rc-quota-pill',
        [el('span.rc-quota-primary', primaryText), weeklyExtra ? el('span.rc-quota-weekly', weeklyExtra) : null],
        onToggleContextPopover,
        { 'data-tone': aq.tone, title: `${name} 剩余限额：${detail}（点击查看详情）` }
      )
    );
  }

  appendNodes(footer, leftCluster, rightCluster);
}

export function extractLatestStepPlan(steps, fallbackPlan = null) {
  const list = Array.isArray(steps) ? steps : [];
  const planArgsById = new Map();
  for (const step of list) {
    if (!step) continue;
    const t = String(step.type || '');
    if (t !== 'PLANNER_RESPONSE' && t !== '15') continue;
    for (const tc of Array.isArray(step.toolCalls) ? step.toolCalls : []) {
      if (tc?.id && isNonEmptyToolArgs(tc.args)) planArgsById.set(String(tc.id), tc.args);
    }
  }
  let latest = null;
  let latestPlanPos = -1;
  let lastUserPos = -1;
  let maxUserIdx = -1;
  for (let si = 0; si < list.length; si += 1) {
    const step = list[si];
    if (!step) continue;
    const stType = String(step.type || '');
    if (stType === 'USER_INPUT' || stType === '14') {
      lastUserPos = si;
      if (Number.isInteger(step.idx) && step.idx > maxUserIdx) maxUserIdx = step.idx;
    }
    for (const tc of Array.isArray(step.toolCalls) ? step.toolCalls : []) {
      const name = String(tc?.name || tc?.toolName || '').trim();
      if (!UPDATE_STEPS_TOOL_RE.test(name)) continue;
      const rawArgs = isNonEmptyToolArgs(tc?.args) ? tc.args : (tc?.id && planArgsById.get(String(tc.id))) || '';
      const summary = parseChecklistSteps(rawArgs);
      if (!summary) continue;
      latestPlanPos = si;
      latest = summary;
    }
  }
  if (latest) {
    // Once a completed plan is superseded by a new user turn that has no new plan, hide the stale finished plan
    if (latest.allDone && lastUserPos > latestPlanPos) return null;
    return latest;
  }

  // Fallback to full-history latestStepPlan provided by daemon/tap when update_steps predates the tail snapshot window
  if (fallbackPlan && Array.isArray(fallbackPlan.items) && fallbackPlan.items.length > 0) {
    const cleanItems = [];
    for (const s of fallbackPlan.items) {
      if (!s || typeof s !== 'object') continue;
      const title = unwrapNestedString(String(s.title || '')).trim();
      const status = unwrapNestedString(String(s.status || 'pending')).toLowerCase();
      if (title) cleanItems.push({ title, status });
    }
    const summary = buildStepPlanSummary(cleanItems);
    if (!summary) return null;
    const planIdx = Number.isInteger(fallbackPlan.stepIdx) ? fallbackPlan.stepIdx : -1;
    const supersededByUser = Boolean(fallbackPlan.hasLaterUserTurn) || (planIdx >= 0 && maxUserIdx > planIdx);
    return summary.allDone && supersededByUser ? null : summary;
  }
  return null;
}

export function renderStepPlanBar(container, { plan = null, expanded = false, onToggle = null, onDismiss = null } = {}) {
  if (!container) return;
  if (!plan || !Array.isArray(plan.items) || plan.items.length === 0) {
    if (!container.classList.contains('rc-hidden')) {
      clearNode(container);
      container.classList.add('rc-hidden');
      container.removeAttribute('data-sig');
    }
    return;
  }

  const nextSig = `${expanded ? 1 : 0}|${plan.allDone && onDismiss ? 1 : 0}|${plan.signature}`;
  if (!container.classList.contains('rc-hidden') && container.getAttribute('data-sig') === nextSig) {
    return;
  }
  container.setAttribute('data-sig', nextSig);
  container.classList.remove('rc-hidden');
  clearNode(container);

  const pct = Math.max(0, Math.min(100, Math.round(((plan.done + plan.skipped) / Math.max(1, plan.total)) * 100)));
  const tone = plan.failed > 0 ? 'danger' : plan.allDone ? 'ok' : plan.inProgress > 0 ? 'info' : 'neutral';
  const headline = plan.inProgress > 0 && plan.activeTitle
    ? plan.activeTitle
    : plan.allDone
      ? '执行步骤已全部完成'
      : plan.activeTitle
        ? `待执行：${plan.activeTitle}`
        : '步骤计划';

  const progressFill = el('span.rc-step-plan-progress-fill', { 'data-tone': tone });
  progressFill.style.width = `${pct}%`;

  container.appendChild(
    el(
      'div.rc-step-plan-head',
      {
        onClick: (ev) => {
          if (ev?.target?.closest?.('.rc-step-plan-dismiss')) return;
          onToggle?.(!expanded);
        },
      },
      el(
        'span.rc-step-plan-left',
        {
          role: 'button',
          tabindex: '0',
          'aria-expanded': expanded ? 'true' : 'false',
          onKeydown: (ev) => {
            if (ev.key === 'Enter' || ev.key === ' ') {
              ev.preventDefault();
              onToggle?.(!expanded);
            }
          },
        },
        plan.inProgress > 0
          ? el('span.rc-pulse.rc-step-plan-pulse')
          : el('span.rc-step-plan-glyph', { 'data-tone': tone }, plan.allDone ? '✓' : plan.failed > 0 ? '!' : '☰'),
        el('span.rc-step-plan-tag', '步骤计划'),
        el('span.rc-step-plan-headline', headline)
      ),
      el(
        'span.rc-step-plan-right',
        el('span.rc-pill.rc-step-plan-count', { 'data-tone': tone }, `${plan.done}/${plan.total}`),
        el('span.rc-step-plan-chevron', expanded ? '▾' : '▸'),
        plan.allDone && onDismiss
          ? btn('rc-step-plan-dismiss', '×', stopClick(() => onDismiss(plan)), { title: '关闭已完成计划', 'aria-label': '关闭已完成计划' })
          : null
      ),
      el('span.rc-step-plan-progress', { 'aria-hidden': 'true' }, progressFill)
    )
  );

  if (expanded) {
    container.appendChild(
      el(
        'div.rc-step-plan-body',
        ...plan.items.map((item) =>
          el('div.rc-step-plan-item', { 'data-status': item.status }, el('span.rc-step-plan-icon', getChecklistStatusIcon(item.status)), el('span.rc-step-plan-text', item.title))
        )
      )
    );
  }
}
