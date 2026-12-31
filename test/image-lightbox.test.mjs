import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { CORE_CSS_FILES, CORE_JS_FILES } from "../src/transport/ui-asset-bundler.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const UI_DIR = path.join(ROOT, "src", "ui");
const LIGHTBOX_JS = fs.readFileSync(path.join(UI_DIR, "image-lightbox.js"), "utf8");
const LIGHTBOX_CSS = fs.readFileSync(path.join(UI_DIR, "image-lightbox.css"), "utf8");

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    toggle: (n, force) => {
      const next = force === undefined ? !set.has(n) : Boolean(force);
      if (next) set.add(n); else set.delete(n);
      return next;
    },
    contains: (n) => set.has(n),
    _set: set,
  };
}

function makeFakeNode(tag = "div", attrs = {}) {
  const listeners = new Map();
  const node = {
    tagName: tag.toUpperCase(),
    id: "",
    _className: "",
    _html: "",
    _attrs: { ...attrs },
    textContent: "",
    title: "",
    src: "",
    alt: "",
    disabled: false,
    isConnected: true,
    offsetWidth: 400,
    offsetHeight: 300,
    naturalWidth: 800,
    naturalHeight: 600,
    style: { transform: "" },
    classList: makeClassList(),
    _children: new Map(),
    get className() { return node._className; },
    set className(val) {
      node._className = String(val || "");
      node.classList = makeClassList(node._className.split(/\s+/).filter(Boolean));
    },
    getAttribute(k) { return k === "src" ? (node.src || null) : k in node._attrs ? node._attrs[k] : null; },
    setAttribute(k, v) { node._attrs[k] = String(v); },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatch(ev, payload = {}) {
      let defaultPrevented = false;
      let stopped = false;
      const event = {
        type: ev,
        target: node,
        preventDefault() { defaultPrevented = true; },
        stopPropagation() { stopped = true; },
        ...payload,
      };
      for (const fn of [...(listeners.get(ev) || [])]) fn(event);
      return { defaultPrevented, stopped };
    },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event.type) || [])]) fn(event);
      return event;
    },
    getBoundingClientRect() { return tag === "img" ? { left: 200, top: 150, right: 600, bottom: 450, width: 400, height: 300 } : { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }; },
    setPointerCapture() { node._captures = (node._captures || 0) + 1; },
    releasePointerCapture() { node._releases = (node._releases || 0) + 1; },
    remove() { node.isConnected = false; },
    querySelector(sel) { return node._children.get(sel) || null; },
    set innerHTML(val) {
      node._html = String(val);
      if (node.id === "t3ImageLightbox") {
        const titleEl = makeFakeNode("span");
        const counterEl = makeFakeNode("span");
        const stage = makeFakeNode("div");
        const img = makeFakeNode("img");
        const btnOut = makeFakeNode("button");
        const btnReset = makeFakeNode("button");
        const btnIn = makeFakeNode("button");
        const btnClose = makeFakeNode("button");
        const btnPrev = makeFakeNode("button");
        const btnNext = makeFakeNode("button");
        counterEl.className = "t3-lightbox-counter hidden";
        btnPrev.className = "t3-lb-nav t3-lb-prev hidden";
        btnNext.className = "t3-lb-nav t3-lb-next hidden";
        node._children.set(".t3-lightbox-title", titleEl);
        node._children.set("[data-lb-counter]", counterEl);
        node._children.set("[data-lightbox-stage]", stage);
        node._children.set(".t3-lightbox-img", img);
        node._children.set("[data-lb-zoom-out]", btnOut);
        node._children.set("[data-lb-zoom-reset]", btnReset);
        node._children.set("[data-lb-zoom-in]", btnIn);
        node._children.set("[data-close-lightbox]", btnClose);
        node._children.set("[data-lb-prev]", btnPrev);
        node._children.set("[data-lb-next]", btnNext);
      }
    },
    get innerHTML() { return node._html; },
  };
  return node;
}

function createLightboxHarness() {
  const winListeners = new Map();
  const workbenchCalls = [];
  const preloadedUrls = [];
  const body = makeFakeNode("body");
  let mounted = null;
  body.appendChild = (el) => { mounted = el; return el; };

  class FakeImage {
    set src(val) { preloadedUrls.push(val); }
  }

  const doc = {
    body,
    getElementById: (id) => (id === "t3ImageLightbox" && mounted?.isConnected ? mounted : null),
    createElement: (tag) => makeFakeNode(tag),
  };
  const win = {
    innerWidth: 800,
    innerHeight: 600,
    Image: FakeImage,
    AgentWorkbench: {
      hideNativeBrowserImmediately: (a, opts) => workbenchCalls.push(["hide", a, opts]),
      syncNativeBrowserBounds: (opts) => workbenchCalls.push(["sync", opts]),
    },
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    dispatch(ev, payload = {}) {
      let prevented = false, stopped = false;
      const event = { type: ev, preventDefault() { prevented = true; }, stopPropagation() { stopped = true; }, ...payload };
      for (const fn of [...(winListeners.get(ev) || [])]) fn(event);
      return { prevented, stopped };
    },
  };
  const ctx = { window: win, globalThis: null, document: doc, setTimeout, clearTimeout, Date, Math, Number, Boolean, String, Object, Array, Set };
  ctx.globalThis = ctx;
  vm.runInNewContext(LIGHTBOX_JS, ctx, { filename: "image-lightbox.js" });
  const api = win.WorkbenchImageLightbox;
  return { api, doc, win, body, workbenchCalls, preloadedUrls, getMounted: () => mounted };
}

