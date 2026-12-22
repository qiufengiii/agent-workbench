import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const UI_DIR = path.join(ROOT, "src", "ui");

const STAGE_JS_PATH = path.join(UI_DIR, "remote-browser-stage.js");
const STAGE_CSS_PATH = path.join(UI_DIR, "remote-browser-stage.css");
const WORKBENCH_JS_PATH = path.join(UI_DIR, "workbench.js");
const APP_JS_PATH = path.join(UI_DIR, "app.js");
const INDEX_HTML_PATH = path.join(UI_DIR, "index.html");
const MOBILE_CSS_PATH = path.join(UI_DIR, "mobile.css");
const WATCH_UI_JS_PATH = path.join(UI_DIR, "browser-watch-ui.js");

function packBinaryFrame(metaObj, jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])) {
  const metaBuf = Buffer.from(JSON.stringify(metaObj), "utf8");
  const out = Buffer.allocUnsafe(4 + metaBuf.length + jpegBytes.length);
  out.writeUInt32BE(metaBuf.length, 0);
  metaBuf.copy(out, 4);
  Buffer.from(jpegBytes).copy(out, 4 + metaBuf.length);
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
}

// ==================== Lightweight DOM & WebSocket Harness ====================

function decodeEntities(str) {
  return String(str ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function matchesSimpleSelector(el, simple) {
  if (!el || el.nodeType !== 1) return false;
  let rest = String(simple || "").trim();
  if (!rest) return false;

  const notRe = /:not\(([^()]+)\)/g;
  let nm;
  while ((nm = notRe.exec(rest)) !== null) {
    if (matchesSimpleSelector(el, nm[1])) return false;
  }
  rest = rest.replace(notRe, "");

  const attrRe = /\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let m;
  while ((m = attrRe.exec(rest)) !== null) {
    const attrName = m[1];
    const hasVal = m[2] !== undefined || m[3] !== undefined || m[4] !== undefined;
    const expected = m[2] ?? m[3] ?? m[4];
    const actual = el.getAttribute(attrName);
    if (actual === null) return false;
    if (hasVal && actual !== expected) return false;
  }
  rest = rest.replace(attrRe, "");

  const idMatch = rest.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch) {
    if (el.getAttribute("id") !== idMatch[1]) return false;
    rest = rest.replace(/#[a-zA-Z0-9_-]+/g, "");
  }

  const classMatches = rest.match(/\.([a-zA-Z0-9_-]+)/g) || [];
  for (const cls of classMatches) {
    if (!el.classList.contains(cls.slice(1))) return false;
  }
  rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();

  if (rest && rest !== "*") {
    if (el.tagName.toLowerCase() !== rest.toLowerCase()) return false;
  }
  return true;
}

function matchesSelector(el, selector) {
  const parts = String(selector || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const part of parts) {
    const tokens = part.split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    if (!matchesSimpleSelector(el, tokens[tokens.length - 1])) continue;
    let cur = el.parentNode;
    let idx = tokens.length - 2;
    while (idx >= 0 && cur) {
      if (matchesSimpleSelector(cur, tokens[idx])) idx--;
      cur = cur.parentNode;
    }
    if (idx < 0) return true;
  }
  return false;
}

class MiniClassList {
  constructor(el) {
    this._el = el;
    this._set = new Set();
  }
  _syncFromAttr(val) {
    this._set = new Set(String(val || "").split(/\s+/).filter(Boolean));
  }
  _syncToAttr() {
    this._el._attrs.set("class", [...this._set].join(" "));
  }
  add(...names) {
    for (const n of names) if (n) this._set.add(n);
    this._syncToAttr();
  }
  remove(...names) {
    for (const n of names) this._set.delete(n);
    this._syncToAttr();
  }
  toggle(name, force) {
    const next = force === undefined ? !this._set.has(name) : Boolean(force);
    if (next) this._set.add(name);
    else this._set.delete(name);
    this._syncToAttr();
    return next;
  }
  contains(name) {
    return this._set.has(name);
  }
}

const VOID_TAGS = new Set(["input", "br", "hr", "img", "meta", "link", "line", "circle", "rect", "path", "polyline", "polygon"]);

function parseHtmlInto(parent, html) {
  parent.childNodes = [];
  const src = String(html || "");
  const stack = [parent];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(src)) !== null) {
    const cur = stack[stack.length - 1];
    if (m[1]) {
      const closing = m[1].toLowerCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName.toLowerCase() === closing) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (m[2]) {
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || "";
      const selfClose = Boolean(m[4]) || VOID_TAGS.has(tag);
      const el = new MiniElement(tag, parent._ownerDoc);
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        const k = am[1];
        const v = am[2] !== undefined ? decodeEntities(am[2]) : am[3] !== undefined ? decodeEntities(am[3]) : am[4] !== undefined ? decodeEntities(am[4]) : "";
        el.setAttribute(k, v);
      }
      cur.appendChild(el);
      if (!selfClose) stack.push(el);
      continue;
    }
    if (m[5]) {
      cur.childNodes.push({ nodeType: 3, textContent: decodeEntities(m[5]), parentNode: cur });
    }
  }
}

class MiniElement {
  constructor(tagName = "div", ownerDoc = null) {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this._ownerDoc = ownerDoc;
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this.dataset = {};
    this.classList = new MiniClassList(this);
    this._listeners = new Map();
    this._innerHTML = "";
    this.disabled = false;
    this.value = "";
    this.title = "";
    this.width = 0;
    this.height = 0;
    this.scrollTop = 0;
    this.scrollHeight = 800;
    this.clientWidth = 600;
    this.clientHeight = 800;
    this.drawnCalls = [];
    this.style = {
      cssText: "",
      width: "",
      height: "",
      left: "",
      top: "",
      transform: "",
      pointerEvents: "",
      position: "",
      border: "",
      background: "",
      opacity: "",
      zIndex: "",
      setProperty() {},
      getPropertyValue() {
        return "";
      },
      removeProperty() {},
    };
    this._rectOverride = null;
  }

  get id() {
    return this.getAttribute("id") || "";
  }
  set id(v) {
    this.setAttribute("id", String(v ?? ""));
  }

  get src() {
    return this.getAttribute("src") || "";
  }
  set src(v) {
    this.setAttribute("src", String(v ?? ""));
  }

  get className() {
    return this.getAttribute("class") || "";
  }
  set className(v) {
    this.setAttribute("class", String(v ?? ""));
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur.tagName === "BODY") return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }

  get firstElementChild() {
    return this.children[0] || null;
  }

  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(val) {
    this._innerHTML = String(val ?? "");
    parseHtmlInto(this, this._innerHTML);
  }

  get textContent() {
    return this.childNodes.map((n) => n.textContent || "").join("");
  }
  set textContent(val) {
    const s = String(val ?? "");
    this.childNodes = [{ nodeType: 3, textContent: s, parentNode: this }];
    this._innerHTML = s;
  }

  getContext(type) {
    if (this.tagName !== "CANVAS" || type !== "2d") return null;
    const self = this;
    return {
      drawImage(src, x, y, w, h) {
        self.drawnCalls.push({ src, x, y, w, h });
      },
    };
  }

  appendChild(child) {
    if (child.parentNode && typeof child.parentNode.removeChild === "function") {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child, ref) {
    if (child.parentNode && typeof child.parentNode.removeChild === "function") {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    if (child) child.parentNode = null;
    return child;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  setAttribute(name, value) {
    const k = String(name);
    const v = String(value ?? "");
    this._attrs.set(k, v);
    if (k === "class") this.classList._syncFromAttr(v);
    if (k === "value") this.value = v;
    if (k === "title") this.title = v;
    if (k === "disabled") this.disabled = true;
    if (k.startsWith("data-")) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = v;
    }
  }

  getAttribute(name) {
    const k = String(name);
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }

  hasAttribute(name) {
    return this._attrs.has(String(name));
  }

  removeAttribute(name) {
    const k = String(name);
    this._attrs.delete(k);
    if (k === "disabled") this.disabled = false;
  }

  getBoundingClientRect() {
    let cur = this;
    while (cur) {
      if (cur.classList?.contains?.("hidden")) {
        return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
      }
      cur = cur.parentNode;
    }
    if (typeof this._rectOverride === "function") return this._rectOverride();
    if (this._rectOverride) return this._rectOverride;
    return { left: 100, top: 80, width: 400, height: 600, right: 500, bottom: 680 };
  }

  matches(sel) {
    return matchesSelector(this, sel);
  }

  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.matches(sel)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }

  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  removeEventListener(type, fn) {
    const arr = this._listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }

  dispatchEvent(ev) {
    const event = {
      type: ev?.type || String(ev || ""),
      bubbles: ev?.bubbles !== false,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this._stopped = true;
      },
      ...ev,
      target: ev?.target || this,
    };
    let cur = this;
    while (cur) {
      const fns = cur._listeners?.get?.(event.type) || [];
      for (const fn of [...fns]) {
        fn(event);
      }
      if (event._stopped || !event.bubbles) break;
      cur = cur.parentNode;
    }
    return !event.defaultPrevented;
  }

  click() {
    this.dispatchEvent({ type: "click", bubbles: true });
  }

  focus() {}
  select() {}
  scrollIntoView() {}
}

function createMockDocument() {
  const listeners = new Map();
  const doc = {
    visibilityState: "visible",
    activeElement: null,
    body: null,
    documentElement: null,
    createElement(tag) {
      return new MiniElement(tag, doc);
    },
    getElementById(id) {
      return doc.body.querySelector(`#${id}`);
    },
    querySelector(sel) {
      return doc.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.body.querySelectorAll(sel);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const arr = [...(listeners.get(ev.type) || [])];
      for (const fn of arr) fn(ev);
    },
    _listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
  };
  doc.body = new MiniElement("body", doc);
  doc.documentElement = new MiniElement("html", doc);
  doc.documentElement.appendChild(doc.body);
  return doc;
}

