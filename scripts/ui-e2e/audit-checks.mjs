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
const COMPOSER_SELECTOR_RE = /(?:#antigravity\\{0,2}\.agentSidePanelInputBox(?=$|[\s.#:[\]>+~])|\[id=["']antigravity\.agentSidePanelInputBox["']\]|\.surface-composer(?=$|[\s.#:[\]>+~]))/;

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
    checkBrokenMedia = true, checkBackdropFilter = true, checkUnlabelledControls = true,
    checkBrokenAnchors = false, checkSevereTruncation = true,
    ignoreNestedBackdropSelectors = [],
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

  // 3. Truncated text & extreme squeeze (severe_truncation)
  const truncSev = strictTruncation ? 'error' : 'warning';
  for (const item of snap.truncatedElements || []) {
    const cw = Number(item?.clientWidth || 0), sw = Number(item?.scrollWidth || 0);
    if (!(cw > 0 && sw > cw + overflowTolerancePx)) continue;
    const overflowPx = Math.round((sw - cw) * 10) / 10;
    const sel = String(item?.selector || item?.tag || '');
    const isSingleLine = item?.singleLine !== false;
    if (checkSevereTruncation && isSingleLine && cw <= 28 && sw >= cw * 2.5) {
      const ratio = Math.round((sw / cw) * 10) / 10;
      push(
        'severe_truncation', 'error',
        `Severely squeezed text in ${sel || 'element'} (${sw}px > ${cw}px, ${ratio}x): "${String(item?.text || '').slice(0, 60)}"`,
        sel,
        { ...item, overflowPx, ratio }
      );
    } else {
      push('truncated_text', truncSev, `Truncated text in ${sel || 'element'} (${sw}px > ${cw}px): "${String(item?.text || '').slice(0, 60)}"`, sel, { ...item, overflowPx });
    }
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

  // 6, 8 & 15. Interactive controls: zero_box_interactive, small_tap_target & unlabelled_control
  const tapMin = Math.max(1, Number(minTapTargetPx) || 32);
  for (const ctrl of snap.interactives || []) {
    const r = ctrl?.rect || { width: 0, height: 0 };
    const w = Number(r.width || 0), h = Number(r.height || 0);
    const sel = String(ctrl?.selector || ctrl?.tag || '');
    const tag = String(ctrl?.tag || '').toLowerCase();
    const role = String(ctrl?.role || '').toLowerCase();
    const inputType = String(ctrl?.inputType ?? ctrl?.type ?? '').toLowerCase();
    if (ctrl?.zeroBox || w === 0 || h === 0) {
      push('zero_box_interactive', 'error', `Visible interactive control ${sel} has zero bounding box (${w}x${h})`, sel, { tag, text: ctrl?.text || '', rect: r });
      continue;
    }
    if (checkUnlabelledControls) {
      const isLabelTarget = tag === 'button' || role === 'button' || (tag === 'a' && ctrl?.hasHref !== false);
      if (isLabelTarget) {
        const visibleText = ctrl?.innerText !== undefined ? String(ctrl.innerText).trim() : String(ctrl?.text ?? '').trim();
        const ariaLabel = String(ctrl?.ariaLabel ?? ctrl?.['aria-label'] ?? '').trim();
        const ariaLabelledByText = String(ctrl?.ariaLabelledByText ?? '').trim();
        const title = String(ctrl?.title ?? '').trim();
        const imgAlt = String(ctrl?.imgAlt ?? '').trim();
        const svgTitle = String(ctrl?.svgTitle ?? '').trim();
        const hasName = ctrl?.hasAccessibleName === true
          || Boolean(visibleText || ariaLabel || ariaLabelledByText || title || imgAlt || svgTitle);
        if (!hasName) {
          push(
            'unlabelled_control', 'error',
            `Visible interactive ${tag === 'a' ? 'link' : 'control'} ${sel} has no accessible label`,
            sel,
            { tag, role, rect: r }
          );
        }
      }
    }
    if (checkTapTargets) {
      const display = String(ctrl?.display || '').toLowerCase();
      // WCAG 2.5.8 inline exception: inline prose links are exempt from minimum target size
      if (ctrl?.isInlineLink === true || (tag === 'a' && display === 'inline')) continue;

      let effW = w;
      let effH = h;
      // Checkbox/radio: measure effective bounding box max(inputRect, labelRect)
      if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio') && ctrl?.labelRect) {
        const lw = Number(ctrl.labelRect.width || 0);
        const lh = Number(ctrl.labelRect.height || 0);
        if (lw > 0 && lh > 0) {
          effW = Math.max(effW, lw);
          effH = Math.max(effH, lh);
        }
      }
      // CSS pseudo-element hit-area expansion (::before / ::after)
      const pBox = ctrl?.pseudoBox || ctrl?.pseudoHitBox || null;
      if (pBox) {
        const elPos = ctrl?.position !== undefined ? String(ctrl.position).toLowerCase() : 'relative';
        const pPos = pBox.position !== undefined ? String(pBox.position).toLowerCase() : 'absolute';
        const pContent = pBox.content !== undefined ? String(pBox.content).trim().toLowerCase() : '""';
        const pPe = pBox.pointerEvents !== undefined ? String(pBox.pointerEvents).toLowerCase() : 'auto';
        const pw = Number(pBox.width || 0);
        const ph = Number(pBox.height || 0);
        const validPseudo = elPos !== 'static'
          && pPos === 'absolute'
          && Boolean(pContent) && pContent !== 'none' && pContent !== 'normal'
          && pPe !== 'none'
          && pw >= tapMin && ph >= tapMin;
        if (validPseudo) {
          effW = Math.max(effW, pw);
          effH = Math.max(effH, ph);
        }
      }

      const minDim = Math.min(effW, effH);
      if (minDim < tapMin) {
        const belowWcagMinimum = minDim < 24;
        push(
          'small_tap_target', 'warning',
          `Small tap target ${sel}: ${Math.round(effW)}x${Math.round(effH)}px < ${tapMin}px${belowWcagMinimum ? ' (< 24px critical)' : ''}`,
          sel,
          { width: Math.round(effW * 10) / 10, height: Math.round(effH * 10) / 10, minDimension: Math.round(minDim * 10) / 10, minTapTargetPx: tapMin, belowWcagMinimum, text: ctrl?.text || '' }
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

  // 13. Broken media (visible broken <img> & zero-sized non-decorative <svg> in non-zero parent)
  if (checkBrokenMedia) {
    for (const m of snap.brokenMedia || []) {
      const kind = String(m?.kind || 'img').toLowerCase();
      const sel = String(m?.selector || kind);
      if (kind === 'svg') {
        const role = String(m?.role || '').toLowerCase();
        if (m?.decorative === true || m?.ariaHidden === true || role === 'presentation' || role === 'none') continue;
        const sw = Number(m?.width ?? m?.rect?.width ?? 0);
        const sh = Number(m?.height ?? m?.rect?.height ?? 0);
        if (sw > 0 && sh > 0) continue;
        const hasParentDims = m?.parentWidth !== undefined || m?.parentHeight !== undefined || Boolean(m?.parentRect);
        if (hasParentDims) {
          const pw = Number(m?.parentWidth ?? m?.parentRect?.width ?? 0);
          const ph = Number(m?.parentHeight ?? m?.parentRect?.height ?? 0);
          if (!(pw > 0 && ph > 0)) continue;
        }
        push('broken_media', 'error', `Visible non-decorative <svg> ${sel} collapsed to ${sw}x${sh}px inside non-zero parent`, sel, m);
      } else {
        const hasLoadFields = 'complete' in (m || {}) || 'naturalWidth' in (m || {});
        const isBroken = !hasLoadFields || m.complete === false || Number(m.naturalWidth ?? 0) === 0;
        if (!isBroken) continue;
        const src = String(m?.src || '');
        push('broken_media', 'error', `Broken image ${sel}${src ? ` (${src.slice(0, 120)})` : ''}: complete=${Boolean(m?.complete)}, naturalWidth=${Number(m?.naturalWidth ?? 0)}`, sel, m);
      }
    }
  }

  // 14. Backdrop-filter violations (win32 I13 blur ban, composer popup-trap blur, nested double blur)
  if (checkBackdropFilter) {
    const snapPlatform = String(snap.platform || snap.dataAgyPlatform || '').toLowerCase();
    for (const item of snap.backdropFilterElements || []) {
      const bf = String(item?.backdropFilter || item?.webkitBackdropFilter || 'none').trim();
      if (!bf || bf.toLowerCase() === 'none') continue;
      const sel = String(item?.selector || '');
      const effPlatform = String(item?.platform || snapPlatform).toLowerCase();
      if (effPlatform === 'win32') {
        push('backdrop_filter_violation', 'error', `Win32 backdrop-filter violation on ${sel}: ${bf} (must be none under data-agy-platform="win32")`, sel, { kind: 'win32_blur', backdropFilter: bf, platform: effPlatform });
      }
      const isComposer = item?.isComposer === true
        || item?.id === 'antigravity.agentSidePanelInputBox'
        || COMPOSER_SELECTOR_RE.test(sel);
      if (isComposer) {
        push('backdrop_filter_violation', 'error', `Composer backdrop-filter violation on ${sel}: ${bf} (traps position:fixed popups)`, sel, { kind: 'composer_blur', backdropFilter: bf });
      }
      const ancSel = String(item?.ancestorSelector || '');
      if ((ancSel || item?.nested === true) && !item?.ignoredNested) {
        if (!matchesAnyPattern(sel, ignoreNestedBackdropSelectors) && !matchesAnyPattern(ancSel, ignoreNestedBackdropSelectors)) {
          push('backdrop_filter_violation', 'error', `Nested backdrop-filter violation on ${sel} (${bf}) inside blurred ancestor ${ancSel || 'ancestor'}`, sel, {
            kind: 'nested_blur', backdropFilter: bf, ancestorSelector: ancSel, ancestorBackdropFilter: String(item?.ancestorBackdropFilter || ''),
          });
        }
      }
    }
    for (const v of snap.backdropFilterViolations || []) {
      const kind = String(v?.kind || 'backdrop_filter');
      const sel = String(v?.selector || '');
      const ancSel = String(v?.ancestorSelector || '');
      if (kind === 'nested_blur' && (matchesAnyPattern(sel, ignoreNestedBackdropSelectors) || matchesAnyPattern(ancSel, ignoreNestedBackdropSelectors))) {
        continue;
      }
      const msg = v?.message || `Backdrop-filter violation (${kind}) on ${sel}: ${String(v?.backdropFilter || '')}`;
      push('backdrop_filter_violation', 'error', msg, sel, v);
    }
  }

  // 16. Broken in-page anchor links (enabled in Docs scenarios via checkBrokenAnchors: true)
  if (checkBrokenAnchors) {
    for (const anc of snap.brokenAnchors || []) {
      if (anc?.targetExists === true) continue;
      const href = String(anc?.href || '').trim();
      const rawHash = anc?.hash !== undefined ? String(anc.hash) : (href.startsWith('#') ? href.slice(1) : href);
      if (!rawHash) continue;
      const sel = String(anc?.selector || 'a');
      push('broken_anchor', 'error', `Broken anchor link ${sel} -> ${href || `#${rawHash}`} (target #${rawHash} not found)`, sel, {
        href: href || `#${rawHash}`, hash: rawHash, text: String(anc?.text || '').slice(0, 80),
      });
    }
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
  const ignoreNestedBackdropSelectors = Array.isArray(opts.ignoreNestedBackdropSelectors) ? opts.ignoreNestedBackdropSelectors.filter(Boolean) : [];
  const minDupLen = Math.max(4, Number(opts.minDuplicateTextLength) || 24);
  const checkAnims = Boolean(opts.checkWin32LiteAnimations);
  const checkBrokenMedia = opts.checkBrokenMedia !== false;
  const checkBackdropFilter = opts.checkBackdropFilter !== false;
  const checkBrokenAnchors = Boolean(opts.checkBrokenAnchors);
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
  const platform = String(document.documentElement?.getAttribute('data-agy-platform') || '').toLowerCase();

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

  // Check 3: Truncated text (with singleLine metadata for severe_truncation)
  const rawTruncated = [];
  for (const el of scopedElements) {
    const tag = String(el.tagName || '').toLowerCase();
    if (!tag || SKIP_TAGS.has(tag) || isIgnored(el)) continue;
    if (el.hasAttribute('title') || el.hasAttribute('data-agy-truncate-ok') || el.closest('[data-agy-truncate-ok]')) continue;
    const rect = rectOf(el);
    if (!isVisuallyRendered(el, rect)) continue;
    const cw = Number(el.clientWidth || 0), sw = Number(el.scrollWidth || 0);
    if (!(cw > 0 && sw > cw + 2) || hasScrollableOverflowX(el)) continue;
    const txt = normText(el.innerText ?? el.textContent ?? '');
    if (!txt) continue;
    const cs = getComputedStyle(el);
    const ws = String(cs.whiteSpace || '').toLowerCase();
    const lh = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 14) * 1.4;
    const singleLine = ws === 'nowrap' || ws === 'pre' || (rect.height > 0 && rect.height <= lh * 1.85);
    const isSevere = singleLine && cw <= 28 && sw >= cw * 2.5;
    rawTruncated.push({ el, tag, txt, cw, sw, overflowX: cs.overflowX, singleLine, whiteSpace: ws, isSevere });
  }
  const filteredTruncated = rawTruncated.filter(
    (e) => !(e.overflowX === 'visible' && rawTruncated.some((o) => o.el !== e.el && e.el.contains(o.el)))
  );
  // Prioritize severe squeezes ahead of ordinary truncation warnings before capping
  filteredTruncated.sort((a, b) => Number(b.isSevere) - Number(a.isSevere));
  const truncatedElements = filteredTruncated.slice(0, 64).map((e) => ({
    selector: describeElement(e.el), tag: e.tag, text: e.txt.slice(0, 100),
    clientWidth: Math.round(e.cw), scrollWidth: Math.round(e.sw), overflowX: e.overflowX,
    singleLine: e.singleLine, whiteSpace: e.whiteSpace,
  }));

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

  // Checks 6, 7, 8 & 15: Interactive controls (with label expansion, inline link info, pseudo hit-box & accessible name)
  const resolveAssociatedLabelRect = (el) => {
    const candidates = [];
    const ancestorLabel = el.closest('label');
    if (ancestorLabel) candidates.push(ancestorLabel);
    if (el.id) {
      let byFor = null;
      try {
        if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
          byFor = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        }
      } catch {}
      if (!byFor) {
        for (const lbl of document.querySelectorAll('label[for]')) {
          if (lbl.getAttribute('for') === el.id) { byFor = lbl; break; }
        }
      }
      if (byFor && !candidates.includes(byFor)) candidates.push(byFor);
    }
    if (el.labels && el.labels.length) {
      for (const lbl of el.labels) {
        if (!candidates.includes(lbl)) candidates.push(lbl);
      }
    }
    let best = null;
    for (const lbl of candidates) {
      if (isHiddenBySelfOrAncestor(lbl)) continue;
      const lr = rectOf(lbl);
      if (lr.width <= 0 || lr.height <= 0) continue;
      if (!best || Math.min(lr.width, lr.height) > Math.min(best.width, best.height) || (lr.width * lr.height > best.width * best.height)) {
        best = lr;
      }
    }
    return best;
  };

  const resolvePseudoHitBox = (el, cs) => {
    const elPos = String(cs.position || 'static').toLowerCase();
    if (elPos === 'static') return null;
    let best = null;
    for (const pseudo of ['::before', '::after']) {
      const pcs = getComputedStyle(el, pseudo);
      const content = String(pcs.content || 'none').trim().toLowerCase();
      if (!content || content === 'none' || content === 'normal') continue;
      if (String(pcs.pointerEvents || '').toLowerCase() === 'none') continue;
      if (String(pcs.position || '').toLowerCase() !== 'absolute') continue;
      if (pcs.display === 'none' || pcs.visibility === 'hidden' || pcs.visibility === 'collapse') continue;
      let pw = parseFloat(pcs.width);
      let ph = parseFloat(pcs.height);
      if (!Number.isFinite(pw) || !Number.isFinite(ph) || pw <= 0 || ph <= 0) continue;
      if (pcs.boxSizing !== 'border-box') {
        pw += (parseFloat(pcs.paddingLeft) || 0) + (parseFloat(pcs.paddingRight) || 0)
          + (parseFloat(pcs.borderLeftWidth) || 0) + (parseFloat(pcs.borderRightWidth) || 0);
        ph += (parseFloat(pcs.paddingTop) || 0) + (parseFloat(pcs.paddingBottom) || 0)
          + (parseFloat(pcs.borderTopWidth) || 0) + (parseFloat(pcs.borderBottomWidth) || 0);
      }
      const cand = {
        pseudo,
        width: round1(pw),
        height: round1(ph),
        position: 'absolute',
        pointerEvents: String(pcs.pointerEvents || 'auto'),
        content: String(pcs.content || '""'),
      };
      if (!best || Math.min(cand.width, cand.height) > Math.min(best.width, best.height) || (cand.width * cand.height > best.width * best.height)) {
        best = cand;
      }
    }
    return best;
  };

  const interactives = [], nestedInteractives = [], seenInteractives = new Set();
  for (const root of roots) {
    const nodes = root.matches?.(INTERACTIVE_SEL) ? [root, ...root.querySelectorAll(INTERACTIVE_SEL)] : Array.from(root.querySelectorAll(INTERACTIVE_SEL));
    for (const el of nodes) {
      if (seenInteractives.has(el) || isIgnored(el) || isHiddenBySelfOrAncestor(el)) continue;
      seenInteractives.add(el);
      const rect = rectOf(el);
      const zeroBox = rect.width === 0 || rect.height === 0;
      const tag = String(el.tagName || '').toLowerCase();
      const role = String(el.getAttribute('role') || '');
      const inputType = tag === 'input' ? String(el.getAttribute('type') || el.type || 'text').toLowerCase() : '';
      const cs = getComputedStyle(el);
      const display = String(cs.display || '').toLowerCase();
      const position = String(cs.position || 'static').toLowerCase();
      const innerText = normText(el.innerText ?? '');
      const ariaLabel = normText(el.getAttribute('aria-label') || '');
      const titleAttr = normText(el.getAttribute('title') || '');
      const hasHref = tag === 'a' ? el.hasAttribute('href') : false;

      let ariaLabelledByText = '';
      let imgAlt = '';
      let svgTitle = '';
      const isLabelTarget = tag === 'button' || role.toLowerCase() === 'button' || (tag === 'a' && hasHref);
      if (isLabelTarget && !innerText && !ariaLabel && !titleAttr) {
        const labelledBy = String(el.getAttribute('aria-labelledby') || '').trim();
        if (labelledBy) {
          const parts = [];
          for (const refId of labelledBy.split(/\s+/).filter(Boolean)) {
            const refEl = document.getElementById(refId);
            if (refEl) {
              const t = normText(refEl.textContent || '');
              if (t) parts.push(t);
            }
          }
          ariaLabelledByText = parts.join(' ');
        }
        if (!ariaLabelledByText) {
          for (const img of el.querySelectorAll('img[alt]')) {
            const alt = normText(img.getAttribute('alt') || '');
            if (alt) { imgAlt = alt; break; }
          }
        }
        if (!ariaLabelledByText && !imgAlt) {
          for (const st of el.querySelectorAll('svg title')) {
            const t = normText(st.textContent || '');
            if (t) { svgTitle = t; break; }
          }
        }
      }

      const accessibleName = innerText || ariaLabel || ariaLabelledByText || titleAttr || imgAlt || svgTitle;
      const text = (innerText || ariaLabel || normText(el.value || '')).slice(0, 60);
      const labelRect = (!zeroBox && tag === 'input' && (inputType === 'checkbox' || inputType === 'radio'))
        ? resolveAssociatedLabelRect(el) : null;
      const pseudoBox = !zeroBox ? resolvePseudoHitBox(el, cs) : null;

      interactives.push({
        selector: describeElement(el), tag, role,
        ...(inputType ? { type: inputType } : {}),
        display, position, hasHref,
        text, innerText: innerText.slice(0, 60),
        ...(ariaLabel ? { ariaLabel: ariaLabel.slice(0, 80) } : {}),
        ...(ariaLabelledByText ? { ariaLabelledByText: ariaLabelledByText.slice(0, 80) } : {}),
        ...(titleAttr ? { title: titleAttr.slice(0, 80) } : {}),
        ...(imgAlt ? { imgAlt: imgAlt.slice(0, 80) } : {}),
        ...(svgTitle ? { svgTitle: svgTitle.slice(0, 80) } : {}),
        hasAccessibleName: Boolean(accessibleName),
        rect,
        ...(labelRect ? { labelRect } : {}),
        ...(pseudoBox ? { pseudoBox } : {}),
        zeroBox,
      });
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
      let inOpacityTransition = false;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const cCs = cur === el ? cs : getComputedStyle(cur);
        const op = parseFloat(cCs.opacity || '1');
        const safeOp = Number.isFinite(op) ? op : 1;
        effectiveOpacity *= safeOp;
        if (safeOp < 0.9 && !inOpacityTransition && typeof cur.getAnimations === 'function') {
          try {
            inOpacityTransition = cur.getAnimations().some((a) => a && a.playState === 'running' && (a.transitionProperty === 'opacity' || /opacity/i.test(String(a.animationName || ''))));
          } catch {}
        }
        let bgColor = cCs.backgroundColor;
        if ((!bgColor || bgColor === 'transparent' || bgColor === 'rgba(0, 0, 0, 0)') && cCs.backgroundImage) {
          const stop = extractGradientColor(cCs.backgroundImage);
          if (stop) bgColor = stop;
        }
        bgChain.push({ color: bgColor, opacity: safeOp });
      }
      if (inOpacityTransition) continue;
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

  // Check 13: Broken media (visible broken <img> & zero-sized non-decorative <svg> in non-zero parent)
  const brokenMedia = [];
  if (checkBrokenMedia) {
    const NON_GRAPHICS_SVG_TAGS = new Set(['defs', 'symbol', 'style', 'title', 'desc', 'metadata']);
    const seenMedia = new Set();
    for (const root of roots) {
      const mediaNodes = root.matches?.('img, svg')
        ? [root, ...root.querySelectorAll('img, svg')]
        : Array.from(root.querySelectorAll('img, svg'));
      for (const el of mediaNodes) {
        if (brokenMedia.length >= 64) break;
        if (seenMedia.has(el) || isIgnored(el) || el.closest('[data-agy-media-ok]') || isHiddenBySelfOrAncestor(el)) continue;
        seenMedia.add(el);
        const tag = String(el.tagName || '').toLowerCase();
        if (tag === 'img') {
          if (!el.complete || Number(el.naturalWidth || 0) === 0) {
            brokenMedia.push({
              kind: 'img',
              selector: describeElement(el),
              src: String(el.currentSrc || el.getAttribute('src') || '').slice(0, 200),
              alt: String(el.getAttribute('alt') || '').slice(0, 80),
              complete: Boolean(el.complete),
              naturalWidth: Number(el.naturalWidth || 0),
              naturalHeight: Number(el.naturalHeight || 0),
              rect: rectOf(el),
            });
          }
        } else if (tag === 'svg') {
          if (el.parentElement?.closest('svg')) continue;
          const role = String(el.getAttribute('role') || '').toLowerCase();
          if (el.getAttribute('aria-hidden') === 'true' || role === 'presentation' || role === 'none') continue;
          if (el.children.length > 0 && Array.from(el.children).every((c) => NON_GRAPHICS_SVG_TAGS.has(String(c.tagName || '').toLowerCase()))) continue;
          const rect = rectOf(el);
          if (rect.width > 0 && rect.height > 0) continue;
          const pRect = el.parentElement ? rectOf(el.parentElement) : null;
          if (pRect && pRect.width > 0 && pRect.height > 0) {
            brokenMedia.push({
              kind: 'svg',
              selector: describeElement(el),
              width: rect.width,
              height: rect.height,
              parentWidth: pRect.width,
              parentHeight: pRect.height,
              rect,
              decorative: false,
            });
          }
        }
      }
    }
  }

  // Check 14: Backdrop-filter violations (win32 I13 blur ban, composer blur, nested double blur)
  const backdropFilterElements = [];
  if (checkBackdropFilter) {
    const getActiveBackdrop = (el) => {
      const cs = getComputedStyle(el);
      const bf = String(cs.backdropFilter || cs.webkitBackdropFilter || 'none').trim();
      return (!bf || bf.toLowerCase() === 'none') ? '' : bf;
    };
    const isComposerEl = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.id === 'antigravity.agentSidePanelInputBox') return true;
      if (el.classList?.contains('surface-composer')) return true;
      try { return el.matches('#antigravity\\.agentSidePanelInputBox, [id="antigravity.agentSidePanelInputBox"], .surface-composer'); } catch { return false; }
    };
    const isIgnoredNested = (el) => {
      if (!el || ignoreNestedBackdropSelectors.length === 0) return false;
      for (const sel of ignoreNestedBackdropSelectors) {
        try { if (el.matches(sel) || el.closest(sel)) return true; } catch {}
      }
      return false;
    };

    for (const el of scopedElements) {
      if (backdropFilterElements.length >= 64) break;
      const tag = String(el.tagName || '').toLowerCase();
      if (!tag || SKIP_TAGS.has(tag) || isIgnored(el) || !isVisuallyRendered(el)) continue;
      const bf = getActiveBackdrop(el);
      if (!bf) continue;

      const isComposer = isComposerEl(el);
      let ancestorEl = null;
      let ancestorBf = '';
      const ignoredNested = isIgnoredNested(el);
      if (!ignoredNested) {
        for (let cur = el.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
          if (!isVisuallyRendered(cur)) continue;
          const abf = getActiveBackdrop(cur);
          if (abf) { ancestorEl = cur; ancestorBf = abf; break; }
        }
      }

      if (platform === 'win32' || isComposer || ancestorEl) {
        backdropFilterElements.push({
          selector: describeElement(el),
          id: el.id || '',
          backdropFilter: bf,
          isComposer,
          ancestorSelector: ancestorEl ? describeElement(ancestorEl) : '',
          ancestorBackdropFilter: ancestorBf,
          ignoredNested,
        });
      }
    }
  }

  // Check 16: Broken in-page anchor links (<a href="#...">)
  const brokenAnchors = [];
  if (checkBrokenAnchors) {
    const seenAnchors = new Set();
    for (const root of roots) {
      const anchors = root.matches?.('a[href^="#"]')
        ? [root, ...root.querySelectorAll('a[href^="#"]')]
        : Array.from(root.querySelectorAll('a[href^="#"]'));
      for (const el of anchors) {
        if (brokenAnchors.length >= 64) break;
        if (seenAnchors.has(el) || isIgnored(el) || el.closest('[data-agy-anchor-ok]') || !isVisuallyRendered(el)) continue;
        seenAnchors.add(el);
        const rawHref = String(el.getAttribute('href') || '').trim();
        if (!rawHref.startsWith('#') || rawHref === '#') continue;
        const rawHash = rawHref.slice(1);
        let decodedHash = rawHash;
        try { decodedHash = decodeURIComponent(rawHash); } catch {}
        if (!decodedHash) continue;
        const found = Boolean(document.getElementById(decodedHash))
          || (decodedHash !== rawHash && Boolean(document.getElementById(rawHash)));
        if (!found) {
          brokenAnchors.push({
            selector: describeElement(el),
            href: rawHref,
            hash: decodedHash,
            text: normText(el.innerText ?? el.textContent ?? '').slice(0, 80),
            targetExists: false,
          });
        }
      }
    }
  }

  return {
    viewport: { innerWidth, innerHeight }, scrollWidth, colorScheme, platform,
    truncatedElements, overlays, interactives, nestedInteractives,
    textSamples, infiniteAnimations, mathErrors, duplicateTextBlocks,
    brokenMedia, backdropFilterElements, brokenAnchors,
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
    ignoreNestedBackdropSelectors: Array.isArray(opts.ignoreNestedBackdropSelectors) ? opts.ignoreNestedBackdropSelectors : [],
    minDuplicateTextLength: opts.minDuplicateTextLength ?? 24,
    checkWin32LiteAnimations: Boolean(opts.checkWin32LiteAnimations),
    checkBrokenMedia: opts.checkBrokenMedia !== false,
    checkBackdropFilter: opts.checkBackdropFilter !== false,
    checkBrokenAnchors: Boolean(opts.checkBrokenAnchors),
    colorScheme: opts.colorScheme || '',
    ignoreDisabledContrast: opts.ignoreDisabledContrast !== false,
  };
  const domSnapshot = await page.evalFn(collectDomSnapshot, collectorOpts);
  const diagnostics = typeof page.getDiagnostics === 'function' ? page.getDiagnostics() : {};
  return evaluateAuditSnapshot({ ...(domSnapshot || {}), diagnostics }, opts);
}