test("pure zoom/pan/pinch math invariants", () => {
  const { api } = createLightboxHarness();
  assert.equal(api.MIN_SCALE, 0.5);
  assert.equal(api.MAX_SCALE, 5);
  assert.equal(api.clampScale(0.1), 0.5);
  assert.equal(api.clampScale(12), 5);
  assert.equal(api.clampScale(Number.NaN), 1);

  assert.equal(api.stepScale(1, 1), 1.25);
  assert.equal(api.stepScale(1.25, 1), 1.5);
  assert.equal(api.stepScale(5, 1), 5);
  assert.equal(api.stepScale(1, -1), 0.75);
  assert.equal(api.stepScale(0.5, -1), 0.5);
  assert.equal(api.stepScale(2.8, 0), 1);

  // Anchor zoom at (500, 300) on 800x600 stage (offset +100, 0 from center) keeps pointer pinned
  const stageRect = { left: 0, top: 0, width: 800, height: 600 };
  const z = api.zoomAtPoint({ scale: 1, tx: 0, ty: 0, nextScale: 2, clientX: 500, clientY: 300, stageRect, baseW: 800, baseH: 600 });
  assert.equal(z.scale, 2);
  assert.equal(z.tx, -100);
  assert.equal(z.ty, 0);

  // Clamp pan prevents dragging image edge past viewport
  const cp = api.clampPan(999, -999, 2, 600, 400, 800, 600);
  assert.equal(cp.tx, 200);
  assert.equal(cp.ty, -100);
  const cpSmall = api.clampPan(50, -50, 0.5, 600, 400, 800, 600);
  assert.equal(cpSmall.tx, 0);
  assert.equal(cpSmall.ty, 0);

  // Pinch zoom doubles scale and tracks midpoint shift
  const pinch = api.calcPinchTransform({
    startScale: 1, startTx: 0, startTy: 0,
    startMidX: 400, startMidY: 300, startDist: 100,
    curMidX: 440, curMidY: 320, curDist: 200,
    stageRect, baseW: 800, baseH: 600,
  });
  assert.equal(pinch.scale, 2);
  assert.equal(pinch.tx, 40);
  assert.equal(pinch.ty, 20);
  // Pinch bounds clamped to MAX_SCALE / MIN_SCALE
  const pinchMax = api.calcPinchTransform({
    startScale: 2, startTx: 0, startTy: 0,
    startMidX: 400, startMidY: 300, startDist: 50,
    curMidX: 400, curMidY: 300, curDist: 500,
    stageRect, baseW: 800, baseH: 600,
  });
  assert.equal(pinchMax.scale, 5);
});

