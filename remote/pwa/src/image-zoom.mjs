/**
 * AGY Studio Remote PWA — Mobile Gallery Image Zoom & Pan Controller
 * Supports focal-point 2-finger pinch zoom (1x–5x), zoomed 1-finger pan with
 * rubber-band bounds & flick inertia, double-tap focal zoom, desktop wheel/drag,
 * and floating zoom step controls.
 * Strict invariant: Pure CSSOM (transform/transition only), zero inline style strings.
 */

const MIN_SCALE = 1;
const MAX_SCALE = 5;
const DOUBLE_TAP_SCALE = 2.5;
const STEP_FACTOR = 1.45;
const DOUBLE_TAP_MS = 280;
const DOUBLE_TAP_DIST_PX = 32;
const SPRING_TRANSITION = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const dist2 = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const rubberBand = (v, lo, hi, factor = 0.32) => (v < lo ? lo - (lo - v) * factor : v > hi ? hi + (v - hi) * factor : v);

/**
 * Attach native-gallery zoom & pan gestures to an image preview stage.
 * @returns {{ setTransform, zoomTo, zoomBy, reset, toggleZoom, getState, destroy }}
 */
export function bindImageZoomGestures({
  box,
  stage,
  imgEl,
  zoomLabelBtn = null,
  zoomOutBtn = null,
  zoomInBtn = null,
  minScale = MIN_SCALE,
  maxScale = MAX_SCALE,
  doubleTapScale = DOUBLE_TAP_SCALE,
  onStateChange = null,
} = {}) {
  if (!box || !stage || !imgEl) {
    return {
      setTransform() {},
      zoomTo() {},
      zoomBy() {},
      reset() {},
      toggleZoom() {},
      getState: () => ({ scale: 1, tx: 0, ty: 0, zoomed: false }),
      destroy() {},
    };
  }

  let scale = 1;
  let tx = 0;
  let ty = 0;

  // Touch gesture state
  let mode = 'idle'; // 'idle' | 'pan' | 'pinch'
  let pinchStartDist = 0;
  let pinchStartScale = 1;
  let pinchImgX = 0;
  let pinchImgY = 0;
  let panStartX = 0;
  let panStartY = 0;
  let panStartTx = 0;
  let panStartTy = 0;
  let lastMoveX = 0;
  let lastMoveY = 0;
  let lastMoveAt = 0;
  let velX = 0;
  let velY = 0;
  let touchStartAt = 0;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchMoved = false;
  let hadMultiTouch = false;
  let lastTapAt = 0;
  let lastTapX = 0;
  let lastTapY = 0;
  let lastTouchEndAt = 0;

  // Mouse drag state (desktop)
  let mouseDown = false;
  let mouseMoved = false;
  let mouseStartX = 0;
  let mouseStartY = 0;
  let mouseStartTx = 0;
  let mouseStartTy = 0;
  let suppressClickUntil = 0;
  let lastClickAt = 0;

  function getStageMetrics() {
    const rect = stage.getBoundingClientRect?.() || { left: 0, top: 0, width: 0, height: 0 };
    const stageW = Number(stage.clientWidth || rect.width || 0);
    const stageH = Number(stage.clientHeight || rect.height || 0);
    const baseW = Number(imgEl.offsetWidth || imgEl.clientWidth || 0);
    const baseH = Number(imgEl.offsetHeight || imgEl.clientHeight || 0);
    return {
      cx: rect.left + stageW / 2,
      cy: rect.top + stageH / 2,
      stageW,
      stageH,
      baseW,
      baseH,
    };
  }

  function getPanBounds(s, m = getStageMetrics()) {
    if (s <= minScale + 0.001) return { maxTx: 0, maxTy: 0, hasLayout: true };
    if (m.stageW <= 0 || m.stageH <= 0 || m.baseW <= 0 || m.baseH <= 0) {
      return { maxTx: Infinity, maxTy: Infinity, hasLayout: false };
    }
    return {
      maxTx: Math.max(0, (m.baseW * s - m.stageW) / 2),
      maxTy: Math.max(0, (m.baseH * s - m.stageH) / 2),
      hasLayout: true,
    };
  }

  function clampPan(nextTx, nextTy, s, { elastic = false } = {}) {
    if (s <= minScale + 0.001) return { tx: 0, ty: 0 };
    const { maxTx, maxTy, hasLayout } = getPanBounds(s);
    if (!hasLayout) return { tx: nextTx, ty: nextTy };
    if (elastic) {
      return {
        tx: rubberBand(nextTx, -maxTx, maxTx, 0.3),
        ty: rubberBand(nextTy, -maxTy, maxTy, 0.3),
      };
    }
    return {
      tx: clamp(nextTx, -maxTx, maxTx),
      ty: clamp(nextTy, -maxTy, maxTy),
    };
  }

  function syncUi(animate = false) {
    const zoomed = scale > minScale + 0.02;
    box.classList.toggle('is-zoomed', zoomed);
    box.classList.toggle('is-pinching', mode === 'pinch');
    box.classList.toggle('is-panning', mode === 'pan' || mouseDown);
    imgEl.style.transition = animate ? SPRING_TRANSITION : 'none';
    if (!zoomed && Math.abs(scale - 1) < 0.002 && Math.abs(tx) < 0.2 && Math.abs(ty) < 0.2) {
      imgEl.style.transform = '';
    } else {
      imgEl.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${scale.toFixed(4)})`;
    }
    const pct = Math.round(scale * 100);
    if (zoomLabelBtn) {
      zoomLabelBtn.textContent = zoomed ? `${pct}% · 还原` : `${pct}%`;
      zoomLabelBtn.setAttribute('aria-label', zoomed ? `当前 ${pct}%，点击还原图片大小` : `当前 ${pct}%，点击切换缩放`);
    }
    if (zoomOutBtn) zoomOutBtn.disabled = scale <= minScale + 0.01;
    if (zoomInBtn) zoomInBtn.disabled = scale >= maxScale - 0.01;
    onStateChange?.({ scale, tx, ty, zoomed });
  }

  function setTransform(nextScale, nextTx, nextTy, { animate = false, elastic = false } = {}) {
    const clampedScale = elastic
      ? nextScale < minScale
        ? Math.max(0.72, minScale - (minScale - nextScale) * 0.35)
        : nextScale > maxScale
          ? Math.min(maxScale + 1, maxScale + (nextScale - maxScale) * 0.25)
          : nextScale
      : clamp(nextScale, minScale, maxScale);
    scale = clampedScale;
    if (!elastic && scale <= minScale + 0.02) {
      scale = minScale;
      tx = 0;
      ty = 0;
    } else {
      const p = clampPan(nextTx, nextTy, scale, { elastic });
      tx = p.tx;
      ty = p.ty;
    }
    syncUi(animate);
  }

  function zoomTo(targetScale, { clientX = null, clientY = null, animate = true } = {}) {
    const nextS = clamp(Number(targetScale) || minScale, minScale, maxScale);
    if (nextS <= minScale + 0.02) {
      setTransform(minScale, 0, 0, { animate });
      return;
    }
    const m = getStageMetrics();
    const hasPoint = Number.isFinite(Number(clientX)) && Number.isFinite(Number(clientY)) && m.stageW > 0 && m.stageH > 0;
    const px = hasPoint ? Number(clientX) - m.cx : 0;
    const py = hasPoint ? Number(clientY) - m.cy : 0;
    const ix = (px - tx) / scale;
    const iy = (py - ty) / scale;
    setTransform(nextS, px - ix * nextS, py - iy * nextS, { animate });
  }

  function zoomBy(factor, opts = {}) {
    const next = scale * factor;
    if (factor < 1 && next <= minScale + 0.1) {
      reset(opts);
      return;
    }
    zoomTo(next, opts);
  }

  function reset({ animate = true } = {}) {
    setTransform(minScale, 0, 0, { animate });
  }

  function toggleZoom(ev = null) {
    const zoomed = scale > minScale + 0.05;
    if (zoomed) {
      reset({ animate: true });
      return;
    }
    const clientX = Number.isFinite(Number(ev?.clientX)) ? Number(ev.clientX) : null;
    const clientY = Number.isFinite(Number(ev?.clientY)) ? Number(ev.clientY) : null;
    zoomTo(doubleTapScale, { clientX, clientY, animate: true });
  }

  function beginPinch(t0, t1) {
    const m = getStageMetrics();
    const mx = (t0.clientX + t1.clientX) / 2;
    const my = (t0.clientY + t1.clientY) / 2;
    const px = mx - m.cx;
    const py = my - m.cy;
    mode = 'pinch';
    hadMultiTouch = true;
    touchMoved = true;
    pinchStartDist = Math.max(8, dist2(t0.clientX, t0.clientY, t1.clientX, t1.clientY));
    pinchStartScale = scale;
    pinchImgX = (px - tx) / scale;
    pinchImgY = (py - ty) / scale;
    syncUi(false);
  }

  function beginTouchPan(t) {
    mode = 'pan';
    panStartX = lastMoveX = t.clientX;
    panStartY = lastMoveY = t.clientY;
    panStartTx = tx;
    panStartTy = ty;
    lastMoveAt = Date.now();
    velX = 0;
    velY = 0;
    syncUi(false);
  }

  const onTouchStart = (ev) => {
    const touches = ev?.touches;
    if (!touches || touches.length === 0) return;
    if (touches.length >= 2) {
      if (ev.cancelable) ev.preventDefault?.();
      beginPinch(touches[0], touches[1]);
      return;
    }
    const t = touches[0];
    hadMultiTouch = false;
    touchMoved = false;
    touchStartAt = Date.now();
    touchStartX = t.clientX;
    touchStartY = t.clientY;
    if (scale > minScale + 0.02) {
      beginTouchPan(t);
    } else {
      mode = 'idle';
    }
  };

  const onTouchMove = (ev) => {
    const touches = ev?.touches;
    if (!touches || touches.length === 0) return;
    if (touches.length >= 2) {
      if (ev.cancelable) ev.preventDefault?.();
      ev.stopPropagation?.();
      if (mode !== 'pinch') {
        beginPinch(touches[0], touches[1]);
        return;
      }
      const m = getStageMetrics();
      const mx = (touches[0].clientX + touches[1].clientX) / 2;
      const my = (touches[0].clientY + touches[1].clientY) / 2;
      const d = Math.max(8, dist2(touches[0].clientX, touches[0].clientY, touches[1].clientX, touches[1].clientY));
      const rawScale = pinchStartScale * (d / pinchStartDist);
      const px = mx - m.cx;
      const py = my - m.cy;
      const effectiveS =
        rawScale < minScale
          ? Math.max(0.72, minScale - (minScale - rawScale) * 0.35)
          : rawScale > maxScale
            ? Math.min(maxScale + 1, maxScale + (rawScale - maxScale) * 0.25)
            : rawScale;
      setTransform(rawScale, px - pinchImgX * effectiveS, py - pinchImgY * effectiveS, { animate: false, elastic: true });
      return;
    }

    const t = touches[0];
    if (dist2(touchStartX, touchStartY, t.clientX, t.clientY) > 10) touchMoved = true;
    if (mode === 'pan' && scale > minScale + 0.02) {
      if (ev.cancelable) ev.preventDefault?.();
      ev.stopPropagation?.();
      const now = Date.now();
      const dt = Math.max(1, now - lastMoveAt);
      const stepX = t.clientX - lastMoveX;
      const stepY = t.clientY - lastMoveY;
      velX = velX * 0.45 + (stepX / dt) * 0.55;
      velY = velY * 0.45 + (stepY / dt) * 0.55;
      lastMoveX = t.clientX;
      lastMoveY = t.clientY;
      lastMoveAt = now;
      setTransform(scale, panStartTx + (t.clientX - panStartX), panStartTy + (t.clientY - panStartY), {
        animate: false,
        elastic: true,
      });
    }
  };

  const onTouchEnd = (ev) => {
    const touches = ev?.touches;
    const remaining = touches ? touches.length : 0;
    lastTouchEndAt = Date.now();

    // 2 fingers -> 1 finger: smoothly hand off to pan without jump
    if (remaining === 1 && mode === 'pinch') {
      ev.stopPropagation?.();
      if (scale > minScale + 0.02) {
        beginTouchPan(touches[0]);
      } else {
        mode = 'idle';
        syncUi(false);
      }
      return;
    }

    if (remaining >= 2) {
      beginPinch(touches[0], touches[1]);
      return;
    }

    const prevMode = mode;
    mode = 'idle';

    if (prevMode === 'pinch') {
      ev.stopPropagation?.();
      if (scale <= minScale + 0.05) {
        setTransform(minScale, 0, 0, { animate: true });
      } else {
        setTransform(clamp(scale, minScale, maxScale), tx, ty, { animate: true });
      }
      return;
    }

    if (prevMode === 'pan' && touchMoved) {
      ev.stopPropagation?.();
      const stale = Date.now() - lastMoveAt > 90;
      const glideTx = stale ? tx : tx + clamp(velX * 140, -240, 240);
      const glideTy = stale ? ty : ty + clamp(velY * 140, -240, 240);
      setTransform(scale, glideTx, glideTy, { animate: true });
      return;
    }

    // Detect clean single-finger double-tap to zoom at focal point
    const ct = ev?.changedTouches?.[0];
    if (ev?.type === 'touchend' && !hadMultiTouch && !touchMoved && ct && Date.now() - touchStartAt < 280) {
      const now = Date.now();
      if (now - lastTapAt <= DOUBLE_TAP_MS && dist2(lastTapX, lastTapY, ct.clientX, ct.clientY) <= DOUBLE_TAP_DIST_PX) {
        lastTapAt = 0;
        ev.stopPropagation?.();
        if (ev.cancelable) ev.preventDefault?.();
        toggleZoom({ clientX: ct.clientX, clientY: ct.clientY });
      } else {
        lastTapAt = now;
        lastTapX = ct.clientX;
        lastTapY = ct.clientY;
        syncUi(false);
      }
      return;
    }

    syncUi(false);
  };

  // Desktop wheel zoom (cursor focal-point anchored; supports trackpad Ctrl+wheel and normal wheel)
  const onWheel = (ev) => {
    const dy = Number(ev?.deltaY || 0);
    if (!dy) return;
    if (ev.cancelable) ev.preventDefault?.();
    ev.stopPropagation?.();
    const factor = Math.exp(-dy * (ev.ctrlKey ? 0.01 : 0.0026));
    const next = scale * factor;
    if (next <= minScale + 0.02) {
      setTransform(minScale, 0, 0, { animate: false });
      return;
    }
    zoomTo(next, { clientX: ev.clientX, clientY: ev.clientY, animate: false });
  };

  // Desktop mouse drag pan when zoomed
  const onWindowMouseMove = (ev) => {
    if (!mouseDown) return;
    const dx = ev.clientX - mouseStartX;
    const dy = ev.clientY - mouseStartY;
    if (Math.hypot(dx, dy) > 4) mouseMoved = true;
    setTransform(scale, mouseStartTx + dx, mouseStartTy + dy, { animate: false, elastic: true });
  };

  const onWindowMouseUp = () => {
    if (!mouseDown) return;
    mouseDown = false;
    window.removeEventListener('mousemove', onWindowMouseMove);
    window.removeEventListener('mouseup', onWindowMouseUp);
    if (mouseMoved) {
      suppressClickUntil = Date.now() + 260;
      setTransform(scale, tx, ty, { animate: true });
    } else {
      syncUi(false);
    }
  };

  const onMouseDown = (ev) => {
    if (ev?.button !== 0 || scale <= minScale + 0.02) return;
    if (ev.cancelable) ev.preventDefault?.();
    ev.stopPropagation?.();
    mouseDown = true;
    mouseMoved = false;
    mouseStartX = ev.clientX;
    mouseStartY = ev.clientY;
    mouseStartTx = tx;
    mouseStartTy = ty;
    syncUi(false);
    if (typeof window !== 'undefined') {
      window.addEventListener('mousemove', onWindowMouseMove);
      window.addEventListener('mouseup', onWindowMouseUp);
    }
  };

  // Desktop / programmatic click & dblclick (ignores synthetic post-touch click & post-drag click)
  const onImgClick = (ev) => {
    const now = Date.now();
    if (now - lastTouchEndAt < 450 || now < suppressClickUntil) return;
    if ((ev?.type === 'dblclick' || (ev?.type === 'click' && ev.detail >= 2)) && now - lastClickAt < 280) return;
    lastClickAt = now;
    toggleZoom(ev);
  };

  const preventGesture = (ev) => {
    if (ev?.cancelable) ev.preventDefault?.();
  };

  stage.addEventListener('touchstart', onTouchStart, { passive: false });
  stage.addEventListener('touchmove', onTouchMove, { passive: false });
  stage.addEventListener('touchend', onTouchEnd, { passive: false });
  stage.addEventListener('touchcancel', onTouchEnd, { passive: true });
  stage.addEventListener('wheel', onWheel, { passive: false });
  stage.addEventListener('mousedown', onMouseDown);
  stage.addEventListener('gesturestart', preventGesture, { passive: false });
  stage.addEventListener('gesturechange', preventGesture, { passive: false });
  imgEl.addEventListener('click', onImgClick);
  imgEl.addEventListener('dblclick', onImgClick);

  const onZoomLabelClick = (ev) => {
    ev?.stopPropagation?.();
    toggleZoom(null);
  };
  const onZoomOutClick = (ev) => {
    ev?.stopPropagation?.();
    zoomBy(1 / STEP_FACTOR, { animate: true });
  };
  const onZoomInClick = (ev) => {
    ev?.stopPropagation?.();
    zoomBy(STEP_FACTOR, { animate: true });
  };

  zoomLabelBtn?.addEventListener?.('click', onZoomLabelClick);
  zoomOutBtn?.addEventListener?.('click', onZoomOutClick);
  zoomInBtn?.addEventListener?.('click', onZoomInClick);

  syncUi(false);

  return {
    setTransform,
    zoomTo,
    zoomBy,
    reset,
    toggleZoom,
    getState: () => ({ scale, tx, ty, zoomed: scale > minScale + 0.02 }),
    destroy() {
      if (typeof window !== 'undefined') {
        window.removeEventListener('mousemove', onWindowMouseMove);
        window.removeEventListener('mouseup', onWindowMouseUp);
      }
      stage.removeEventListener('touchstart', onTouchStart);
      stage.removeEventListener('touchmove', onTouchMove);
      stage.removeEventListener('touchend', onTouchEnd);
      stage.removeEventListener('touchcancel', onTouchEnd);
      stage.removeEventListener('wheel', onWheel);
      stage.removeEventListener('mousedown', onMouseDown);
      stage.removeEventListener('gesturestart', preventGesture);
      stage.removeEventListener('gesturechange', preventGesture);
      imgEl.removeEventListener('click', onImgClick);
      imgEl.removeEventListener('dblclick', onImgClick);
      zoomLabelBtn?.removeEventListener?.('click', onZoomLabelClick);
      zoomOutBtn?.removeEventListener?.('click', onZoomOutClick);
      zoomInBtn?.removeEventListener?.('click', onZoomInClick);
    },
  };
}
