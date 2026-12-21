/** Conversation Overlay Scrollbar Track Clamp (MagaKernel-managed, zero extra MutationObserver). */
import { hasDocument, hasWindow, isArray, isCallable, isFiniteNumber, trimText } from '../core/env.mjs';
import { bindEvent, findAll, findOne, rectOf, unbindEvent, SEL_AUTOSCROLL_VIEWPORT } from '../core/dom.mjs';
import { createSplitSettleScheduler, getActiveSplitTransitionEl } from '../core/kernel.mjs';

const SEL_OVERLAY_SCROLLBAR_THUMB = '[data-testid="overlay-scrollbar-thumb"]';

const TRANSLATE_Y_RE = /(?:translate\(\s*0(?:px)?\s*,\s*(-?[\d.]+)(?:px)?\s*\)|translateY\(\s*(-?[\d.]+)(?:px)?\s*\))/;
const TRANSLATE_ZERO_RE = /^translate\(\s*0(?:px)?\s*\)$/;

function parseTranslateY(tf) {
  const s = trimText(tf), m = s.match(TRANSLATE_Y_RE);
  if (m) return Number.parseFloat(m[1] ?? m[2]);
  if (TRANSLATE_ZERO_RE.test(s)) return 0;
  return Number.NaN;
}

/**
 * Clamp a single vertical overlay scrollbar thumb and its active ScrollTimeline
 * keyframes within the actual rendered bounds of `track`.
 */
export function clampOverlayScrollbar(track, viewport, metrics = null, outMeta = null) {
  const thumb = findOne(track, SEL_OVERLAY_SCROLLBAR_THUMB);
  if (!thumb) return false;
  let trackH;
  if (metrics && isFiniteNumber(metrics.trackH)) { trackH = metrics.trackH; } else {
    const rectH = isCallable(track.getBoundingClientRect) ? rectOf(track).height : 0;
    trackH = Math.floor(track.clientHeight || rectH || 0);
  }
  if (trackH <= 0) return false;
  const ch = metrics && isFiniteNumber(metrics.ch) ? metrics.ch : Number(viewport?.clientHeight) || 0;
  const sh = metrics && isFiniteNumber(metrics.sh) ? metrics.sh : Number(viewport?.scrollHeight) || 0;
  const st = metrics && isFiniteNumber(metrics.st) ? metrics.st : Number(viewport?.scrollTop) || 0;
  const scrollable = ch > 0 && sh > ch + 1, minThumb = Math.min(28, trackH);
  let thumbH;
  if (scrollable) { thumbH = Math.min(trackH, Math.max(minThumb, Math.round((ch / sh) * trackH))); } else {
    const parsedH = Number.parseFloat(thumb.style?.height || '');
    thumbH = isFiniteNumber(parsedH) && parsedH > 0 ? Math.min(trackH, Math.max(minThumb, Math.round(parsedH))) : trackH;
  }
  const maxOffset = Math.max(0, trackH - thumbH), maxScroll = Math.max(1, sh - ch);
  const ratio = scrollable ? Math.min(1, Math.max(0, st / maxScroll)) : 0;
  const clampedY = Math.round(ratio * maxOffset), animMaxOffset = scrollable ? maxOffset : 0;
  const nextHeight = `${thumbH}px`, nextTransform = `translate(0px, ${clampedY}px)`;
  if (thumb.style.height !== nextHeight) thumb.style.height = nextHeight;
  if (thumb.style.transform !== nextTransform) thumb.style.transform = nextTransform;
  let hasSyncedScrollTimeline = false;
  const anims = isCallable(thumb.getAnimations) ? thumb.getAnimations() : null;
  if (isArray(anims) && anims.length > 0) {
    for (let i = 0; i < anims.length; i += 1) {
      const eff = anims[i]?.effect;
      if (!eff || !isCallable(eff.getKeyframes) || !isCallable(eff.setKeyframes)) continue;
      const kfs = eff.getKeyframes();
      if (!isArray(kfs) || kfs.length < 2) continue;
      const startY = parseTranslateY(kfs[0]?.transform);
      const endY = parseTranslateY(kfs[kfs.length - 1]?.transform);
      if (!isFiniteNumber(endY)) continue;
      if (!isFiniteNumber(startY) || Math.abs(startY) > 0.5 || Math.abs(endY - animMaxOffset) > 0.5) {
        eff.setKeyframes([ { transform: 'translate(0px, 0px)' }, { transform: `translate(0px, ${animMaxOffset}px)` }, ]);
      }
      hasSyncedScrollTimeline = true;
    }
  }
  if (outMeta && typeof outMeta === 'object') {
    outMeta.animMaxOffset = animMaxOffset;
    outMeta.hasSyncedScrollTimeline = hasSyncedScrollTimeline;
  }
  return true;
}