test("PC interactions: open/close contracts, buttons, wheel zoom, dblclick, drag clamp, keyboard shortcuts", () => {
  const h = createLightboxHarness();
  assert.equal(h.api.open("/api/chats/c1/files/raw?path=a.png", "demo.png"), true);
  const lb = h.getMounted();
  const stage = lb.querySelector("[data-lightbox-stage]");
  const img = lb.querySelector(".t3-lightbox-img");
  const btnOut = lb.querySelector("[data-lb-zoom-out]");
  const btnIn = lb.querySelector("[data-lb-zoom-in]");
  const btnReset = lb.querySelector("[data-lb-zoom-reset]");

  assert.equal(lb.id, "t3ImageLightbox");
  assert.equal(lb.getAttribute("role"), "dialog");
  assert.equal(lb.getAttribute("aria-modal"), "true");
  assert.equal(h.api.isOpen(), true);
  assert.equal(h.body.classList.contains("t3-lb-scroll-lock"), true);
  assert.equal(h.workbenchCalls[0][0], "hide");
  assert.equal(btnReset.textContent, "100%");

  // Button zoom in / out / reset & boundary disabled state
  btnIn.dispatch("click");
  assert.equal(h.api.getState().scale, 1.25);
  assert.equal(btnReset.textContent, "125%");
  btnOut.dispatch("click");
  btnOut.dispatch("click");
  btnOut.dispatch("click");
  assert.equal(h.api.getState().scale, 0.5);
  assert.equal(btnOut.disabled, true);
  btnReset.dispatch("click");
  assert.equal(h.api.getState().scale, 1);
  assert.equal(btnOut.disabled, false);

  // Wheel zoom prevents default and supports both regular wheel and ctrlKey trackpad pinch
  const w1 = stage.dispatch("wheel", { deltaY: -120, deltaMode: 0, clientX: 500, clientY: 300, ctrlKey: true });
  assert.equal(w1.defaultPrevented, true);
  assert.ok(h.api.getState().scale > 1.5);
  btnReset.dispatch("click");

  // Double click on img (via stage listener) toggles 2.2x <-> 1x; dblclick redirected to stage inside img rect also resets
  stage.dispatch("dblclick", { target: img, clientX: 400, clientY: 300 });
  assert.equal(h.api.getState().scale, 2.2);
  stage.dispatch("dblclick", { target: stage, clientX: 400, clientY: 300 });
  assert.equal(h.api.getState().scale, 1);
  // Double click on blank stage outside img rect must NOT zoom
  stage.dispatch("dblclick", { target: stage, clientX: 20, clientY: 20 });
  assert.equal(h.api.getState().scale, 1);

  // setPointerCapture is deferred until drag exceeds DRAG_THRESHOLD_PX
  stage.dispatch("dblclick", { target: img, clientX: 400, clientY: 300 });
  assert.equal(h.api.getState().scale, 2.2);
  stage._captures = 0; stage._releases = 0;
  stage.dispatch("pointerdown", { pointerType: "mouse", pointerId: 1, button: 0, clientX: 400, clientY: 300, target: img });
  assert.equal(stage._captures, 0, "must not capture pointer on pointerdown before drag threshold");
  h.win.dispatch("pointermove", { pointerType: "mouse", pointerId: 1, clientX: 402, clientY: 301 });
  assert.equal(stage._captures, 0, "must not capture pointer below 5px threshold");
  h.win.dispatch("pointermove", { pointerType: "mouse", pointerId: 1, clientX: 480, clientY: 340 });
  assert.equal(stage._captures, 1, "must capture pointer once drag starts");
  h.win.dispatch("pointerup", { pointerType: "mouse", pointerId: 1, clientX: 480, clientY: 340 });
  assert.equal(stage._releases, 1);
  assert.equal(h.api.isOpen(), true);
  assert.ok(Math.abs(h.api.getState().tx - 40) < 1e-9); // baseW 400 * 2.2 = 880 vs stageW 800 -> maxX = 40

  // Zoomed button scale (1.25x) also resets via dblclick with target=stage inside img rect
  btnReset.dispatch("click");
  btnIn.dispatch("click");
  assert.equal(h.api.getState().scale, 1.25);
  stage.dispatch("dblclick", { target: stage, clientX: 350, clientY: 280 });
  assert.equal(h.api.getState().scale, 1);
  stage.dispatch("dblclick", { target: img, clientX: 400, clientY: 300 });

  // Clicking img does not close; clicking stage blank closes
  stage.dispatch("pointerdown", { pointerType: "mouse", pointerId: 2, button: 0, clientX: 400, clientY: 300, target: img });
  h.win.dispatch("pointerup", { pointerType: "mouse", pointerId: 2, clientX: 400, clientY: 300 });
  assert.equal(h.api.isOpen(), true);

  // Keyboard shortcuts
  h.win.dispatch("keydown", { key: "+" });
  assert.equal(h.api.getState().scale, 3);
  h.win.dispatch("keydown", { key: "-" });
  assert.equal(h.api.getState().scale, 2);
  h.win.dispatch("keydown", { key: "0" });
  assert.equal(h.api.getState().scale, 1);
  h.win.dispatch("keydown", { key: "Escape" });
  assert.equal(h.api.isOpen(), false);
  assert.equal(h.body.classList.contains("t3-lb-scroll-lock"), false);
  assert.equal(h.workbenchCalls.at(-1)[0], "sync");

  // Reopen & click blank backdrop closes
  h.api.open("/x.png", "x.png");
  stage.dispatch("pointerdown", { pointerType: "mouse", pointerId: 3, button: 0, clientX: 10, clientY: 10, target: stage });
  h.win.dispatch("pointerup", { pointerType: "mouse", pointerId: 3, clientX: 10, clientY: 10 });
  assert.equal(h.api.isOpen(), false);
});

