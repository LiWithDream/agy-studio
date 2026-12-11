/**
 * DOM / Layout / A11y / WCAG Contrast / Z-Index / Animation / Math Audit Engine.
 * Zero external dependencies (Node >= 22 ESM).
 *
 * Exports pure math & snapshot helpers (`parseCssRgba`, `compositeRgba`,
 * `computeContrastRatio`, `evaluateAuditSnapshot`) for unit tests alongside
 * `auditPage(page, options)` for live CDP DOM inspection.
 */

const DEFAULT_LIGHT_BG = Object.freeze({ r: 255, g: 255, b: 255, a: 1 });
const DEFAULT_DARK_BG = Object.freeze({ r: 15, g: 14, b: 19, a: 1 });

const clamp = (val, min, max) => {
  const n = Number(val);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
};

function parseChannel255(raw) {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  const n = parseFloat(s.endsWith('%') ? s.slice(0, -1) : s);
  if (!Number.isFinite(n)) return NaN;
  return clamp(s.endsWith('%') ? (n / 100) * 255 : n, 0, 255);
}

function parseAlpha(raw) {
  if (raw === undefined || raw === null || raw === '') return 1;
  const s = String(raw).trim();
  const n = parseFloat(s.endsWith('%') ? s.slice(0, -1) : s);
  if (!Number.isFinite(n)) return NaN;
  return clamp(s.endsWith('%') ? n / 100 : n, 0, 1);
}

function hslToRgb(hDeg, sPct, lPct) {
  const h = ((hDeg % 360) + 360) % 360;
  const s = clamp(sPct / 100, 0, 1);
  const l = clamp(lPct / 100, 0, 1);
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r1, g1, b1] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x]
    : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return { r: (r1 + m) * 255, g: (g1 + m) * 255, b: (b1 + m) * 255 };
}

/** Parses CSS color strings (`rgb`, `rgba`, Color 4 space syntax, `#hex`, `transparent`, `color(srgb ...)`, `hsl/hsla`). */
export function parseCssRgba(str) {
  if (str && typeof str === 'object') {
    const r = Number(str.r), g = Number(str.g), b = Number(str.b);
    const a = str.a === undefined ? 1 : Number(str.a);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) return null;
    return { r: clamp(r, 0, 255), g: clamp(g, 0, 255), b: clamp(b, 0, 255), a: clamp(a, 0, 1) };
  }
  const raw = String(str || '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };

  if (raw.startsWith('#')) {
    const hex = raw.slice(1);
    if (!/^[0-9a-f]+$/.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      return {
        r: parseInt(hex[0] + hex[0], 16), g: parseInt(hex[1] + hex[1], 16), b: parseInt(hex[2] + hex[2], 16),
        a: hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1,
      };
    }
    if (hex.length === 6 || hex.length === 8) {
      return {
        r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16),
        a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
      };
    }
    return null;
  }

  const rgbMatch = raw.match(/^rgba?\(\s*([^)]+)\s*\)$/);
  if (rgbMatch) {
    const body = rgbMatch[1].trim();
    let ch, alphaRaw;
    if (body.includes(',')) {
      const parts = body.split(',').map((p) => p.trim());
      if (parts.length !== 3 && parts.length !== 4) return null;
      ch = parts.slice(0, 3); alphaRaw = parts[3];
    } else {
      const [cPart, sAlpha] = body.split('/').map((p) => p.trim());
      ch = cPart.split(/\s+/).filter(Boolean); alphaRaw = sAlpha;
      if (ch.length !== 3) return null;
    }
    const r = parseChannel255(ch[0]), g = parseChannel255(ch[1]), b = parseChannel255(ch[2]), a = parseAlpha(alphaRaw);
    return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a) ? { r, g, b, a } : null;
  }

  const srgbMatch = raw.match(/^color\(\s*srgb\s+([^)]+)\s*\)$/);
  if (srgbMatch) {
    const [cPart, sAlpha] = srgbMatch[1].trim().split('/').map((p) => p.trim());
    const parts = cPart.split(/\s+/).filter(Boolean);
    if (parts.length !== 3) return null;
    const to255 = (t) => clamp(t.endsWith('%') ? (parseFloat(t) / 100) * 255 : parseFloat(t) * 255, 0, 255);
    const r = to255(parts[0]), g = to255(parts[1]), b = to255(parts[2]), a = parseAlpha(sAlpha);
    return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a) ? { r, g, b, a } : null;
  }

  const hslMatch = raw.match(/^hsla?\(\s*([^)]+)\s*\)$/);
  if (hslMatch) {
    const body = hslMatch[1].trim();
    let parts, alphaRaw;
    if (body.includes(',')) {
      const sp = body.split(',').map((p) => p.trim());
      if (sp.length !== 3 && sp.length !== 4) return null;
      parts = sp.slice(0, 3); alphaRaw = sp[3];
    } else {
      const [cPart, sAlpha] = body.split('/').map((p) => p.trim());
      parts = cPart.split(/\s+/).filter(Boolean); alphaRaw = sAlpha;
      if (parts.length !== 3) return null;
    }
    const h = parseFloat(parts[0]), s = parseFloat(parts[1]), l = parseFloat(parts[2]), a = parseAlpha(alphaRaw);
    if (!Number.isFinite(h) || !Number.isFinite(s) || !Number.isFinite(l) || !Number.isFinite(a)) return null;
    return { ...hslToRgb(h, s, l), a };
  }
  return null;
}