function createMockWebSocketClass() {
  const instances = [];
  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.binaryType = "blob";
      this.readyState = MockWebSocket.CONNECTING;
      this.sent = [];
      this.closedCalls = [];
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      instances.push(this);
    }

    send(data) {
      this.sent.push(data);
    }

    close(code = 1000, reason = "") {
      this.readyState = MockWebSocket.CLOSED;
      this.closedCalls.push({ code, reason });
    }

    _open() {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.({});
    }

    _receiveBinary(ab) {
      this.onmessage?.({ data: ab });
    }

    _receiveJson(obj) {
      this.onmessage?.({ data: JSON.stringify(obj) });
    }

    _serverClose(code = 1000, reason = "") {
      this.readyState = MockWebSocket.CLOSED;
      this.onclose?.({ code, reason });
    }

    sentJson() {
      return this.sent.map((x) => JSON.parse(x));
    }
  }
  MockWebSocket.instances = instances;
  return MockWebSocket;
}

function loadRemoteStageModule() {
  const code = fs.readFileSync(STAGE_JS_PATH, "utf8");
  const mod = { exports: {} };
  const ctx = vm.createContext({
    module: mod,
    exports: mod.exports,
    console,
    TextDecoder,
    Blob,
    Buffer,
    ArrayBuffer,
    Uint8Array,
    DataView,
    URL,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => {
      const id = setInterval(fn, ms);
      id?.unref?.();
      return id;
    },
    clearInterval,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Set,
    Map,
    JSON,
    encodeURIComponent,
  });
  vm.runInContext(code, ctx, { filename: "remote-browser-stage.js" });
  return mod.exports;
}

function createWorkbenchIntegrationHarness({ native = false, chats = [], activeChatId = "chat_1" } = {}) {
  const doc = createMockDocument();
  const MockWS = createMockWebSocketClass();
  const storage = new Map();
  const nativePosts = [];
  const apiCalls = [];
  const toasts = [];
  const winListeners = new Map();

  const workspaceMain = doc.createElement("main");
  workspaceMain.id = "workspaceMain";
  const primaryPane = doc.createElement("div");
  primaryPane.id = "primaryPane";
  const wbPane = doc.createElement("aside");
  wbPane.id = "workbenchPane";
  wbPane.classList.add("wb-shell", "hidden");
  workspaceMain.appendChild(primaryPane);
  workspaceMain.appendChild(wbPane);
  doc.body.appendChild(workspaceMain);

  const windowObj = {
    location: {
      protocol: "https:",
      host: "remote.example.test",
      hostname: "remote.example.test",
      origin: "https://remote.example.test",
    },
    __WORKBENCH_NATIVE_BROWSER__: native,
    webkit: native
      ? {
          messageHandlers: {
            nativeBrowser: {
              postMessage(msg) {
                nativePosts.push(msg);
              },
            },
          },
        }
      : undefined,
    WebSocket: MockWS,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    getComputedStyle() {
      return { zIndex: "26" };
    },
    open() {},
  };

  const sandbox = {
    window: windowObj,
    globalThis: windowObj,
    self: windowObj,
    document: doc,
    location: windowObj.location,
    WebSocket: MockWS,
    CSS: { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, "\\$&") },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    requestAnimationFrame: (fn) => {
      fn();
      return 1;
    },
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => {
      const id = setInterval(fn, ms);
      id?.unref?.();
      return id;
    },
    clearInterval,
    TextDecoder,
    Blob,
    Buffer,
    ArrayBuffer,
    Uint8Array,
    DataView,
    URL,
    console,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Set,
    Map,
    WeakMap,
    JSON,
    encodeURIComponent,
    decodeURIComponent,
  };
  windowObj.window = windowObj;
  windowObj.document = doc;
  windowObj.localStorage = sandbox.localStorage;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(WATCH_UI_JS_PATH, "utf8"), ctx, { filename: "browser-watch-ui.js" });
  vm.runInContext(fs.readFileSync(STAGE_JS_PATH, "utf8"), ctx, { filename: "remote-browser-stage.js" });
  vm.runInContext(fs.readFileSync(WORKBENCH_JS_PATH, "utf8"), ctx, { filename: "workbench.js" });

  const state = {
    chats: chats.length
      ? chats
      : [
          {
            id: activeChatId,
            title: "测试协作对话",
            defaultCwd: "/tmp/repo",
            members: [],
            resources: [],
            previewServers: [],
          },
        ],
    activeView: { kind: "chat", id: activeChatId },
    splitView: false,
  };

  windowObj.AgentWorkbench.init({
    state,
    api: async (url, init = {}) => {
      apiCalls.push({ url, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith("/browser/tabs")) return { ok: true, tabs: [], foregroundTabs: [] };
      if (url.includes("/browser/console") || url.includes("/browser/network")) return { ok: true, entries: [] };
      if (url.endsWith("/workspaces")) return { ok: true, workspaces: [{ path: "/tmp/repo" }] };
      if (url.endsWith("/resources")) return { ok: true, resources: [] };
      return { ok: true };
    },
    showToast: (msg, isErr = false) => toasts.push({ msg, isErr }),
    esc: (s) =>
      String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;"),
    fmtAgo: () => "刚刚",
    fmtTime: () => "12:00",
    renderSafeMarkdown: (s) => String(s || ""),
    closeSplitViewForWorkbench: () => {},
  });

  return {
    window: windowObj,
    document: doc,
    wb: windowObj.AgentWorkbench,
    MockWS,
    nativePosts,
    apiCalls,
    toasts,
    state,
  };
}

// ==================== 1. Binary Frame Parsing ====================

test("parseBinaryFrame unpacks [4B UInt32BE metaLen][UTF-8 JSON][JPEG] accurately including UTF-8 and sliced views", () => {
  const stage = loadRemoteStageModule();
  const meta = {
    seq: 42,
    width: 960,
    height: 600,
    url: "https://example.com/login?next=%2Fhome",
    title: "统一登录 · 身份验证",
    loading: false,
    canGoBack: true,
    canGoForward: false,
  };
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9]);
  const ab = packBinaryFrame(meta, jpeg);

  const parsed = stage.parseBinaryFrame(ab);
  assert.ok(parsed);
  assert.deepEqual(parsed.meta, meta);
  assert.deepEqual([...parsed.jpegBytes], [...jpeg]);

  // Pooled Uint8Array view with non-zero byteOffset
  const padded = new Uint8Array(ab.byteLength + 12);
  padded.set(new Uint8Array(ab), 7);
  const subView = padded.subarray(7, 7 + ab.byteLength);
  const parsedSub = stage.parseBinaryFrame(subView);
  assert.ok(parsedSub);
  assert.equal(parsedSub.meta.seq, 42);
  assert.equal(parsedSub.meta.title, "统一登录 · 身份验证");
  assert.deepEqual([...parsedSub.jpegBytes], [...jpeg]);

  // Reject malformed / truncated frames cleanly
  assert.equal(stage.parseBinaryFrame(null), null);
  assert.equal(stage.parseBinaryFrame(new ArrayBuffer(3)), null);
  assert.equal(stage.parseBinaryFrame(new Uint8Array([0, 0, 0, 0, 1, 2])), null); // metaLen = 0
  assert.equal(stage.parseBinaryFrame(new Uint8Array([0, 0, 0, 99, 123, 125])), null); // truncated meta
  // Valid JSON but 0 JPEG bytes
  const noJpeg = Buffer.alloc(4 + 2);
  noJpeg.writeUInt32BE(2, 0);
  noJpeg.write("{}", 4);
  assert.equal(stage.parseBinaryFrame(noJpeg), null);
  // Invalid JSON
  const badJson = Buffer.alloc(4 + 3 + 2);
  badJson.writeUInt32BE(3, 0);
  badJson.write("{x}", 4);
  badJson[7] = 0xff;
  badJson[8] = 0xd8;
  assert.equal(stage.parseBinaryFrame(badJson), null);
});

// ==================== 2. Letterbox + Pinch-Zoom + Pan Coordinate Mapping ====================

test("mapClientPointToNormalized removes letterbox margins, applies zoom+pan inverse, and rejects clicks outside frame", () => {
  const stage = loadRemoteStageModule();
  // Portrait container 400x800 at (100, 50), landscape 960x480 (2:1) frame -> baseW=400, baseH=200, letterbox top=300 bottom=300
  const rect = { left: 100, top: 50, width: 400, height: 800 };

  // Center of container -> (0.5, 0.5)
  const center = stage.mapClientPointToNormalized(300, 450, rect, 960, 480, { scale: 1, panX: 0, panY: 0 });
  assert.ok(center);
  assert.ok(Math.abs(center.nx - 0.5) < 1e-6);
  assert.ok(Math.abs(center.ny - 0.5) < 1e-6);

  // Top-left & bottom-right of fitted image (local y=300..500 -> client y=350..550)
  const tl = stage.mapClientPointToNormalized(100, 350, rect, 960, 480);
  const br = stage.mapClientPointToNormalized(500, 550, rect, 960, 480);
  assert.ok(tl && Math.abs(tl.nx - 0) < 1e-6 && Math.abs(tl.ny - 0) < 1e-6);
  assert.ok(br && Math.abs(br.nx - 1) < 1e-6 && Math.abs(br.ny - 1) < 1e-6);

  // Click in top letterbox bar (client y=200 -> local y=150 < 300) MUST be rejected
  assert.equal(stage.mapClientPointToNormalized(300, 200, rect, 960, 480), null);
  // Click in bottom letterbox bar (client y=620 -> local y=570 > 500) MUST be rejected
  assert.equal(stage.mapClientPointToNormalized(300, 620, rect, 960, 480), null);

  // Landscape container with portrait frame (left/right letterbox bars): container 800x400, frame 200x400 -> baseW=200, baseH=400, left/right margin=300
  const wideRect = { left: 0, top: 0, width: 800, height: 400 };
  assert.equal(stage.mapClientPointToNormalized(100, 200, wideRect, 200, 400), null);
  assert.equal(stage.mapClientPointToNormalized(700, 200, wideRect, 200, 400), null);
  const insideWide = stage.mapClientPointToNormalized(350, 100, wideRect, 200, 400);
  assert.ok(insideWide);
  assert.ok(Math.abs(insideWide.nx - 0.25) < 1e-6);
  assert.ok(Math.abs(insideWide.ny - 0.25) < 1e-6);

  // Zoomed 2x + panned (+100, -50) on portrait container:
  // drawW = 800, drawH = 400, drawLeft = (400-800)/2 + 100 = -100, drawTop = (800-400)/2 - 50 = 150
  // Image center is at local (300, 350) -> client (400, 400)
  const zoomedCenter = stage.mapClientPointToNormalized(400, 400, rect, 960, 480, {
    scale: 2,
    panX: 100,
    panY: -50,
  });
  assert.ok(zoomedCenter);
  assert.ok(Math.abs(zoomedCenter.nx - 0.5) < 1e-6);
  assert.ok(Math.abs(zoomedCenter.ny - 0.5) < 1e-6);

  // Quarter point under 2x zoom + pan: local (100, 250) -> client (200, 300) => nx=(100-(-100))/800=0.25, ny=(250-150)/400=0.25
  const zoomedQuarter = stage.mapClientPointToNormalized(200, 300, rect, 960, 480, {
    scale: 2,
    panX: 100,
    panY: -50,
  });
  assert.ok(zoomedQuarter);
  assert.ok(Math.abs(zoomedQuarter.nx - 0.25) < 1e-6);
  assert.ok(Math.abs(zoomedQuarter.ny - 0.25) < 1e-6);
});