test("Touch interactions: pinch zoom, seamless 2->1 finger handoff, double-tap toggle, and gesture suppression", () => {
  const h = createLightboxHarness();
  h.api.open("/m.png", "m.png");
  const lb = h.getMounted();
  const stage = lb.querySelector("[data-lightbox-stage]");
  const img = lb.querySelector(".t3-lightbox-img");

  const g = lb.dispatch("gesturestart");
  assert.equal(g.defaultPrevented, true);

  // Two-finger pinch zoom from dist=100 to dist=250 -> scale=2.5
  stage.dispatch("touchstart", { touches: [{ clientX: 350, clientY: 300 }, { clientX: 450, clientY: 300 }], target: img });
  stage.dispatch("touchmove", { touches: [{ clientX: 275, clientY: 300 }, { clientX: 525, clientY: 300 }] });
  assert.equal(h.api.getState().scale, 2.5);
  // Release one finger -> seamless handoff with no jump or close
  stage.dispatch("touchend", { touches: [{ clientX: 275, clientY: 300 }] });
  assert.equal(h.api.isOpen(), true);
  assert.equal(h.api.getState().scale, 2.5);
  stage.dispatch("touchend", { touches: [] });

  // Double-tap resets to 1x then zooms to 2.2x
  const origNow = Date.now;
  let fakeNow = 10000;
  Date.now = () => fakeNow;
  try {
    stage.dispatch("touchstart", { touches: [{ clientX: 400, clientY: 300 }], target: img });
    stage.dispatch("touchend", { touches: [], changedTouches: [{ clientX: 400, clientY: 300 }] });
    fakeNow += 150;
    stage.dispatch("touchstart", { touches: [{ clientX: 405, clientY: 302 }], target: img });
    stage.dispatch("touchend", { touches: [], changedTouches: [{ clientX: 405, clientY: 302 }] });
    assert.equal(h.api.getState().scale, 1);

    fakeNow += 600;
    stage.dispatch("touchstart", { touches: [{ clientX: 400, clientY: 300 }], target: img });
    stage.dispatch("touchend", { touches: [], changedTouches: [{ clientX: 400, clientY: 300 }] });
    fakeNow += 120;
    stage.dispatch("touchstart", { touches: [{ clientX: 404, clientY: 298 }], target: img });
    stage.dispatch("touchend", { touches: [], changedTouches: [{ clientX: 404, clientY: 298 }] });
    assert.equal(h.api.getState().scale, 2.2);
  } finally {
    Date.now = origNow;
  }
});

