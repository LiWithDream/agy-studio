/**
 * AGY Studio Remote PWA — Conversation Bottom Bar V2 (Model/Effort Capsule, SVG Context Ring,
 * Live Speed Pill, Auto-Growing Composer & Client-Side Image Attachment Compression).
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement / createElementNS + textContent only.
 */
import { DEFAULT_MAX_ATTACHMENTS, appendNodes, btn, btnSm, checklistIcon, clearNode, createSvgIcon, div, el, kvRow, normalizeMaxAttachments, pill, setHidden, span } from './ui-helpers.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';
const RING_RADIUS = 7;
const RING_CIRC = 2 * Math.PI * RING_RADIUS;
const MAX_IMAGE_DIM = 1600;
const MAX_B64_CHARS = 600_000;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const ALLOWED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function readFileAsDataUrl(fileOrBlob) {
  return new Promise((resolve, reject) => {
    if (typeof FileReader !== 'function') {
      reject(new Error('file_reader_unavailable'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('file_read_failed'));
    reader.readAsDataURL(fileOrBlob);
  });
}

function parseDataUrlParts(dataUrl) {
  const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || '').trim());
  if (!m) return null;
  return { mimeType: m[1].toLowerCase(), dataBase64: m[2] };
}

function encodeCanvasDataUrl(canvas, mime, quality) {
  try {
    return canvas.toDataURL(mime, quality);
  } catch {
    return '';
  }
}

