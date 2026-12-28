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
    getBoundingClientRect() { return tag === "img" ? { left: 200, top: 150, right: 600, bottom: 450, width: 400, height: 300 } : { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }; },
    setPointerCapture() { node._captures = (node._captures || 0) + 1; },
    releasePointerCapture() { node._releases = (node._releases || 0) + 1; },
    remove() { node.isConnected = false; },
    querySelector(sel) { return node._children.get(sel) || null; },
    set innerHTML(val) {
      node._html = String(val);
      if (node.id === "t3ImageLightbox") {
        const titleEl = makeFakeNode("span");
        const stage = makeFakeNode("div");
        const img = makeFakeNode("img");
        const btnOut = makeFakeNode("button");
        const btnReset = makeFakeNode("button");
        const btnIn = makeFakeNode("button");
        const btnClose = makeFakeNode("button");
        node._children.set(".t3-lightbox-title", titleEl);
        node._children.set("[data-lightbox-stage]", stage);
        node._children.set(".t3-lightbox-img", img);
        node._children.set("[data-lb-zoom-out]", btnOut);
        node._children.set("[data-lb-zoom-reset]", btnReset);
        node._children.set("[data-lb-zoom-in]", btnIn);
        node._children.set("[data-close-lightbox]", btnClose);
      }
    },
    get innerHTML() { return node._html; },
  };
  return node;
}

function createLightboxHarness() {
  const winListeners = new Map();
  const workbenchCalls = [];
  const body = makeFakeNode("body");
  let mounted = null;
  body.appendChild = (el) => { mounted = el; return el; };

  const doc = {
    body,
    getElementById: (id) => (id === "t3ImageLightbox" && mounted?.isConnected ? mounted : null),
    createElement: (tag) => makeFakeNode(tag),
  };
  const win = {
    innerWidth: 800,
    innerHeight: 600,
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
  const ctx = { window: win, globalThis: null, document: doc, setTimeout, clearTimeout, Date, Math, Number, Boolean, String, Object, Array };
  ctx.globalThis = ctx;
  vm.runInNewContext(LIGHTBOX_JS, ctx, { filename: "image-lightbox.js" });
  const api = win.WorkbenchImageLightbox;
  return { api, doc, win, body, workbenchCalls, getMounted: () => mounted };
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

  // CSS enforces touch-action: none, safe-area insets, and >=36px mobile tap targets
  assert.match(LIGHTBOX_CSS, /touch-action:\s*none/);
  assert.match(LIGHTBOX_CSS, /env\(safe-area-inset-top/);
  assert.match(LIGHTBOX_CSS, /min-width:\s*36px/);
  assert.match(LIGHTBOX_CSS, /height:\s*36px/);
});