test("Asset registration consistency across index.html, ui-asset-bundler.mjs, admin-server.mjs, and CSS touch invariants", () => {
  const indexHtml = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
  const adminSrc = fs.readFileSync(path.join(ROOT, "src", "admin-server.mjs"), "utf8");

  // index.html loads CSS before mobile.css and JS before app.js
  const cssIdx = indexHtml.indexOf('href="/image-lightbox.css"');
  const mobIdx = indexHtml.indexOf('href="/mobile.css"');
  const jsIdx = indexHtml.indexOf('src="/image-lightbox.js"');
  const appIdx = indexHtml.indexOf('src="/app.js"');
  assert.ok(cssIdx >= 0 && cssIdx < mobIdx, "image-lightbox.css must appear before mobile.css");
  assert.ok(jsIdx >= 0 && jsIdx < appIdx, "image-lightbox.js must appear before app.js");

  // ui-asset-bundler.mjs CORE lists maintain identical order
  assert.ok(CORE_CSS_FILES.indexOf("image-lightbox.css") >= 0 && CORE_CSS_FILES.indexOf("image-lightbox.css") < CORE_CSS_FILES.indexOf("mobile.css"));
  assert.ok(CORE_JS_FILES.indexOf("image-lightbox.js") >= 0 && CORE_JS_FILES.indexOf("image-lightbox.js") < CORE_JS_FILES.indexOf("app.js"));

  // admin-server.mjs static cache-buster list registers both files
  assert.match(adminSrc, /name:\s*"image-lightbox\.css"/);
  assert.match(adminSrc, /name:\s*"image-lightbox\.js"/);

  // CSS enforces touch-action: none, safe-area insets, >=36px mobile tap targets, macOS clearance & Calm Monochrome redlines
  assert.match(LIGHTBOX_CSS, /touch-action:\s*none/);
  assert.match(LIGHTBOX_CSS, /env\(safe-area-inset-top/);
  assert.match(LIGHTBOX_CSS, /min-width:\s*36px/);
  assert.match(LIGHTBOX_CSS, /height:\s*36px/);
  assert.match(LIGHTBOX_CSS, /html\.native-mac-titlebar:not\(\.native-mac-fullscreen\)\s+\.t3-lightbox-bar[\s\S]*?padding-left:\s*max\(84px/);
  assert.match(LIGHTBOX_CSS, /\.t3-lb-nav\s*\{/);
  assert.match(LIGHTBOX_CSS, /\.t3-lb-prev\s*\{/);
  assert.match(LIGHTBOX_CSS, /\.t3-lb-next\s*\{/);
  assert.match(LIGHTBOX_CSS, /\.t3-lightbox-counter\s*\{/);
  assert.ok(!/border-left\s*:\s*[2-9]px\s+solid/i.test(LIGHTBOX_CSS), "must not have colored left bar");
  assert.ok(!/dashed/i.test(LIGHTBOX_CSS), "must not use dashed borders");
  assert.ok(!/@keyframes|animation\s*:/i.test(LIGHTBOX_CSS), "must not use pulse/spin animations");
});

test("Gallery navigation: prev/next clicks, boundaries, counter, zoom reset, QR toggle, preloading, keyboard, and mobile swipe", () => {
  const h = createLightboxHarness();
  const items = [
    { url: "/img/1.png", name: "图一", isQr: false },
    { url: "/img/2.png", name: "扫码登录", isQr: true },
    { url: "/img/3.png", name: "图三", isQr: false },
  ];

  // Single image hides counter & nav buttons
  h.api.open("/img/solo.png", "单图", { isQr: false });
  const lb = h.getMounted();
  const titleEl = lb.querySelector(".t3-lightbox-title");
  const counterEl = lb.querySelector("[data-lb-counter]");
  const stage = lb.querySelector("[data-lightbox-stage]");
  const img = lb.querySelector(".t3-lightbox-img");
  const btnPrev = lb.querySelector("[data-lb-prev]");
  const btnNext = lb.querySelector("[data-lb-next]");

  assert.equal(h.api.getState().index, 0);
  assert.equal(h.api.getState().total, 1);
  assert.equal(counterEl.classList.contains("hidden"), true);
  assert.equal(btnPrev.classList.contains("hidden"), true);
  assert.equal(btnNext.classList.contains("hidden"), true);
  assert.equal(h.api.prev(), false);
  assert.equal(h.api.next(), false);

  // Arrow keys ignored on single image
  const singleArrow = h.win.dispatch("keydown", { key: "ArrowRight" });
  assert.equal(singleArrow.prevented, false);

  // Multi-image gallery
  h.api.open("/img/1.png", "图一", { items, index: 0 });
  assert.equal(h.api.getState().index, 0);
  assert.equal(h.api.getState().total, 3);
  assert.equal(counterEl.classList.contains("hidden"), false);
  assert.equal(counterEl.textContent, "1 / 3");
  assert.equal(btnPrev.classList.contains("hidden"), false);
  assert.equal(btnNext.classList.contains("hidden"), false);
  assert.equal(btnPrev.disabled, true);
  assert.equal(btnNext.disabled, false);
  assert.deepEqual(h.preloadedUrls, ["/img/2.png"]);

  // Zoom in, then click next: events stop propagation, zoom resets, QR class turns ON, neighbor preloads
  h.api.zoomIn();
  assert.equal(h.api.getState().scale, 1.25);
  assert.equal(btnNext.dispatch("pointerdown").stopped, true);
  assert.equal(btnNext.dispatch("dblclick").stopped, true);
  assert.equal(btnNext.dispatch("touchstart").stopped, true);
  assert.equal(btnNext.dispatch("touchend").stopped, true);
  assert.equal(btnNext.dispatch("click").stopped, true);
  assert.equal(h.api.isOpen(), true);
  assert.equal(h.api.getState().index, 1);
  assert.equal(h.api.getState().scale, 1);
  assert.equal(h.api.getState().tx, 0);
  assert.equal(h.api.getState().ty, 0);
  assert.equal(img.src, "/img/2.png");
  assert.equal(img.alt, "扫码登录");
  assert.equal(titleEl.textContent, "扫码登录");
  assert.equal(counterEl.textContent, "2 / 3");
  assert.equal(img.classList.contains("is-qr-preview"), true);
  assert.equal(stage.classList.contains("is-qr-stage"), true);
  assert.equal(btnPrev.disabled, false);
  assert.equal(btnNext.disabled, false);
  assert.deepEqual(h.preloadedUrls, ["/img/2.png", "/img/1.png", "/img/3.png"]);

  // Advance to last item via click: QR turns OFF, next disabled, boundary no-op
  btnNext.dispatch("click");
  assert.equal(h.api.getState().index, 2);
  assert.equal(counterEl.textContent, "3 / 3");
  assert.equal(img.classList.contains("is-qr-preview"), false);
  assert.equal(stage.classList.contains("is-qr-stage"), false);
  assert.equal(btnNext.disabled, true);
  assert.equal(h.api.next(), false);

  // goTo validation & keyboard ArrowLeft / ArrowRight + modifier exclusion
  assert.equal(h.api.goTo(-1), false);
  assert.equal(h.api.goTo(3), false);
  assert.equal(h.api.goTo(2), false);
  assert.equal(h.win.dispatch("keydown", { key: "ArrowLeft", metaKey: true }).prevented, false);
  assert.equal(h.win.dispatch("keydown", { key: "ArrowLeft", ctrlKey: true }).prevented, false);
  assert.equal(h.win.dispatch("keydown", { key: "ArrowLeft", shiftKey: true }).prevented, false);
  assert.equal(h.win.dispatch("keydown", { key: "ArrowLeft" }).prevented, true);
  assert.equal(h.api.getState().index, 1);
  assert.equal(h.win.dispatch("keydown", { key: "ArrowRight" }).prevented, true);
  assert.equal(h.api.getState().index, 2);

  // Mobile single-finger horizontal swipe when unzoomed
  stage.dispatch("touchstart", { touches: [{ clientX: 200, clientY: 300 }], target: img });
  stage.dispatch("touchend", { touches: [], changedTouches: [{ clientX: 280, clientY: 310 }] });
  assert.equal(h.api.getState().index, 1, "swipe right navigates prev");
  stage.dispatch("touchstart", { touches: [{ clientX: 300, clientY: 300 }], target: img });
  stage.dispatch("touchend", { touches: [], changedTouches: [{ clientX: 210, clientY: 310 }] });
  assert.equal(h.api.getState().index, 2, "swipe left navigates next");
  // Vertical/diagonal or short swipe ignored
  stage.dispatch("touchstart", { touches: [{ clientX: 200, clientY: 300 }], target: img });
  stage.dispatch("touchend", { touches: [], changedTouches: [{ clientX: 290, clientY: 380 }] });
  assert.equal(h.api.getState().index, 2, "diagonal swipe must not navigate");
  stage.dispatch("touchstart", { touches: [{ clientX: 200, clientY: 300 }], target: img });
  stage.dispatch("touchend", { touches: [], changedTouches: [{ clientX: 240, clientY: 300 }] });
  assert.equal(h.api.getState().index, 2, "short swipe must not navigate");

  // Zoomed touch swipe must pan, not navigate; 2->1 pinch handoff must not navigate
  h.api.zoomIn();
  stage.dispatch("touchstart", { touches: [{ clientX: 200, clientY: 300 }], target: img });
  stage.dispatch("touchend", { touches: [], changedTouches: [{ clientX: 320, clientY: 300 }] });
  assert.equal(h.api.getState().index, 2, "zoomed swipe must not navigate");
  h.api.resetZoom();
  stage.dispatch("touchstart", { touches: [{ clientX: 350, clientY: 300 }, { clientX: 450, clientY: 300 }], target: img });
  stage.dispatch("touchend", { touches: [{ clientX: 350, clientY: 300 }] });
  stage.dispatch("touchend", { touches: [], changedTouches: [{ clientX: 500, clientY: 300 }] });
  assert.equal(h.api.getState().index, 2, "pinch handoff release must not navigate");

  // Open without explicit index locates url automatically
  h.api.open("/img/2.png", "扫码登录", { items });
  assert.equal(h.api.getState().index, 1);

  // Close resets gallery state and hides nav/counter
  h.api.close();
  assert.equal(h.api.getState().total, 0);
  assert.equal(counterEl.classList.contains("hidden"), true);
  assert.equal(btnPrev.classList.contains("hidden"), true);
  assert.equal(btnNext.classList.contains("hidden"), true);
});

test("PC trackpad gestures: Safari gesture*, macOS native magnify/smartMagnify, 150ms dedupe, and lb-level wheel", () => {
  const h = createLightboxHarness();
  assert.equal(h.api.handleNativeMagnify("changed", 0.2, 400, 300), false);
  assert.equal(h.api.handleNativeSmartMagnify(400, 300), false);

  h.api.open("/pc.png", "pc.png");
  const lb = h.getMounted();
  const stage = lb.querySelector("[data-lightbox-stage]");
  const img = lb.querySelector(".t3-lightbox-img");

  const origNow = Date.now;
  let fakeNow = 50000;
  Date.now = () => fakeNow;
  try {
    // Safari WebKit gesturestart / gesturechange / gestureend anchored at (500, 300)
    assert.equal(lb.dispatch("gesturestart", { scale: 1, clientX: 500, clientY: 300 }).defaultPrevented, true);
    const gc = lb.dispatch("gesturechange", { scale: 2, clientX: 500, clientY: 300 });
    assert.equal(gc.defaultPrevented, true);
    assert.equal(h.api.getState().scale, 2);
    // baseW=400 * 2 = 800 == stageW=800 -> clamped tx=0; next frame 2->3 keeps cursor pinned from clamped 2x frame: lx=(100-0)/2=50, tx=100-50*3=-50
    lb.dispatch("gesturechange", { scale: 3, clientX: 500, clientY: 300 });
    assert.equal(h.api.getState().scale, 3);
    assert.equal(h.api.getState().tx, -50);
    assert.equal(lb.dispatch("gestureend", { scale: 3 }).defaultPrevented, true);
    h.api.resetZoom();
    // Single gesture jumping 1 -> 3 directly keeps original anchor pinned: lx=100, tx=100-100*3=-200
    lb.dispatch("gesturestart", { scale: 1, clientX: 500, clientY: 300 });
    lb.dispatch("gesturechange", { scale: 3, clientX: 500, clientY: 300 });
    assert.equal(h.api.getState().scale, 3);
    assert.equal(h.api.getState().tx, -200);
    lb.dispatch("gestureend", { scale: 3 });
    h.api.resetZoom();

    // Native macOS magnify scales with exp(mag) and suppresses gesture*/wheel(ctrlKey) within 150ms
    assert.equal(h.api.handleNativeMagnify("began", 0, 500, 300), true);
    assert.equal(h.api.handleNativeMagnify("changed", Math.log(3), 500, 300), true);
    assert.ok(Math.abs(h.api.getState().scale - 3) < 1e-6);
    assert.ok(Math.abs(h.api.getState().tx - (-200)) < 1e-6);

    fakeNow += 80;
    const dedupedGesture = lb.dispatch("gesturechange", { scale: 0.5, clientX: 400, clientY: 300 });
    assert.equal(dedupedGesture.defaultPrevented, true);
    assert.ok(Math.abs(h.api.getState().scale - 3) < 1e-6, "gesturechange inside 150ms must not double-zoom");

    const dedupedWheel = lb.dispatch("wheel", { deltaY: 120, deltaMode: 0, clientX: 400, clientY: 300, ctrlKey: true });
    assert.equal(dedupedWheel.defaultPrevented, true);
    assert.ok(Math.abs(h.api.getState().scale - 3) < 1e-6, "ctrl+wheel inside 150ms must not double-zoom");

    // Non-ctrl wheel on lb (outside stage) still zooms
    const plainWheel = lb.dispatch("wheel", { deltaY: 100, deltaMode: 0, clientX: 400, clientY: 300, ctrlKey: false });
    assert.equal(plainWheel.defaultPrevented, true);
    assert.ok(h.api.getState().scale < 2.9, "regular wheel on lb must still zoom");

    // Shared event guard prevents double-applying when both stage and lb listeners fire
    const beforeScale = h.api.getState().scale;
    const sharedEv = { type: "wheel", target: stage, deltaY: -100, deltaMode: 0, clientX: 400, clientY: 300, ctrlKey: false, preventDefault() {}, stopPropagation() {} };
    stage.dispatchEvent(sharedEv);
    const afterStage = h.api.getState().scale;
    assert.ok(afterStage > beforeScale);
    lb.dispatchEvent(sharedEv);
    assert.equal(h.api.getState().scale, afterStage, "bubbled wheel must not execute twice");

    // After >150ms, ctrl+wheel and gesture* resume zooming
    fakeNow += 200;
    h.api.resetZoom();
    lb.dispatch("wheel", { deltaY: -120, deltaMode: 0, clientX: 400, clientY: 300, ctrlKey: true });
    assert.ok(h.api.getState().scale > 1.5);

    // Native smartMagnify toggles 2.2x <-> 1x and suppresses synthesized dblclick within 150ms
    h.api.resetZoom();
    assert.equal(h.api.handleNativeSmartMagnify(400, 300), true);
    assert.equal(h.api.getState().scale, 2.2);
    fakeNow += 50;
    stage.dispatch("dblclick", { target: img, clientX: 400, clientY: 300 });
    assert.equal(h.api.getState().scale, 2.2, "dblclick within 150ms of smartMagnify must not revert zoom");
    fakeNow += 200;
    assert.equal(h.api.handleNativeSmartMagnify(400, 300), true);
    assert.equal(h.api.getState().scale, 1);
  } finally {
    Date.now = origNow;
  }
});

test("app.js collectImagePreviewGallery scoping, dedupe, QR upgrade, failure filtering & workbench/swift wiring", () => {
  const appSrc = fs.readFileSync(path.join(UI_DIR, "app.js"), "utf8");
  const wbSrc = fs.readFileSync(path.join(UI_DIR, "workbench.js"), "utf8");
  const swiftSrc = fs.readFileSync(path.join(ROOT, "macos", "main.swift"), "utf8");

  // Extract and execute collectImagePreviewGallery from app.js directly
  const startIdx = appSrc.indexOf("const IMAGE_GALLERY_SCOPES =");
  const endIdx = appSrc.indexOf("\nfunction openImageLightbox(");
  assert.ok(startIdx >= 0 && endIdx > startIdx, "collectImagePreviewGallery must be defined right before openImageLightbox");
  const ctx = { Map, Array, String, Boolean };
  vm.runInNewContext(appSrc.slice(startIdx, endIdx), ctx, { filename: "collectImagePreviewGallery.js" });
  const collect = ctx.collectImagePreviewGallery;

  const mkEl = ({ attrs = {}, dataset = {}, classes = [], tagName = "BUTTON", img = null, scopeMap = {}, all = [] } = {}) => ({
    tagName,
    dataset,
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    querySelector: (sel) => (sel === "img" ? img : null),
    querySelectorAll: () => all,
    closest: (sel) => {
      if (sel === ".hidden") return classes.includes("hidden") ? {} : null;
      return scopeMap[sel] || null;
    },
  });

  // 1) .gc-pane collects chat images, skips .hidden, mdImgFailed, cimFailed, broken QR card button, and .composer-attached-bar; dedupes URL and upgrades isQr
  const draftItem = mkEl({ attrs: { "data-preview-img": "/draft.png", "data-preview-name": "草稿" }, scopeMap: { ".composer-attached-bar": {} } });
  const hiddenItem = mkEl({ attrs: { "data-preview-img": "/hidden.png" }, classes: ["hidden"] });
  const failedMd = mkEl({ attrs: { "data-preview-img": "/bad-md.png" }, dataset: { mdImgFailed: "1" } });
  const brokenQrImg = mkEl({ tagName: "IMG", dataset: { cimFailed: "1" } });
  const brokenQrCard = { querySelector: () => brokenQrImg };
  const brokenQrBtn = mkEl({ attrs: { "data-preview-img": "/bad-qr.png", "data-preview-qr": "1" }, scopeMap: { ".cim-qr-card, .cim-qr-dock-item": brokenQrCard } });
  const img1 = mkEl({ attrs: { "data-preview-img": "/a.png", "data-preview-name": "A" } });
  const qrPlain = mkEl({ attrs: { "data-preview-img": "/qr.png", "data-preview-name": "图片预览" } });
  const qrFlagged = mkEl({ attrs: { "data-preview-img": "/qr.png", "data-preview-name": "登录码", "data-preview-qr": "1" } });
  const img2 = mkEl({ attrs: { "data-preview-img": "/b.png", "data-preview-name": "B" } });
  const gcPane = { querySelectorAll: () => [draftItem, hiddenItem, failedMd, brokenQrBtn, img1, qrPlain, qrFlagged, img2] };
  img2.closest = (sel) => (sel === ".gc-pane" ? gcPane : null);

  const resPane = collect(img2, { url: "/b.png", name: "B", isQr: false });
  assert.equal(resPane.index, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(resPane.items)), [
    { url: "/a.png", name: "A", isQr: false },
    { url: "/qr.png", name: "登录码", isQr: true },
    { url: "/b.png", name: "B", isQr: false },
  ]);

  // 2) .composer-attached-bar takes priority over .gc-pane
  const draftA = mkEl({ attrs: { "data-preview-img": "/d1.png", "data-preview-name": "D1" } });
  const draftB = mkEl({ attrs: { "data-preview-img": "/d2.png", "data-preview-name": "D2" } });
  const composerBar = { querySelectorAll: () => [draftA, draftB] };
  draftB.closest = (sel) => (sel === ".composer-attached-bar" ? composerBar : sel === ".gc-pane" ? gcPane : null);
  const resDraft = collect(draftB);
  assert.equal(resDraft.index, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(resDraft.items.map((x) => x.url))), ["/d1.png", "/d2.png"]);

  // 3) .wb-evidence-strip collects [data-ev-img] and skips video cards with empty data-ev-img
  const ev1 = mkEl({ attrs: { "data-ev-img": "/ev1.png", "data-ev-name": "佐证1" } });
  const evVid = mkEl({ attrs: { "data-ev-img": "", "data-ev-name": "录屏" } });
  const ev2 = mkEl({ attrs: { "data-ev-img": "/ev2.png", "data-ev-name": "佐证2" } });
  const evStrip = { querySelectorAll: () => [ev1, evVid, ev2] };
  ev2.closest = (sel) => (sel === ".wb-evidence-strip" ? evStrip : null);
  const resEv = collect(ev2);
  assert.equal(resEv.index, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(resEv.items)), [
    { url: "/ev1.png", name: "佐证1", isQr: false },
    { url: "/ev2.png", name: "佐证2", isQr: false },
  ]);

  // app.js & workbench.js wiring assertions
  assert.match(appSrc, /collectImagePreviewGallery,/);
  assert.match(appSrc, /openImageLightbox\(btn\.getAttribute\("data-preview-img"\),\s*btn\.getAttribute\("data-preview-name"\),\s*\{\s*isQr:[^}]+triggerEl:\s*btn\s*\}\)/);
  assert.match(appSrc, /openImageLightbox\(url,\s*pv\.getAttribute\("data-preview-name"\)[^;]+triggerEl:\s*pv\s*\}\)/);
  const wbOpenCalls = wbSrc.match(/B\.openImageLightbox\([^;\n]+\)/g) || [];
  assert.equal(wbOpenCalls.length, 3);
  for (const call of wbOpenCalls) assert.match(call, /triggerEl:/, `expected triggerEl in ${call}`);

  // macos/main.swift native WKWebView subclass contracts
  assert.match(swiftSrc, /private final class MainWorkbenchWebView:\s*WKWebView/);
  assert.match(swiftSrc, /override func magnify\(with event:\s*NSEvent\)/);
  assert.match(swiftSrc, /override func smartMagnify\(with event:\s*NSEvent\)/);
  assert.match(swiftSrc, /isFlipped\s*\?\s*pt\.y\s*:\s*\(bounds\.height - pt\.y\)/);
  assert.match(swiftSrc, /window\.WorkbenchImageLightbox\?\.handleNativeMagnify\?\./);
  assert.match(swiftSrc, /window\.WorkbenchImageLightbox\?\.handleNativeSmartMagnify\?\./);
  assert.match(swiftSrc, /let wv = MainWorkbenchWebView\(frame:\s*container\.bounds,\s*configuration:\s*cfg\)/);
});