// ==================== 3. Streaming, Zero-Leak Decode, Ack, Gestures, IME & Visibility ====================

test("RemoteBrowserStage decodes binary frames without leaking bitmaps, sends start/ack/tap/scroll/IME/key/pause/resume", async () => {
  const stageMod = loadRemoteStageModule();
  const doc = createMockDocument();
  const MockWS = createMockWebSocketClass();
  const host = doc.createElement("div");
  doc.body.appendChild(host);

  let closedBitmaps = 0;
  let metaReceived = null;
  let switchedToProxy = 0;

  const inst = stageMod.create(host, {
    chatId: "chat_abc",
    target: "background",
    tabId: "bg-2",
    document: doc,
    WebSocket: MockWS,
    location: { protocol: "https:", host: "my.host:8443" },
    createImageBitmap: async () => ({
      width: 960,
      height: 480,
      close() {
        closedBitmaps++;
      },
    }),
    onFrameMeta: (meta) => {
      metaReceived = meta;
    },
    onSwitchToProxy: () => {
      switchedToProxy++;
    },
  });

  assert.equal(MockWS.instances.length, 1);
  const ws = MockWS.instances[0];
  assert.equal(ws.url, "wss://my.host:8443/ws/chats/chat_abc/browser-stream?target=background&tabId=bg-2");
  assert.equal(ws.binaryType, "arraybuffer");

  // Open WS -> sends locked start payload immediately
  ws._open();
  assert.deepEqual(ws.sentJson()[0], {
    type: "start",
    target: "background",
    tabId: "bg-2",
    maxWidth: 960,
    quality: 0.65,
    inputMode: "appkit",
  });

  // Deliver binary frame -> draws to canvas, closes bitmap, sends ack, invokes onFrameMeta
  const frameAb = packBinaryFrame({
    seq: 7,
    width: 960,
    height: 480,
    url: "https://sso.example.com/verify",
    title: "扫码验证",
    loading: false,
    canGoBack: true,
    canGoForward: false,
  });
  ws._receiveBinary(frameAb);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(closedBitmaps, 1);
  assert.equal(metaReceived?.seq, 7);
  assert.equal(metaReceived?.title, "扫码验证");
  const canvas = host.querySelector("[data-rbs-canvas]");
  assert.equal(canvas.drawnCalls.length, 1);
  assert.deepEqual(ws.sentJson()[1], { type: "ack", seq: 7 });
  assert.equal(inst.getState().status, "streaming");

  // Configure stage rect: 400x800 at (100, 50) -> image fits at local y=300..500 (client y=350..550)
  const stageEl = host.querySelector("[data-rbs-stage]");
  stageEl._rectOverride = { left: 100, top: 50, width: 400, height: 800, right: 500, bottom: 850 };

  // Click inside letterbox -> NO tap emitted
  const sentBeforeLetterbox = ws.sent.length;
  stageEl.dispatchEvent({ type: "mousedown", button: 0, clientX: 300, clientY: 120 });
  stageEl.dispatchEvent({ type: "mouseup", button: 0, clientX: 300, clientY: 120 });
  assert.equal(ws.sent.length, sentBeforeLetterbox);

  // Click at frame center -> sends tap + spawns ripple
  stageEl.dispatchEvent({ type: "mousedown", button: 0, clientX: 300, clientY: 450 });
  stageEl.dispatchEvent({ type: "mouseup", button: 0, clientX: 300, clientY: 450 });
  const tapMsg = ws.sentJson().at(-1);
  assert.deepEqual(tapMsg, { type: "tap", nx: 0.5, ny: 0.5, button: "left", clicks: 1 });
  assert.ok(host.querySelector(".rbs-tap-ripple"));

  // Immediate second click -> clicks: 2 (double click)
  stageEl.dispatchEvent({ type: "mousedown", button: 0, clientX: 300, clientY: 450 });
  stageEl.dispatchEvent({ type: "mouseup", button: 0, clientX: 300, clientY: 450 });
  assert.equal(ws.sentJson().at(-1).clicks, 2);

  // Right click -> button: "right"
  stageEl.dispatchEvent({ type: "contextmenu", clientX: 300, clientY: 450 });
  assert.deepEqual(ws.sentJson().at(-1), { type: "tap", nx: 0.5, ny: 0.5, button: "right", clicks: 1 });

  // Pinch-zoom > 1.05 reveals 1x reset button; clicking resets zoom
  const zoomBtn = host.querySelector("[data-rbs-zoom-reset]");
  assert.ok(zoomBtn.classList.contains("hidden"));
  inst._internal.setTransform(2.2, 40, -20);
  assert.ok(!zoomBtn.classList.contains("hidden"));
  zoomBtn.click();
  assert.equal(inst.getState().scale, 1);
  assert.ok(zoomBtn.classList.contains("hidden"));

  // Wheel scroll -> sends throttled scroll payload
  stageEl.dispatchEvent({ type: "wheel", clientX: 300, clientY: 450, deltaX: 0, deltaY: 120, deltaMode: 0 });
  await new Promise((r) => setTimeout(r, 45));
  assert.deepEqual(ws.sentJson().at(-1), { type: "scroll", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 120 });

  // IME input bar: composition Enter ignored, send button emits insert_text & clears input
  const imeInput = host.querySelector("[data-rbs-ime-input]");
  const imeSend = host.querySelector("[data-rbs-ime-send]");
  imeInput.value = "你好验证码8842";
  const countBeforeComp = ws.sent.length;
  imeInput.dispatchEvent({ type: "keydown", key: "Enter", isComposing: true });
  assert.equal(ws.sent.length, countBeforeComp);
  imeSend.click();
  assert.deepEqual(ws.sentJson().at(-1), { type: "insert_text", text: "你好验证码8842" });
  assert.equal(imeInput.value, "");

  // Functional keys: Enter / Backspace / Tab / Escape
  for (const key of ["Enter", "Backspace", "Tab", "Escape"]) {
    host.querySelector(`[data-rbs-key="${key}"]`).click();
    assert.deepEqual(ws.sentJson().at(-1), { type: "key", key });
  }

  // Accessibility-gated inputMode switch & Soft-Lock notice + inline confirm Lock Mac
  const modeSeg = host.querySelector("[data-rbs-input-mode-seg]");
  const softLockNote = host.querySelector("[data-rbs-softlock-note]");
  assert.ok(modeSeg.classList.contains("hidden"));
  assert.ok(softLockNote.classList.contains("hidden"));

  inst.updateDisplayState({ accessibilityGranted: true, softLockActive: true, softLockStyle: "black" });
  assert.ok(!modeSeg.classList.contains("hidden"));
  assert.ok(softLockNote.classList.contains("hidden"), "redundant Mac 隐私遮罩已开启 note must stay hidden");
  assert.equal(softLockNote.textContent, "");
  assert.equal(host.querySelector("[data-rbs-conn-dot]").title, "隐私遮罩已开启");

  host.querySelector('[data-rbs-input-mode="cgevent"]').click();
  assert.equal(ws.sentJson().at(-1).type, "start");
  assert.equal(ws.sentJson().at(-1).inputMode, "cgevent");

  // Lock Mac requires 2-step inline confirm
  const countBeforeLockTrigger = ws.sent.length;
  host.querySelector("[data-rbs-lock-trigger]").click();
  assert.equal(ws.sent.length, countBeforeLockTrigger);
  assert.ok(!host.querySelector("[data-rbs-lock-confirm]").classList.contains("hidden"));
  host.querySelector("[data-rbs-lock-confirm-yes]").click();
  assert.deepEqual(ws.sentJson().at(-1), { type: "soft_lock", action: "lock_mac" });

  // Visibilitychange pause / resume
  doc.visibilityState = "hidden";
  doc.dispatchEvent({ type: "visibilitychange" });
  assert.deepEqual(ws.sentJson().at(-1), { type: "pause" });

  doc.visibilityState = "visible";
  doc.dispatchEvent({ type: "visibilitychange" });
  assert.deepEqual(ws.sentJson().at(-1), { type: "resume" });

  // Honest status overlay for all required states + switch to proxy button (minimal 3~6 char titles, default detail empty/hidden)
  const allStates = [
    "screen_locked",
    "display_asleep",
    "window_minimized",
    "slot_missing",
    "native_offline",
    "disconnected_by_host",
    "idle_timeout",
    "preempted",
    "reconnecting",
  ];
  for (const st of allStates) {
    inst.setStatus(st);
    const overlay = host.querySelector("[data-rbs-status-overlay]");
    assert.ok(!overlay.classList.contains("hidden"), `overlay visible for ${st}`);
    assert.equal(overlay.getAttribute("data-rbs-status"), st);
    const titleText = host.querySelector("[data-rbs-overlay-title]").textContent.trim();
    assert.ok(titleText.length >= 3 && titleText.length <= 12, `concise title for ${st}: ${titleText}`);
    const detailEl = host.querySelector("[data-rbs-overlay-detail]");
    assert.equal(detailEl.textContent, "");
    assert.ok(detailEl.classList.contains("hidden"), `empty detail must be hidden for ${st}`);
  }
  inst.setStatus("screen_locked");
  assert.equal(host.querySelector("[data-rbs-overlay-title]").textContent, "Mac 已锁屏");
  host.querySelector('[data-rbs-action="switch_proxy"]').click();
  assert.equal(switchedToProxy, 1);

  // Server custom close codes (4001 preempted / 4002 idle_timeout / 4003 disconnected_by_host) map cleanly
  ws._serverClose(4001, "");
  assert.equal(inst.getState().status, "preempted");
  assert.equal(host.querySelector("[data-rbs-status-overlay]").getAttribute("data-rbs-status"), "preempted");

  // Destroy cleans up socket and document visibilitychange listener
  inst.connect();
  const ws2 = MockWS.instances[1];
  ws2._open();
  inst.destroy();
  assert.equal(ws2.closedCalls.length, 1);
  assert.equal(doc._listenerCount("visibilitychange"), 0);
});