/** Porter-Duff source-over compositing of foreground RGBA over background RGBA. */
export function compositeRgba(fg, bg) {
  const f = parseCssRgba(fg), b = parseCssRgba(bg);
  if (!f || !b) return null;
  const fa = clamp(f.a, 0, 1), ba = clamp(b.a, 0, 1);
  const outA = fa + ba * (1 - fa);
  if (outA <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (f.r * fa + b.r * ba * (1 - fa)) / outA,
    g: (f.g * fa + b.g * ba * (1 - fa)) / outA,
    b: (f.b * fa + b.b * ba * (1 - fa)) / outA,
    a: outA,
  };
}

function relativeLuminance(rgb) {
  const lin = (c) => {
    const s = clamp(c, 0, 255) / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(rgb.r) + 0.7152 * lin(rgb.g) + 0.0722 * lin(rgb.b);
}

/** WCAG 2.1 contrast ratio (1..21); composites translucent foregrounds over background first. */
export function computeContrastRatio(fg, bg) {
  const f = parseCssRgba(fg), b = parseCssRgba(bg);
  if (!f || !b) return NaN;
  const effFg = f.a < 1 ? compositeRgba(f, b) : f;
  if (!effFg) return NaN;
  const lf = relativeLuminance(effFg), lb = relativeLuminance(b);
  return (Math.max(lf, lb) + 0.05) / (Math.min(lf, lb) + 0.05);
}

function formatRgbaKey(rgba) {
  if (!rgba) return 'invalid';
  const r = Math.round(rgba.r), g = Math.round(rgba.g), b = Math.round(rgba.b);
  const a = Math.round(rgba.a * 100) / 100;
  return a >= 1 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${a})`;
}

function matchesAnyPattern(value, patterns = []) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const text = String(value || '');
  return patterns.some((p) => (p instanceof RegExp ? p.test(text) : Boolean(p && text.includes(String(p)))));
}

function isFaviconRequest(url) {
  const s = String(url || '').trim();
  if (!s) return false;
  try { return new URL(s).pathname.toLowerCase().endsWith('/favicon.ico'); }
  catch { return /\/favicon\.ico(?:[?#]|$)/i.test(s); }
}

function resolveCompositeBg(sample, fallbackBg) {
  if (Array.isArray(sample?.bgChain) && sample.bgChain.length > 0) {
    let acc = { ...fallbackBg };
    for (const layer of sample.bgChain) {
      const parsed = parseCssRgba(typeof layer === 'string' ? layer : layer?.color);
      if (!parsed || parsed.a <= 0) continue;
      const op = typeof layer === 'object' && layer?.opacity !== undefined ? clamp(layer.opacity, 0, 1) : 1;
      const eff = op < 1 ? { ...parsed, a: parsed.a * op } : parsed;
      acc = compositeRgba(eff, acc) || acc;
    }
    return acc;
  }
  if (sample?.bg !== undefined && sample?.bg !== null) {
    const parsed = parseCssRgba(sample.bg);
    if (!parsed) return { ...fallbackBg };
    return parsed.a < 1 ? (compositeRgba(parsed, fallbackBg) || { ...fallbackBg }) : parsed;
  }
  return { ...fallbackBg };
}

/** Pure audit evaluator over a collected DOM + diagnostics snapshot. */
export function evaluateAuditSnapshot(snapshot = {}, options = {}) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const {
    strictTruncation = false, strictA11y = false, strictContrast = true, strictDuplicates = false,
    checkTapTargets = false, minTapTargetPx = 32, checkWin32LiteAnimations = false, checkContrast = true,
    colorScheme = '', minContrastNormal = 4.5, minContrastLarge = 3.0,
    overflowTolerancePx = 2, viewportClipTolerancePx = 1,
    ignoreConsolePatterns = [], ignoreRequestPatterns = [],
  } = options || {};

  const issues = [];
  const push = (check, severity, message, selector = '', details = {}) => {
    issues.push({
      check,
      code: check,
      severity,
      message,
      ...(selector ? { selector } : {}),
      details,
      detail: details,
    });
  };

  // 1. Diagnostics: console_error / page_error / failed_request
  const diag = snap.diagnostics || {};
  for (const err of diag.consoleErrors || []) {
    const text = String(err?.text || err?.message || err || '');
    if (matchesAnyPattern(text, ignoreConsolePatterns)) continue;
    push('console_error', 'error', `Console error: ${text.slice(0, 240)}`, '', typeof err === 'object' ? err : { text });
  }
  for (const err of diag.pageErrors || []) {
    const text = String(err?.message || err?.text || err || '');
    if (matchesAnyPattern(text, ignoreConsolePatterns)) continue;
    push('page_error', 'error', `Uncaught page error: ${text.slice(0, 240)}`, '', typeof err === 'object' ? err : { message: text });
  }
  for (const req of diag.failedRequests || []) {
    const url = String(req?.url || '');
    if (isFaviconRequest(url) || matchesAnyPattern(url, ignoreRequestPatterns)) continue;
    const status = Number(req?.status || 0);
    const reason = status >= 400 ? `HTTP ${status}` : String(req?.errorText || 'request failed');
    push('failed_request', 'error', `Failed request (${reason}): ${url || '<unknown>'}`, '', typeof req === 'object' ? req : { url, reason });
  }

  // 2. Horizontal page overflow
  const vp = snap.viewport || {};
  const innerWidth = Number(vp.innerWidth || snap.innerWidth || 0);
  const innerHeight = Number(vp.innerHeight || snap.innerHeight || 0);
  const scrollWidth = Number(snap.scrollWidth ?? vp.scrollWidth ?? 0);
  if (innerWidth > 0 && scrollWidth > innerWidth + overflowTolerancePx) {
    const overflowPx = Math.round((scrollWidth - innerWidth) * 10) / 10;
    push('horizontal_page_overflow', 'error', `Page overflows horizontally: ${scrollWidth}px > ${innerWidth}px (+${overflowPx}px)`, '', { scrollWidth, innerWidth, overflowPx });
  }

  // 3. Truncated text
  const truncSev = strictTruncation ? 'error' : 'warning';
  for (const item of snap.truncatedElements || []) {
    const cw = Number(item?.clientWidth || 0), sw = Number(item?.scrollWidth || 0);
    if (!(cw > 0 && sw > cw + overflowTolerancePx)) continue;
    const overflowPx = Math.round((sw - cw) * 10) / 10;
    const sel = String(item?.selector || item?.tag || '');
    push('truncated_text', truncSev, `Truncated text in ${sel || 'element'} (${sw}px > ${cw}px): "${String(item?.text || '').slice(0, 60)}"`, sel, { ...item, overflowPx });
  }

  // 4 & 5. Overlays: viewport clip & z-index occlusion
  for (const ov of snap.overlays || []) {
    const r = ov?.rect;
    const sel = String(ov?.selector || ov?.matchedSelector || '');
    if (r && innerWidth > 0 && innerHeight > 0) {
      const clippedEdges = [];
      if (r.left < -viewportClipTolerancePx) clippedEdges.push('left');
      if (r.right > innerWidth + viewportClipTolerancePx) clippedEdges.push('right');
      if (r.top < -viewportClipTolerancePx) clippedEdges.push('top');
      if (r.bottom > innerHeight + viewportClipTolerancePx) clippedEdges.push('bottom');
      if (clippedEdges.length > 0) {
        push('overlay_clipped_viewport', 'error', `Overlay ${sel} clipped outside viewport (${clippedEdges.join(', ')})`, sel, {
          rect: r, viewport: { width: innerWidth, height: innerHeight }, clippedEdges,
        });
      }
    }
    if (ov?.occluded) {
      const blocker = String(ov?.topElement || 'unknown element');
      push('overlay_occluded', 'error', `Overlay ${sel} is occluded at center by ${blocker}`, sel, {
        matchedSelector: ov.matchedSelector || '', zIndex: ov.zIndex || '',
        occludedBy: blocker, topZIndex: ov.topZIndex || '', samplePoint: ov.samplePoint || null,
      });
    }
  }

  // 6 & 8. Interactive controls: zero_box_interactive & small_tap_target
  const tapMin = Math.max(1, Number(minTapTargetPx) || 32);
  for (const ctrl of snap.interactives || []) {
    const r = ctrl?.rect || { width: 0, height: 0 };
    const w = Number(r.width || 0), h = Number(r.height || 0);
    const sel = String(ctrl?.selector || ctrl?.tag || '');
    if (ctrl?.zeroBox || w === 0 || h === 0) {
      push('zero_box_interactive', 'error', `Visible interactive control ${sel} has zero bounding box (${w}x${h})`, sel, { tag: ctrl?.tag || '', text: ctrl?.text || '', rect: r });
      continue;
    }
    if (checkTapTargets) {
      const minDim = Math.min(w, h);
      if (minDim < tapMin) {
        const belowWcagMinimum = minDim < 24;
        push(
          'small_tap_target', 'warning',
          `Small tap target ${sel}: ${Math.round(w)}x${Math.round(h)}px < ${tapMin}px${belowWcagMinimum ? ' (< 24px critical)' : ''}`,
          sel,
          { width: Math.round(w * 10) / 10, height: Math.round(h * 10) / 10, minDimension: Math.round(minDim * 10) / 10, minTapTargetPx: tapMin, belowWcagMinimum, text: ctrl?.text || '' }
        );
      }
    }
  }

  // 7. Nested interactive elements
  const nestedSev = strictA11y ? 'error' : 'warning';
  for (const item of snap.nestedInteractives || []) {
    const sel = String(item?.selector || '');
    push('nested_interactive', nestedSev, `Nested interactive element ${sel} inside ${String(item?.parentSelector || '')}`, sel, item);
  }

  // 9. Low contrast (WCAG 2.1 AA: 4.5 normal / 3.0 large)
  if (checkContrast) {
    const effectiveScheme = String(colorScheme || snap.colorScheme || 'light').toLowerCase();
    const fallbackBg = effectiveScheme === 'dark' ? DEFAULT_DARK_BG : DEFAULT_LIGHT_BG;
    const contrastSev = strictContrast ? 'error' : 'warning';
    const seenKeys = new Set();

    for (const sample of snap.textSamples || []) {
      const parsedFg = parseCssRgba(sample?.fg);
      if (!parsedFg) continue;
      const effOp = sample?.effectiveOpacity !== undefined ? clamp(sample.effectiveOpacity, 0, 1) : 1;
      const fg = effOp < 1 ? { ...parsedFg, a: parsedFg.a * effOp } : parsedFg;
      const bg = resolveCompositeBg(sample, fallbackBg);
      const ratio = computeContrastRatio(fg, bg);
      if (!Number.isFinite(ratio)) continue;

      const fontSizePx = Number(sample?.fontSizePx || 16);
      const fontWeight = Number(sample?.fontWeight || 400);
      const isLarge = fontSizePx >= 24 || (fontWeight >= 700 && fontSizePx >= 18.66);
      const required = isLarge ? minContrastLarge : minContrastNormal;
      if (ratio >= required) continue;

      const sel = String(sample?.selector || '');
      const fgKey = formatRgbaKey(fg), bgKey = formatRgbaKey(bg);
      const key = `${sel}|${fgKey}|${bgKey}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const rounded = Math.round(ratio * 100) / 100;
      push('low_contrast', contrastSev, `Low contrast (${rounded}:1 < ${required}:1) on ${sel || 'text'} (${fgKey} on ${bgKey}): "${String(sample?.text || '').slice(0, 50)}"`, sel, {
        ratio: rounded, required, isLarge, fontSizePx, fontWeight, fg: fgKey, bg: bgKey, text: String(sample?.text || '').slice(0, 80),
      });
    }
  }

  // 10. Win32 lite-mode infinite animation leak (agLiteStatusPulse is the intentional opacity-only lite pulse)
  if (checkWin32LiteAnimations) {
    const allowedLiteAnims = new Set(Array.isArray(options?.allowedLiteAnimations) ? options.allowedLiteAnimations : ['agLiteStatusPulse']);
    for (const anim of snap.infiniteAnimations || []) {
      const animName = String(anim?.animationName || 'unknown');
      if (allowedLiteAnims.has(animName)) continue;
      const sel = String(anim?.selector || '');
      push('win32_lite_animation_leak', 'error', `Infinite running animation leaked on ${sel}${anim?.pseudo || ''}: ${animName}`, sel, anim);
    }
  }

  // 11. Math render errors & .rc-step math overflow
  for (const m of snap.mathErrors || []) {
    const sel = String(m?.selector || '');
    const msg = m?.kind === 'katex_error'
      ? `KaTeX render error in ${sel}: "${String(m?.text || '').slice(0, 80)}"`
      : `Math element ${sel} overflows ${m?.containerSelector || '.rc-step'} by ${m?.overflowPx ?? '?'}px`;
    push('math_render_error', 'error', msg, sel, m);
  }

  // 12. Duplicate non-nested text blocks
  const dupSev = strictDuplicates ? 'error' : 'warning';
  for (const dup of snap.duplicateTextBlocks || []) {
    if (Number(dup?.count || 0) < 2) continue;
    const sel = Array.isArray(dup?.selectors) ? String(dup.selectors[0] || '') : String(dup?.selector || '');
    push('duplicate_text_block', dupSev, `Duplicate text block (${dup.count}x): "${String(dup?.text || '').slice(0, 80)}"`, sel, dup);
  }

  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');
  const byCheck = {};
  for (const i of issues) byCheck[i.check] = (byCheck[i.check] || 0) + 1;

  return {
    ok: errors.length === 0,
    issues,
    findings: issues,
    errors,
    warnings,
    counts: { errors: errors.length, warnings: warnings.length, total: issues.length, byCheck },
    metrics: {
      viewport: { innerWidth, innerHeight },
      scrollWidth,
      colorScheme: String(colorScheme || snap.colorScheme || 'light'),
      checkedTextNodes: (snap.textSamples || []).length,
      checkedOverlays: (snap.overlays || []).length,
      checkedInteractives: (snap.interactives || []).length,
    },
  };
}