/**
 * Create the MagaKernel feature controller that keeps overlay scrollbars clamped
 * across scroll, pointer hover/drag, resize, and panel transitions.
 */
export function createScrollbarClampRuntime() {
  let disposed = false, resizeBound = false, deferredSyncAll = false;
  const deferredTracks = new Set(), bound = new Map();
  const splitSettle = createSplitSettleScheduler(() => {
    const runAll = deferredSyncAll, tracks = Array.from(deferredTracks);
    deferredSyncAll = false;
    deferredTracks.clear();
    if (runAll) { write(null, read()); return; }
    for (const tr of tracks) if (tr?.isConnected && bound.has(tr)) scheduleClamp(tr, true, false);
  }, () => disposed);

  function measureTrackHeight(track) {
    const ch = Number(track?.clientHeight) || 0;
    if (ch > 0) return Math.floor(ch);
    const rectH = isCallable(track?.getBoundingClientRect) ? rectOf(track).height : 0;
    return Math.floor(rectH || 0);
  }

  function snapshotEntryState(track, _viewport, metrics, entry, meta = null) {
    const thumb = findOne(track, SEL_OVERLAY_SCROLLBAR_THUMB);
    if (metrics.trackH > 0) entry.cachedTrackH = metrics.trackH;
    entry.dirtyGeometry = false;
    entry.lastGeom = {
      trackH: metrics.trackH, ch: metrics.ch, sh: metrics.sh, st: metrics.st,
      animMaxOffset: meta ? meta.animMaxOffset : entry.lastGeom?.animMaxOffset ?? 0,
      hasSyncedScrollTimeline: Boolean(meta ? meta.hasSyncedScrollTimeline : entry.lastGeom?.hasSyncedScrollTimeline),
      thumbH: thumb?.style?.height || '', thumbTf: thumb?.style?.transform || '',
    };
  }

  function canSkipClamp(entry, track, trackH, ch, sh, st) {
    const g = entry?.lastGeom;
    if (!g || entry.dirtyGeometry || trackH !== g.trackH || ch !== g.ch || sh !== g.sh) return false;
    const thumb = findOne(track, SEL_OVERLAY_SCROLLBAR_THUMB);
    if ((thumb?.style?.height || '') !== g.thumbH || (thumb?.style?.transform || '') !== g.thumbTf) return false;
    if (g.hasSyncedScrollTimeline) { g.st = st; return true; }
    return st === g.st;
  }

  function scheduleClamp(track, markDirty = false, deferDuringSplit = false) {
    const entry = bound.get(track);
    if (!entry || disposed) return;
    if (markDirty) { entry.dirtyGeometry = true; entry.cachedTrackH = 0; }
    if (deferDuringSplit) {
      const splitEl = getActiveSplitTransitionEl();
      if (splitEl) {
        deferredTracks.add(track);
        splitSettle.schedule(splitEl, 180, true);
        return;
      }
    }
    if (entry.scheduled) return;
    entry.scheduled = true;
    const run = () => {
      entry.scheduled = false;
      entry.rafId = 0;
      if (disposed || !track.isConnected || bound.get(track) !== entry) return;
      const trackH = !entry.dirtyGeometry && entry.cachedTrackH > 0 ? entry.cachedTrackH : measureTrackHeight(track);
      const ch = Number(entry.viewport?.clientHeight) || 0, sh = Number(entry.viewport?.scrollHeight) || 0;
      const st = Number(entry.viewport?.scrollTop) || 0;
      if (canSkipClamp(entry, track, trackH, ch, sh, st)) { return; }
      const metrics = { trackH, ch, sh, st };
      const meta = { animMaxOffset: 0, hasSyncedScrollTimeline: false };
      clampOverlayScrollbar(track, entry.viewport, metrics, meta);
      snapshotEntryState(track, entry.viewport, metrics, entry, meta);
    };
    if (typeof requestAnimationFrame === 'function') { entry.rafId = requestAnimationFrame(run); } else if (typeof queueMicrotask === 'function') { queueMicrotask(run); } else { Promise.resolve().then(run); }
  }

  function onWindowResize() {
    if (disposed) return;
    for (const [track] of bound) { if (track.isConnected) scheduleClamp(track, true, true); }
  }

  function ensureResizeBound() {
    if (resizeBound || disposed || !hasWindow() || !isCallable(window.addEventListener)) return;
    bindEvent(window, 'resize', onWindowResize, { passive: true });
    resizeBound = true;
  }

  function syncContentObserver(entry, viewport) {
    const resizeObs = entry?.resizeObs;
    if (!resizeObs) return;
    const nextContent = viewport?.firstElementChild || null;
    if (nextContent === entry.observedContent) return;
    if (entry.observedContent && isCallable(resizeObs.unobserve)) { resizeObs.unobserve(entry.observedContent); }
    entry.observedContent = nextContent;
    if (nextContent && isCallable(resizeObs.observe)) { resizeObs.observe(nextContent); }
  }

  function unbindTrack(track) {
    const entry = bound.get(track);
    if (!entry) return;
    entry.scheduled = false;
    if (entry.rafId && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(entry.rafId); entry.rafId = 0; }
    entry.cleanup();
    deferredTracks.delete(track);
    bound.delete(track);
  }

  function bindPair(track, viewport) {
    if (!track || !viewport || disposed) return;
    const prev = bound.get(track);
    if (prev) { if (prev.viewport === viewport) { syncContentObserver(prev, viewport); return; } unbindTrack(track); }
    const onEvent = () => scheduleClamp(track, false, false);
    const onGeometryEvent = () => scheduleClamp(track, true, false);
    const onResizeEvent = () => scheduleClamp(track, true, true);
    // Ignore child-to-child pointerover bubbles inside the viewport so hovering text spans does zero work.
    const onViewportPointerOver = (ev) => {
      if (ev?.relatedTarget && viewport.contains?.(ev.relatedTarget)) return;
      scheduleClamp(track, false);
    };
    const trackEvents = ['pointerdown', 'pointermove', 'pointerup'];
    const vpEvents = ['scroll'];
    for (const ev of trackEvents) track.addEventListener?.(ev, onEvent, { passive: true });
    for (const ev of vpEvents) viewport.addEventListener?.(ev, onEvent, { passive: true });
    track.addEventListener?.('pointerenter', onGeometryEvent, { passive: true });
    viewport.addEventListener?.('pointerenter', onGeometryEvent, { passive: true });
    viewport.addEventListener?.('pointerover', onViewportPointerOver, { passive: true });
    let resizeObs = null;
    const observedContent = viewport.firstElementChild || null;
    if (typeof ResizeObserver === 'function') {
      resizeObs = new ResizeObserver(onResizeEvent);
      resizeObs.observe?.(track);
      resizeObs.observe?.(viewport);
      if (observedContent) resizeObs.observe?.(observedContent);
    }

    const cleanup = () => {
      for (const ev of trackEvents) unbindEvent(track, ev, onEvent);
      for (const ev of vpEvents) unbindEvent(viewport, ev, onEvent);
      unbindEvent(track, 'pointerenter', onGeometryEvent);
      unbindEvent(viewport, 'pointerenter', onGeometryEvent);
      unbindEvent(viewport, 'pointerover', onViewportPointerOver);
      resizeObs?.disconnect?.();
      resizeObs = null;
    };
    bound.set(track, {
      viewport, scheduled: false, rafId: 0, dirtyGeometry: true, cachedTrackH: 0, lastGeom: null, resizeObs,
      observedContent, cleanup,
    });
    ensureResizeBound();
  }

  function read(snapshot = null) {
    if (disposed || !hasDocument()) return [];
    if (snapshot?.splitAnimating) return null;
    const tracks =
      findAll(document, '[data-autoscroll-overlay-host] > [data-testid="overlay-scrollbar"][data-orientation="vertical"]' ) || [];
    const pairs = [];
    for (let i = 0; i < tracks.length; i += 1) {
      const track = tracks[i];
      const viewport = findOne(track?.parentElement, SEL_AUTOSCROLL_VIEWPORT) || null;
      if (!track || !viewport) continue;
      const existing = bound.get(track);
      const trackH =
        existing && !existing.dirtyGeometry && existing.cachedTrackH > 0 ? existing.cachedTrackH : measureTrackHeight(track);
      const ch = Number(viewport.clientHeight) || 0, sh = Number(viewport.scrollHeight) || 0;
      const st = Number(viewport.scrollTop) || 0;
      pairs.push({ track, viewport, trackH, ch, sh, st });
    }
    return pairs;
  }

  function write(snapshot, pairs = read(snapshot)) {
    if (disposed) return;
    if (pairs === null && snapshot?.splitAnimating) {
      for (const [track, entry] of bound) { entry.dirtyGeometry = true; entry.cachedTrackH = 0; deferredTracks.add(track); }
      deferredSyncAll = true;
      splitSettle.schedule(snapshot.auxSplit || getActiveSplitTransitionEl(), 180, true);
      return;
    }
    const activeSet = new Set();
    if (isArray(pairs)) {
      for (const entry of pairs) {
        const { track, viewport } = entry || {};
        if (!track || !viewport) continue;
        activeSet.add(track);
        bindPair(track, viewport);
        const metrics = isFiniteNumber(entry.trackH) && isFiniteNumber(entry.ch) && isFiniteNumber(entry.sh) && isFiniteNumber(entry.st)
          ? { trackH: entry.trackH, ch: entry.ch, sh: entry.sh, st: entry.st }
          : null;
        const boundEntry = bound.get(track);
        if (boundEntry && metrics && canSkipClamp(boundEntry, track, metrics.trackH, metrics.ch, metrics.sh, metrics.st)) continue;
        const meta = { animMaxOffset: 0, hasSyncedScrollTimeline: false };
        clampOverlayScrollbar(track, viewport, metrics, meta);
        if (boundEntry && metrics) snapshotEntryState(track, viewport, metrics, boundEntry, meta);
      }
    }
    for (const [track] of bound) if (!activeSet.has(track) || !track.isConnected) unbindTrack(track);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    splitSettle.clear();
    deferredSyncAll = false;
    deferredTracks.clear();
    for (const [track] of Array.from(bound)) unbindTrack(track);
    bound.clear();
    if (resizeBound && hasWindow() && isCallable(window.removeEventListener)) { unbindEvent(window, 'resize', onWindowResize); }
    resizeBound = false;
  }

  return {
    topics: ['stream', 'composer', 'overview', 'subagent', 'route'], read, write,
    sync: (snapshot) => write(snapshot, read()), dispose,
  };
}