export async function compressImageFile(file) {
  if (!file || typeof file !== 'object') {
    throw new Error('invalid_image_file');
  }
  const rawType = String(file.type || 'image/png').toLowerCase();
  const safeName = String(file.name || 'pasted-image.png').slice(0, 128);
  const canCanvas =
    typeof createImageBitmap === 'function' &&
    typeof document !== 'undefined' &&
    typeof document.createElement === 'function';

  // Keep small animated GIFs intact if possible; otherwise compress via Canvas
  if (!canCanvas || (rawType === 'image/gif' && Number(file.size || 0) <= 380_000)) {
    const rawUrl = await readFileAsDataUrl(file);
    const parsed = parseDataUrlParts(rawUrl);
    if (!parsed || !ALLOWED_MIME_TYPES.has(parsed.mimeType)) {
      throw new Error('unsupported_image_type');
    }
    if (parsed.dataBase64.length > MAX_B64_CHARS) {
      throw new Error('image_too_large');
    }
    return {
      id: `img-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      name: safeName,
      mimeType: parsed.mimeType,
      dataBase64: parsed.dataBase64,
      previewUrl: `data:${parsed.mimeType};base64,${parsed.dataBase64}`,
      sizeBytes: Math.floor((parsed.dataBase64.length * 3) / 4),
    };
  }

  const bitmap = await createImageBitmap(file);
  try {
    const origW = Math.max(1, bitmap.width || 1);
    const origH = Math.max(1, bitmap.height || 1);
    const baseScale = Math.min(1, MAX_IMAGE_DIM / Math.max(origW, origH));

    let chosenUrl = '';
    for (const dimFactor of [1, 0.78, 0.58]) {
      const w = Math.max(1, Math.round(origW * baseScale * dimFactor));
      const h = Math.max(1, Math.round(origH * baseScale * dimFactor));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx2d = canvas.getContext('2d');
      if (!ctx2d) throw new Error('canvas_unavailable');
      ctx2d.drawImage(bitmap, 0, 0, w, h);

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
    if (!finalParts || finalParts.dataBase64.length > MAX_B64_CHARS) {
      throw new Error('image_too_large');
    }
    return {
      id: `img-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      name: safeName,
      mimeType: finalParts.mimeType,
      dataBase64: finalParts.dataBase64,
      previewUrl: `data:${finalParts.mimeType};base64,${finalParts.dataBase64}`,
      sizeBytes: Math.floor((finalParts.dataBase64.length * 3) / 4),
    };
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

const mkSvgEl = (tag, attrs, ...kids) => {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  for (const k of kids) if (k) n.appendChild(k);
  return n;
};

export function createSvgContextRing(pct, tone = 'ok') {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const offset = RING_CIRC * (1 - clamped / 100);
  const baseRing = { cx: 10, cy: 10, r: RING_RADIUS, fill: 'none', stroke: 'currentColor', 'stroke-width': 2.5 };
  return mkSvgEl(
    'svg',
    { class: 'rc-ctx-ring', 'data-tone': tone, width: 16, height: 16, viewBox: '0 0 20 20', 'aria-hidden': 'true' },
    mkSvgEl('circle', { ...baseRing, 'stroke-opacity': 0.2 }),
    mkSvgEl('circle', { ...baseRing, 'stroke-linecap': 'round', 'stroke-dasharray': RING_CIRC.toFixed(2), 'stroke-dashoffset': offset.toFixed(2), transform: 'rotate(-90 10 10)' })
  );
}

export function renderMediaPreviewStrip(container, mediaList = [], { disabled = false, onRemove = null, onPreview = null } = {}) {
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
      ? el('span', { className: 'rc-media-file-icon', 'aria-hidden': 'true', text: '📎' })
      : el('img', {
          className: 'rc-media-thumb',
          src: item.previewUrl,
          alt: String(item.name || 'image'),
        });
    const itemName = String(item.name || (isFileItem ? '文件' : '图片'));
    const metaEl = div('rc-media-meta', span('rc-media-name', itemName), span('rc-media-size', sizeText));
    const canPreview = typeof onPreview === 'function' && !item.uploading && (!isFileItem || Boolean(item.hostPath));
    const bodyNodes = canPreview
      ? [
          btn(
            'rc-media-preview-btn',
            null,
            (ev) => { ev?.stopPropagation?.(); onPreview(item); },
            { title: isFileItem ? `点击预览文件 ${itemName}` : `点击预览图片 ${itemName}`, 'aria-label': isFileItem ? `预览文件 ${itemName}` : `预览图片 ${itemName}` },
            leadEl,
            metaEl
          ),
        ]
      : [leadEl, metaEl];
    container.appendChild(
      div(
        `rc-media-chip${isFileItem ? ' is-file' : ''}${item.uploading ? ' is-uploading' : ''}${canPreview ? ' is-previewable' : ''}`,
        ...bodyNodes,
        btn('rc-media-rm', '×', (ev) => { ev?.stopPropagation?.(); onRemove?.(item.id); }, { disabled: disabled || Boolean(item.uploading), 'aria-label': `移除 ${item.name || '附件'}` })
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

export function stripModelTierSuffix(name) {
  return String(name || '').replace(TIER_SUFFIX_RE, '').trim();
}

export function extractOrchestratorPlanner(baseName = '', plannerLabel = '') {
  const raw = String(baseName || '').trim();
  const arrowMatch = /^orchestrator\s*[·→\-–:]\s*(.+)$/i.exec(raw);
  if (arrowMatch && arrowMatch[1].trim()) return stripModelTierSuffix(arrowMatch[1]);
  const parenMatch = /^orchestrator\s*\(([^)]+)\)$/i.exec(raw);
  if (parenMatch && parenMatch[1].trim()) return stripModelTierSuffix(parenMatch[1]);
  const pLbl = stripModelTierSuffix(plannerLabel);
  if (pLbl && !/^orchestrator$/i.test(pLbl)) return pLbl;
  return '';
}

export function resolveModelAccent(name) {
  const raw = String(name || '').trim();
  const target = /^orchestrator/i.test(raw) ? extractOrchestratorPlanner(raw, '') || raw : raw;
  for (const [re, color] of MODEL_ACCENT_RULES) {
    if (re.test(target)) return color;
  }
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
  if (stripped && stripped.length >= 2 && stripped.length < raw.length) return stripped;
  return raw;
}

export function shortenEffortBadge(effortText) {
  const raw = String(effortText || '').trim();
  if (!raw) return '';
  return raw
    .replace(/\bExtra\s+High\b/i, 'XHigh')
    .replace(/\bExtra\b/i, 'XHigh')
    .replace(/\bMedium\b/i, 'Med')
    .replace(/\bMinimal\b/i, 'Min')
    .trim();
}

export function normalizeTierKey(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'xhigh' || s === 'extra' || s === 'extra high' || s === 'extra_high') return 'xhigh';
  if (s === 'high') return 'high';
  if (s === 'medium' || s === 'med') return 'medium';
  if (s === 'low') return 'low';
  if (s === 'max') return 'max';
  if (s === 'minimal' || s === 'min') return 'minimal';
  if (s === 'off') return 'off';
  return s;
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

const createOrchestratorPrismSvg = () =>
  mkSvgEl(
    'svg',
    { class: 'rc-model-orch-icon', width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    mkSvgEl('polygon', { points: '8,1.5 14,8 8,14.5 2,8', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linejoin': 'round', fill: 'currentColor', 'fill-opacity': 0.16 }),
    mkSvgEl('circle', { cx: 8, cy: 8, r: 2.1, fill: 'currentColor' })
  );

const createChevronDownSvg = () =>
  mkSvgEl(
    'svg',
    { class: 'rc-model-caret-svg', width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    mkSvgEl('path', { d: 'M4.2 6.2L8 10l3.8-3.8', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })
  );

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

  const stopClick = (fn) => (ev) => { ev?.stopPropagation?.(); fn?.(); };
  const children = [
    div('rc-model-pop-head', el('strong', { text: canWrite ? '切换模型与思考深度' : '模型与思考深度（只读预览）' }), btnSm('is-ghost', '关闭', stopClick(onClose))),
  ];

  // Desktop-parity Accent-Tinted Segmented Effort Bar
  const effortVariants = Array.isArray(activeFam?.variants) ? activeFam.variants.filter((v) => v.effort) : [];
  if (showEffortBar && effortVariants.length > 1) {
    children.push(
      div(
        'rc-model-pop-section',
        div('rc-model-sec-title', '思考深度 (Effort)'),
        div('rc-effort-seg', ...effortVariants.map((v) => {
          const isActiveVar = Boolean(selected && v.value === selected.value && (!activeFam.isOrchestrator || !selected.plannerValue || v.plannerValue === selected.plannerValue));
          return btn('rc-effort-btn', v.displayEffort || v.effort, stopClick(() => onSelectModelOption?.({ model: v.value, plannerModel: v.plannerValue ?? null, customLabel: v.customLabel || '' })), { 'aria-pressed': isActiveVar ? 'true' : 'false', disabled: !canWrite || modelBusy });
        }))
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

  const listWrap = div('rc-model-fam-list');
  for (const [gid, glabel] of [['primary', '主力模型'], ['orch', '编排器 (Orchestrator)'], ['other', '其他模型']]) {
    const groupFams = visibleFamilies.filter((f) => f.group === gid);
    if (groupFams.length === 0) continue;
    listWrap.appendChild(div('rc-model-sec-title', glabel));
    for (const fam of groupFams) {
      const isFamActive = Boolean(activeFam && fam.baseName === activeFam.baseName);
      const isOrchFam = Boolean(fam.isOrchestrator || gid === 'orch');
      const famPlanner = isOrchFam ? extractOrchestratorPlanner(fam.baseName, '') : '';
      const famLookupName = famPlanner || fam.baseName;
      const prefTierKey = lookupDefaultTierKey(defaultTiers, famLookupName);
      const desiredEffKey = normalizeTierKey(selected?.effort || selected?.displayEffort || '');

      const targetVar =
        (prefTierKey && fam.variants.find((v) => normalizeTierKey(v.effort || v.displayEffort) === prefTierKey)) ||
        (desiredEffKey && fam.variants.find((v) => normalizeTierKey(v.effort || v.displayEffort) === desiredEffKey)) ||
        fam.variants.find((v) => normalizeTierKey(v.effort) === 'high') ||
        fam.variants.find((v) => normalizeTierKey(v.effort) === 'medium') ||
        fam.variants[0];

      const badgeText = shortenEffortBadge(isFamActive && selected?.displayEffort ? selected.displayEffort : targetVar?.displayEffort || '');
      const rowBtn = btn(
        'rc-model-fam-btn',
        null,
        stopClick(() => { if (targetVar) onSelectModelOption?.({ model: targetVar.value, plannerModel: targetVar.plannerValue ?? null, customLabel: targetVar.customLabel || '' }); }),
        { 'data-selected': isFamActive ? 'true' : 'false', 'data-is-orch': isOrchFam ? '1' : '0', disabled: !canWrite || modelBusy },
        span('rc-model-fam-main', null, null, isOrchFam ? createOrchestratorPrismSvg() : showDots ? span('rc-model-dot', null, { 'aria-hidden': 'true' }) : null, span('rc-model-fam-name', isOrchFam && famPlanner ? famPlanner : fam.baseName)),
        badgeText ? span('rc-model-row-effort', badgeText, { 'data-active': isFamActive ? 'true' : 'false' }) : null
      );
      rowBtn.style?.setProperty?.('--rc-row-accent', resolveModelAccent(famLookupName));
      listWrap.appendChild(rowBtn);
    }
  }

  if (hiddenCount > 0 && typeof onToggleShowHiddenModels === 'function') {
    listWrap.appendChild(btn('rc-model-hidden-toggle', showHiddenModels ? '收起已隐藏模型' : `显示已隐藏模型 (${hiddenCount})`, stopClick(onToggleShowHiddenModels)));
  }

  children.push(listWrap);
  appendNodes(container, ...children);
}

function formatQuotaShort(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const h5 = pool.fiveHourRemainingPct;
  const wk = pool.weeklyRemainingPct;
  const hasH5 = h5 !== null && h5 !== undefined && Number.isFinite(Number(h5));
  const hasWk = wk !== null && wk !== undefined && Number.isFinite(Number(wk));
  if (!hasH5 && !hasWk) return null;
  const h5Pct = hasH5 ? Math.max(0, Math.min(100, Math.round(Number(h5)))) : null;
  const wkPct = hasWk ? Math.max(0, Math.min(100, Math.round(Number(wk)))) : null;
  const minPct = Math.min(h5Pct ?? 100, wkPct ?? 100);
  const tone = minPct <= 10 ? 'crit' : minPct <= 25 ? 'warn' : 'ok';
  return { h5Pct, wkPct, tone };
}

function renderContextPopoverPanel(
  container,
  {
    open = false,
    metrics = null,
    quota = null,
    footerVis = null,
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
  setHidden(container, !open);
  if (!open) return;

  const hasMetrics = Boolean(metrics && metrics.ctxLimit > 0);
  const ctxPct = hasMetrics ? Math.max(0, Math.min(100, Math.round(Number(metrics.ctxPct || 0)))) : 0;
  const tone = !hasMetrics ? 'neutral' : ctxPct >= 90 ? 'crit' : ctxPct >= 75 ? 'warn' : 'ok';
  const stopClick = (fn) => (ev) => { ev?.stopPropagation?.(); fn?.(); };

  const head = div('rc-model-pop-head', el('strong', { text: '上下文窗口' }), btnSm('is-ghost', '关闭', stopClick(onClose)));
  const fillEl = span('rc-ctx-meter-fill', null, { 'data-tone': tone });
  fillEl.style?.setProperty?.('width', `${hasMetrics ? ctxPct : 0}%`);

  const summary = div('rc-ctx-pop-summary', div('rc-ctx-pop-top', span('rc-ctx-pop-pct', hasMetrics ? `${ctxPct}%` : '--%', { 'data-tone': tone }), span('rc-ctx-pop-ratio', hasMetrics ? String(metrics.ctxRatioStr || '') : '暂无上下文计量数据')), div('rc-meter-track', fillEl));

  const kv = (k, v) => kvRow(k, span('rc-ctx-pop-v', v), 'rc-ctx-pop-kv', 'rc-ctx-pop-k');
  const kvRows = [];
  if (hasMetrics) {
    kvRows.push(kv('本轮缓存命中', `${Number(metrics.lastCacheRate || 0).toFixed(1)}%`), kv('会话平均缓存', `${Number(metrics.sessionCacheRate || 0).toFixed(1)}%`));
    if (Number(metrics.turns || 0) > 0 || Number(metrics.calls || 0) > 0) kvRows.push(kv('累计调用', `${metrics.turns || 0} 轮 · ${metrics.calls || 0} 次`));
    if (Number(metrics.ttft || 0) > 0) kvRows.push(kv(metrics.useStream ? '首字延迟 (TTFT)' : '响应等待 (Hold)', `${Number(metrics.ttft).toFixed(1)}s`));
  }
  const rawCodexPlan = typeof quota?.codexPlanType === 'string' ? quota.codexPlanType.trim() : '';
  const codexLabel = rawCodexPlan
    ? `GPT (${rawCodexPlan.charAt(0).toUpperCase()}${rawCodexPlan.slice(1).toLowerCase()})`
    : 'GPT (Codex)';
  for (const [label, pool] of [
    ['Gemini 剩余限额', formatQuotaShort(quota?.gemini)],
    ['Claude 剩余限额', formatQuotaShort(quota?.claude)],
    [`${codexLabel} 剩余限额`, formatQuotaShort(quota?.codex)],
  ]) {
    if (!pool) continue;
    const parts = [pool.h5Pct !== null ? `5h ${pool.h5Pct}%` : '', pool.wkPct !== null ? `周 ${pool.wkPct}%` : ''].filter(Boolean);
    kvRows.push(kv(label, parts.join(' · ')));
  }

  let actionsSection = null;
  if (canWrite) {
    const compactDisabled = !online || compactBusy || compactSupported === false;
    const hintText = !online ? '宿主离线，无法压缩上下文' : compactSupported === false ? '宿主不支持远程 /compact' : '整理历史释放窗口空间';
    actionsSection = div('rc-ctx-pop-actions', div('rc-ctx-pop-hint', hintText), btnSm('rc-ctx-compact-btn', compactBusy ? '压缩中…' : '压缩上下文 (/compact)', stopClick(onCompact), { disabled: compactDisabled }));
  }

  appendNodes(
    container,
    head,
    summary,
    kvRows.length > 0 ? div('rc-ctx-pop-meta', ...kvRows) : null,
    actionsSection
  );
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
    maxMediaCount = DEFAULT_MAX_ATTACHMENTS,
    extraPills = null,
    extraAttachItems = null,
    attachPlanActive = false,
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

  const leftCluster = div('rc-footer-left'), rightCluster = div('rc-footer-right'), stopEv = (fn) => (ev) => { ev?.stopPropagation?.(); fn?.(); };
  const attachPopover = refs?.attachPopover || null;
  const extraOpts = Array.isArray(extraAttachItems) ? extraAttachItems.filter(Boolean) : [];
  const hasExtraOpts = extraOpts.length > 0;
  const mediaLimit = normalizeMaxAttachments(maxMediaCount);
  const mediaFull = mediaCount >= mediaLimit;
  const attachBtnDisabled = !online || sendBusy || (!hasExtraOpts && mediaFull);
  if (attachPopover && (!canWrite || !hasSelection || attachBtnDisabled || modelPopoverOpen || contextPopoverOpen)) closeAttachPopover(refs);
  if (canWrite && hasSelection) {
    const openAttachPopover = () => {
      if (!attachPopover || attachBtnDisabled) return;
      if (attachPopover.dataset.open === 'true') return closeAttachPopover(refs);
      onCloseModelPopover?.(); onCloseContextPopover?.(); clearNode(attachPopover);
      for (const [key, icon, label, fn] of [['camera', 'camera', '相机', () => (onPickCamera || onPickImages)?.()], ['image', 'image', '图片', () => onPickImages?.()], ['file', 'paperclip', '文件', () => (onPickFiles || onPickImages)?.()]]) {
        attachPopover.appendChild(
          btn('rc-attach-menu-item', null, stopEv(() => { if (!mediaFull) { closeAttachPopover(refs); fn(); } }),
            { 'data-attach-kind': key, disabled: mediaFull },
            createSvgIcon(icon, { size: 15, className: 'rc-svg-icon rc-attach-menu-icon' }), span('', label)
          )
        );
      }
      if (hasExtraOpts) {
        attachPopover.appendChild(div('rc-attach-menu-sep'));
        for (const it of extraOpts) {
          const icoNode = !it.icon
            ? null
            : typeof it.icon === 'string' && /^(?:layers|doc|git|terminal|refresh|pin)$/.test(it.icon)
              ? createSvgIcon(it.icon, { size: 14, className: 'rc-svg-icon rc-attach-menu-icon' })
              : span('rc-attach-menu-icon', String(it.icon));
          attachPopover.appendChild(
            btn(
              'rc-attach-menu-item is-codex-opt',
              null,
              stopEv(() => { if (!it.disabled) { closeAttachPopover(refs); it.onClick?.(); } }),
              {
                'data-codex-opt': String(it.key || ''),
                'data-active': it.active ? 'true' : 'false',
                'aria-pressed': it.active ? 'true' : 'false',
                disabled: Boolean(it.disabled),
              },
              span('rc-attach-opt-main', null, null, icoNode, span('', String(it.label || ''))),
              it.valueText ? span('rc-attach-opt-badge', String(it.valueText), { 'data-active': it.active ? 'true' : 'false' }) : null
            )
          );
        }
      }
      attachPopover.dataset.open = 'true'; setHidden(attachPopover, false);
      if (typeof document !== 'undefined') {
        const onDocClick = (ev) => { if (ev?.target && (attachPopover.contains(ev.target) || ev.target.closest?.('.rc-attach-btn'))) return; closeAttachPopover(refs); document.removeEventListener('click', onDocClick, true); };
        const triggerBtn = refs.composerFooter?.querySelector?.('.rc-attach-btn');
        triggerBtn?.setAttribute('aria-expanded', 'true');
        attachPopoverState.set(attachPopover, { triggerBtn, cleanup: () => document.removeEventListener('click', onDocClick, true) });
        document.addEventListener('click', onDocClick, true);
      }
    };
    leftCluster.appendChild(
      btn('rc-footer-pill rc-attach-btn', null, stopEv(() => (attachPopover ? openAttachPopover() : onPickImages?.())),
        {
          'data-has-media': mediaCount > 0 ? 'true' : 'false',
          'aria-haspopup': 'menu',
          'aria-expanded': attachPopover?.dataset?.open === 'true' ? 'true' : 'false',
          'data-plan': attachPlanActive ? 'true' : 'false',
          disabled: attachBtnDisabled,
          'aria-label': hasExtraOpts ? '添加附件与会话选项' : '添加附件（相机、图片、文件）',
          title: hasExtraOpts ? (attachPlanActive ? '附件与选项（计划模式已开启）' : '附件与会话选项') : `添加附件：相机、图片、文件（最多 ${mediaLimit} 个）`,
        },
        span('rc-attach-plus', '+'), mediaCount > 0 ? span('rc-attach-count', ` ${mediaCount}/${mediaLimit}`) : null
      )
    );
  }

  // 2. Desktop-parity Model & Effort capsule
  const hasModels = Boolean(catalog && Array.isArray(catalog.families) && catalog.families.length > 0);
  const rawBaseName = selected?.baseName || (hasModels ? '选择模型' : '默认模型');
  const isOrch = Boolean(!modelBusy && (selected?.isOrchestrator || /^orchestrator/i.test(rawBaseName)));
  const plannerBase = isOrch ? extractOrchestratorPlanner(rawBaseName, selected?.plannerLabel || '') : '';
  const accentSource = plannerBase || rawBaseName;
  const accent = resolveModelAccent(accentSource);
  const showDots = effectivePrefs.showModelDots !== false;

  const modelLabelFull = modelBusy ? '切换中…' : isOrch && plannerBase ? 'Orchestrator' : rawBaseName;
  const modelLabelShort = modelBusy ? '切换中…' : isOrch ? '路由' : shortenModelName(rawBaseName);

  const effortLabelRaw = !modelBusy && selected?.displayEffort ? selected.displayEffort : '';
  const effortShort = shortenEffortBadge(effortLabelRaw);
  const defaultTierKey = lookupDefaultTierKey(effectivePrefs.defaultTierByFamily, accentSource);
  const currentTierKey = normalizeTierKey(selected?.effort || effortLabelRaw);
  const isDefaultTier = Boolean(defaultTierKey && currentTierKey && defaultTierKey === currentTierKey);
  const hideDefaultEff = Boolean(effectivePrefs.hideDefaultEffort && isDefaultTier);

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

  const modelDisabled = !online || !hasModels || modelBusy;
  const capsuleBtn = btn(
    'rc-footer-pill rc-model-capsule', null, stopEv(onToggleModelPopover),
    {
      'data-is-orch': isOrch ? '1' : '0', 'data-has-effort': effortShortText ? '1' : '0', 'aria-expanded': modelPopoverOpen ? 'true' : 'false', disabled: modelDisabled,
      title: `${rawBaseName}${effortLabelRaw ? ` · ${effortLabelRaw}` : ''}（${canWrite ? '点击切换模型与思考深度' : '只读模式'}）`,
    },
    isOrch ? createOrchestratorPrismSvg() : showDots ? span('rc-model-dot', null, { 'aria-hidden': 'true' }) : null,
    span('rc-model-capsule-name', null, null, span('rc-model-name-full', modelLabelFull), span('rc-model-name-short', modelLabelShort, { 'aria-hidden': 'true' })),
    effortShortText ? span('rc-model-effort-tag', null, null, span('rc-effort-full', effortFullText), span('rc-effort-short', effortShortText, { 'aria-hidden': 'true' })) : null,
    createChevronDownSvg()
  );
  capsuleBtn.style?.setProperty?.('--rc-model-accent', accent);
  leftCluster.appendChild(capsuleBtn);
  if (Array.isArray(extraPills)) for (const pillEl of extraPills) if (pillEl) leftCluster.appendChild(pillEl);

  const showContextPill = footerVis?.context !== false, showSpeedPill = footerVis?.speed !== false, showQuotaPill = footerVis?.quota !== false;

  if (hasSelection && showContextPill) {
    const hasMetrics = Boolean(metrics && metrics.ctxLimit > 0), ctxPct = hasMetrics ? Math.round(Number(metrics.ctxPct || 0)) : 0, tone = ctxPct >= 90 ? 'crit' : ctxPct >= 75 ? 'warn' : 'ok';
    leftCluster.appendChild(
      btn('rc-footer-pill rc-ctx-pill', null, stopEv(onToggleContextPopover), { 'data-tone': hasMetrics ? tone : 'neutral', 'aria-expanded': contextPopoverOpen ? 'true' : 'false', title: hasMetrics ? `上下文 ${metrics.ctxRatioStr || ''} (${ctxPct}%) · 本轮缓存 ${Number(metrics.lastCacheRate || 0).toFixed(1)}%（点击查看详情与 /compact）` : '查看上下文窗口与 /compact' },
        createSvgContextRing(ctxPct, hasMetrics ? tone : 'neutral'), span('', compactBusy ? '压缩中…' : hasMetrics ? `${ctxPct}%` : '--%'), createChevronDownSvg()
      )
    );
  }

  if (hasSelection && showSpeedPill && metrics && (Number(metrics.displayTps) > 0 || Number(metrics.ttft) > 0)) {
    const tpsVal = Number(metrics.displayTps || 0), hasTps = tpsVal > 0, tpsText = hasTps ? `${Math.round(tpsVal)} tok/s` : '';
    const durLabel = metrics.useStream ? 'TTFT' : 'Hold', durText = Number(metrics.ttft) > 0 ? `${durLabel} ${Number(metrics.ttft).toFixed(1)}s` : '';
    if (tpsText || durText) {
      const speedTone = !hasTps ? 'neutral' : tpsVal >= 40 ? 'fast' : tpsVal >= 15 ? 'mid' : 'slow';
      leftCluster.appendChild(
        btn('rc-footer-pill rc-metrics-pill', null, stopEv(onToggleContextPopover), { 'data-has-tps': hasTps ? 'true' : 'false', 'data-tone': speedTone, title: `输出速度 ${tpsText || '--'}${durText ? ` · ${durText}` : ''} · 累计 ${metrics.turns || 0} 轮 / ${metrics.calls || 0} 次调用 · 会话缓存 ${Number(metrics.sessionCacheRate || 0).toFixed(1)}%` },
          hasTps ? span('rc-metrics-dot', null, { 'aria-hidden': 'true' }) : null, tpsText ? span('rc-metrics-tps', tpsText) : null, durText ? span('rc-metrics-ttft', tpsText ? ` · ${durText}` : durText) : null
        )
      );
    }
  }

  // 5. Quota micro-pill
  const preferCodex = /\bgpt\b|\bcodex\b|\bo[134]\b/i.test(accentSource);
  const preferClaude = !preferCodex && /claude|opus|sonnet|haiku/i.test(accentSource);
  const claudeQuota = formatQuotaShort(quota?.claude);
  const geminiQuota = formatQuotaShort(quota?.gemini);
  const codexQuota = formatQuotaShort(quota?.codex);
  const activeQuota = preferCodex
    ? codexQuota || geminiQuota || claudeQuota
    : preferClaude
      ? claudeQuota || geminiQuota || codexQuota
      : geminiQuota || claudeQuota || codexQuota;
  const rawCodexPlan = typeof quota?.codexPlanType === 'string' ? quota.codexPlanType.trim() : '';
  const codexName = rawCodexPlan
    ? `GPT (${rawCodexPlan.charAt(0).toUpperCase()}${rawCodexPlan.slice(1).toLowerCase()})`
    : 'GPT (Codex)';
  const activePoolTag = activeQuota
    ? activeQuota === codexQuota
      ? 'GPT'
      : activeQuota === claudeQuota
        ? 'C'
        : 'G'
    : '';
  const activePoolName = activeQuota
    ? activeQuota === codexQuota
      ? codexName
      : activeQuota === claudeQuota
        ? 'Claude'
        : 'Gemini'
    : '';

  if (showQuotaPill && activeQuota) {
    const primaryText = activeQuota.h5Pct !== null ? `${activePoolTag} 5h ${activeQuota.h5Pct}%` : `${activePoolTag} 周 ${activeQuota.wkPct}%`;
    const weeklyExtra = activeQuota.h5Pct !== null && activeQuota.wkPct !== null ? ` · 周 ${activeQuota.wkPct}%` : '';
    leftCluster.appendChild(
      btn('rc-footer-pill rc-quota-pill', null, stopEv(onToggleContextPopover), { 'data-tone': activeQuota.tone, title: `${activePoolName} 剩余限额：${activeQuota.h5Pct !== null ? `5h ${activeQuota.h5Pct}%` : ''}${activeQuota.h5Pct !== null && activeQuota.wkPct !== null ? ' · ' : ''}${activeQuota.wkPct !== null ? `周 ${activeQuota.wkPct}%` : ''}（点击查看详情）` },
        span('rc-quota-primary', primaryText), weeklyExtra ? span('rc-quota-weekly', weeklyExtra) : null
      )
    );
  }

  appendNodes(footer, leftCluster, rightCluster);
}

function unwrapStepStr(val) {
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

function parseArgsObj(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  try {
    const obj = JSON.parse(s);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function hasNonEmptyArgs(raw) {
  if (!raw) return false;
  if (typeof raw === 'object') return Object.keys(raw).length > 0;
  const s = String(raw).trim();
  return Boolean(s && s !== '{}' && s !== 'null' && s !== '[]');
}

function buildStepPlanSummary(items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const done = items.filter((x) => x.status === 'done').length;
  const inProgress = items.filter((x) => x.status === 'in_progress').length;
  const failed = items.filter((x) => x.status === 'failed').length;
  const skipped = items.filter((x) => x.status === 'skipped').length;
  const activeItem = items.find((x) => x.status === 'in_progress') || items.find((x) => x.status === 'pending') || null;
  const allDone = done + skipped === items.length && failed === 0;
  return {
    items,
    done,
    inProgress,
    failed,
    skipped,
    total: items.length,
    activeTitle: activeItem ? activeItem.title : '',
    allDone,
    signature: items.map((x) => `${x.status}:${x.title}`).join('|'),
  };
}

export function extractLatestStepPlan(steps, fallbackPlan = null) {
  const list = Array.isArray(steps) ? steps : [];
  const planArgsById = new Map();
  for (const step of list) {
    if (!step) continue;
    const t = String(step.type || '');
    if (t !== 'PLANNER_RESPONSE' && t !== '15') continue;
    for (const tc of Array.isArray(step.toolCalls) ? step.toolCalls : []) {
      if (tc?.id && hasNonEmptyArgs(tc.args)) planArgsById.set(String(tc.id), tc.args);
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
      if (!/^(?:.*:)?update_?steps$/i.test(name)) continue;
      const rawArgs = hasNonEmptyArgs(tc?.args) ? tc.args : (tc?.id && planArgsById.get(String(tc.id))) || '';
      const parsed = parseArgsObj(rawArgs);
      if (!parsed) continue;
      const rawSteps = parsed.steps ?? parsed.Steps;
      let arr = Array.isArray(rawSteps) ? rawSteps : null;
      if (!arr && typeof rawSteps === 'string') {
        try {
          const dec = JSON.parse(rawSteps);
          if (Array.isArray(dec)) arr = dec;
        } catch {}
      }
      if (!arr || arr.length === 0) continue;
      const items = [];
      for (const s of arr) {
        if (!s || typeof s !== 'object') continue;
        const title = unwrapStepStr(String(s.title || s.Title || s.description || s.text || '')).trim();
        const status = unwrapStepStr(String(s.status || s.Status || 'pending')).toLowerCase();
        if (title) items.push({ title, status });
      }
      const summary = buildStepPlanSummary(items);
      if (!summary) continue;
      latestPlanPos = si;
      latest = summary;
    }
  }
  if (latest) {
    // Once a completed plan is superseded by a new user turn that has no new plan, hide the stale finished plan
    if (latest.allDone && lastUserPos > latestPlanPos) {
      return null;
    }
    return latest;
  }

  // Fallback to full-history latestStepPlan provided by daemon/tap when update_steps predates the tail snapshot window
  if (fallbackPlan && Array.isArray(fallbackPlan.items) && fallbackPlan.items.length > 0) {
    const cleanItems = [];
    for (const s of fallbackPlan.items) {
      if (!s || typeof s !== 'object') continue;
      const title = unwrapStepStr(String(s.title || '')).trim();
      const status = unwrapStepStr(String(s.status || 'pending')).toLowerCase();
      if (title) cleanItems.push({ title, status });
    }
    const summary = buildStepPlanSummary(cleanItems);
    if (!summary) return null;
    const planIdx = Number.isInteger(fallbackPlan.stepIdx) ? fallbackPlan.stepIdx : -1;
    const supersededByUser = Boolean(fallbackPlan.hasLaterUserTurn) || (planIdx >= 0 && maxUserIdx > planIdx);
    if (summary.allDone && supersededByUser) {
      return null;
    }
    return summary;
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

  const progressFill = el('span', { className: 'rc-step-plan-progress-fill', 'data-tone': tone });
  progressFill.style.width = `${pct}%`;

  const headBtn = el(
    'div',
    {
      role: 'button',
      tabindex: '0',
      className: 'rc-step-plan-head',
      'aria-expanded': expanded ? 'true' : 'false',
      onClick: () => onToggle?.(!expanded),
      onKeydown: (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          onToggle?.(!expanded);
        }
      },
    },
    span(
      'rc-step-plan-left',
      null,
      null,
      plan.inProgress > 0
        ? span('rc-pulse rc-step-plan-pulse')
        : span('rc-step-plan-glyph', plan.allDone ? '✓' : plan.failed > 0 ? '!' : '☰', { 'data-tone': tone }),
      span('rc-step-plan-tag', '步骤计划'),
      span('rc-step-plan-headline', headline)
    ),
    span(
      'rc-step-plan-right',
      null,
      null,
      pill(`${plan.done}/${plan.total}`, tone, 'rc-step-plan-count'),
      span('rc-step-plan-chevron', expanded ? '▾' : '▸'),
      plan.allDone && onDismiss
        ? btn('rc-step-plan-dismiss', '×', (ev) => { ev?.stopPropagation?.(); onDismiss(plan); }, { title: '关闭已完成计划', 'aria-label': '关闭已完成计划' })
        : null
    ),
    span('rc-step-plan-progress', null, { 'aria-hidden': 'true' }, progressFill)
  );

  container.appendChild(headBtn);

  if (expanded) {
    const listEl = div('rc-step-plan-body');
    for (const item of plan.items) {
      listEl.appendChild(
        el('div', { className: 'rc-step-plan-item', 'data-status': item.status }, span('rc-step-plan-icon', checklistIcon(item.status)), span('rc-step-plan-text', item.title))
      );
    }
    container.appendChild(listEl);
  }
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
