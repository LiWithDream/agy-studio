/** In-place live patcher for the Overview Panel Quota card (zero DOM churn). */
import { UI_AG_OV_SPINNING } from '../core/dom.mjs';

export function patchQuotaCardInPlace(card, {
  isQuotaSpinning, groups, featuredIndices, sortBuckets, bucketView,
  computeWindowElapsedPct, L, setLeafText, findOne, readAttr, writeAttr,
}) {
  if (!card) return;
  const refreshIcon = findOne(card, '[data-ag-ov-action="refresh-quota"] svg');
  if (refreshIcon?.classList) {
    refreshIcon.classList.toggle(UI_AG_OV_SPINNING, Boolean(isQuotaSpinning));
  }
  const boxes = card.querySelectorAll ? card.querySelectorAll('[data-ov-qkey]') : [];
  if (!boxes.length || !groups?.length || !featuredIndices?.length) return;
  const boxByKey = new Map();
  for (let i = 0; i < boxes.length; i++) {
    const k = readAttr(boxes[i], 'data-ov-qkey');
    if (k && !boxByKey.has(k)) boxByKey.set(k, boxes[i]);
  }
  for (let i = 0; i < featuredIndices.length; i++) {
    const grp = groups[featuredIndices[i]];
    if (!grp) continue;
    const buckets = sortBuckets(grp.buckets);
    for (let j = 0; j < buckets.length; j++) {
      const b = buckets[j];
      const qKey = `${grp.source || ''}:${grp.displayName}:${b.window || ''}`;
      const box = boxByKey.get(qKey);
      if (!box) continue;
      const v = bucketView(grp, b);
      const resetEl = findOne(box, '.ag-ov-reset-txt');
      if (resetEl && v.resetTxt) {
        if (setLeafText) setLeafText(resetEl, v.resetTxt);
        else if (resetEl.textContent !== v.resetTxt) resetEl.textContent = v.resetTxt;
      }
      const elapsedPct = computeWindowElapsedPct(b, v.usedRaw);
      if (elapsedPct !== null) {
        const pctStr = `${elapsedPct}%`;
        const trackEl = findOne(box, '.ag-ov-time-track');
        if (trackEl) {
          const title = L(`窗口时间已流逝 ${elapsedPct}%`, `Window elapsed ${elapsedPct}%`);
          if (readAttr(trackEl, 'title') !== title) writeAttr(trackEl, 'title', title);
        }
        const fillEl = findOne(box, '.ag-ov-time-fill');
        if (fillEl && fillEl.style.width !== pctStr) fillEl.style.width = pctStr;
        const cursorEl = findOne(box, '.ag-ov-time-cursor');
        if (cursorEl && cursorEl.style.left !== pctStr) cursorEl.style.left = pctStr;
      }
    }
  }
}