// ==================== 4. Fallback Image + URL.revokeObjectURL Zero-Leak Test ====================

test("RemoteBrowserStage revokes object URL immediately on Image load and error fallback", async () => {
  const stageMod = loadRemoteStageModule();
  const doc = createMockDocument();
  const MockWS = createMockWebSocketClass();
  const host = doc.createElement("div");
  doc.body.appendChild(host);

  const createdUrls = [];
  const revokedUrls = [];
  class MockImage {
    constructor() {
      this.naturalWidth = 640;
      this.naturalHeight = 360;
    }
    set src(u) {
      this._src = u;
      setTimeout(() => this.onload?.(), 1);
    }
  }

  const inst = stageMod.create(host, {
    chatId: "chat_img",
    target: "foreground",
    tabId: "tab-1",
    document: doc,
    WebSocket: MockWS,
    createImageBitmap: null,
    Image: MockImage,
    URL: {
      createObjectURL: () => {
        const u = `blob:mock-${createdUrls.length + 1}`;
        createdUrls.push(u);
        return u;
      },
      revokeObjectURL: (u) => revokedUrls.push(u),
    },
  });

  const ws = MockWS.instances[0];
  ws._open();
  ws._receiveBinary(packBinaryFrame({ seq: 1, width: 640, height: 360 }));
  await new Promise((r) => setTimeout(r, 15));

  assert.deepEqual(createdUrls, ["blob:mock-1"]);
  assert.deepEqual(revokedUrls, ["blob:mock-1"]);
  assert.deepEqual(ws.sentJson().at(-1), { type: "ack", seq: 1 });
  inst.destroy();
});

// ==================== 5. Workbench Remote Integration & Mode Switching ====================