/** Self-contained in-page DOM collector executed via `page.evalFn`. */
function collectDomSnapshot(opts) {
  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'path', 'title', 'meta', 'link', 'head']);
  const SKIP_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'title', 'svg']);
  const INTERACTIVE_SEL = 'button, [role="button"], a[href], input:not([type="hidden"]), select';
  const NEST_INTERACTIVE_SEL = 'button, a[href], [role="button"]';

  const rootSelectors = Array.isArray(opts.rootSelectors) ? opts.rootSelectors.filter(Boolean) : [];
  const overlaySelectors = Array.isArray(opts.overlaySelectors) ? opts.overlaySelectors.filter(Boolean) : [];
  const ignoreSelectors = Array.isArray(opts.ignoreSelectors) ? opts.ignoreSelectors.filter(Boolean) : [];
  const minDupLen = Math.max(4, Number(opts.minDuplicateTextLength) || 24);
  const checkAnims = Boolean(opts.checkWin32LiteAnimations);
  const ignoreDisabledContrast = opts.ignoreDisabledContrast !== false;

  const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
  const normText = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { left: round1(r.left), top: round1(r.top), right: round1(r.right), bottom: round1(r.bottom), width: round1(r.width), height: round1(r.height) };
  };

  const describeElement = (el) => {
    if (!el || el.nodeType !== 1) return '';
    const tag = String(el.tagName || '').toLowerCase();
    if (el.id) return `${tag}#${el.id}`;
    const rawCls = typeof el.className === 'string' ? el.className : (el.getAttribute('class') || '');
    const classes = rawCls.split(/\s+/).filter(Boolean).slice(0, 2);
    const testId = el.getAttribute('data-testid');
    const role = el.getAttribute('role');
    let part = tag;
    if (classes.length) part += `.${classes.join('.')}`;
    else if (testId) part += `[data-testid="${testId}"]`;
    else if (role) part += `[role="${role}"]`;
    else if (el.parentElement && el.parentElement !== document.body && el.parentElement !== document.documentElement) {
      const p = el.parentElement;
      const pTag = String(p.tagName || '').toLowerCase();
      if (p.id) part = `${pTag}#${p.id} > ${part}`;
      else {
        const pCls = (typeof p.className === 'string' ? p.className : '').split(/\s+/).filter(Boolean)[0];
        if (pCls) part = `${pTag}.${pCls} > ${part}`;
      }
    }
    return part;
  };

  const isIgnored = (el) => {
    if (!el || ignoreSelectors.length === 0) return false;
    for (const sel of ignoreSelectors) {
      try { if (el.matches(sel) || el.closest(sel)) return true; } catch {}
    }
    return false;
  };

  const hiddenCache = new WeakMap();
  const isHiddenBySelfOrAncestor = (el) => {
    if (!el || el.nodeType !== 1) return true;
    if (hiddenCache.has(el)) return hiddenCache.get(el);
    let cur = el, hidden = false;
    while (cur && cur.nodeType === 1) {
      if (cur.hidden || cur.hasAttribute('hidden')) { hidden = true; break; }
      if (cur.parentElement?.tagName === 'DETAILS' && !cur.parentElement.open && cur.tagName !== 'SUMMARY') { hidden = true; break; }
      const cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') { hidden = true; break; }
      const op = parseFloat(cs.opacity || '1');
      if (Number.isFinite(op) && op <= 0) { hidden = true; break; }
      cur = cur.parentElement;
    }
    hiddenCache.set(el, hidden);
    return hidden;
  };

  const isVisuallyRendered = (el, rect) => {
    if (isHiddenBySelfOrAncestor(el)) return false;
    const r = rect || rectOf(el);
    return r.width > 0 && r.height > 0;
  };

  const isSrOnly = (cs, rect) =>
    (rect.width <= 1 && rect.height <= 1 && (cs.overflow === 'hidden' || cs.overflow === 'clip')) ||
    cs.clip === 'rect(0px, 0px, 0px, 0px)' || cs.clipPath === 'inset(50%)';

  const hasScrollableOverflowX = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      const ox = getComputedStyle(cur).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const containsAcrossShadow = (container, target) => {
    let cur = target;
    while (cur) { if (cur === container) return true; cur = cur.parentNode || cur.host || null; }
    return false;
  };

  const detectColorScheme = () => {
    if (opts.colorScheme === 'dark' || opts.colorScheme === 'light') return opts.colorScheme;
    const html = document.documentElement;
    const attr = String(html.getAttribute('data-theme') || html.dataset?.theme || '').toLowerCase();
    if (attr.includes('dark')) return 'dark';
    if (attr.includes('light')) return 'light';
    if (html.classList.contains('dark')) return 'dark';
    if (html.classList.contains('light')) return 'light';
    const csScheme = String(getComputedStyle(html).colorScheme || '').toLowerCase();
    if (csScheme === 'dark' || csScheme === 'light') return csScheme;
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  };

  const extractGradientColor = (bgImage) => {
    if (!bgImage || bgImage === 'none' || !bgImage.includes('gradient')) return '';
    const m = bgImage.match(/rgba?\([^)]+\)|#[0-9a-fA-F]{3,8}\b/);
    return m ? m[0] : '';
  };

  const innerWidth = Number(window.innerWidth || 0);
  const innerHeight = Number(window.innerHeight || 0);
  const scrollWidth = Number(document.documentElement?.scrollWidth || 0);
  const colorScheme = detectColorScheme();

  const roots = [], rootSet = new Set();
  if (rootSelectors.length > 0) {
    for (const sel of rootSelectors) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          if (!rootSet.has(el)) { rootSet.add(el); roots.push(el); }
        }
      } catch {}
    }
  } else if (document.body) {
    roots.push(document.body);
  }

  const scopedElements = [], scopedSet = new Set();
  for (const root of roots) {
    if (!scopedSet.has(root)) { scopedSet.add(root); scopedElements.push(root); }
    for (const el of root.querySelectorAll('*')) {
      if (!scopedSet.has(el)) { scopedSet.add(el); scopedElements.push(el); }
    }
  }

  // Check 3: Truncated text
  const rawTruncated = [];
  for (const el of scopedElements) {
    const tag = String(el.tagName || '').toLowerCase();
    if (!tag || SKIP_TAGS.has(tag) || isIgnored(el)) continue;
    if (el.hasAttribute('title') || el.hasAttribute('data-agy-truncate-ok') || el.closest('[data-agy-truncate-ok]')) continue;
    if (!isVisuallyRendered(el)) continue;
    const cw = Number(el.clientWidth || 0), sw = Number(el.scrollWidth || 0);
    if (!(cw > 0 && sw > cw + 2) || hasScrollableOverflowX(el)) continue;
    const txt = normText(el.innerText ?? el.textContent ?? '');
    if (!txt) continue;
    rawTruncated.push({ el, tag, txt, cw, sw, overflowX: getComputedStyle(el).overflowX });
  }
  const truncatedElements = [];
  for (const e of rawTruncated) {
    if (truncatedElements.length >= 64) break;
    if (e.overflowX === 'visible' && rawTruncated.some((o) => o.el !== e.el && e.el.contains(o.el))) continue;
    truncatedElements.push({
      selector: describeElement(e.el), tag: e.tag, text: e.txt.slice(0, 100),
      clientWidth: Math.round(e.cw), scrollWidth: Math.round(e.sw), overflowX: e.overflowX,
    });
  }

  // Checks 4 & 5: Overlays
  const overlays = [], seenOverlays = new Set();
  for (const sel of overlaySelectors) {
    let matches = [];
    try { matches = Array.from(document.querySelectorAll(sel)); } catch { continue; }
    for (const el of matches) {
      if (seenOverlays.has(el) || isIgnored(el)) continue;
      seenOverlays.add(el);
      const rect = rectOf(el);
      if (!isVisuallyRendered(el, rect)) continue;

      let cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
      if (cx < 0 || cx >= innerWidth || cy < 0 || cy >= innerHeight) {
        const vl = Math.max(0, rect.left), vr = Math.min(innerWidth - 1, rect.right);
        const vt = Math.max(0, rect.top), vb = Math.min(innerHeight - 1, rect.bottom);
        if (vr >= vl && vb >= vt) { cx = (vl + vr) / 2; cy = (vt + vb) / 2; }
      }
      let occluded = false, topElement = '', topZIndex = '';
      if (cx >= 0 && cx < innerWidth && cy >= 0 && cy < innerHeight && typeof document.elementsFromPoint === 'function') {
        const topEl = document.elementsFromPoint(cx, cy)[0] || null;
        if (topEl && !containsAcrossShadow(el, topEl)) {
          occluded = true; topElement = describeElement(topEl); topZIndex = getComputedStyle(topEl).zIndex;
        }
      }
      overlays.push({
        selector: describeElement(el), matchedSelector: sel, rect, zIndex: getComputedStyle(el).zIndex,
        samplePoint: { x: round1(cx), y: round1(cy) }, occluded, topElement, topZIndex,
      });
    }
  }

  // Checks 6, 7 & 8: Interactive controls
  const interactives = [], nestedInteractives = [], seenInteractives = new Set();
  for (const root of roots) {
    const nodes = root.matches?.(INTERACTIVE_SEL) ? [root, ...root.querySelectorAll(INTERACTIVE_SEL)] : Array.from(root.querySelectorAll(INTERACTIVE_SEL));
    for (const el of nodes) {
      if (seenInteractives.has(el) || isIgnored(el) || isHiddenBySelfOrAncestor(el)) continue;
      seenInteractives.add(el);
      const rect = rectOf(el);
      const zeroBox = rect.width === 0 || rect.height === 0;
      const tag = String(el.tagName || '').toLowerCase();
      const text = normText(el.innerText ?? el.getAttribute('aria-label') ?? el.value ?? '').slice(0, 60);
      interactives.push({ selector: describeElement(el), tag, role: String(el.getAttribute('role') || ''), text, rect, zeroBox });
      if (!zeroBox && el.matches(NEST_INTERACTIVE_SEL)) {
        const parentInt = el.parentElement?.closest(NEST_INTERACTIVE_SEL);
        if (parentInt && !isHiddenBySelfOrAncestor(parentInt)) {
          nestedInteractives.push({
            selector: describeElement(el), parentSelector: describeElement(parentInt),
            tag, parentTag: String(parentInt.tagName || '').toLowerCase(), text,
          });
        }
      }
    }
  }

  // Check 9: Text contrast samples
  const textSamples = [], seenContrastEls = new Set();
  for (const root of roots) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const txt = normText(node.nodeValue);
      if (!txt) continue;
      const el = node.parentElement;
      if (!el || seenContrastEls.has(el)) continue;
      const tag = String(el.tagName || '').toLowerCase();
      if (SKIP_TEXT_TAGS.has(tag)) continue;
      seenContrastEls.add(el);
      if (isIgnored(el) || el.closest('[data-agy-contrast-ok]')) continue;
      if (ignoreDisabledContrast && el.closest(':disabled, [aria-disabled="true"]')) continue;
      const rect = rectOf(el);
      if (!isVisuallyRendered(el, rect)) continue;
      const cs = getComputedStyle(el);
      if (isSrOnly(cs, rect)) continue;

      const bgChain = [];
      let effectiveOpacity = 1;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const cCs = cur === el ? cs : getComputedStyle(cur);
        const op = parseFloat(cCs.opacity || '1');
        const safeOp = Number.isFinite(op) ? op : 1;
        effectiveOpacity *= safeOp;
        let bgColor = cCs.backgroundColor;
        if ((!bgColor || bgColor === 'transparent' || bgColor === 'rgba(0, 0, 0, 0)') && cCs.backgroundImage) {
          const stop = extractGradientColor(cCs.backgroundImage);
          if (stop) bgColor = stop;
        }
        bgChain.push({ color: bgColor, opacity: safeOp });
      }
      bgChain.reverse();

      const fwRaw = String(cs.fontWeight || '400').toLowerCase();
      const fontWeight = fwRaw === 'bold' ? 700 : fwRaw === 'normal' ? 400 : (parseInt(fwRaw, 10) || 400);
      textSamples.push({
        selector: describeElement(el), text: txt.slice(0, 80), fg: cs.color,
        bgChain, effectiveOpacity, fontSizePx: parseFloat(cs.fontSize) || 16, fontWeight,
      });
    }
  }

  // Check 10: Win32 lite-mode infinite running animations
  const infiniteAnimations = [];
  if (checkAnims) {
    const inspectAnim = (el, cs, pseudo) => {
      const names = String(cs.animationName || 'none').split(',').map((s) => s.trim());
      const iters = String(cs.animationIterationCount || '1').split(',').map((s) => s.trim());
      const states = String(cs.animationPlayState || 'running').split(',').map((s) => s.trim());
      for (let i = 0; i < names.length; i++) {
        if (names[i] && names[i] !== 'none' && iters[i % iters.length] === 'infinite' && states[i % states.length] === 'running') {
          infiniteAnimations.push({
            selector: describeElement(el), pseudo, animationName: names[i],
            animationIterationCount: 'infinite', animationPlayState: 'running',
          });
          return;
        }
      }
    };
    for (const el of scopedElements) {
      if (infiniteAnimations.length >= 48) break;
      const tag = String(el.tagName || '').toLowerCase();
      if (!tag || SKIP_TAGS.has(tag) || isIgnored(el) || !isVisuallyRendered(el)) continue;
      inspectAnim(el, getComputedStyle(el), '');
      for (const pseudo of ['::before', '::after']) {
        const pcs = getComputedStyle(el, pseudo);
        const content = String(pcs.content || 'none');
        if (content !== 'none' && content !== 'normal' && content !== '') inspectAnim(el, pcs, pseudo);
      }
    }
  }

  // Check 11: Math render errors (.katex-error & math overflowing .rc-step)
  const mathErrors = [], seenMath = new Set();
  for (const root of roots) {
    for (const errEl of root.querySelectorAll('.katex-error')) {
      if (seenMath.has(errEl) || isIgnored(errEl) || !isVisuallyRendered(errEl)) continue;
      seenMath.add(errEl);
      mathErrors.push({
        kind: 'katex_error', selector: describeElement(errEl),
        text: normText(errEl.getAttribute('title') || errEl.textContent || '').slice(0, 120),
      });
    }
    for (const mathEl of root.querySelectorAll('.rc-md-math-inline, .rc-md-math-block, math')) {
      if (seenMath.has(mathEl) || isIgnored(mathEl)) continue;
      if (mathEl.tagName.toLowerCase() === 'math' && mathEl.closest('.rc-md-math-inline, .rc-md-math-block')) continue;
      seenMath.add(mathEl);
      const step = mathEl.closest('.rc-step');
      if (!step) continue;
      const mRect = rectOf(mathEl);
      if (!isVisuallyRendered(mathEl, mRect)) continue;
      const sRect = rectOf(step);

      let absorbed = false;
      for (let cur = mathEl; cur && cur !== step && cur.nodeType === 1; cur = cur.parentElement) {
        const ox = getComputedStyle(cur).overflowX;
        if (ox === 'auto' || ox === 'scroll') {
          const cRect = rectOf(cur);
          if (cRect.right <= sRect.right + 2 && cRect.left >= sRect.left - 2) { absorbed = true; break; }
        }
      }
      if (absorbed) continue;

      const internalOv = !['auto', 'scroll'].includes(getComputedStyle(mathEl).overflowX) && mathEl.clientWidth > 0
        ? round1(mathEl.scrollWidth - mathEl.clientWidth) : 0;
      const maxOv = Math.max(round1(mRect.right - sRect.right), round1(sRect.left - mRect.left), internalOv);
      if (maxOv > 2) {
        mathErrors.push({
          kind: 'math_overflow', selector: describeElement(mathEl), containerSelector: describeElement(step),
          overflowPx: maxOv, rect: mRect, containerRect: sRect,
        });
      }
    }
  }

  // Check 12: Duplicate non-nested text blocks
  const byText = new Map();
  for (const el of scopedElements) {
    const tag = String(el.tagName || '').toLowerCase();
    if (!tag || SKIP_TAGS.has(tag) || isIgnored(el) || el.closest('[data-agy-dup-ok]') || !isVisuallyRendered(el)) continue;
    const txt = normText(el.innerText ?? el.textContent ?? '');
    if (txt.length < minDupLen) continue;
    let arr = byText.get(txt);
    if (!arr) { arr = []; byText.set(txt, arr); }
    arr.push(el);
  }
  const duplicateTextBlocks = [];
  for (const [txt, elems] of byText.entries()) {
    if (duplicateTextBlocks.length >= 24) break;
    if (elems.length < 2) continue;
    const nonNested = elems.filter((a) => !elems.some((b) => b !== a && a.contains(b)));
    if (nonNested.length < 2) continue;
    duplicateTextBlocks.push({ text: txt.slice(0, 160), count: nonNested.length, selectors: nonNested.slice(0, 4).map(describeElement) });
  }

  return {
    viewport: { innerWidth, innerHeight }, scrollWidth, colorScheme,
    truncatedElements, overlays, interactives, nestedInteractives,
    textSamples, infiniteAnimations, mathErrors, duplicateTextBlocks,
  };
}

/** Runs the live DOM + diagnostics audit against a CDP `page` from `chrome-pool.mjs`. */
export async function auditPage(page, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const normalizedRoots = Array.isArray(opts.rootSelectors)
    ? opts.rootSelectors
    : typeof opts.scopeSelector === 'string' && opts.scopeSelector.trim()
      ? [opts.scopeSelector.trim()]
      : [];
  const collectorOpts = {
    rootSelectors: normalizedRoots,
    overlaySelectors: Array.isArray(opts.overlaySelectors) ? opts.overlaySelectors : [],
    ignoreSelectors: Array.isArray(opts.ignoreSelectors) ? opts.ignoreSelectors : [],
    minDuplicateTextLength: opts.minDuplicateTextLength ?? 24,
    checkWin32LiteAnimations: Boolean(opts.checkWin32LiteAnimations),
    colorScheme: opts.colorScheme || '',
    ignoreDisabledContrast: opts.ignoreDisabledContrast !== false,
  };
  const domSnapshot = await page.evalFn(collectDomSnapshot, collectorOpts);
  const diagnostics = typeof page.getDiagnostics === 'function' ? page.getDiagnostics() : {};
  return evaluateAuditSnapshot({ ...(domSnapshot || {}), diagnostics }, opts);
}
