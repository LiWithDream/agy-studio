/**
 * Canvas FX animation loop controller for `#agy-autonomy-pill` during active reviews.
 * Manages ResizeObserver sizing, reduced-motion / hidden-tab pausing, and rAF throttling.
 */
export function createAutonomyFxController({ studioPrefs, motionThemes, isDisposed } = {}) {
  let fxRaf = 0;
  let fxDelayTimer = 0;
  let fxRo = null;
  let fxActiveModel = '';
  let fxClock = 0;
  let fxFlow = 0;
  let fxLastTs = 0;
  let fxLastDrawTs = 0;
  let fxCanvas = null;
  let fxTickFn = null;
  let fxCachedW = 116;
  let fxCachedH = 28;
  let fxFrameCounter = 0;
  let fxMediaReduced = false;

  const disposedNow = () => Boolean(isDisposed?.());

  function isLightTheme() {
    if (typeof document !== 'object' || !document.documentElement) return false;
    const root = document.documentElement;
    if (root.getAttribute('data-ag-theme-mode') === 'dark') return false;
    if (root.classList.contains('dark')) return false;
    if (document.body?.classList?.contains('dark')) return false;
    return true;
  }

  function stopFxLoop() {
    if (fxDelayTimer) {
      clearTimeout(fxDelayTimer);
      fxDelayTimer = 0;
    }
    if (fxRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(fxRaf);
    }
    try {
      fxRo?.disconnect?.();
    } catch {}
    fxRo = null;
    fxRaf = 0;
    fxActiveModel = '';
    fxLastTs = 0;
    fxLastDrawTs = 0;
    fxCanvas = null;
    fxTickFn = null;
  }

  function paintFxFrame(canvas, model, measureRect = false) {
    if (disposedNow() || !canvas) return false;
    let mt = null;
    try {
      mt = typeof motionThemes === 'function' ? motionThemes() : motionThemes;
    } catch {
      mt = null;
    }
    if (!mt) return false;
    let ctx = null;
    try {
      ctx = canvas.getContext?.('2d') || null;
    } catch {
      ctx = null;
    }
    if (!ctx) return false;

    if (measureRect) {
      const parent = canvas.parentElement;
      const cw = parent?.clientWidth || canvas.clientWidth || 0;
      const ch = parent?.clientHeight || canvas.clientHeight || 0;
      if (cw > 0 && ch > 0) {
        fxCachedW = Math.round(cw);
        fxCachedH = Math.round(ch);
      } else {
        const rect = parent?.getBoundingClientRect?.() || canvas.getBoundingClientRect?.() || { width: 0, height: 0 };
        fxCachedW = rect.width > 0 ? Math.round(rect.width) : 116;
        fxCachedH = rect.height > 0 ? Math.round(rect.height) : 28;
      }
    }
    fxFrameCounter += 1;
    const w = fxCachedW;
    const h = fxCachedH;
    const dpr = Math.min((typeof window === 'object' && window.devicePixelRatio) || 1, 2);
    const pxW = Math.max(1, Math.round(w * dpr));
    const pxH = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== pxW) canvas.width = pxW;
    if (canvas.height !== pxH) canvas.height = pxH;
    if (typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const prefs = studioPrefs?.get?.() || {};
    const pal = mt.CLAUDE_PALETTES?.opus;
    const isLight = isLightTheme();
    if (model === 'codex' && typeof mt.paintCodexSlider === 'function') {
      mt.paintCodexSlider(ctx, w, h, fxFlow, fxClock, 0.78);
    } else if (typeof mt.paintClaudeSlider === 'function') {
      mt.paintClaudeSlider(ctx, pal, prefs.claudeTheme || 'matrix', w, h, fxFlow, fxClock, 0.76, { isLight });
    }
    return { mt, pal, prefs };
  }

  function startFxLoop(canvas, model) {
    if (disposedNow() || !canvas) return;
    const prefs = studioPrefs?.get?.() || {};
    const motionLevel = prefs.motionLevel || 'full';
    fxMediaReduced = Boolean(typeof window === 'object' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    const staticOnly = motionLevel === 'off' || fxMediaReduced;

    const isHidden = typeof document === 'object' && Boolean(document.hidden);
    if (fxCanvas === canvas && fxActiveModel === model && (fxRaf || fxDelayTimer || (fxTickFn && isHidden) || staticOnly)) {
      if (staticOnly) {
        if (fxRaf || fxDelayTimer || fxTickFn) stopFxLoop();
        paintFxFrame(canvas, model, true);
      }
      return;
    }

    stopFxLoop();
    fxFrameCounter = 0;
    const painted = paintFxFrame(canvas, model, true);
    if (!painted || staticOnly || typeof requestAnimationFrame !== 'function') return;

    fxCanvas = canvas;
    fxActiveModel = model;
    fxLastTs = 0;
    fxLastDrawTs = 0;

    if (typeof ResizeObserver === 'function') {
      try {
        fxRo = new ResizeObserver((entries) => {
          if (disposedNow() || fxCanvas !== canvas) return;
          const cr = entries?.[0]?.contentRect;
          if (cr && cr.width > 0 && cr.height > 0) {
            fxCachedW = Math.round(cr.width);
            fxCachedH = Math.round(cr.height);
          }
        });
        fxRo.observe(canvas.parentElement || canvas);
      } catch {
        fxRo = null;
      }
    }

    const scheduleNextFx = (waitMs) => {
      if (fxDelayTimer) {
        clearTimeout(fxDelayTimer);
        fxDelayTimer = 0;
      }
      fxRaf = 0;
      fxDelayTimer = setTimeout(() => {
        fxDelayTimer = 0;
        if (fxCanvas !== canvas) return;
        if (disposedNow() || !canvas.isConnected) {
          stopFxLoop();
          return;
        }
        if (typeof document === 'object' && document.hidden) {
          fxLastTs = 0;
          return;
        }
        if (!fxRaf) {
          fxRaf = requestAnimationFrame(tickFx);
        }
      }, Math.max(4, Math.ceil(waitMs)));
    };

    const tickFx = (ts) => {
      fxRaf = 0;
      if (fxCanvas !== canvas) return;
      if (disposedNow() || !canvas.isConnected) {
        stopFxLoop();
        return;
      }
      if (typeof document === 'object' && document.hidden) {
        fxLastTs = 0;
        return;
      }
      const curPrefs = studioPrefs?.get?.() || {};
      const curMotion = curPrefs.motionLevel || 'full';
      if (fxFrameCounter % 60 === 0) {
        fxMediaReduced = Boolean(typeof window === 'object' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
      }
      if (curMotion === 'off' || fxMediaReduced) {
        paintFxFrame(canvas, fxActiveModel, false);
        stopFxLoop();
        return;
      }
      const rootEl = typeof document === 'object' ? document.documentElement : null;
      const isLiteOrWin = Boolean(
        rootEl && (rootEl.getAttribute('data-agy-platform') === 'win32' || rootEl.getAttribute('data-agy-perf') === 'lite')
      );
      const minInterval = curMotion === 'reduced' || isLiteOrWin ? 48 : 33;
      const nowTs =
        typeof ts === 'number' && ts > 0
          ? ts
          : typeof performance === 'object' && typeof performance.now === 'function'
            ? performance.now()
            : Date.now();
      if (fxLastDrawTs > 0 && nowTs - fxLastDrawTs < minInterval) {
        scheduleNextFx(minInterval - (nowTs - fxLastDrawTs));
        return;
      }
      fxLastDrawTs = nowTs;
      const dt = fxLastTs > 0 ? Math.min(0.08, Math.max(0.001, (nowTs - fxLastTs) / 1000)) : 0.016;
      fxLastTs = nowTs;
      const slow = curMotion === 'reduced' ? 0.45 : 1;
      const speedMul = Number(painted.pal?.speedMul || 1);
      fxClock += dt * slow;
      fxFlow += dt * slow * speedMul;
      paintFxFrame(canvas, fxActiveModel, false);
      scheduleNextFx(minInterval);
    };
    fxTickFn = tickFx;
    if (typeof document === 'object' && document.hidden) {
      fxRaf = 0;
    } else {
      fxRaf = requestAnimationFrame(tickFx);
    }
  }

  const onVisibilityChange = () => {
    if (disposedNow()) return;
    if (document.hidden) {
      if (fxDelayTimer) {
        clearTimeout(fxDelayTimer);
        fxDelayTimer = 0;
      }
      if (fxRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(fxRaf);
        fxRaf = 0;
      }
      fxLastTs = 0;
      return;
    }
    if (fxCanvas && !fxCanvas.isConnected) {
      stopFxLoop();
      return;
    }
    if (fxCanvas && fxActiveModel && fxTickFn && !fxRaf && !fxDelayTimer && typeof requestAnimationFrame === 'function') {
      const curPrefs = studioPrefs?.get?.() || {};
      const curMotion = curPrefs.motionLevel || 'full';
      fxMediaReduced = Boolean(typeof window === 'object' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
      if (curMotion !== 'off' && !fxMediaReduced) {
        fxLastTs = 0;
        fxLastDrawTs = 0;
        fxRaf = requestAnimationFrame(fxTickFn);
      } else {
        paintFxFrame(fxCanvas, fxActiveModel, false);
        stopFxLoop();
      }
    }
  };

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  function dispose() {
    stopFxLoop();
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  }

  return {
    startFxLoop,
    stopFxLoop,
    dispose,
  };
}