test("workbench remote mode auto-enters native stream on Mac-opened tabs and watches, forwards toolbar nav, and cleans up WS", async () => {
  const h = createWorkbenchIntegrationHarness({ native: false, activeChatId: "chat_remote" });

  // Open a foreground tab hydrated from Mac while Mac stream is initially offline
  h.wb._automation.applyServerForegroundTabsSnapshot("chat_remote", {
    foregroundTabs: [{ tabId: "tab-fg-1", url: "https://example.com/dashboard", title: "Dashboard", active: true }],
    activeForegroundTabId: "tab-fg-1",
    fromHydrate: true,
    alignActiveTab: true,
  });
  h.wb.openTab("chat_remote", { kind: "browser", url: "https://example.com/dashboard" });

  // Initially offline: mode switcher hidden, normal web iframe active, no WS opened
  const paneEl = h.document.querySelector('[data-wb-browser-tab-pane="tab-fg-1"]');
  assert.ok(paneEl);
  assert.ok(paneEl.querySelector("[data-wb-remote-mode-seg]").classList.contains("hidden"));
  assert.equal(h.MockWS.instances.length, 0);

  // Status update announces Mac stream online -> auto-enters native stream mode for Mac-opened foreground tab
  h.wb.onStatusUpdate({
    workbenchActivity: {
      nativeBrowserStreamConnected: true,
      nativeDisplayState: {
        screenLocked: false,
        displayAsleep: false,
        softLockActive: true,
        softLockStyle: "black",
        accessibilityGranted: true,
        windowMinimized: false,
      },
    },
  });

  assert.equal(h.wb._automation.isRemoteNativeStreamActive("chat_remote", "tab-fg-1"), true);
  assert.equal(h.MockWS.instances.length, 1);
  const fgWs = h.MockWS.instances[0];
  assert.equal(fgWs.url, "wss://remote.example.test/ws/chats/chat_remote/browser-stream?target=foreground&tabId=tab-fg-1");
  fgWs._open();

  // Mode toggle is now visible and "原生画面" is active
  assert.ok(!paneEl.querySelector("[data-wb-remote-mode-seg]").classList.contains("hidden"));
  assert.ok(paneEl.querySelector('[data-wb-remote-mode="native"]').classList.contains("active"));

  // Frame meta updates URL bar, title, and back/forward buttons in place
  fgWs._receiveBinary(
    packBinaryFrame({
      seq: 3,
      width: 960,
      height: 600,
      url: "https://example.com/settings",
      title: "账号设置",
      loading: false,
      canGoBack: true,
      canGoForward: false,
    }),
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(paneEl.querySelector("[data-wb-browser-url]").value, "https://example.com/settings");
  assert.equal(paneEl.querySelector('[data-wb-nav="back"]').disabled, false);
  assert.equal(paneEl.querySelector('[data-wb-nav="forward"]').disabled, true);

  // Toolbar back / reload / URL Enter send WS { type: "nav", action, url }
  paneEl.querySelector('[data-wb-nav="back"]').click();
  assert.deepEqual(fgWs.sentJson().at(-1), { type: "nav", action: "back" });

  paneEl.querySelector('[data-wb-nav="reload"]').click();
  assert.deepEqual(fgWs.sentJson().at(-1), { type: "nav", action: "reload" });

  const urlInput = paneEl.querySelector("[data-wb-browser-url]");
  urlInput.value = "https://example.com/profile";
  urlInput.dispatchEvent({ type: "keydown", key: "Enter" });
  assert.deepEqual(fgWs.sentJson().at(-1), { type: "nav", action: "goto", url: "https://example.com/profile" });

  // Switch to Web Proxy destroys WS cleanly and restores iframe
  paneEl.querySelector('[data-wb-remote-mode="proxy"]').click();
  assert.equal(fgWs.closedCalls.length, 1);
  assert.equal(h.wb._automation.isRemoteNativeStreamActive("chat_remote", "tab-fg-1"), false);
  assert.ok(paneEl.querySelector("[data-wb-browser-iframe]"));

  // browser_watch bringToFront on background tab auto-enters native stream locked to (target="background", tabId="bg-9")
  h.wb.onBrowserWatchUpdatedEvent({
    chatId: "chat_remote",
    phase: "started",
    bringToFront: true,
    watch: {
      id: "w-1",
      chatId: "chat_remote",
      target: "background",
      tabId: "bg-9",
      status: "watching",
      bringToFront: true,
      reason: "需要扫码登录",
      baselineUrl: "https://login.example.com/qr",
    },
  });

  assert.equal(h.MockWS.instances.length, 2);
  const bgWs = h.MockWS.instances[1];
  assert.equal(bgWs.url, "wss://remote.example.test/ws/chats/chat_remote/browser-stream?target=background&tabId=bg-9");
  bgWs._open();

  // Hiding workbench pauses active remote stage immediately
  h.wb.hide("chat_remote");
  assert.deepEqual(bgWs.sentJson().at(-1), { type: "pause" });

  // Removing chat destroys remote stage cleanly
  h.wb.onChatRemoved("chat_remote");
  assert.equal(bgWs.closedCalls.length, 1);
});

// ==================== 6. Mac Desktop Soft-Lock Entry ====================

test("Mac native desktop workbench renders Soft-Lock shield menu and invokes nativeBrowser enterSoftLock or HTTP fallback", async () => {
  const h = createWorkbenchIntegrationHarness({ native: true, activeChatId: "chat_mac" });
  h.wb.openTab("chat_mac", { kind: "browser", url: "https://example.com" });

  const softLockBtn = h.document.querySelector("[data-wb-softlock-btn]");
  const softLockMenu = h.document.querySelector("[data-wb-softlock-menu]");
  assert.ok(softLockBtn, "desktop Soft-Lock shield button should exist");
  assert.ok(softLockMenu && softLockMenu.classList.contains("hidden"));
  assert.match(softLockBtn.title, /远程托管遮罩/);

  // Open menu and pick black mask
  softLockBtn.click();
  assert.ok(!softLockMenu.classList.contains("hidden"));
  softLockMenu.querySelector('[data-wb-softlock-style="black"]').click();
  assert.ok(softLockMenu.classList.contains("hidden"));
  assert.ok(h.nativePosts.some((m) => m.action === "enterSoftLock" && m.style === "black"));

  // Status update marks Soft-Lock active on button and menu label
  h.wb.onStatusUpdate({
    workbenchActivity: {
      nativeBrowserStreamConnected: true,
      nativeDisplayState: { softLockActive: true, softLockStyle: "black" },
    },
  });
  assert.ok(softLockBtn.classList.contains("active"));
  assert.ok(!softLockMenu.querySelector("[data-wb-softlock-state]").classList.contains("hidden"));

  // Fallback when webkit nativeBrowser bridge is unavailable -> POST /api/native-browser/soft-lock
  h.window.webkit = undefined;
  await h.wb.triggerDesktopSoftLock("wallpaper");
  const fallbackCall = h.apiCalls.find((c) => c.url === "/api/native-browser/soft-lock");
  assert.ok(fallbackCall);
  assert.equal(fallbackCall.method, "POST");
  assert.deepEqual(fallbackCall.body, { action: "enter", style: "wallpaper" });
});

// ==================== 7. Asset Wiring & Calm Monochrome Static Guardrails ====================

test("index.html and app.js wire remote-browser-stage assets and status updates in required order", () => {
  const html = fs.readFileSync(INDEX_HTML_PATH, "utf8");
  const cssStageIdx = html.indexOf('href="/remote-browser-stage.css"');
  const cssMobileIdx = html.indexOf('href="/mobile.css"');
  assert.ok(cssStageIdx > 0 && cssMobileIdx > 0 && cssStageIdx < cssMobileIdx, "remote-browser-stage.css must load before mobile.css");

  const jsStageIdx = html.indexOf('src="/remote-browser-stage.js"');
  const jsWbIdx = html.indexOf('src="/workbench.js"');
  assert.ok(jsStageIdx > 0 && jsWbIdx > 0 && jsStageIdx < jsWbIdx, "remote-browser-stage.js must load before workbench.js");

  const appJs = fs.readFileSync(APP_JS_PATH, "utf8");
  assert.match(appJs, /window\.AgentWorkbench\?\.onStatusUpdate\?\.\(/);
});

test("Calm Monochrome CSS redlines hold for remote-browser-stage.css and mobile remote section", () => {
  const stageCss = fs.readFileSync(STAGE_CSS_PATH, "utf8");
  const mobileCss = fs.readFileSync(MOBILE_CSS_PATH, "utf8");
  const mobileRemoteSlice = mobileCss.slice(mobileCss.indexOf("Remote Native Browser Stage"));

  for (const [label, css] of [
    ["remote-browser-stage.css", stageCss],
    ["mobile.css remote section", mobileRemoteSlice],
  ]) {
    assert.ok(!/border-left\s*:\s*[2-9]px\s+solid/i.test(css), `${label} must not use thick colored left rail`);
    assert.ok(!/border(?:-[a-z]+)?\s*:[^;]*dashed/i.test(css), `${label} must not use dashed empty-state borders`);
    assert.ok(!/@keyframes\s+[a-z0-9_-]*(spin|pulse|glow)/i.test(css), `${label} must not define spin/pulse/glow keyframes`);
    assert.ok(!/animation\s*:[^;]*(spin|pulse|glow)/i.test(css), `${label} must not use spin/pulse/glow animations`);
    assert.ok(!/\.spinner\b/i.test(css), `${label} must not define spinner classes`);
    assert.ok(!/border(?:-color)?\s*:[^;]*(var\(--red|var\(--amber|var\(--blue|#ef4444|#dc2626|#f59e0b|#3b82f6)/i.test(css), `${label} must not use colored outer borders`);
  }

  // Dual-theme parity check
  assert.match(stageCss, /html\.dark\s+\.rbs-stage/);
  assert.match(stageCss, /html\.dark\s+\.rbs-status-panel/);
  assert.match(stageCss, /html\.dark\s+\.rbs-ime-bar/);
  assert.match(stageCss, /html\.dark\s+\.rbs-notice-bar/);
  assert.match(stageCss, /html\.dark\s+\.wb-browser-dropdown\.wb-softlock-menu/);
  assert.match(mobileRemoteSlice, /touch-action:\s*none/);
  assert.match(mobileRemoteSlice, /env\(safe-area-inset-bottom/);

  // [P0] Topbar ultra-compact single-line & compactChrome hiding + mobile single-line bar
  const topbarBlock = stageCss.match(/(?:^|\n)\.rbs-topbar\s*\{[^}]*\}/)?.[0] || "";
  assert.match(topbarBlock, /flex-wrap:\s*nowrap/);
  assert.match(stageCss, /\.rbs-root\.is-compact-chrome\s+\.rbs-topbar\s*\{[^}]*display:\s*none/);
  assert.match(stageCss, /\.rbs-status-detail\.hidden\s*\{[^}]*display:\s*none\s*!important/);
  assert.match(stageCss, /@container\s*\(max-width:\s*520px\)[\s\S]*?\.wb-remote-mode-seg\s*\{[^}]*display:\s*none\s*!important/);
  const leftBlock = stageCss.match(/\.rbs-topbar-left\s*\{[^}]*\}/)?.[0] || "";
  assert.match(leftBlock, /overflow:\s*hidden/);
  assert.doesNotMatch(stageCss, /\.rbs-softlock-note\b/, "dead .rbs-softlock-note CSS must be removed");
  assert.match(stageCss, /\.rbs-status-panel\.is-compact\s*\{[^}]*align-items:\s*center/);
  assert.match(mobileCss, /\.wb-hide-panel-btn\s*\{[^}]*display:\s*none\s*!important/);
  assert.match(mobileRemoteSlice, /\.wb-browser-bar\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(mobileRemoteSlice, /\.wb-remote-mode-seg\s*\{[^}]*display:\s*none\s*!important/);
  assert.match(mobileRemoteSlice, /#workbenchPane\s+\.rbs-topbar\s*\{[^}]*display:\s*none/);
  assert.match(mobileRemoteSlice, /\.rbs-topbar\s*\{[^}]*flex-wrap:\s*nowrap/);

  // [P2 #10 & #11] URL input right padding & widened Soft-Lock menu
  assert.match(stageCss, /\.wb-browser-url,\s*\.wb-url-input\s*\{[^}]*padding-right:\s*3[2-8]px/);
  const softLockMenuWidthMatch = stageCss.match(/\.wb-browser-dropdown\.wb-softlock-menu\s*\{[^}]*width:\s*(\d+)px/);
  assert.ok(softLockMenuWidthMatch && Number(softLockMenuWidthMatch[1]) >= 264, "Soft-Lock menu width should be >= 264px");
});

// ==================== 8. QA Regression Suite (P0/P1/P2) ====================

test("QA P1 #3: terminal ended viewers never overwrite status or auto-reconnect across Mac lock->unlock", () => {
  const stageMod = loadRemoteStageModule();
  for (const [closeCode, expectedStatus] of [
    [4001, "preempted"],
    [4002, "idle_timeout"],
    [4003, "disconnected_by_host"],
    [4004, "session_revoked"],
  ]) {
    const doc = createMockDocument();
    const MockWS = createMockWebSocketClass();
    const host = doc.createElement("div");
    doc.body.appendChild(host);

    const inst = stageMod.create(host, {
      chatId: "chat_term",
      target: "foreground",
      tabId: "tab-1",
      document: doc,
      WebSocket: MockWS,
    });
    const ws = MockWS.instances[0];
    ws._open();
    ws._serverClose(closeCode, "");
    assert.equal(inst.getState().status, expectedStatus);
    assert.equal(MockWS.instances.length, 1);

    // Mac locks then unlocks -> MUST stay in terminal status with ZERO reconnects
    inst.updateDisplayState({ screenLocked: true, softLockActive: false }, { streamConnected: true });
    assert.equal(inst.getState().status, expectedStatus);
    assert.equal(MockWS.instances.length, 1);

    inst.updateDisplayState({ screenLocked: false, softLockActive: false }, { streamConnected: true });
    assert.equal(inst.getState().status, expectedStatus);
    assert.equal(MockWS.instances.length, 1);

    // Tab reveal resume() also must NOT hijack active viewer
    inst.resume();
    assert.equal(inst.getState().status, expectedStatus);
    assert.equal(MockWS.instances.length, 1);

    inst.destroy();
  }
});

test("QA P1 #5: Lock Mac fallback HTTP 503/network error catches cleanly with zero unhandled rejections and surfaces feedback", async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    // 1. Standalone RemoteBrowserStage with rejecting fallback
    const stageMod = loadRemoteStageModule();
    const doc = createMockDocument();
    const MockWS = createMockWebSocketClass();
    const host = doc.createElement("div");
    doc.body.appendChild(host);
    const notices = [];

    const inst = stageMod.create(host, {
      chatId: "chat_503",
      target: "foreground",
      tabId: "tab-1",
      document: doc,
      WebSocket: MockWS,
      onNotice: (msg, isErr) => notices.push({ msg, isErr }),
      onSoftLockFallback: async () => {
        throw new Error("HTTP 503: Mac 原生客户端未连接");
      },
    });
    // WS stays closed -> click Lock Mac -> Confirm
    MockWS.instances[0]._serverClose(4003, "disconnected_by_host");
    host.querySelector("[data-rbs-lock-trigger]").click();
    host.querySelector("[data-rbs-lock-confirm-yes]").click();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(unhandled.length, 0, "must produce zero unhandled rejections");
    const noticeBar = host.querySelector("[data-rbs-notice-bar]");
    assert.ok(!noticeBar.classList.contains("hidden"));
    assert.ok(noticeBar.classList.contains("is-error"));
    assert.match(host.querySelector("[data-rbs-notice-text]").textContent, /503/);
    assert.ok(notices.some((n) => n.isErr && /503/.test(n.msg)));
    inst.destroy();

    // 2. Workbench integration onSoftLockFallback with rejecting B.api (HTTP 503)
    const h = createWorkbenchIntegrationHarness({ native: false, activeChatId: "chat_wb_503" });
    h.wb._automation.applyServerForegroundTabsSnapshot("chat_wb_503", {
      foregroundTabs: [{ tabId: "tab-503", url: "https://example.com", title: "Test", active: true }],
      activeForegroundTabId: "tab-503",
      fromHydrate: true,
      alignActiveTab: true,
    });
    h.wb.onStatusUpdate({
      workbenchActivity: { nativeBrowserStreamConnected: true, nativeDisplayState: { screenLocked: false } },
    });
    h.wb.openTab("chat_wb_503", { kind: "browser", url: "https://example.com" });
    // Replace B.api via a fresh harness where soft-lock returns 503
    const h2 = createWorkbenchIntegrationHarness({ native: false, activeChatId: "chat_wb_503b" });
    // Re-init with rejecting soft-lock API
    h2.wb.init({
      state: h2.state,
      api: async (url) => {
        if (url === "/api/native-browser/soft-lock") {
          throw new Error("503 Service Unavailable");
        }
        if (url.endsWith("/browser/tabs")) return { ok: true, tabs: [], foregroundTabs: [] };
        return { ok: true, entries: [], workspaces: [], resources: [] };
      },
      showToast: (msg, isErr = false) => h2.toasts.push({ msg, isErr }),
      esc: (s) => String(s ?? ""),
      fmtAgo: () => "刚刚",
      fmtTime: () => "12:00",
      renderSafeMarkdown: (s) => String(s || ""),
      closeSplitViewForWorkbench: () => {},
    });
    h2.wb._automation.applyServerForegroundTabsSnapshot("chat_wb_503b", {
      foregroundTabs: [{ tabId: "tab-503b", url: "https://example.com", title: "Test", active: true }],
      activeForegroundTabId: "tab-503b",
      fromHydrate: true,
      alignActiveTab: true,
    });
    h2.wb.onStatusUpdate({
      workbenchActivity: { nativeBrowserStreamConnected: true, nativeDisplayState: { screenLocked: false } },
    });
    h2.wb.openTab("chat_wb_503b", { kind: "browser", url: "https://example.com" });
    h2.MockWS.instances.at(-1)._serverClose(4003, "disconnected_by_host");
    const pane = h2.document.querySelector('[data-wb-browser-tab-pane="tab-503b"]');
    pane.querySelector("[data-rbs-lock-trigger]").click();
    pane.querySelector("[data-rbs-lock-confirm-yes]").click();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(unhandled.length, 0, "workbench onSoftLockFallback must never leak unhandled rejections");
    assert.ok(h2.toasts.some((t) => t.isErr && /503/.test(t.msg)));
    h.wb.onChatRemoved("chat_wb_503");
    h2.wb.onChatRemoved("chat_wb_503b");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("QA P1 #7 & P2 #11: session_revoked, accessibility_required, error notices, slot_missing protection, and screen_locked UI hiding", async () => {
  const stageMod = loadRemoteStageModule();
  const doc = createMockDocument();
  const MockWS = createMockWebSocketClass();
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const notices = [];
  let reloginCalls = 0;

  const inst = stageMod.create(host, {
    chatId: "chat_proto",
    target: "foreground",
    tabId: "tab-p",
    document: doc,
    WebSocket: MockWS,
    displayState: { accessibilityGranted: true, softLockActive: true, softLockStyle: "black" },
    onNotice: (msg, isErr) => notices.push({ msg, isErr }),
    onSessionRevoked: () => {
      reloginCalls++;
    },
  });

  const ws = MockWS.instances[0];
  ws._open();
  ws._receiveBinary(packBinaryFrame({ seq: 1, width: 960, height: 600 }));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(inst.getState().status, "streaming");

  // Switch to cgevent, then Swift sends accessibility_required -> falls back to appkit, hides switch, keeps streaming, shows notice
  host.querySelector('[data-rbs-input-mode="cgevent"]').click();
  assert.equal(inst.getState().inputMode, "cgevent");
  ws._receiveJson({
    type: "status",
    state: "accessibility_required",
    message: "未授予 macOS 辅助功能权限，已自动回退 AppKit 输入模式",
    inputMode: "appkit",
    accessibilityGranted: false,
  });
  assert.equal(inst.getState().status, "streaming", "accessibility_required must not interrupt streaming");
  assert.equal(inst.getState().inputMode, "appkit");
  assert.equal(inst.getState().displayState.accessibilityGranted, false);
  assert.ok(host.querySelector("[data-rbs-input-mode-seg]").classList.contains("hidden"));
  assert.ok(!host.querySelector("[data-rbs-notice-bar]").classList.contains("hidden"));
  assert.match(host.querySelector("[data-rbs-notice-text]").textContent, /辅助功能/);

  // Server { type: "error", error } & { type: "status", state: "error", message } must surface visibly
  ws._receiveJson({ type: "error", error: "Invalid nav action" });
  assert.ok(host.querySelector("[data-rbs-notice-bar]").classList.contains("is-error"));
  assert.equal(host.querySelector("[data-rbs-notice-text]").textContent, "Invalid nav action");

  ws._receiveJson({ type: "status", state: "error", message: "仅支持跳转 http/https 网址" });
  assert.equal(host.querySelector("[data-rbs-notice-text]").textContent, "仅支持跳转 http/https 网址");
  assert.ok(notices.some((n) => n.isErr && n.msg.includes("http/https")));

  // slot_missing must NOT be cleared back to streaming by display_state
  ws._receiveJson({ type: "status", state: "slot_missing", message: "未找到标签页" });
  assert.equal(inst.getState().status, "slot_missing");
  ws._receiveJson({
    type: "display_state",
    screenLocked: false,
    displayAsleep: false,
    windowMinimized: false,
    softLockActive: true,
  });
  assert.equal(inst.getState().status, "slot_missing", "display_state must not wipe slot_missing");

  // [P2 #11] screen_locked hides stale privacy mask note & Lock Mac button, then display_state unlock recovers
  ws._receiveJson({ type: "display_state", screenLocked: true, softLockActive: true });
  assert.equal(inst.getState().status, "screen_locked");
  assert.ok(host.querySelector("[data-rbs-softlock-note]").classList.contains("hidden"), "hide stale soft-lock note while screen_locked");
  assert.ok(host.querySelector("[data-rbs-lock-wrap]").classList.contains("hidden"), "hide Lock Mac button while screen_locked");
  assert.equal(host.querySelector("[data-rbs-lock-trigger]").disabled, true);

  ws._receiveJson({ type: "display_state", screenLocked: false, softLockActive: false });
  assert.equal(inst.getState().status, "streaming");
  assert.ok(!host.querySelector("[data-rbs-lock-wrap]").classList.contains("hidden"));
  assert.equal(host.querySelector("[data-rbs-lock-trigger]").disabled, false);

  // [P1 #7] 4004 / session_revoked maps to distinct terminal state with relogin button
  ws._serverClose(4004, "session_revoked");
  assert.equal(inst.getState().status, "session_revoked");
  assert.equal(host.querySelector("[data-rbs-status-overlay]").getAttribute("data-rbs-status"), "session_revoked");
  assert.match(host.querySelector("[data-rbs-overlay-title]").textContent, /会话已失效/);
  host.querySelector('[data-rbs-action="relogin"]').click();
  assert.equal(reloginCalls, 1);

  inst.destroy();
});

// ==================== 9. Mobile Slim Chrome, More Menu & Auto-Unlock Suite ====================

test("RemoteBrowserStage compactChrome, toggleIme, setInputMode, onUiStateChange, and minimal copy", () => {
  const stageMod = loadRemoteStageModule();
  const doc = createMockDocument();
  const MockWS = createMockWebSocketClass();
  const host = doc.createElement("div");
  doc.body.appendChild(host);

  let imeFocused = 0;
  const uiEvents = [];
  const inst = stageMod.create(host, {
    chatId: "chat_compact",
    target: "foreground",
    tabId: "tab-c",
    compactChrome: true,
    imeCollapsed: true,
    document: doc,
    WebSocket: MockWS,
    displayState: { accessibilityGranted: true, softLockActive: true },
    onUiStateChange: (ev) => uiEvents.push(ev),
  });

  const root = host.querySelector("[data-rbs-root]");
  assert.ok(root.classList.contains("is-compact-chrome"));
  assert.equal(inst.getState().compactChrome, true);
  assert.equal(inst.getState().imeCollapsed, true);
  assert.ok(host.querySelector("[data-rbs-ime-bar]").classList.contains("is-collapsed"));
  assert.equal(host.querySelector("[data-rbs-ime-input]").getAttribute("placeholder"), "输入文本...");
  assert.equal(host.querySelector("[data-rbs-status-label]").textContent.includes("Mac 原生画面"), false);
  assert.equal(host.querySelector("[data-rbs-softlock-note]").textContent, "");

  // All STATUS_MAP titles are 3~6 chars with empty default detail
  for (const [k, v] of Object.entries(stageMod.STATUS_MAP)) {
    assert.equal(v.detail, "", `STATUS_MAP.${k}.detail must default to empty string`);
    assert.ok(v.title.length >= 3 && v.title.length <= 8, `STATUS_MAP.${k}.title should be concise: ${v.title}`);
  }

  // toggleIme opens & focuses, then closes
  const imeInput = host.querySelector("[data-rbs-ime-input]");
  imeInput.focus = () => {
    imeFocused += 1;
  };
  assert.equal(inst.toggleIme(), true);
  assert.equal(inst.getState().imeCollapsed, false);
  assert.ok(!host.querySelector("[data-rbs-ime-bar]").classList.contains("is-collapsed"));
  assert.equal(imeFocused, 1);
  assert.equal(uiEvents.at(-1).imeCollapsed, false);

  assert.equal(inst.toggleIme(false), false);
  assert.equal(inst.getState().imeCollapsed, true);
  assert.ok(host.querySelector("[data-rbs-ime-bar]").classList.contains("is-collapsed"));
  assert.equal(uiEvents.at(-1).imeCollapsed, true);

  // setInputMode switches & sends updated start config over WS
  const ws = MockWS.instances[0];
  ws._open();
  assert.equal(inst.setInputMode("cgevent"), "cgevent");
  assert.equal(ws.sentJson().at(-1).inputMode, "cgevent");
  assert.equal(uiEvents.at(-1).inputMode, "cgevent");

  // Disallow cgevent when accessibility is revoked
  inst.updateDisplayState({ accessibilityGranted: false });
  assert.equal(inst.getState().inputMode, "appkit");
  assert.equal(inst.setInputMode("cgevent"), "appkit");

  inst.destroy();
});

test("workbench mobile remote browser hides inspect, collapses IME on touch/narrow, wires keyboard + more menu + unified Lock Mac", async () => {
  const h = createWorkbenchIntegrationHarness({ native: false, activeChatId: "chat_mob" });
  const bannerSyncCalls = [];
  const luCalls = [];
  let luStatus = { enabled: true, ready: true, lockedUseActive: true, nativeConnected: true };

  h.window.matchMedia = (q) => ({ matches: /max-width:\s*900px|pointer:\s*coarse/.test(q) });
  h.window.WorkbenchLockedUse = {
    getStatus: () => ({ ...luStatus }),
    onStatusChange: () => () => {},
    syncTopBannerOffsets: () => {
      bannerSyncCalls.push("sync");
    },
    requestRelock: async (reason) => {
      luCalls.push({ action: "relock", reason });
      return { ok: true };
    },
    requestUnlock: async () => ({ ok: true }),
  };

  h.wb._automation.applyServerForegroundTabsSnapshot("chat_mob", {
    foregroundTabs: [{ tabId: "tab-mob", url: "https://example.com/m", title: "Mobile", active: true }],
    activeForegroundTabId: "tab-mob",
    fromHydrate: true,
    alignActiveTab: true,
  });
  h.wb.onStatusUpdate({
    workbenchActivity: {
      nativeBrowserStreamConnected: true,
      nativeDisplayState: {
        screenLocked: false,
        displayAsleep: false,
        softLockActive: false,
        accessibilityGranted: true,
      },
    },
  });
  h.wb.openTab("chat_mob", { kind: "browser", url: "https://example.com/m" });
  assert.ok(bannerSyncCalls.length >= 1, "opening workbench must call syncTopBannerOffsets()");

  const paneEl = h.document.querySelector('[data-wb-browser-tab-pane="tab-mob"]');
  const stageRoot = paneEl.querySelector("[data-rbs-root]");
  assert.ok(stageRoot.classList.contains("is-compact-chrome"), "workbench stage must use compactChrome");
  assert.ok(paneEl.querySelector("[data-rbs-ime-bar]").classList.contains("is-collapsed"), "IME must start collapsed on narrow/touch");
  assert.ok(paneEl.querySelector("[data-wb-browser-inspect]").classList.contains("hidden"), "inspect button must hide in remoteNativeActive");

  // Empty browser copy has no verbose explanation
  const hEmpty = createWorkbenchIntegrationHarness({ native: false, activeChatId: "chat_empty" });
  hEmpty.wb.openTab("chat_empty", { kind: "browser" });
  const emptyEl = hEmpty.document.querySelector("[data-wb-browser-empty]");
  assert.ok(emptyEl);
  assert.equal(emptyEl.textContent.includes("同源代理支持浏览网页"), false);

  // Keyboard button toggles IME bar and syncs active state
  const imeBtn = paneEl.querySelector("[data-wb-remote-ime-btn]");
  assert.ok(!imeBtn.classList.contains("hidden"));
  assert.ok(!imeBtn.classList.contains("active"));
  imeBtn.click();
  assert.ok(imeBtn.classList.contains("active"));
  assert.ok(!paneEl.querySelector("[data-rbs-ime-bar]").classList.contains("is-collapsed"));
  imeBtn.click();
  assert.ok(!imeBtn.classList.contains("active"));
  assert.ok(paneEl.querySelector("[data-rbs-ime-bar]").classList.contains("is-collapsed"));

  // More menu shows browse mode switch, accessibility-gated click mode switch, and Lock Mac
  const ws = h.MockWS.instances.at(-1);
  ws._open();
  const moreMenu = paneEl.querySelector("[data-wb-browser-more-menu]");
  assert.ok(!moreMenu.querySelector("[data-wb-more-remote-group]").classList.contains("hidden"));
  assert.ok(!moreMenu.querySelector("[data-wb-more-input-group]").classList.contains("hidden"));
  assert.ok(!moreMenu.querySelector("[data-wb-more-lock-mac]").classList.contains("hidden"));

  // Switch click mode via more menu
  moreMenu.querySelector('[data-wb-more-input-mode="cgevent"]').click();
  assert.equal(ws.sentJson().at(-1).inputMode, "cgevent");
  assert.ok(moreMenu.querySelector('[data-wb-more-input-mode="cgevent"]').classList.contains("active"));

  // Unified Lock Mac calls requestRelock when lockedUseActive === true
  moreMenu.querySelector("[data-wb-more-lock-mac]").click();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(luCalls, [{ action: "relock", reason: "manual_lock_mac" }]);

  // P2 #1: requestRelock failure rolls back manualLockRequested (allowing auto-unlock again) and surfaces error toast
  let rollbackUnlockCalls = 0;
  h.window.WorkbenchLockedUse.requestUnlock = async () => {
    rollbackUnlockCalls += 1;
    return { ok: true, status: { ...luStatus, lockedUseActive: true } };
  };
  h.window.WorkbenchLockedUse.requestRelock = async () => ({ ok: false, error: "原生回锁超时" });
  moreMenu.querySelector("[data-wb-more-lock-mac]").click();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(h.toasts.some((t) => t.isErr && t.msg.includes("原生回锁超时")), "requestRelock failure must show error toast");
  h.wb.onStatusUpdate({
    workbenchActivity: {
      nativeBrowserStreamConnected: true,
      nativeDisplayState: { screenLocked: true, accessibilityGranted: true },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(rollbackUnlockCalls, 1, "rolled-back manualLockRequested must permit auto-unlock");
  h.wb.onStatusUpdate({
    workbenchActivity: {
      nativeBrowserStreamConnected: true,
      nativeDisplayState: { screenLocked: false, accessibilityGranted: true },
    },
  });
  const liveWsAfterRollback = h.MockWS.instances.at(-1);
  liveWsAfterRollback._open();

  // Restore requestRelock throwing case
  h.window.WorkbenchLockedUse.requestRelock = async () => {
    throw new Error("网络断开");
  };
  moreMenu.querySelector("[data-wb-more-lock-mac]").click();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(h.toasts.some((t) => t.isErr && t.msg.includes("网络断开")), "requestRelock throw must show error toast");

  // P1 #1: Manual lock -> switch to another tab and back must NOT clear manualLockRequested or auto-unlock
  let autoUnlockAfterTabSwitch = 0;
  h.window.WorkbenchLockedUse.requestUnlock = async () => {
    autoUnlockAfterTabSwitch += 1;
    return { ok: true };
  };
  luStatus = { enabled: true, ready: true, lockedUseActive: false, nativeConnected: true };
  moreMenu.querySelector("[data-wb-more-lock-mac]").click();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(liveWsAfterRollback.sentJson().at(-1), { type: "soft_lock", action: "lock_mac" });
  h.wb.onStatusUpdate({
    workbenchActivity: {
      nativeBrowserStreamConnected: true,
      nativeDisplayState: { screenLocked: true, accessibilityGranted: true },
    },
  });
  h.wb.openTab("chat_mob", { kind: "resources", title: "资源" });
  h.wb.openTab("chat_mob", { kind: "browser", url: "https://example.com/m" });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(autoUnlockAfterTabSwitch, 0, "switching tab and returning after manual lock must NOT auto-unlock");
  assert.equal(paneEl.querySelector("[data-rbs-overlay-title]").textContent, "Mac 已锁屏");
  assert.equal(paneEl.querySelector('[data-rbs-action="unlock"]').textContent, "解锁");

  // Switch to web proxy via more menu
  moreMenu.querySelector('[data-wb-more-remote-mode="proxy"]').click();
  assert.equal(h.wb._automation.isRemoteNativeStreamActive("chat_mob", "tab-mob"), false);
  assert.ok(paneEl.querySelector("[data-wb-browser-iframe]"));

  // Hide workbench triggers syncTopBannerOffsets()
  const beforeHideSync = bannerSyncCalls.length;
  h.wb.hide("chat_mob");
  assert.ok(bannerSyncCalls.length > beforeHideSync, "hiding workbench must call syncTopBannerOffsets()");

  h.wb.onChatRemoved("chat_mob");
  hEmpty.wb.onChatRemoved("chat_empty");
});

test("screen_locked auto-unlocks directly without confirmation, guards failure loops, respects autoUnlockForRemoteBrowser/auto flags, and handles suppressed/disabled codes", async () => {
  const stageMod = loadRemoteStageModule();
  const doc = createMockDocument();
  const MockWS = createMockWebSocketClass();
  const host = doc.createElement("div");
  doc.body.appendChild(host);

  const unlockArgs = [];
  let unlockMode = "ok";
  let resolvePendingUnlock = null;
  const notices = [];
  let luStatus = { enabled: true, ready: true, nativeConnected: true, autoUnlockForRemoteBrowser: true };

  const fakeWin = {
    location: { protocol: "https:", host: "remote.example.test" },
    WorkbenchLockedUse: {
      getStatus: () => luStatus,
      onStatusChange: () => () => {},
      requestUnlock: async (payload) => {
        unlockArgs.push(payload);
        if (unlockMode === "defer") {
          return new Promise((resolve) => {
            resolvePendingUnlock = resolve;
          });
        }
        if (unlockMode === "fail") {
          return { ok: false, error: "插件未响应" };
        }
        if (unlockMode === "suppressed") {
          return { ok: false, code: "AUTO_UNLOCK_SUPPRESSED", error: "手动锁屏冷却中" };
        }
        if (unlockMode === "disabled") {
          return { ok: false, code: "AUTO_UNLOCK_DISABLED", error: "未开启远程浏览器自动解锁" };
        }
        return { ok: true, status: { ...luStatus, lockedUseActive: true } };
      },
    },
  };

  // 1. Auto-unlock starts immediately with auto:true and compact single-line panel
  unlockMode = "defer";
  const inst = stageMod.create(host, {
    chatId: "chat_auto",
    target: "foreground",
    tabId: "tab-a",
    document: doc,
    window: fakeWin,
    WebSocket: MockWS,
    displayState: { screenLocked: true },
    onNotice: (m, isErr) => notices.push({ m, isErr }),
  });

  assert.equal(unlockArgs.length, 1, "must auto-unlock immediately without confirmation button");
  assert.equal(unlockArgs[0].auto, true, "automatic unlock must pass auto: true");
  assert.equal(MockWS.instances.length, 0, "must not open doomed WS before unlock resolves");
  assert.equal(host.querySelector("[data-rbs-overlay-title]").textContent, "正在解锁...");
  assert.ok(host.querySelector(".rbs-status-panel").classList.contains("is-compact"), "single-line unlocking panel must use .is-compact");
  assert.ok(host.querySelector("[data-rbs-overlay-detail]").classList.contains("hidden"));
  assert.equal(host.querySelector("[data-rbs-overlay-actions]").innerHTML, "");

  // Resolve unlock -> zero notice/toast noise, reconnects WS, removes .is-compact
  resolvePendingUnlock({ ok: true, status: { ...luStatus, lockedUseActive: true } });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(MockWS.instances.length, 1);
  assert.equal(notices.length, 0, "auto-unlock success must not emit noisy notice/toast");
  assert.ok(!host.querySelector(".rbs-status-panel").classList.contains("is-compact"));
  const ws = MockWS.instances[0];
  ws._open();
  ws._receiveBinary(packBinaryFrame({ seq: 1, width: 960, height: 600 }));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(inst.getState().status, "streaming");

  // 2. Failure stops infinite loop across repeated screen_locked signals
  unlockMode = "fail";
  ws._receiveJson({ type: "display_state", screenLocked: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(unlockArgs.length, 2);
  assert.equal(unlockArgs[1].auto, true);
  assert.equal(inst.getState().autoUnlockFailedForLock, true);
  assert.equal(host.querySelector("[data-rbs-overlay-title]").textContent, "解锁失败");
  assert.equal(host.querySelector("[data-rbs-overlay-detail]").textContent, "插件未响应");
  assert.ok(!host.querySelector("[data-rbs-overlay-detail]").classList.contains("hidden"));
  assert.equal(notices.length, 0, "failure displays inline on overlay without redundant notice/toast");

  // Repeated screen_locked must NOT retry automatically
  ws._receiveJson({ type: "display_state", screenLocked: true });
  ws._receiveJson({ type: "status", state: "screen_locked" });
  inst.updateDisplayState({ screenLocked: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(unlockArgs.length, 2, "must not auto-loop after failure");

  // Explicit Retry clears failure guard, passes auto:false, and succeeds
  unlockMode = "ok";
  host.querySelector('[data-rbs-action="retry"]').click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(unlockArgs.length, 3);
  assert.equal(unlockArgs[2].auto, false, "manual retry must pass auto: false");
  assert.equal(inst.getState().autoUnlockFailedForLock, false);
  const ws2 = MockWS.instances[1];
  ws2._open();

  // 3. Manual lock prevents bounce-back auto-unlock (even across resume & updateTarget)
  inst.markManualLock();
  assert.equal(inst.getState().manualLockRequested, true);
  ws2._receiveJson({ type: "display_state", screenLocked: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(unlockArgs.length, 3, "manual lock must not bounce back into auto-unlock");
  assert.equal(host.querySelector("[data-rbs-overlay-title]").textContent, "Mac 已锁屏");
  assert.ok(host.querySelector("[data-rbs-overlay-detail]").classList.contains("hidden"));
  assert.equal(host.querySelector('[data-rbs-action="unlock"]').textContent, "解锁");

  inst.pause();
  inst.resume();
  inst.updateTarget({ chatId: "chat_auto", target: "foreground", tabId: "tab-b" });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(unlockArgs.length, 3, "resume/updateTarget must not bypass manual lock");

  // clearManualLock() rolls back manualLockRequested cleanly (used when relock fails)
  inst.clearManualLock();
  assert.equal(inst.getState().manualLockRequested, false);
  inst.markManualLock();

  // Explicit click on 「解锁」 button clears manualLockRequested and calls auto:false
  host.querySelector('[data-rbs-action="unlock"]').click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(unlockArgs.length, 4);
  assert.equal(unlockArgs[3].auto, false, "manual unlock click must pass auto: false");
  assert.equal(inst.getState().manualLockRequested, false);
  const ws3 = MockWS.instances.at(-1);
  ws3._open();

  // 4. AUTO_UNLOCK_SUPPRESSED sets manualLockRequested=true and stays calm without red error
  unlockMode = "suppressed";
  ws3._receiveJson({ type: "display_state", screenLocked: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(unlockArgs.length, 5);
  assert.equal(unlockArgs[4].auto, true);
  assert.equal(inst.getState().manualLockRequested, true);
  assert.equal(inst.getState().autoUnlockFailedForLock, false);
  assert.equal(host.querySelector("[data-rbs-overlay-title]").textContent, "Mac 已锁屏");
  assert.ok(host.querySelector("[data-rbs-overlay-detail]").classList.contains("hidden"));
  assert.equal(notices.length, 0);

  // 5. AUTO_UNLOCK_DISABLED stops auto attempt without red error
  inst.clearManualLock();
  unlockMode = "disabled";
  inst.setStatus("screen_locked");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(unlockArgs.length, 6);
  assert.equal(inst.getState().autoUnlockDisabledForLock, true);
  assert.equal(inst.getState().autoUnlockFailedForLock, false);
  inst.setStatus("screen_locked");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(unlockArgs.length, 6, "AUTO_UNLOCK_DISABLED must stop repeated auto attempts in this lock cycle");
  assert.equal(host.querySelector("[data-rbs-overlay-title]").textContent, "Mac 已锁屏");
  assert.ok(host.querySelector("[data-rbs-overlay-detail]").classList.contains("hidden"));
  assert.equal(notices.length, 0);

  // 6. autoUnlockForRemoteBrowser=false (top-level or nested config) skips auto-unlock but shows 「解锁」
  const host2 = doc.createElement("div");
  doc.body.appendChild(host2);
  let callsDisabled = 0;
  const disabledArgs = [];
  const instDisabled = stageMod.create(host2, {
    chatId: "chat_no_auto",
    target: "foreground",
    tabId: "tab-n",
    document: doc,
    WebSocket: MockWS,
    window: {
      location: { protocol: "https:", host: "remote.example.test" },
      WorkbenchLockedUse: {
        getStatus: () => ({ enabled: true, ready: true, nativeConnected: true, autoUnlockForRemoteBrowser: false }),
        onStatusChange: () => () => {},
        requestUnlock: async (payload) => {
          callsDisabled += 1;
          disabledArgs.push(payload);
          return { ok: true, status: { enabled: true, ready: true, lockedUseActive: true, autoUnlockForRemoteBrowser: false } };
        },
      },
    },
    displayState: { screenLocked: true },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(callsDisabled, 0, "must NOT auto-unlock when autoUnlockForRemoteBrowser=false");
  assert.equal(host2.querySelector("[data-rbs-overlay-title]").textContent, "Mac 已锁屏");
  assert.equal(host2.querySelector('[data-rbs-action="unlock"]').textContent, "解锁");
  host2.querySelector('[data-rbs-action="unlock"]').click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(callsDisabled, 1);
  assert.equal(disabledArgs[0].auto, false);

  // Nested config.autoUnlockForRemoteBrowser=false also blocks auto-unlock
  const host3 = doc.createElement("div");
  doc.body.appendChild(host3);
  let callsNested = 0;
  const instNested = stageMod.create(host3, {
    chatId: "chat_no_auto_nested",
    target: "foreground",
    tabId: "tab-nn",
    document: doc,
    WebSocket: MockWS,
    window: {
      location: { protocol: "https:", host: "remote.example.test" },
      WorkbenchLockedUse: {
        getStatus: () => ({ enabled: true, ready: true, nativeConnected: true, config: { autoUnlockForRemoteBrowser: false } }),
        onStatusChange: () => () => {},
        requestUnlock: async () => {
          callsNested += 1;
          return { ok: true };
        },
      },
    },
    displayState: { screenLocked: true },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(callsNested, 0, "must NOT auto-unlock when config.autoUnlockForRemoteBrowser=false");

  inst.destroy();
  instDisabled.destroy();
  instNested.destroy();
});

test("maybeFetchLockedUseStatus triggers auto-unlock once status endpoint confirms enabled & ready", async () => {
  const code = fs.readFileSync(STAGE_JS_PATH, "utf8");
  const mod = { exports: {} };
  const fetchCalls = [];
  const ctx = vm.createContext({
    module: mod,
    exports: mod.exports,
    console,
    TextDecoder,
    Blob,
    Buffer,
    ArrayBuffer,
    Uint8Array,
    DataView,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Set,
    Map,
    JSON,
    encodeURIComponent,
    fetch: async (url, init = {}) => {
      fetchCalls.push({ url, method: init.method || "GET" });
      if (url === "/api/locked-use/status") {
        return { ok: true, json: async () => ({ ok: true, status: { enabled: true, ready: true, nativeConnected: true } }) };
      }
      if (url === "/api/locked-use/unlock") {
        return { ok: true, json: async () => ({ ok: true, status: { enabled: true, ready: true, lockedUseActive: true } }) };
      }
      return { ok: false, json: async () => ({}) };
    },
  });
  vm.runInContext(code, ctx, { filename: "remote-browser-stage.js" });
  const stageMod = mod.exports;
  const doc = createMockDocument();
  const MockWS = createMockWebSocketClass();
  const host = doc.createElement("div");
  doc.body.appendChild(host);

  const inst = stageMod.create(host, {
    chatId: "chat_fetch",
    target: "foreground",
    tabId: "tab-f",
    document: doc,
    WebSocket: MockWS,
    displayState: { screenLocked: true },
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(fetchCalls, [
    { url: "/api/locked-use/status", method: "GET" },
    { url: "/api/locked-use/unlock", method: "POST" },
  ]);
  assert.equal(inst.getState().manualLockRequested, false);
  inst.destroy();
});
