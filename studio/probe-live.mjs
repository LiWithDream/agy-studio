#!/usr/bin/env node
/**
 * Live Antigravity Desktop Feature DOM & Screenshot Probe (`npm run probe:live`).
 * Inspects live DOM elements via CDP `Runtime.evaluate`, checks visibility, horizontal
 * truncation (`scrollWidth > clientWidth + 2`), duplicate text blocks, expected/forbidden
 * text, and writes optional clipped/full PNGs via `Page.captureScreenshot`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { captureAntigravityScreenshot, evaluateOnAntigravityPage } from './cdp-probe.mjs';

const __filename = fileURLToPath(import.meta.url);
const realpathNative = fs.realpathSync.native || fs.realpathSync;
const normExecPath = (p) => (process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || ''));

export const FEATURE_PRESETS = Object.freeze({
  lineage: Object.freeze(['#agy-handoff-lineage-bar']),
  hygiene: Object.freeze(['#agy-ov-digest-card']),
  overview: Object.freeze(['[data-testid="overview-panel"]']),
  subagents: Object.freeze(['#agy-main-subagent-pill, #agy-subagent-menu[data-open="1"], [data-agy-sub-pill]']),
  autonomy: Object.freeze(['#agy-autonomy-pill, #agy-autonomy-menu[data-open="true"]']),
  topbar: Object.freeze(['#agy-conv-project-bar, #agy-maga-settings-trigger']),
});

function dedupeNonEmpty(list) {
  const seen = new Set();
  const out = [];
  for (const item of list || []) {
    const s = String(item || '').trim();
    if (s && !seen.has(s)) { seen.add(s); out.push(s); }
  }
  return out;
}

function expandSelectorsAndFeatures(rawSelectors = [], rawFeatures = []) {
  const selectors = [];
  const features = [];
  const unknownFeatures = [];
  for (const sel of rawSelectors || []) {
    const s = String(sel || '').trim();
    if (s) selectors.push(s);
  }
  for (const feat of rawFeatures || []) {
    const key = String(feat || '').trim().toLowerCase();
    if (!key) continue;
    const preset = FEATURE_PRESETS[key];
    if (!preset) { if (!unknownFeatures.includes(key)) unknownFeatures.push(key); continue; }
    if (!features.includes(key)) features.push(key);
    selectors.push(...preset);
  }
  return { selectors: dedupeNonEmpty(selectors), features, unknownFeatures };
}

const makeEmptySummary = (requestedSelectors = 0) => ({
  requestedSelectors, matchedSelectors: 0, totalMatches: 0, visibleMatches: 0,
  truncatedCount: 0, zeroBoxCount: 0, duplicateBlockCount: 0,
});

const makeFailureReport = ({ port = 0, requestedSelectors = 0, failures = [], extra = {} } = {}) => ({
  ok: false, found: false, port: Number(port || 0), url: '', viewport: null,
  selectors: [], summary: makeEmptySummary(requestedSelectors), failures, ...extra,
});

export function parseProbeArgs(argv = []) {
  const rawSelectors = [], rawFeatures = [], expectTexts = [], forbidTexts = [];
  let outPath = '', clip = false, failOnTruncation = null, allowTruncation = false, failOnDuplicate = false, timeoutMs = 8000, port = 0;

  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i] ?? '');
    const eqIdx = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const takeValue = () => (eqIdx > 0 ? raw.slice(eqIdx + 1) : i + 1 < args.length ? String(args[++i] ?? '') : '');

    if (flag === '--selector') { const v = takeValue().trim(); if (v) rawSelectors.push(v); }
    else if (flag === '--feature') { const v = takeValue().trim(); if (v) rawFeatures.push(v); }
    else if (flag === '--out') outPath = takeValue().trim();
    else if (flag === '--clip') clip = true;
    else if (flag === '--expect-text') { const v = takeValue(); if (v) expectTexts.push(v); }
    else if (flag === '--forbid-text') { const v = takeValue(); if (v) forbidTexts.push(v); }
    else if (flag === '--fail-on-truncation') { failOnTruncation = true; allowTruncation = false; }
    else if (flag === '--allow-truncation') { allowTruncation = true; failOnTruncation = false; }
    else if (flag === '--fail-on-duplicate') failOnDuplicate = true;
    else if (flag === '--timeout') {
      const n = parseInt(takeValue(), 10);
      timeoutMs = Number.isFinite(n) && n > 0 ? Math.max(500, n) : 8000;
    } else if (flag === '--port') {
      const n = parseInt(takeValue(), 10);
      port = Number.isFinite(n) && n > 0 ? n : 0;
    }
  }

  const expanded = expandSelectorsAndFeatures(rawSelectors, rawFeatures);
  const resolvedFailOnTruncation = allowTruncation
    ? false
    : failOnTruncation === null
      ? expanded.features.length > 0
      : Boolean(failOnTruncation);
  return {
    selectors: expanded.selectors,
    rawSelectors: dedupeNonEmpty(rawSelectors),
    features: expanded.features,
    unknownFeatures: expanded.unknownFeatures,
    outPath, clip, expectTexts, forbidTexts,
    failOnTruncation: resolvedFailOnTruncation,
    allowTruncation,
    failOnDuplicate, timeoutMs, port,
  };
}

export function buildProbeExpression(selectors = []) {
  const list = dedupeNonEmpty(selectors);
  return `(() => {
  const targetSelectors = ${JSON.stringify(list)};
  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'path']);
  const normText = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
  const classListOf = (el) => {
    const raw = typeof el.className === 'string'
      ? el.className
      : (typeof el.getAttribute === 'function' ? el.getAttribute('class') || '' : '');
    return raw.split(/\\s+/).filter(Boolean).slice(0, 16);
  };
  const rectOf = (el) => {
    const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    if (!r) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    return {
      left: round1(r.left), top: round1(r.top), right: round1(r.right),
      bottom: round1(r.bottom), width: round1(r.width), height: round1(r.height),
    };
  };
  const isElVisible = (el, rect) => {
    if (!el || el.hidden || !rect || !(rect.width > 0 && rect.height > 0)) return false;
    if (typeof getComputedStyle === 'function') {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
      const op = parseFloat(cs.opacity || '1');
      if (Number.isFinite(op) && op <= 0) return false;
    }
    return true;
  };
  const inspectMatch = (el, index) => {
    const rect = rectOf(el);
    const zeroBox = !(rect.width > 0 && rect.height > 0);
    const visible = isElVisible(el, rect);
    const rawText = normText(el.innerText ?? el.textContent ?? '');
    const textPreview = rawText.length > 400 ? rawText.slice(0, 400) : rawText;
    const descendants = Array.from(el.querySelectorAll ? el.querySelectorAll('*') : []);
    const truncPool = descendants.length > 0 ? descendants : [el];
    const truncatedChildren = [];
    for (const node of truncPool) {
      if (truncatedChildren.length >= 16) break;
      const tag = String(node.tagName || '').toLowerCase();
      if (!tag || SKIP_TAGS.has(tag)) continue;
      if (!isElVisible(node, node === el ? rect : rectOf(node))) continue;
      const sw = Number(node.scrollWidth || 0), cw = Number(node.clientWidth || 0);
      if (!(cw > 0 && sw > cw + 2)) continue;
      if (typeof node.hasAttribute === 'function' && (node.hasAttribute('title') || node.hasAttribute('data-agy-truncate-ok'))) continue;
      const txt = normText(node.innerText ?? node.textContent ?? '');
      if (!txt) continue;
      truncatedChildren.push({
        tag, id: String(node.id || ''), classes: classListOf(node),
        text: txt.length > 80 ? txt.slice(0, 80) : txt,
        scrollWidth: Math.round(sw), clientWidth: Math.round(cw),
      });
    }
    const byText = new Map();
    for (const node of descendants) {
      const tag = String(node.tagName || '').toLowerCase();
      if (!tag || SKIP_TAGS.has(tag) || !isElVisible(node, rectOf(node))) continue;
      const txt = normText(node.innerText ?? node.textContent ?? '');
      if (txt.length < 24) continue;
      let arr = byText.get(txt);
      if (!arr) { arr = []; byText.set(txt, arr); }
      arr.push(node);
    }
    const duplicateTextBlocks = [];
    for (const [txt, elems] of byText.entries()) {
      if (duplicateTextBlocks.length >= 8) break;
      if (elems.length < 2) continue;
      const nonNested = elems.filter((a) => !elems.some((b) => b !== a && typeof a.contains === 'function' && a.contains(b)));
      if (nonNested.length < 2) continue;
      duplicateTextBlocks.push({
        text: txt.length > 160 ? txt.slice(0, 160) : txt,
        count: nonNested.length,
        tags: nonNested.slice(0, 4).map((n) => String(n.tagName || '').toLowerCase()),
      });
    }
    return {
      index, tag: String(el.tagName || '').toLowerCase(), id: String(el.id || ''),
      classes: classListOf(el), visible, zeroBox, rect, textPreview, truncatedChildren, duplicateTextBlocks,
    };
  };
  const seenNodes = new Set();
  const results = targetSelectors.map((selector) => {
    try {
      const rawNodes = Array.from(document.querySelectorAll(selector));
      const uniqueNodes = [];
      for (const el of rawNodes) {
        if (!seenNodes.has(el)) {
          seenNodes.add(el);
          uniqueNodes.push(el);
        }
      }
      return {
        selector,
        matchCount: rawNodes.length,
        matches: uniqueNodes.slice(0, 12).map((el, idx) => inspectMatch(el, idx)),
      };
    } catch (err) {
      return { selector, matchCount: 0, error: String(err?.message || err), matches: [] };
    }
  });
  return {
    viewport: {
      innerWidth: Number(window.innerWidth || 0),
      innerHeight: Number(window.innerHeight || 0),
      devicePixelRatio: Number(window.devicePixelRatio || 1),
    },
    visibilityState: String(document.visibilityState || ''),
    hasFocus: typeof document.hasFocus === 'function' ? Boolean(document.hasFocus()) : null,
    url: String(typeof location === 'object' && location ? location.href || '' : ''),
    selectors: results,
  };
})()`;
}

export function evaluateProbeResult({
  selectors = [],
  cdpResult = null,
  expectTexts = [],
  forbidTexts = [],
  failOnTruncation = false,
  failOnDuplicate = false,
} = {}) {
  const reqSelectors = dedupeNonEmpty(selectors);
  if (reqSelectors.length === 0) return makeFailureReport({ port: cdpResult?.port, failures: ['no_selectors_specified'] });
  if (!cdpResult?.ok) {
    return makeFailureReport({
      port: cdpResult?.port,
      requestedSelectors: reqSelectors.length,
      failures: [`cdp_probe_failed(${cdpResult?.error || 'unknown'})`],
    });
  }

  const val = cdpResult.value && typeof cdpResult.value === 'object' ? cdpResult.value : {};
  const rawList = Array.isArray(val.selectors) ? val.selectors : [];
  const bySelector = new Map(rawList.filter((r) => r && typeof r.selector === 'string').map((r) => [r.selector, r]));
  const summary = makeEmptySummary(reqSelectors.length);
  const failures = [], normalizedSelectors = [], textParts = [];
  let found = true;

  for (const sel of reqSelectors) {
    const entry = bySelector.get(sel) || { selector: sel, matchCount: 0, matches: [] };
    const matches = Array.isArray(entry.matches) ? entry.matches : [];
    const matchCount = Number(entry.matchCount ?? matches.length) || 0;
    normalizedSelectors.push({ selector: sel, matchCount, ...(entry.error ? { error: String(entry.error) } : {}), matches });

    if (entry.error) { found = false; failures.push(`selector_invalid(${sel}): ${entry.error}`); continue; }
    if (matchCount <= 0) { found = false; failures.push(`selector_not_found(${sel})`); continue; }

    summary.matchedSelectors += 1;
    summary.totalMatches += matchCount;

    for (let idx = 0; idx < matches.length; idx += 1) {
      const m = matches[idx] || {};
      const matchIdx = m.index ?? idx;
      if (m.visible) summary.visibleMatches += 1;
      if (m.zeroBox) summary.zeroBoxCount += 1;
      const truncated = Array.isArray(m.truncatedChildren) ? m.truncatedChildren : [];
      const dupes = Array.isArray(m.duplicateTextBlocks) ? m.duplicateTextBlocks : [];
      summary.truncatedCount += truncated.length;
      summary.duplicateBlockCount += dupes.length;
      if (m.textPreview) textParts.push(String(m.textPreview));

      if (failOnTruncation) {
        if (m.zeroBox) failures.push(`zero_box(${sel}[${matchIdx}])`);
        if (truncated.length > 0) {
          const s = truncated[0];
          const txt = s?.text ? ` "${s.text.slice(0, 32)}"` : '';
          const dims = Number.isFinite(s?.scrollWidth) && Number.isFinite(s?.clientWidth) ? ` ${s.scrollWidth}px>${s.clientWidth}px` : '';
          failures.push(`truncated_text(${sel}[${matchIdx}]: ${truncated.length}${txt}${dims})`);
        }
      }
      if (failOnDuplicate && dupes.length > 0) {
        const txt = dupes[0]?.text ? ` "${dupes[0].text.slice(0, 48)}"` : '';
        failures.push(`duplicate_text(${sel}[${matchIdx}]: ${dupes.length}${txt})`);
      }
    }
  }

  const combinedText = textParts.join('\n');
  for (const needle of expectTexts || []) {
    if (needle && !combinedText.includes(String(needle))) failures.push(`expect_text_missing(${needle})`);
  }
  for (const needle of forbidTexts || []) {
    if (needle && combinedText.includes(String(needle))) failures.push(`forbid_text_present(${needle})`);
  }

  return {
    ok: found && failures.length === 0,
    found,
    port: Number(cdpResult.port || 0),
    url: String(val.url || ''),
    viewport: val.viewport || null,
    visibilityState: String(val.visibilityState || ''),
    hasFocus: typeof val.hasFocus === 'boolean' ? val.hasFocus : null,
    selectors: normalizedSelectors,
    summary,
    failures,
  };
}

function computeClipRect(selectorResults, viewport) {
  let minLeft = Infinity, minTop = Infinity, maxRight = -Infinity, maxBottom = -Infinity;
  for (const entry of selectorResults || []) {
    for (const m of entry?.matches || []) {
      const r = m?.rect;
      if (!m || m.zeroBox || !r || !(r.width > 0 && r.height > 0)) continue;
      const left = Number(r.left), top = Number(r.top);
      const right = Number.isFinite(Number(r.right)) ? Number(r.right) : left + Number(r.width);
      const bottom = Number.isFinite(Number(r.bottom)) ? Number(r.bottom) : top + Number(r.height);
      if (![left, top, right, bottom].every(Number.isFinite)) continue;
      if (left < minLeft) minLeft = left;
      if (top < minTop) minTop = top;
      if (right > maxRight) maxRight = right;
      if (bottom > maxBottom) maxBottom = bottom;
    }
  }
  if (!Number.isFinite(minLeft) || !Number.isFinite(minTop)) return null;
  const pad = 16;
  const vw = Number(viewport?.innerWidth || 0), vh = Number(viewport?.innerHeight || 0);
  const x = Math.max(0, Math.floor(minLeft - pad));
  const y = Math.max(0, Math.floor(minTop - pad));
  const rightBound = vw > 0 ? Math.min(vw, Math.ceil(maxRight + pad)) : Math.ceil(maxRight + pad);
  const bottomBound = vh > 0 ? Math.min(vh, Math.ceil(maxBottom + pad)) : Math.ceil(maxBottom + pad);
  const width = rightBound - x, height = bottomBound - y;
  return width > 0 && height > 0 ? { x, y, width, height, scale: 1 } : null;
}

function writePngAtomically(targetPath, base64Data) {
  const absPath = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const buf = Buffer.from(base64Data, 'base64');
  const tmpPath = `${absPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, buf);
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  return { absPath, bytes: buf.byteLength };
}

export async function runLiveProbe({
  selectors = [],
  features = [],
  unknownFeatures = [],
  outPath = '',
  out = '',
  clip = false,
  expectTexts = [],
  forbidTexts = [],
  failOnTruncation = undefined,
  allowTruncation = false,
  failOnDuplicate = false,
  timeoutMs = 8000,
  port = 0,
  evaluateCdpFn = evaluateOnAntigravityPage,
  captureScreenshotFn = captureAntigravityScreenshot,
} = {}) {
  const expanded = expandSelectorsAndFeatures(selectors, features);
  const allUnknown = dedupeNonEmpty([...(unknownFeatures || []), ...expanded.unknownFeatures]);
  const targetOutPath = String(outPath || out || '').trim();
  const effectiveFailOnTruncation = allowTruncation
    ? false
    : failOnTruncation === undefined
      ? expanded.features.length > 0
      : Boolean(failOnTruncation);

  if (allUnknown.length > 0) {
    return makeFailureReport({
      port, requestedSelectors: expanded.selectors.length,
      failures: allUnknown.map((name) => `unknown_feature(${name})`),
      extra: { features: expanded.features, screenshot: null },
    });
  }
  if (expanded.selectors.length === 0) {
    return makeFailureReport({ port, failures: ['no_selectors_specified'], extra: { features: expanded.features, screenshot: null } });
  }

  const cdpResult = await evaluateCdpFn(buildProbeExpression(expanded.selectors), { port, timeoutMs });
  const evaluated = evaluateProbeResult({
    selectors: expanded.selectors, cdpResult, expectTexts, forbidTexts,
    failOnTruncation: effectiveFailOnTruncation, failOnDuplicate,
  });

  let screenshot = null;
  const failures = [...evaluated.failures];
  const warnings = [];
  let ok = evaluated.ok;

  if (targetOutPath) {
    if (evaluated.visibilityState && evaluated.visibilityState !== 'visible') {
      warnings.push(`window_not_visible(${evaluated.visibilityState})`);
    }
    const clipRect = clip && evaluated.found ? computeClipRect(evaluated.selectors, evaluated.viewport) : null;
    const shotRes = await captureScreenshotFn({ port: Number(evaluated.port || port || 0), timeoutMs, format: 'png', clip: clipRect });
    if (shotRes?.ok && shotRes.dataBase64) {
      try {
        const written = writePngAtomically(targetOutPath, shotRes.dataBase64);
        screenshot = { ok: true, path: written.absPath, bytes: written.bytes, clipped: Boolean(clipRect), clip: clipRect };
      } catch (err) {
        const msg = String(err?.message || err);
        screenshot = { ok: false, path: path.resolve(targetOutPath), bytes: 0, clipped: Boolean(clipRect), clip: clipRect, error: msg };
        failures.push(`screenshot_write_failed(${msg})`);
        ok = false;
      }
    } else {
      const msg = String(shotRes?.error || 'capture failed');
      screenshot = { ok: false, path: path.resolve(targetOutPath), bytes: 0, clipped: Boolean(clipRect), clip: clipRect, error: msg };
      failures.push(`screenshot_failed(${msg})`);
      ok = false;
    }
  }

  return { ...evaluated, ok, features: expanded.features, failures, warnings, screenshot };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    if (import.meta.url === pathToFileURL(process.argv[1]).href) return true;
    return normExecPath(realpathNative(path.resolve(process.argv[1]))) === normExecPath(realpathNative(__filename));
  } catch {
    return false;
  }
})();

if (isMain) {
  try {
    const report = await runLiveProbe(parseProbeArgs(process.argv.slice(2)));
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    console.error('[AGY Studio probe:live]', err?.message || err);
    process.exit(1);
  }
}
