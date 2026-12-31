/* Agent Workbench — Interactive Image Lightbox (PC & Mobile: Gallery / Zoom / Pinch / Native Trackpad / Pan) */
(function () {
  "use strict";

  const MIN_SCALE = 0.5, MAX_SCALE = 5, DOUBLE_TAP_SCALE = 2.2;
  const ZOOM_STEPS = Object.freeze([0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 5]);
  const DRAG_THRESHOLD_PX = 5, DOUBLE_TAP_MS = 300, DOUBLE_TAP_DIST_PX = 28, ANIM_MS = 180;
  const SWIPE_MIN_PX = 56, SWIPE_RATIO = 1.3, NATIVE_DEDUPE_MS = 150;

  const SVG_MINUS = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>';
  const SVG_PLUS = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>';
  const SVG_CLOSE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  const SVG_PREV = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>';
  const SVG_NEXT = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>';

  const isFiniteNum = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));

  function clampScale(scale) {
    const n = Number(scale);
    return Number.isFinite(n) ? Math.min(MAX_SCALE, Math.max(MIN_SCALE, n)) : 1;
  }

  function stepScale(currentScale, direction) {
    const cur = clampScale(currentScale);
    if (direction === 0) return 1;
    if (direction > 0) {
      for (let i = 0; i < ZOOM_STEPS.length; i += 1) if (ZOOM_STEPS[i] > cur + 0.001) return ZOOM_STEPS[i];
      return MAX_SCALE;
    }
    for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) if (ZOOM_STEPS[i] < cur - 0.001) return ZOOM_STEPS[i];
    return MIN_SCALE;
  }

  function clampPan(tx, ty, scale, baseW, baseH, stageW, stageH) {
    const s = clampScale(scale);
    const rx = Number.isFinite(Number(tx)) ? Number(tx) : 0;
    const ry = Number.isFinite(Number(ty)) ? Number(ty) : 0;
    if (!(baseW > 0 && baseH > 0 && stageW > 0 && stageH > 0)) return { tx: 0, ty: 0 };
    const maxX = Math.max(0, (baseW * s - stageW) / 2);
    const maxY = Math.max(0, (baseH * s - stageH) / 2);
    return { tx: Math.min(maxX, Math.max(-maxX, rx)) || 0, ty: Math.min(maxY, Math.max(-maxY, ry)) || 0 };
  }

  function zoomAtPoint({ scale, tx, ty, nextScale, clientX, clientY, stageRect, baseW, baseH }) {
    const cur = clampScale(scale), target = clampScale(nextScale);
    const sw = Number(stageRect?.width) || 0, sh = Number(stageRect?.height) || 0;
    const cx = (Number(stageRect?.left) || 0) + sw / 2, cy = (Number(stageRect?.top) || 0) + sh / 2;
    const px = Number.isFinite(Number(clientX)) ? Number(clientX) - cx : 0;
    const py = Number.isFinite(Number(clientY)) ? Number(clientY) - cy : 0;
    const lx = (px - (Number(tx) || 0)) / cur, ly = (py - (Number(ty) || 0)) / cur;
    const c = clampPan(px - lx * target, py - ly * target, target, baseW, baseH, sw, sh);
    return { scale: target, tx: c.tx, ty: c.ty };
  }

  function calcPinchTransform({
    startScale, startTx, startTy, startMidX, startMidY, startDist,
    curMidX, curMidY, curDist, stageRect, baseW, baseH,
  }) {
    const cur = clampScale(startScale);
    const sw = Number(stageRect?.width) || 0, sh = Number(stageRect?.height) || 0;
    if (!(startDist > 0 && curDist > 0)) {
      const safe = clampPan(startTx, startTy, cur, baseW, baseH, sw, sh);
      return { scale: cur, tx: safe.tx, ty: safe.ty };
    }
    const target = clampScale(cur * (curDist / startDist));
    const cx = (Number(stageRect?.left) || 0) + sw / 2, cy = (Number(stageRect?.top) || 0) + sh / 2;
    const lx = (startMidX - cx - (Number(startTx) || 0)) / cur;
    const ly = (startMidY - cy - (Number(startTy) || 0)) / cur;
    const c = clampPan(curMidX - cx - lx * target, curMidY - cy - ly * target, target, baseW, baseH, sw, sh);
    return { scale: target, tx: c.tx, ty: c.ty };
  }

  function normalizeWheelFactor(ev) {
    const rawY = Number(ev?.deltaY) || 0;
    if (rawY === 0) return 1;
    const modeScale = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? 100 : 1;
    return Math.min(2, Math.max(0.5, Math.exp(-rawY * modeScale * (ev.ctrlKey ? 0.012 : 0.0028))));
  }

  function normalizeGallery(url, name, opts) {
    const label = name || "图片预览", rawItems = Array.isArray(opts?.items) ? opts.items : [], items = [];
    for (let i = 0; i < rawItems.length; i += 1) {
      const it = rawItems[i];
      if (!it || !it.url) continue;
      const u = String(it.url);
      items.push({ url: u, name: String(it.name || (u === url ? label : "图片预览")), isQr: Boolean(it.isQr) });
    }
    if (!items.length) return { items: [{ url: String(url), name: label, isQr: Boolean(opts?.isQr) }], index: 0 };
    if (isFiniteNum(opts?.index) && Number.isInteger(Number(opts.index))) {
      return { items, index: Math.min(items.length - 1, Math.max(0, Number(opts.index))) };
    }
    const found = items.findIndex((it) => it.url === url);
    return { items, index: found >= 0 ? found : 0 };
  }

  function createController({ doc = typeof document !== "undefined" ? document : null, win = typeof window !== "undefined" ? window : null } = {}) {
    let lb = null, stage = null, img = null, titleEl = null, counterEl = null;
    let btnOut = null, btnReset = null, btnIn = null, btnPrev = null, btnNext = null;
    let state = { scale: 1, tx: 0, ty: 0 }, gallery = [], currentIndex = 0;
    let animTimer = null, mouseDrag = null, pinch = null, singleTouch = null;
    let lastTap = { time: 0, x: 0, y: 0 }, lastTouchAt = 0, gestureStartScale = null, lastNativeMagnifyAt = 0;
    const preloaded = new Set();

    const isOpen = () => Boolean(lb && !lb.classList.contains("hidden"));
    const isRecentNativeMagnify = () => lastNativeMagnifyAt > 0 && Date.now() - lastNativeMagnifyAt < NATIVE_DEDUPE_MS;

    function getStageRect() {
      const r = stage?.getBoundingClientRect?.();
      if (r && (r.width > 0 || r.height > 0)) return r;
      return { left: 0, top: 0, width: Number(win?.innerWidth) || 0, height: Number(win?.innerHeight) || 0 };
    }

    const resolveAnchor = (cx, cy, sr = getStageRect()) => ({
      x: isFiniteNum(cx) ? Number(cx) : sr.left + sr.width / 2,
      y: isFiniteNum(cy) ? Number(cy) : sr.top + sr.height / 2,
    });

    function getBaseSize() {
      if (!img) return { w: 0, h: 0 };
      const ow = Number(img.offsetWidth) || 0, oh = Number(img.offsetHeight) || 0;
      if (ow > 0 && oh > 0) return { w: ow, h: oh };
      const r = img.getBoundingClientRect?.();
      if (r && r.width > 0 && r.height > 0) { const div = state.scale || 1; return { w: r.width / div, h: r.height / div }; }
      return { w: Number(img.naturalWidth) || 0, h: Number(img.naturalHeight) || 0 };
    }

    function setAnimating(on) {
      if (animTimer) { clearTimeout(animTimer); animTimer = null; }
      if (!img) return;
      img.classList.toggle("is-animating", Boolean(on));
      if (on) animTimer = setTimeout(() => { animTimer = null; img?.classList.remove("is-animating"); }, ANIM_MS);
    }

    function syncGalleryUi() {
      const total = gallery.length, multi = total > 1;
      if (counterEl) { counterEl.classList.toggle("hidden", !multi); counterEl.textContent = multi ? `${currentIndex + 1} / ${total}` : ""; }
      if (btnPrev) { btnPrev.classList.toggle("hidden", !multi); btnPrev.disabled = !multi || currentIndex <= 0; }
      if (btnNext) { btnNext.classList.toggle("hidden", !multi); btnNext.disabled = !multi || currentIndex >= total - 1; }
    }

    function syncView({ animate = false } = {}) {
      if (!img || !stage) return;
      setAnimating(animate);
      const { scale, tx, ty } = state;
      img.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
      stage.classList.toggle("is-zoomed", scale > 1.001);
      if (btnReset) btnReset.textContent = `${Math.round(scale * 100)}%`;
      if (btnOut) btnOut.disabled = scale <= MIN_SCALE + 0.001;
      if (btnIn) btnIn.disabled = scale >= MAX_SCALE - 0.001;
    }

    const applyState = (next, { animate = false } = {}) => {
      state = { scale: clampScale(next.scale), tx: Number(next.tx) || 0, ty: Number(next.ty) || 0 };
      syncView({ animate });
    };
    const resetZoom = ({ animate = true } = {}) => applyState({ scale: 1, tx: 0, ty: 0 }, { animate });
    const zoomAt = (nextScale, cx, cy, { animate = false } = {}) => {
      const sr = getStageRect(), base = getBaseSize(), pt = resolveAnchor(cx, cy, sr);
      applyState(zoomAtPoint({ scale: state.scale, tx: state.tx, ty: state.ty, nextScale, clientX: pt.x, clientY: pt.y, stageRect: sr, baseW: base.w, baseH: base.h }), { animate });
    };
    const zoomStep = (direction, { animate = true } = {}) => {
      const nextScale = stepScale(state.scale, direction);
      if (Math.abs(nextScale - state.scale) >= 0.001) zoomAt(nextScale, undefined, undefined, { animate });
    };
    const toggleDoubleZoom = (cx, cy) => (state.scale > 1.05 ? resetZoom({ animate: true }) : zoomAt(DOUBLE_TAP_SCALE, cx, cy, { animate: true }));

    function preloadNeighbors() {
      const ImgCtor = win?.Image || (typeof Image !== "undefined" ? Image : null);
      if (!ImgCtor) return;
      for (const idx of [currentIndex - 1, currentIndex + 1]) {
        const u = gallery[idx]?.url;
        if (!u || preloaded.has(u)) continue;
        preloaded.add(u);
        try { const pre = new ImgCtor(); pre.src = u; } catch {}
      }
    }

    function showCurrentItem() {
      const item = gallery[currentIndex];
      if (!item) return false;
      const label = item.name || "图片预览", isQr = Boolean(item.isQr);
      if (titleEl) { titleEl.textContent = label; titleEl.title = label; }
      if (img) { if (img.getAttribute("src") !== item.url) img.src = item.url; img.alt = label; img.classList.toggle("is-qr-preview", isQr); }
      stage?.classList.toggle("is-qr-stage", isQr);
      state = { scale: 1, tx: 0, ty: 0 };
      mouseDrag = null; pinch = null; singleTouch = null; gestureStartScale = null;
      lastTap = { time: 0, x: 0, y: 0 };
      stage?.classList.remove("is-dragging", "is-zoomed");
      setAnimating(false);
      syncGalleryUi();
      syncView({ animate: false });
      preloadNeighbors();
      return true;
    }

    function goTo(idx) {
      if (!isOpen()) return false;
      const i = Number(idx);
      if (!Number.isInteger(i) || i < 0 || i >= gallery.length || i === currentIndex) return false;
      currentIndex = i;
      return showCurrentItem();
    }
    const prev = () => goTo(currentIndex - 1);
    const next = () => goTo(currentIndex + 1);

    function close() {
      if (!lb) return false;
      const wasOpen = !lb.classList.contains("hidden");
      lb.classList.add("hidden");
      mouseDrag = null; pinch = null; singleTouch = null; gestureStartScale = null; lastNativeMagnifyAt = 0;
      gallery = []; currentIndex = 0; preloaded.clear();
      stage?.classList.remove("is-dragging", "is-zoomed", "is-qr-stage");
      img?.classList.remove("is-qr-preview");
      setAnimating(false);
      state = { scale: 1, tx: 0, ty: 0 };
      syncGalleryUi();
      syncView({ animate: false });
      doc?.body?.classList?.remove?.("t3-lb-scroll-lock");
      if (wasOpen) win?.AgentWorkbench?.syncNativeBrowserBounds?.({ force: true });
      return wasOpen;
    }

    function onWheel(ev) {
      if (!isOpen() || ev?._wbWheelDone) return;
      ev._wbWheelDone = true;
      ev.preventDefault?.();
      ev.stopPropagation?.();
      if (ev.ctrlKey && isRecentNativeMagnify()) return;
      const factor = normalizeWheelFactor(ev);
      if (factor !== 1) zoomAt(state.scale * factor, ev.clientX, ev.clientY, { animate: false });
    }

    function onGesture(kind, ev) {
      if (!isOpen()) return;
      ev.preventDefault?.();
      ev.stopPropagation?.();
      if (kind === "end") { gestureStartScale = null; return; }
      if (isRecentNativeMagnify()) return;
      if (kind === "start") { setAnimating(false); gestureStartScale = state.scale; return; }
      if (gestureStartScale === null) gestureStartScale = state.scale;
      const evScale = Number(ev?.scale);
      if (Number.isFinite(evScale) && evScale > 0) zoomAt(gestureStartScale * evScale, ev.clientX, ev.clientY, { animate: false });
    }

    function handleNativeMagnify(phase, magnification, clientX, clientY) {
      if (!isOpen()) return false;
      lastNativeMagnifyAt = Date.now();
      if (phase === "began") setAnimating(false);
      const mag = Number(magnification);
      if (Number.isFinite(mag) && Math.abs(mag) > 1e-6) zoomAt(state.scale * Math.exp(mag), clientX, clientY, { animate: false });
      return true;
    }

    function handleNativeSmartMagnify(clientX, clientY) {
      if (!isOpen()) return false;
      lastNativeMagnifyAt = Date.now();
      const pt = resolveAnchor(clientX, clientY);
      toggleDoubleZoom(pt.x, pt.y);
      return true;
    }

    function isPointInImg(clientX, clientY) {
      const r = img?.getBoundingClientRect?.();
      return Boolean(r && r.width > 0 && r.height > 0 && clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom);
    }

    function onPointerDown(ev) {
      if (!isOpen() || ev.pointerType === "touch" || (ev.button !== undefined && ev.button !== 0)) return;
      setAnimating(false);
      mouseDrag = { id: ev.pointerId, startX: ev.clientX, startY: ev.clientY, startTx: state.tx, startTy: state.ty, moved: false, captured: false, target: ev.target };
    }

    function onPointerMove(ev) {
      if (!mouseDrag || ev.pointerType === "touch") return;
      if (mouseDrag.id !== undefined && ev.pointerId !== undefined && ev.pointerId !== mouseDrag.id) return;
      const dx = ev.clientX - mouseDrag.startX, dy = ev.clientY - mouseDrag.startY;
      if (!mouseDrag.moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) mouseDrag.moved = true;
      if (mouseDrag.moved && state.scale > 1.001) {
        if (!mouseDrag.captured) {
          mouseDrag.captured = true;
          stage?.classList.add("is-dragging");
          try { if (mouseDrag.id !== undefined) stage?.setPointerCapture?.(mouseDrag.id); } catch {}
        }
        const sr = getStageRect(), base = getBaseSize();
        const c = clampPan(mouseDrag.startTx + dx, mouseDrag.startTy + dy, state.scale, base.w, base.h, sr.width, sr.height);
        applyState({ scale: state.scale, tx: c.tx, ty: c.ty }, { animate: false });
      }
    }

    function onPointerUp(ev) {
      if (!mouseDrag || ev.pointerType === "touch") return;
      const d = mouseDrag; mouseDrag = null;
      stage?.classList.remove("is-dragging");
      try { if (d.captured && d.id !== undefined) stage?.releasePointerCapture?.(d.id); } catch {}
      if (!d.moved && d.target === stage) close();
    }

    function beginPinch(touches) {
      const t0 = touches[0], t1 = touches[1];
      pinch = {
        startScale: state.scale, startTx: state.tx, startTy: state.ty,
        startMidX: (t0.clientX + t1.clientX) / 2, startMidY: (t0.clientY + t1.clientY) / 2,
        startDist: Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY),
      };
      singleTouch = null;
    }

    function onTouchStart(ev) {
      if (!isOpen()) return;
      lastTouchAt = Date.now();
      setAnimating(false);
      const touches = ev.touches || [];
      if (touches.length >= 2) { ev.preventDefault?.(); beginPinch(touches); }
      else if (touches.length === 1) {
        const t = touches[0]; pinch = null;
        singleTouch = { startX: t.clientX, startY: t.clientY, startTx: state.tx, startTy: state.ty, moved: false, fromPinch: false, target: ev.target, startTime: lastTouchAt };
      }
    }

    function onTouchMove(ev) {
      if (!isOpen()) return;
      lastTouchAt = Date.now();
      const touches = ev.touches || [];
      if (touches.length >= 2) {
        ev.preventDefault?.();
        if (!pinch) beginPinch(touches);
        const t0 = touches[0], t1 = touches[1], sr = getStageRect(), base = getBaseSize();
        applyState(calcPinchTransform({
          ...pinch, curMidX: (t0.clientX + t1.clientX) / 2, curMidY: (t0.clientY + t1.clientY) / 2,
          curDist: Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY), stageRect: sr, baseW: base.w, baseH: base.h,
        }), { animate: false });
      } else if (touches.length === 1 && singleTouch) {
        ev.preventDefault?.();
        const t = touches[0], dx = t.clientX - singleTouch.startX, dy = t.clientY - singleTouch.startY;
        if (!singleTouch.moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) singleTouch.moved = true;
        if (state.scale > 1.001) {
          const sr = getStageRect(), base = getBaseSize();
          const c = clampPan(singleTouch.startTx + dx, singleTouch.startTy + dy, state.scale, base.w, base.h, sr.width, sr.height);
          applyState({ scale: state.scale, tx: c.tx, ty: c.ty }, { animate: false });
        }
      }
    }

    function onTouchEnd(ev) {
      if (!isOpen()) return;
      lastTouchAt = Date.now();
      const touches = ev.touches || [];
      if (pinch && touches.length === 1) {
        const t = touches[0]; pinch = null;
        singleTouch = { startX: t.clientX, startY: t.clientY, startTx: state.tx, startTy: state.ty, moved: true, fromPinch: true, target: ev.target, startTime: lastTouchAt };
        return;
      }
      if (touches.length > 0) return;
      const st = singleTouch; pinch = null; singleTouch = null;
      if (!st) return;
      const ct = ev.changedTouches?.[0], x = ct ? ct.clientX : st.startX, y = ct ? ct.clientY : st.startY;
      const dx = x - st.startX, dy = y - st.startY;
      if (!st.fromPinch && state.scale <= 1.01 && gallery.length > 1 && Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) > Math.abs(dy) * SWIPE_RATIO) {
        if (dx < 0) next(); else prev();
        return;
      }
      if (st.moved) return;
      if (st.target === img) {
        const now = Date.now();
        if (now - lastTap.time <= DOUBLE_TAP_MS && Math.hypot(x - lastTap.x, y - lastTap.y) <= DOUBLE_TAP_DIST_PX) {
          lastTap = { time: 0, x: 0, y: 0 }; toggleDoubleZoom(x, y);
        } else lastTap = { time: now, x, y };
      } else if (st.target === stage) close();
    }

    function onKeyDown(ev) {
      if (!isOpen()) return;
      if (ev.key === "Escape") { ev.preventDefault?.(); ev.stopPropagation?.(); close(); return; }
      if (ev.altKey) return;
      if (ev.key === "+" || ev.key === "=") { ev.preventDefault?.(); ev.stopPropagation?.(); zoomStep(1); }
      else if (ev.key === "-" || ev.key === "_") { ev.preventDefault?.(); ev.stopPropagation?.(); zoomStep(-1); }
      else if (ev.key === "0") { ev.preventDefault?.(); ev.stopPropagation?.(); resetZoom(); }
      else if (!ev.metaKey && !ev.ctrlKey && !ev.shiftKey && gallery.length > 1 && (ev.key === "ArrowLeft" || ev.key === "ArrowRight")) {
        ev.preventDefault?.(); ev.stopPropagation?.();
        if (ev.key === "ArrowLeft") prev(); else next();
      }
    }

    function onResize() {
      if (!isOpen()) return;
      const sr = getStageRect(), base = getBaseSize();
      const c = clampPan(state.tx, state.ty, state.scale, base.w, base.h, sr.width, sr.height);
      applyState({ scale: state.scale, tx: c.tx, ty: c.ty }, { animate: false });
    }

    function ensureDom() {
      if (!doc) return null;
      if (lb && lb.isConnected !== false) return lb;
      doc.getElementById?.("t3ImageLightbox")?.remove?.();
      lb = doc.createElement("div");
      lb.id = "t3ImageLightbox";
      lb.className = "t3-lightbox hidden";
      lb.setAttribute("role", "dialog");
      lb.setAttribute("aria-modal", "true");
      lb.setAttribute("aria-label", "图片预览");
      lb.innerHTML =
        `<div class="t3-lightbox-bar" data-lightbox-bar><span class="t3-lightbox-title"></span><span class="t3-lightbox-counter hidden" data-lb-counter></span>` +
        `<div class="t3-lightbox-controls" role="toolbar" aria-label="图片缩放控制">` +
        `<button type="button" class="t3-lb-btn" data-lb-zoom-out title="缩小 (-)" aria-label="缩小">${SVG_MINUS}</button>` +
        `<button type="button" class="t3-lb-btn t3-lb-pct" data-lb-zoom-reset title="重置为 100% (0)" aria-label="重置缩放">100%</button>` +
        `<button type="button" class="t3-lb-btn" data-lb-zoom-in title="放大 (+)" aria-label="放大">${SVG_PLUS}</button>` +
        `<button type="button" class="t3-lb-btn t3-lb-close" data-close-lightbox title="关闭 (Esc)" aria-label="关闭">${SVG_CLOSE}</button>` +
        `</div></div><div class="t3-lightbox-stage" data-lightbox-stage>` +
        `<button type="button" class="t3-lb-nav t3-lb-prev hidden" data-lb-prev aria-label="上一张" title="上一张 (←)">${SVG_PREV}</button>` +
        `<img class="t3-lightbox-img" alt="" draggable="false" />` +
        `<button type="button" class="t3-lb-nav t3-lb-next hidden" data-lb-next aria-label="下一张" title="下一张 (→)">${SVG_NEXT}</button></div>`;

      titleEl = lb.querySelector(".t3-lightbox-title");
      counterEl = lb.querySelector("[data-lb-counter]");
      stage = lb.querySelector("[data-lightbox-stage]");
      img = lb.querySelector(".t3-lightbox-img");
      btnOut = lb.querySelector("[data-lb-zoom-out]");
      btnReset = lb.querySelector("[data-lb-zoom-reset]");
      btnIn = lb.querySelector("[data-lb-zoom-in]");
      btnPrev = lb.querySelector("[data-lb-prev]");
      btnNext = lb.querySelector("[data-lb-next]");

      const stop = (ev) => ev?.stopPropagation?.();
      for (const [el, fn] of [[lb.querySelector("[data-close-lightbox]"), close], [btnOut, () => zoomStep(-1)], [btnIn, () => zoomStep(1)], [btnReset, () => resetZoom()]]) {
        el?.addEventListener("click", (ev) => { stop(ev); fn(); });
      }
      for (const [el, fn] of [[btnPrev, prev], [btnNext, next]]) {
        if (!el) continue;
        for (const evt of ["pointerdown", "dblclick", "touchstart", "touchend"]) el.addEventListener(evt, stop);
        el.addEventListener("click", (ev) => { stop(ev); fn(); });
      }

      for (const k of ["start", "change", "end"]) lb.addEventListener(`gesture${k}`, (ev) => onGesture(k, ev), { passive: false });
      lb.addEventListener("wheel", onWheel, { passive: false });
      stage?.addEventListener("wheel", onWheel, { passive: false });
      stage?.addEventListener("pointerdown", onPointerDown);
      win?.addEventListener?.("pointermove", onPointerMove);
      win?.addEventListener?.("pointerup", onPointerUp);
      win?.addEventListener?.("pointercancel", onPointerUp);
      stage?.addEventListener("touchstart", onTouchStart, { passive: false });
      stage?.addEventListener("touchmove", onTouchMove, { passive: false });
      stage?.addEventListener("touchend", onTouchEnd, { passive: false });
      stage?.addEventListener("touchcancel", onTouchEnd, { passive: false });
      stage?.addEventListener("dblclick", (ev) => {
        if (Date.now() - lastTouchAt < 500 || isRecentNativeMagnify()) return;
        if (ev.target !== img && !(ev.target === stage && isPointInImg(ev.clientX, ev.clientY))) return;
        ev.preventDefault?.(); stop(ev); toggleDoubleZoom(ev.clientX, ev.clientY);
      });
      img?.addEventListener("load", () => { if (isOpen()) onResize(); });
      win?.addEventListener?.("keydown", onKeyDown);
      win?.addEventListener?.("resize", onResize);
      doc.body?.appendChild?.(lb);
      return lb;
    }

    function open(url, name = "图片预览", opts = null) {
      if (!url || !ensureDom()) return false;
      const norm = normalizeGallery(url, name, opts);
      gallery = norm.items; currentIndex = norm.index; preloaded.clear();
      win?.AgentWorkbench?.hideNativeBrowserImmediately?.("", { reason: "overlay" });
      doc?.body?.classList?.add?.("t3-lb-scroll-lock");
      lb.classList.remove("hidden");
      showCurrentItem();
      return true;
    }

    return {
      open, close, isOpen, prev, next, goTo, zoomStep, resetZoom, handleNativeMagnify, handleNativeSmartMagnify,
      getState: () => ({ ...state, index: currentIndex, total: gallery.length }),
    };
  }

  const defaultCtrl = createController();
  const api = {
    MIN_SCALE, MAX_SCALE, DOUBLE_TAP_SCALE, ZOOM_STEPS,
    clampScale, stepScale, clampPan, zoomAtPoint, calcPinchTransform, normalizeWheelFactor, createController,
    open: (url, name, opts) => defaultCtrl.open(url, name, opts),
    close: () => defaultCtrl.close(),
    isOpen: () => defaultCtrl.isOpen(),
    prev: () => defaultCtrl.prev(),
    next: () => defaultCtrl.next(),
    goTo: (idx) => defaultCtrl.goTo(idx),
    zoomIn: () => defaultCtrl.zoomStep(1),
    zoomOut: () => defaultCtrl.zoomStep(-1),
    resetZoom: () => defaultCtrl.resetZoom(),
    handleNativeMagnify: (phase, mag, x, y) => defaultCtrl.handleNativeMagnify(phase, mag, x, y),
    handleNativeSmartMagnify: (x, y) => defaultCtrl.handleNativeSmartMagnify(x, y),
    getState: () => defaultCtrl.getState(),
  };

  if (typeof window !== "undefined") window.WorkbenchImageLightbox = api;
  if (typeof globalThis !== "undefined") globalThis.WorkbenchImageLightbox = api;
})();
