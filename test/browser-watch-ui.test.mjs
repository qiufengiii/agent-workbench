import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "src", "ui");

function readUi(name) {
  return fs.readFileSync(path.join(UI_DIR, name), "utf8");
}

// ==================== Minimal DOM Harness ====================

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
  let rest = simple.trim();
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

class MiniElement {
  constructor(tagName = "div") {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this.dataset = {};
    this.classList = new MiniClassList(this);
    this._listeners = new Map();
    this._innerHTML = "";
    this.disabled = false;
    this.value = "";
    this.style = {
      cssText: "",
      width: "",
      height: "",
      pointerEvents: "",
      setProperty() {},
      removeProperty() {},
    };
  }

  get id() {
    return this.getAttribute("id") || "";
  }

  set id(val) {
    this.setAttribute("id", String(val ?? ""));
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
    const str = String(val ?? "");
    this.childNodes = [{ nodeType: 3, textContent: str, parentNode: this }];
    this._innerHTML = str;
  }

  appendChild(child) {
    if (child.parentNode && typeof child.parentNode.removeChild === "function") {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.childNodes.push(child);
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
    return { left: 820, top: 96, width: 520, height: 680, right: 1340, bottom: 776 };
  }

  focus() {}
  select() {}
  scrollIntoView() {}

  removeEventListener(type, fn) {
    const arr = this._listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur;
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

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.matches(selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  dispatchEvent(ev) {
    let cur = this;
    ev.target = ev.target || this;
    while (cur) {
      const fns = cur._listeners.get(ev.type) || [];
      for (const fn of [...fns]) {
        fn(ev);
      }
      if (ev._stopped) break;
      cur = cur.parentNode;
    }
  }

  click() {
    this.dispatchEvent({
      type: "click",
      target: this,
      defaultPrevented: false,
      _stopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this._stopped = true;
      },
    });
  }
}

function parseHtmlInto(parentEl, html) {
  parentEl.childNodes = [];
  const stack = [parentEl];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(String(html || ""))) !== null) {
    const cur = stack[stack.length - 1];
    if (m[0].startsWith("<!--")) continue;
    if (m[1]) {
      const closing = m[1].toUpperCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === closing) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (m[2]) {
      const tag = m[2].toLowerCase();
      const rawAttrs = m[3] || "";
      const selfClosing = Boolean(m[4]);
      const child = new MiniElement(tag);
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs)) !== null) {
        const name = am[1];
        const val =
          am[2] !== undefined
            ? decodeEntities(am[2])
            : am[3] !== undefined
              ? decodeEntities(am[3])
              : am[4] !== undefined
                ? decodeEntities(am[4])
                : "";
        child.setAttribute(name, val);
      }
      cur.appendChild(child);
      if (!selfClosing) stack.push(child);
      continue;
    }
    if (m[5] !== undefined) {
      cur.childNodes.push({ nodeType: 3, textContent: decodeEntities(m[5]), parentNode: cur });
    }
  }
}

function loadWatchUiInBrowserVm() {
  const win = {};
  const sandbox = {
    window: win,
    Map,
    Set,
    WeakMap,
    Promise,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
  };
  vm.runInNewContext(readUi("browser-watch-ui.js"), sandbox, {
    filename: "browser-watch-ui.js",
  });
  return { api: win.WorkbenchBrowserWatchUI, win, sandbox };
}

function loadWatchUiInCjsVm() {
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    Map,
    Set,
    WeakMap,
    Promise,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
  };
  vm.runInNewContext(readUi("browser-watch-ui.js"), sandbox, {
    filename: "browser-watch-ui.js",
  });
  return mod.exports;
}

// ==================== 1. UMD & Export Contract ====================

test("exports complete API on window.WorkbenchBrowserWatchUI, CommonJS module.exports, and Node globalThis import", async () => {
  const expectedMethods = [
    "setWatches",
    "applyEvent",
    "getActiveWatches",
    "pickWatchForPane",
    "buildWatchBannerHtml",
    "renderInto",
    "clearChat",
  ];

  const { api: browserApi } = loadWatchUiInBrowserVm();
  const cjsApi = loadWatchUiInCjsVm();
  await import("../src/ui/browser-watch-ui.js");
  const nodeApi = globalThis.WorkbenchBrowserWatchUI;

  assert.ok(browserApi && typeof browserApi === "object");
  assert.ok(cjsApi && typeof cjsApi === "object");
  assert.ok(nodeApi && typeof nodeApi === "object");

  for (const name of expectedMethods) {
    assert.equal(typeof browserApi[name], "function", `browser window API missing ${name}`);
    assert.equal(typeof cjsApi[name], "function", `CommonJS API missing ${name}`);
    assert.equal(typeof nodeApi[name], "function", `Node globalThis API missing ${name}`);
  }
});

// ==================== 2. State Sync & Shallow Copy Isolation ====================

test("setWatches, getActiveWatches, and clearChat manage per-chat active state with shallow copy isolation", () => {
  const { api } = loadWatchUiInBrowserVm();

  const synced = api.setWatches("chat_1", [
    { id: "w1", reason: "等待扫码", target: "background", tabId: "bg-1", status: "watching" },
    { id: "w2", reason: "已过期", status: "timeout" },
    { id: "w3", reason: "已取消", status: "cancelled" },
    { id: "w1", reason: "等待管理员微信扫码验证", target: "background", tabId: "bg-1" },
    { id: "", reason: "无效无ID" },
  ]);

  assert.equal(synced.length, 1);
  assert.equal(synced[0].id, "w1");
  assert.equal(synced[0].reason, "等待管理员微信扫码验证");

  api.setWatches("chat_2", [{ id: "w9", reason: "登录确认", target: "foreground" }]);

  // Shallow copy check: mutating returned array/items must not mutate internal cache
  const snapshot = api.getActiveWatches("chat_1");
  snapshot[0].reason = "MUTATED";
  snapshot.push({ id: "injected" });

  const fresh = api.getActiveWatches("chat_1");
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].reason, "等待管理员微信扫码验证");

  // clearChat only clears target chat
  api.clearChat("chat_1");
  assert.equal(Array.isArray(api.getActiveWatches("chat_1")), true);
  assert.equal(api.getActiveWatches("chat_1").length, 0);
  assert.equal(api.getActiveWatches("chat_2").length, 1);
});

// ==================== 3. applyEvent & shouldBringToFront ====================

test("applyEvent updates internal watches and enforces exact shouldBringToFront semantics", () => {
  const { api } = loadWatchUiInBrowserVm();

  // phase === "started" without bringToFront (defaults to bringing to front)
  const r1 = api.applyEvent({
    phase: "started",
    chatId: "c1",
    watch: { id: "w1", reason: "等待微信扫码", target: "background", tabId: "bg-2", createdAt: 100 },
  });
  assert.equal(r1.chatId, "c1");
  assert.equal(r1.shouldBringToFront, true);
  assert.equal(r1.targetWatch?.id, "w1");
  assert.equal(r1.activeWatches.length, 1);

  // phase === "started" with explicit bringToFront: false -> shouldBringToFront: false
  const r2 = api.applyEvent({
    phase: "started",
    chatId: "c1",
    bringToFront: false,
    watch: { id: "w2", reason: "后台二次验证", target: "background", tabId: "bg-3", createdAt: 200 },
  });
  assert.equal(r2.shouldBringToFront, false);
  assert.equal(r2.targetWatch?.id, "w2");
  assert.equal(r2.activeWatches.length, 2);

  // phase === "started" with watch: null -> shouldBringToFront: false
  const rNoWatch = api.applyEvent({
    phase: "started",
    chatId: "c1",
    bringToFront: true,
    watch: null,
  });
  assert.equal(rNoWatch.shouldBringToFront, false);
  assert.equal(rNoWatch.targetWatch, null);
  assert.equal(rNoWatch.activeWatches.length, 2);

  // phase === "updated" -> shouldBringToFront: false even when bringToFront is true
  const rUpdated = api.applyEvent({
    phase: "updated",
    chatId: "c1",
    bringToFront: true,
    watch: { id: "w1", reason: "等待扫码确认", target: "background", tabId: "bg-2", updatedAt: 300 },
  });
  assert.equal(rUpdated.shouldBringToFront, false);
  assert.equal(api.getActiveWatches("c1").find((w) => w.id === "w1")?.reason, "等待扫码确认");

  // Authoritative activeWatches snapshot on terminal phase removes completed watch
  const rMatched = api.applyEvent({
    phase: "matched",
    chatId: "c1",
    watch: { id: "w1", status: "matched" },
    activeWatches: [{ id: "w2", reason: "后台二次验证", target: "background", tabId: "bg-3", createdAt: 200 }],
  });
  assert.equal(rMatched.shouldBringToFront, false);
  assert.equal(rMatched.targetWatch?.id, "w1");
  assert.deepEqual(
    rMatched.activeWatches.map((w) => w.id),
    ["w2"],
  );

  // Incremental terminal event without activeWatches removes remaining watch
  const rCancel = api.applyEvent({
    phase: "cancelled",
    chatId: "c1",
    watch: { id: "w2", status: "cancelled" },
  });
  assert.equal(rCancel.shouldBringToFront, false);
  assert.equal(Array.isArray(rCancel.activeWatches), true);
  assert.equal(rCancel.activeWatches.length, 0);

  // Safe null payload handling
  const rNull = api.applyEvent(null);
  assert.equal(rNull.chatId, "");
  assert.equal(Array.isArray(rNull.activeWatches), true);
  assert.equal(rNull.activeWatches.length, 0);
  assert.equal(rNull.shouldBringToFront, false);
  assert.equal(rNull.targetWatch, null);
});

// ==================== 4. pickWatchForPane Priority ====================

test("pickWatchForPane prioritizes exact tab match, then matching slot, then latest active watch", () => {
  const { api } = loadWatchUiInBrowserVm();

  assert.equal(api.pickWatchForPane("c1", { viewingBackground: false }), null);

  api.setWatches("c1", [
    { id: "w_fg1", target: "foreground", tabId: "fg-1", reason: "前台1", createdAt: 100 },
    { id: "w_fg_any", target: "foreground", tabId: "", reason: "前台通用", createdAt: 150 },
    { id: "w_bg1", target: "background", tabId: "bg-1", reason: "后台1", createdAt: 200 },
    { id: "w_bg2", target: "background", tabId: "bg-2", reason: "后台2", createdAt: 300 },
  ]);

  // Exact background tab match beats newer background tab
  assert.equal(
    api.pickWatchForPane("c1", { viewingBackground: true, boundBgTabId: "bg-1", foregroundTabId: "fg-1" })?.id,
    "w_bg1",
  );
  assert.equal(
    api.pickWatchForPane("c1", { viewingBackground: true, boundBgTabId: "bg-2" })?.id,
    "w_bg2",
  );

  // Background view on an unwatched bg tab prefers latest background watch over foreground
  assert.equal(
    api.pickWatchForPane("c1", { viewingBackground: true, boundBgTabId: "bg-9" })?.id,
    "w_bg2",
  );

  // Exact foreground tab match beats newer generic foreground and background watches
  assert.equal(
    api.pickWatchForPane("c1", { viewingBackground: false, foregroundTabId: "fg-1", boundBgTabId: "bg-2" })?.id,
    "w_fg1",
  );

  // Foreground view on another foreground tab prefers generic foreground watch
  assert.equal(
    api.pickWatchForPane("c1", { viewingBackground: false, foregroundTabId: "fg-9" })?.id,
    "w_fg_any",
  );

  // When only background watches exist, foreground view falls back to latest active watch
  api.setWatches("c2", [
    { id: "w_bg_old", target: "background", tabId: "bg-1", createdAt: 100 },
    { id: "w_bg_new", target: "background", tabId: "bg-2", createdAt: 500 },
  ]);
  assert.equal(
    api.pickWatchForPane("c2", { viewingBackground: false, foregroundTabId: "fg-1" })?.id,
    "w_bg_new",
  );

  // Tie-breaking with identical timestamps prefers later entry in list
  api.setWatches("c3", [
    { id: "w_first", target: "foreground", reason: "先" },
    { id: "w_second", target: "foreground", reason: "后" },
  ]);
  assert.equal(api.pickWatchForPane("c3", { viewingBackground: false })?.id, "w_second");
});

// ==================== 5. buildWatchBannerHtml & XSS Safety ====================

test("buildWatchBannerHtml renders clean monochrome markup and safely escapes XSS payloads", () => {
  const { api } = loadWatchUiInBrowserVm();

  assert.equal(api.buildWatchBannerHtml(null), "");
  assert.equal(api.buildWatchBannerHtml({ reason: "no-id" }), "");

  const normalHtml = api.buildWatchBannerHtml({
    id: "watch_42",
    reason: "等待管理员微信扫码验证",
    tabId: "bg-2",
  });
  assert.ok(normalHtml.includes('data-wb-watch-id="watch_42"'));
  assert.ok(normalHtml.includes('data-wb-watch-resume="watch_42"'));
  assert.ok(normalHtml.includes('data-wb-watch-cancel="watch_42"'));
  assert.ok(normalHtml.includes("实时监测中"));
  assert.ok(normalHtml.includes("等待管理员微信扫码验证"));
  assert.ok(normalHtml.includes("bg-2"));
  assert.ok(normalHtml.includes(">我已完成<"));
  assert.ok(normalHtml.includes(">取消<"));
  assert.ok(!/[→✓✔✕✗]/.test(normalHtml), "banner HTML must not contain decorative symbols");

  // Busy states disable both buttons and switch target button label
  const busyResumeHtml = api.buildWatchBannerHtml({ id: "watch_42", reason: "扫码" }, { busyAction: "resume" });
  assert.ok(busyResumeHtml.includes(">处理中...<"));
  assert.ok(busyResumeHtml.includes(">取消<"));
  assert.equal((busyResumeHtml.match(/ disabled>/g) || []).length, 2);

  const busyCancelHtml = api.buildWatchBannerHtml({ id: "watch_42", reason: "扫码" }, { busyAction: "cancel" });
  assert.ok(busyCancelHtml.includes(">我已完成<"));
  assert.ok(busyCancelHtml.includes(">处理中...<"));
  assert.equal((busyCancelHtml.match(/ disabled>/g) || []).length, 2);

  // XSS escaping across id, reason, and tabId
  const xssHtml = api.buildWatchBannerHtml({
    id: 'w1" onclick="alert(1)',
    reason: `<img src=x onerror="alert('xss')">&<script>evil()</script>`,
    tabId: `bg-<script>"'&`,
  });
  assert.ok(!xssHtml.includes("<script>"), "raw <script> must be escaped");
  assert.ok(!xssHtml.includes("<img"), "raw <img> must be escaped");
  assert.ok(!xssHtml.includes('onclick="alert(1)"'), "attribute breakout must be escaped");
  assert.ok(xssHtml.includes("&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&amp;&lt;script&gt;"));
  assert.ok(xssHtml.includes('data-wb-watch-id="w1&quot; onclick=&quot;alert(1)"'));
  assert.ok(xssHtml.includes("bg-&lt;script&gt;&quot;&#39;&amp;"));
});

// ==================== 6. renderInto DOM Behavior & Click Protection ====================

test("renderInto hides when empty, renders active watch, prevents duplicate clicks, and recovers after async settle", async () => {
  const { api } = loadWatchUiInBrowserVm();
  const slotEl = new MiniElement("div");

  // Empty chat -> hidden + empty
  slotEl.innerHTML = "<span>stale</span>";
  const emptyRes = api.renderInto(slotEl, "c1", { viewingBackground: false });
  assert.equal(emptyRes, null);
  assert.equal(slotEl.classList.contains("hidden"), true);
  assert.equal(slotEl.innerHTML, "");

  // Active watch -> visible + rendered
  api.setWatches("c1", [
    { id: "w1", reason: "等待管理员微信扫码验证", target: "background", tabId: "bg-2" },
  ]);

  let resumeCalls = [];
  let resolveResume;
  let cancelCalls = [];
  let rejectCancel;

  const opts = {
    viewingBackground: true,
    boundBgTabId: "bg-2",
    onManualResume: (watch, ctx) => {
      resumeCalls.push({ watch, ctx });
      return new Promise((resolve) => {
        resolveResume = resolve;
      });
    },
    onCancel: (watch, ctx) => {
      cancelCalls.push({ watch, ctx });
      return new Promise((_, reject) => {
        rejectCancel = reject;
      });
    },
  };

  // Repeated renderInto calls should not attach duplicate listeners
  api.renderInto(slotEl, "c1", opts);
  api.renderInto(slotEl, "c1", opts);

  assert.equal(slotEl.classList.contains("hidden"), false);
  const textEl = slotEl.querySelector(".wb-watch-text");
  assert.equal(textEl?.textContent, "实时监测中 · 等待管理员微信扫码验证");
  assert.equal(slotEl.querySelector(".wb-watch-tab")?.textContent, "bg-2");

  // Click "我已完成"
  const resumeBtn = slotEl.querySelector("[data-wb-watch-resume]");
  const cancelBtn = slotEl.querySelector("[data-wb-watch-cancel]");
  assert.ok(resumeBtn && cancelBtn);
  resumeBtn.click();

  assert.equal(resumeCalls.length, 1);
  assert.equal(resumeCalls[0].watch.id, "w1");
  assert.equal(resumeCalls[0].ctx.action, "resume");

  // Immediately switches to "处理中..." and disables both buttons
  const busyResumeBtn = slotEl.querySelector("[data-wb-watch-resume]");
  const busyCancelBtn = slotEl.querySelector("[data-wb-watch-cancel]");
  assert.equal(busyResumeBtn?.textContent, "处理中...");
  assert.equal(busyResumeBtn?.disabled, true);
  assert.equal(busyCancelBtn?.disabled, true);

  // Duplicate clicks while pending are ignored (both resume and cancel)
  busyResumeBtn.click();
  busyCancelBtn.click();
  assert.equal(resumeCalls.length, 1);
  assert.equal(cancelCalls.length, 0);

  // Settle resume promise while watch still present -> restores enabled labels cleanly
  resolveResume();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(slotEl.querySelector("[data-wb-watch-resume]")?.textContent, "我已完成");
  assert.equal(slotEl.querySelector("[data-wb-watch-resume]")?.disabled, false);

  // Click "取消" and simulate rejection -> switches to "处理中...", then cleanly recovers
  slotEl.querySelector("[data-wb-watch-cancel]").click();
  assert.equal(cancelCalls.length, 1);
  assert.equal(slotEl.querySelector("[data-wb-watch-cancel]")?.textContent, "处理中...");
  assert.equal(slotEl.querySelector("[data-wb-watch-cancel]")?.disabled, true);

  rejectCancel(new Error("network failed"));
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(slotEl.querySelector("[data-wb-watch-cancel]")?.textContent, "取消");
  assert.equal(slotEl.querySelector("[data-wb-watch-cancel]")?.disabled, false);

  // Clearing watch hides slot again
  api.applyEvent({ phase: "cancelled", chatId: "c1", watch: { id: "w1" }, activeWatches: [] });
  api.renderInto(slotEl, "c1", opts);
  assert.equal(slotEl.classList.contains("hidden"), true);
  assert.equal(slotEl.innerHTML, "");
});

test("renderInto does not let stale in-flight callback from previous chat overwrite switched chat", async () => {
  const { api } = loadWatchUiInBrowserVm();
  const slotEl = new MiniElement("div");

  api.setWatches("c1", [{ id: "w1", reason: "对话一监测" }]);
  api.setWatches("c2", [{ id: "w2", reason: "对话二监测" }]);

  let resolveOld;
  api.renderInto(slotEl, "c1", {
    onManualResume: () =>
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
  });

  slotEl.querySelector("[data-wb-watch-resume]").click();
  assert.equal(slotEl.querySelector("[data-wb-watch-resume]")?.textContent, "处理中...");

  // Switch slot to chat c2 while c1 request is still pending
  api.renderInto(slotEl, "c2", {});
  assert.equal(slotEl.querySelector("[data-wb-watch-id]")?.getAttribute("data-wb-watch-id"), "w2");

  // Old c1 promise resolves -> must NOT overwrite c2 banner
  resolveOld();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(slotEl.querySelector("[data-wb-watch-id]")?.getAttribute("data-wb-watch-id"), "w2");
  assert.equal(slotEl.querySelector(".wb-watch-reason")?.textContent, "对话二监测");
});

// ==================== 7. Calm Monochrome CSS Redline Static Checks ====================

test("browser-watch-ui.css strictly enforces Calm Monochrome redlines, layout specs, and valid styles.css tokens", () => {
  const css = readUi("browser-watch-ui.css");
  const stylesCss = readUi("styles.css");
  const js = readUi("browser-watch-ui.js");

  // Required compact layout & 6px static status dot
  assert.match(css, /min-height:\s*32px\s*;/, "banner must specify min-height: 32px");
  assert.match(css, /padding:\s*5px\s+10px\s*;/, "banner must specify padding: 5px 10px");
  assert.match(css, /\.wb-watch-dot\s*\{[^}]*width:\s*6px\s*;[^}]*height:\s*6px\s*;/s, "dot must be 6px x 6px");
  assert.match(css, /html\.dark\s+\.wb-watch-banner/, "must provide dark theme styles");
  assert.match(css, /font-family:\s*var\(--font-mono\)/, "tab annotation must use monospace token");

  // Forbidden visual anti-patterns (Calm Monochrome redlines)
  assert.ok(!/border-left\s*:/i.test(css), "forbidden border-left rail detected");
  assert.ok(!/border-left-/i.test(css), "forbidden border-left-* property detected");
  assert.ok(!/\bdashed\b/i.test(css), "forbidden dashed border detected");
  assert.ok(!/@keyframes\b/i.test(css), "forbidden @keyframes animation detected");
  assert.ok(!/\banimation\b\s*:/i.test(css), "forbidden animation property detected");
  assert.ok(!/\b(?:pulse|glow|spin)\b/i.test(css), "forbidden pulse/glow/spin animation keyword detected");
  assert.ok(!/rotate\s*\(/i.test(css), "forbidden rotation/spinner transform detected");
  assert.ok(!/var\(--red\b|var\(--red-fg\b|var\(--red-soft\b/i.test(css), "forbidden harsh red styling in watch bar");
  assert.ok(!/[→✓✔✕✗]/.test(css), "forbidden decorative symbol in CSS");
  assert.ok(!/[→✓✔✕✗]/.test(js), "forbidden decorative symbol in JS");

  // Every CSS custom property used in browser-watch-ui.css must exist in src/ui/styles.css
  const usedVars = new Set([...css.matchAll(/var\((--[a-zA-Z0-9_-]+)\)/g)].map((m) => m[1]));
  assert.ok(usedVars.size >= 6, "should reuse styles.css design tokens");
  for (const varName of usedVars) {
    assert.ok(stylesCss.includes(`${varName}:`), `CSS variable ${varName} not found in src/ui/styles.css`);
  }
});

// ==================== 8. P1-3 Terminal Status Filtering Regressions ====================

test("P1-3: triggered, resumed_manual, and resuming_manual are treated as terminal in setWatches and incremental applyEvent", () => {
  const { api } = loadWatchUiInBrowserVm();

  // setWatches filters out triggered / resumed_manual / resuming_manual while preserving active watching entries
  const synced = api.setWatches("c1", [
    { id: "w_trig", reason: "已自动触发", status: "triggered" },
    { id: "w_resumed", reason: "已人工继续", status: "resumed_manual" },
    { id: "w_resuming", reason: "正在人工继续", status: "resuming_manual" },
    { id: "w_live", reason: "等待微信扫码", status: "watching", target: "background", tabId: "bg-1" },
  ]);
  assert.equal(synced.length, 1);
  assert.equal(synced[0].id, "w_live");

  // Incremental applyEvent (without activeWatches) removes watches on triggered / resumed_manual / resuming_manual
  for (const phase of ["triggered", "resumed_manual", "resuming_manual"]) {
    api.setWatches("c2", [
      { id: "w_a", reason: "等待确认", status: "watching", target: "background", tabId: "bg-2" },
    ]);
    const evRes = api.applyEvent({
      phase,
      chatId: "c2",
      watch: { id: "w_a", status: phase },
    });
    assert.equal(evRes.shouldBringToFront, false, `phase=${phase} must not bringToFront`);
    assert.equal(evRes.activeWatches.length, 0, `phase=${phase} must remove watch from activeWatches`);
    assert.equal(api.getActiveWatches("c2").length, 0, `phase=${phase} must clear internal active cache`);
  }

  // Incremental applyEvent with phase="updated" but watch.status in terminal set also removes it
  api.setWatches("c3", [{ id: "w_b", reason: "等待验证", status: "watching" }]);
  const resStatusTerminal = api.applyEvent({
    phase: "updated",
    chatId: "c3",
    watch: { id: "w_b", status: "resuming_manual" },
  });
  assert.equal(resStatusTerminal.activeWatches.length, 0);
});

// ==================== 9. Workbench Integration Regressions (P0-1, P1-2, P2-2) ====================

function createWorkbenchWatchHarness({ chats = [], activeChatId = "chat_1", native = true, onApi = null } = {}) {
  const body = new MiniElement("body");
  const workspaceMain = new MiniElement("div");
  workspaceMain.id = "workspaceMain";
  const primaryPane = new MiniElement("div");
  primaryPane.id = "primaryPane";
  const wbHost = new MiniElement("aside");
  wbHost.id = "workbenchPane";
  wbHost.classList.add("hidden");
  const wbResizer = new MiniElement("div");
  wbResizer.id = "workbenchResizer";
  wbResizer.classList.add("hidden");
  const topbarBtn = new MiniElement("button");
  topbarBtn.id = "btnToggleWorkbench";

  workspaceMain.appendChild(primaryPane);
  workspaceMain.appendChild(wbResizer);
  workspaceMain.appendChild(wbHost);
  body.appendChild(topbarBtn);
  body.appendChild(workspaceMain);

  const byId = new Map([
    ["workspaceMain", workspaceMain],
    ["primaryPane", primaryPane],
    ["workbenchPane", wbHost],
    ["workbenchResizer", wbResizer],
    ["btnToggleWorkbench", topbarBtn],
  ]);

  const doc = {
    body,
    activeElement: null,
    getElementById(id) {
      return byId.get(id) || body.querySelector(`#${id}`) || null;
    },
    createElement(tag) {
      return new MiniElement(tag);
    },
    querySelector(sel) {
      return body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return body.querySelectorAll(sel);
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const nativeMessages = [];
  const apiCalls = [];
  const toasts = [];
  const rafQueue = [];

  const win = {
    __WORKBENCH_NATIVE_BROWSER__: Boolean(native),
    location: { origin: "http://127.0.0.1:18766", protocol: "http:", host: "127.0.0.1:18766", hostname: "127.0.0.1" },
    innerWidth: 1400,
    innerHeight: 900,
    localStorage: {
      getItem: () => null,
      setItem: () => {},
    },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame(fn) {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    webkit: native
      ? {
          messageHandlers: {
            nativeBrowser: {
              postMessage(msg) {
                nativeMessages.push(msg);
              },
            },
          },
        }
      : undefined,
  };

  const sandbox = {
    window: win,
    document: doc,
    localStorage: win.localStorage,
    CSS: { escape: (s) => String(s) },
    requestAnimationFrame: win.requestAnimationFrame,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    console,
    URL,
    encodeURIComponent,
    decodeURIComponent,
    Map,
    Set,
    WeakMap,
    Promise,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Date,
    RegExp,
    JSON,
  };

  vm.runInNewContext(readUi("browser-watch-ui.js"), sandbox, { filename: "browser-watch-ui.js" });
  vm.runInNewContext(readUi("workbench.js"), sandbox, { filename: "workbench.js" });

  const state = {
    chats,
    activeView: { kind: "chat", id: activeChatId },
    splitView: false,
    secondaryView: null,
  };

  win.AgentWorkbench.init({
    state,
    api: async (url, init) => {
      apiCalls.push({ url, init });
      if (typeof onApi === "function") return onApi(url, init);
      return { ok: true };
    },
    showToast: (msg, isErr = false) => {
      toasts.push({ msg, isErr });
    },
    esc: (s) =>
      String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;"),
    renderWorkspace: () => {},
    closeSplitViewForWorkbench: () => {
      state.splitView = false;
    },
  });

  const flushRaf = () => {
    const pending = rafQueue.splice(0, rafQueue.length);
    for (const fn of pending) fn();
  };

  return {
    win,
    wb: win.AgentWorkbench,
    watchUi: win.WorkbenchBrowserWatchUI,
    state,
    wbHost,
    nativeMessages,
    apiCalls,
    toasts,
    flushRaf,
  };
}

test("P0-1 & P1-2: already-open workbench keeps SSE watch banner without stale rollback and collapses immediately on res.watches", async () => {
  const chat = {
    id: "chat_1",
    title: "测试对话",
    activeBrowserWatches: [],
    resources: [],
    previewServers: [],
    members: [],
  };

  let resumeResponse = { ok: true, watches: [] };
  let cancelResponse = { ok: true, watches: [] };

  const h = createWorkbenchWatchHarness({
    chats: [chat],
    activeChatId: "chat_1",
    native: true,
    onApi: async (url, init) => {
      if (url.endsWith("/resume") && init?.method === "POST") return resumeResponse;
      if (url.includes("/browser/watches/") && init?.method === "DELETE") return cancelResponse;
      return { ok: true, resources: [], servers: [] };
    },
  });

  // Pre-open workbench with an already active browser tab bound to bg-1 (simulates user already viewing workbench)
  const cs = h.wb._automation.getOrCreateChatState("chat_1");
  h.wb.openTab("chat_1", { kind: "browser", url: "https://mp.weixin.qq.com/login", title: "登录页" });
  const initialTab = cs.tabs.find((t) => t.kind === "browser");
  const initialBt = cs.browserTabs.get(initialTab.id);
  initialBt.boundBgTabId = "bg-1";
  initialBt.viewingBackground = true;
  h.wb._automation.getChatState("chat_1").browserShared.bgTabs.set("bg-1", {
    tabId: "bg-1",
    url: "https://mp.weixin.qq.com/login",
    title: "登录页",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    error: "",
    busy: false,
    busyCount: 0,
    actionLabel: "",
    updatedAt: Date.now(),
  });

  // Ensure slot initially hidden with stale empty chat.activeBrowserWatches = []
  const getWatchSlot = () => h.wbHost.querySelector("[data-wb-browser-watch-slot]");
  assert.equal(getWatchSlot()?.classList.contains("hidden"), true);

  // P0-1: SSE browser_watch_updated arrives while workbench is ALREADY open and chat.activeBrowserWatches is still []
  const watch1 = {
    id: "watch_101",
    chatId: "chat_1",
    target: "background",
    tabId: "bg-1",
    reason: "等待管理员微信扫码验证",
    status: "watching",
    lastUrl: "https://mp.weixin.qq.com/login",
    bringToFront: true,
  };
  h.wb.onBrowserWatchUpdatedEvent({
    phase: "started",
    chatId: "chat_1",
    watch: watch1,
    activeWatches: [watch1],
    bringToFront: true,
  });
  h.flushRaf();

  // Banner MUST remain visible (not rolled back by openWorkbench -> onChatUpdated) AND cached chat must be synced
  assert.equal(chat.activeBrowserWatches.length, 1);
  assert.equal(chat.activeBrowserWatches[0].id, "watch_101");
  assert.equal(h.watchUi.getActiveWatches("chat_1").length, 1);
  assert.equal(getWatchSlot()?.classList.contains("hidden"), false);
  assert.ok(getWatchSlot()?.textContent.includes("实时监测中 · 等待管理员微信扫码验证"));

  // Replaying openWorkbench/onWorkspaceRendered with stale chat object must never wipe live SSE banner
  h.wb.onWorkspaceRendered(chat);
  assert.equal(getWatchSlot()?.classList.contains("hidden"), false);

  // P1-2: Clicking "我已完成" handles backend { ok: true, watches: [] } (res.watches) immediately without waiting for SSE
  h.nativeMessages.length = 0;
  const resumeBtn = getWatchSlot().querySelector("[data-wb-watch-resume]");
  assert.ok(resumeBtn, "resume button must exist");
  resumeBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  h.flushRaf();

  assert.equal(h.toasts.length, 0, `unexpected error toasts: ${JSON.stringify(h.toasts)}`);

  assert.ok(
    h.apiCalls.some((c) => c.url === "/api/chats/chat_1/browser/watches/watch_101/resume" && c.init?.method === "POST"),
    "clicking 我已完成 must POST /resume",
  );
  assert.equal(h.watchUi.getActiveWatches("chat_1").length, 0);
  assert.equal(chat.activeBrowserWatches.length, 0);
  assert.equal(getWatchSlot()?.classList.contains("hidden"), true);
  assert.equal(getWatchSlot()?.innerHTML, "");
  assert.ok(
    h.nativeMessages.some((m) => m.action === "syncBounds"),
    "collapsing watch banner must trigger native syncBounds",
  );

  // P1-2 (cancel path): start a second watch, then click "取消" with idempotent { ok: true, watches: [] } response
  const watch2 = {
    id: "watch_102",
    chatId: "chat_1",
    target: "background",
    tabId: "bg-1",
    reason: "等待短信验证码",
    status: "watching",
    lastUrl: "https://mp.weixin.qq.com/verify",
    bringToFront: true,
  };
  h.wb.onBrowserWatchUpdatedEvent({
    phase: "started",
    chatId: "chat_1",
    watch: watch2,
    activeWatches: [watch2],
    bringToFront: true,
  });
  h.flushRaf();
  assert.equal(getWatchSlot()?.classList.contains("hidden"), false);

  h.nativeMessages.length = 0;
  const cancelBtn = getWatchSlot().querySelector("[data-wb-watch-cancel]");
  assert.ok(cancelBtn, "cancel button must exist");
  cancelBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  h.flushRaf();

  assert.equal(h.toasts.length, 0, `unexpected error toasts: ${JSON.stringify(h.toasts)}`);

  assert.ok(
    h.apiCalls.some((c) => c.url === "/api/chats/chat_1/browser/watches/watch_102" && c.init?.method === "DELETE"),
    "clicking 取消 must DELETE /:watchId",
  );
  assert.equal(h.watchUi.getActiveWatches("chat_1").length, 0);
  assert.equal(chat.activeBrowserWatches.length, 0);
  assert.equal(getWatchSlot()?.classList.contains("hidden"), true);
  assert.ok(
    h.nativeMessages.some((m) => m.action === "syncBounds"),
    "cancelling watch banner must trigger native syncBounds",
  );
});

test("P2-2: background watch with empty URL never hijacks a user's non-blank foreground browser tab", () => {
  const chat = {
    id: "chat_fg",
    title: "前景保护测试",
    activeBrowserWatches: [],
    resources: [],
    previewServers: [],
    members: [],
  };

  const h = createWorkbenchWatchHarness({
    chats: [chat],
    activeChatId: "chat_fg",
    native: true,
  });

  // User manually opens a non-blank foreground browser page
  h.wb.openTab("chat_fg", {
    kind: "browser",
    url: "https://user-manual.example.com/dashboard",
    title: "用户前景页",
  });
  const cs = h.wb._automation.getChatState("chat_fg");
  const userTab = cs.tabs.find((t) => t.kind === "browser");
  const userBt = cs.browserTabs.get(userTab.id);
  assert.equal(userBt.url, "https://user-manual.example.com/dashboard");
  assert.equal(userBt.boundBgTabId, "");

  // Background watch starts with empty lastUrl and empty baselineUrl
  const emptyUrlWatch = {
    id: "watch_empty_url",
    chatId: "chat_fg",
    target: "background",
    tabId: "bg-2",
    reason: "等待认证页跳转",
    status: "watching",
    baselineUrl: "",
    lastUrl: "",
    bringToFront: true,
  };
  h.wb.onBrowserWatchUpdatedEvent({
    phase: "started",
    chatId: "chat_fg",
    watch: emptyUrlWatch,
    activeWatches: [emptyUrlWatch],
    bringToFront: true,
  });

  // User's manually opened foreground tab MUST remain intact and unbound
  assert.equal(userBt.boundBgTabId, "", "non-blank foreground tab must not be hijacked as bg mirror");
  assert.equal(userBt.url, "https://user-manual.example.com/dashboard", "user foreground URL must remain untouched");
  assert.equal(userBt.viewingBackground, false, "user foreground tab must not flip to viewingBackground");

  // A separate browser tab should be created for bg-2 and activated
  const browserTabs = cs.tabs.filter((t) => t.kind === "browser");
  assert.equal(browserTabs.length, 2, "must append a dedicated browser tab for bg-2");
  const bgTab = browserTabs.find((t) => t.id !== userTab.id);
  assert.equal(cs.browserTabs.get(bgTab.id)?.boundBgTabId, "bg-2");
  assert.equal(cs.activeTabId, bgTab.id);
});

test("Foreground watch bringToFront matches watchUrl when watchTabId is empty and never rolls back to stale old URL or hijacks bg tab", () => {
  // ---- Case 1: watchTabId empty -> matches existing non-active foreground tab by watchUrl (exact & hostname) ----
  const chat1 = {
    id: "chat_fg_watch_match",
    title: "前景监测 URL 匹配",
    activeBrowserWatches: [],
    resources: [],
    previewServers: [],
    members: [],
  };
  const h1 = createWorkbenchWatchHarness({
    chats: [chat1],
    activeChatId: "chat_fg_watch_match",
    native: true,
  });

  // Open an old active tab (meta.appinn.net) and a second tab (sso.example.com/home), then focus back on meta.appinn.net
  h1.wb.openTab("chat_fg_watch_match", {
    kind: "browser",
    url: "https://meta.appinn.net/t/topic/123",
    title: "Appinn",
  });
  h1.wb.openTab("chat_fg_watch_match", {
    kind: "browser",
    url: "https://sso.example.com/home",
    title: "SSO Home",
    newTab: true,
  });
  const cs1 = h1.wb._automation.getChatState("chat_fg_watch_match");
  const [oldTab, ssoTab] = cs1.tabs.filter((t) => t.kind === "browser");
  cs1.activeTabId = oldTab.id;
  cs1.activeBrowserTabId = oldTab.id;
  h1.nativeMessages.length = 0;

  // Foreground watch starts with empty tabId and same-hostname login URL
  const watchSameHost = {
    id: "watch_fg_host",
    chatId: "chat_fg_watch_match",
    target: "foreground",
    tabId: "",
    reason: "请完成企业 SSO 扫码",
    status: "watching",
    lastUrl: "https://sso.example.com/login/qr?scene=1",
    lastTitle: "企业 SSO 登录",
    bringToFront: true,
  };
  h1.wb.onBrowserWatchUpdatedEvent({
    phase: "started",
    chatId: "chat_fg_watch_match",
    watch: watchSameHost,
    activeWatches: [watchSameHost],
    bringToFront: true,
  });
  h1.flushRaf();

  assert.equal(cs1.activeTabId, ssoTab.id, "must switch to matching hostname foreground tab instead of active meta.appinn.net");
  assert.equal(cs1.browserTabs.get(ssoTab.id)?.url, "https://sso.example.com/login/qr?scene=1");
  assert.equal(cs1.browserTabs.get(oldTab.id)?.url, "https://meta.appinn.net/t/topic/123", "old unrelated tab must stay untouched");
  assert.equal(
    h1.wb._automation.getNativeCurrentUrl("chat_fg_watch_match", ssoTab.id),
    "https://sso.example.com/login/qr?scene=1",
    "nativeCurrentUrlByChat must sync before syncBounds to prevent reload",
  );
  assert.equal(
    h1.nativeMessages.some((m) => m.action === "navigate"),
    false,
    "must NOT emit redundant navigate or roll back to old URL",
  );
  assert.equal(
    h1.nativeMessages.some(
      (m) =>
        m.action === "syncBounds" &&
        m.visible === true &&
        m.displaySlot === "foreground" &&
        m.tabId === ssoTab.id &&
        m.url === "https://sso.example.com/login/qr?scene=1",
    ),
    true,
    "must syncBounds directly onto matched foreground tab",
  );

  // ---- Case 2: watchTabId empty & watchUrl is a brand-new site while active tab is meta.appinn.net ----
  const chat2 = {
    id: "chat_fg_watch_newsite",
    title: "前景监测防旧站回跳",
    activeBrowserWatches: [],
    resources: [],
    previewServers: [],
    members: [],
  };
  const h2 = createWorkbenchWatchHarness({
    chats: [chat2],
    activeChatId: "chat_fg_watch_newsite",
    native: true,
  });
  h2.wb.openTab("chat_fg_watch_newsite", {
    kind: "browser",
    url: "https://meta.appinn.net/t/topic/999",
    title: "Appinn",
  });
  const cs2 = h2.wb._automation.getChatState("chat_fg_watch_newsite");
  const metaTab = cs2.tabs.find((t) => t.kind === "browser");
  h2.nativeMessages.length = 0;

  const watchNewSite = {
    id: "watch_fg_newsite",
    chatId: "chat_fg_watch_newsite",
    target: "foreground",
    tabId: "",
    reason: "请扫码登录目标站点",
    status: "watching",
    lastUrl: "https://accounts.target.example/qr",
    lastTitle: "目标站点登录",
    bringToFront: true,
  };
  h2.wb.onBrowserWatchUpdatedEvent({
    phase: "started",
    chatId: "chat_fg_watch_newsite",
    watch: watchNewSite,
    activeWatches: [watchNewSite],
    bringToFront: true,
  });
  h2.flushRaf();

  const tabs2 = cs2.tabs.filter((t) => t.kind === "browser");
  assert.equal(tabs2.length, 2, "must create a dedicated foreground tab instead of reusing different-site tab");
  const newFgTab = tabs2.find((t) => t.id !== metaTab.id);
  assert.ok(newFgTab);
  assert.equal(cs2.activeTabId, newFgTab.id);
  assert.equal(cs2.browserTabs.get(metaTab.id)?.url, "https://meta.appinn.net/t/topic/999");
  assert.equal(cs2.browserTabs.get(newFgTab.id)?.url, "https://accounts.target.example/qr");
  assert.equal(
    h2.wb._automation.getNativeCurrentUrl("chat_fg_watch_newsite", newFgTab.id),
    "https://accounts.target.example/qr",
  );
  assert.equal(
    h2.nativeMessages.some((m) => m.action === "navigate" && String(m.url || "").includes("meta.appinn.net")),
    false,
    "must NEVER navigate native slot back to old meta.appinn.net URL",
  );
  assert.equal(
    h2.nativeMessages.some((m) => m.action === "navigate"),
    false,
    "must NOT trigger redundant reload overwriting already-open login popup",
  );
  assert.equal(
    h2.nativeMessages.some(
      (m) =>
        m.action === "syncBounds" &&
        m.visible === true &&
        m.displaySlot === "foreground" &&
        m.tabId === newFgTab.id &&
        m.url === "https://accounts.target.example/qr",
    ),
    true,
  );

  // ---- Case 3: active tab is a boundBgTabId mirror -> foreground watch creates fresh foreground tab without hijacking bg mirror ----
  const chat3 = {
    id: "chat_fg_watch_bgprotect",
    title: "前景监测保护后台映射标签",
    activeBrowserWatches: [],
    resources: [],
    previewServers: [],
    members: [],
  };
  const h3 = createWorkbenchWatchHarness({
    chats: [chat3],
    activeChatId: "chat_fg_watch_bgprotect",
    native: true,
  });
  h3.wb.openTab("chat_fg_watch_bgprotect", { kind: "browser", title: "浏览器" });
  const cs3 = h3.wb._automation.getChatState("chat_fg_watch_bgprotect");
  const bgMappedTab = cs3.tabs.find((t) => t.kind === "browser");
  const bgMappedBt = cs3.browserTabs.get(bgMappedTab.id);
  bgMappedBt.boundBgTabId = "bg-1";
  bgMappedBt.viewingBackground = true;
  cs3.browserShared.bgTabs.set("bg-1", {
    tabId: "bg-1",
    url: "https://bg.example/task",
    title: "BG Task",
    loading: false,
    updatedAt: Date.now(),
  });
  cs3.browserShared.activeBgTabId = "bg-1";
  h3.nativeMessages.length = 0;

  const watchFgExplicitSlot = {
    id: "watch_fg_slot",
    chatId: "chat_fg_watch_bgprotect",
    target: "foreground",
    tabId: "fg-slot-9",
    reason: "等待人工二次确认",
    status: "watching",
    lastUrl: "https://pay.example/confirm",
    bringToFront: true,
  };
  h3.wb.onBrowserWatchUpdatedEvent({
    phase: "started",
    chatId: "chat_fg_watch_bgprotect",
    watch: watchFgExplicitSlot,
    activeWatches: [watchFgExplicitSlot],
    bringToFront: true,
  });
  h3.flushRaf();

  assert.equal(bgMappedBt.boundBgTabId, "bg-1", "background-mapped tab binding must stay intact");
  assert.equal(bgMappedBt.viewingBackground, true, "background-mapped tab must remain in background view");
  assert.equal(cs3.activeTabId, "fg-slot-9", "must materialize and activate exact foreground slot id");
  assert.equal(cs3.browserTabs.get("fg-slot-9")?.url, "https://pay.example/confirm");
  assert.equal(h3.wb._automation.getNativeCurrentUrl("chat_fg_watch_bgprotect", "fg-slot-9"), "https://pay.example/confirm");
  assert.equal(h3.nativeMessages.some((m) => m.action === "navigate"), false);
  assert.equal(
    h3.nativeMessages.some((m) => m.action === "syncBounds" && m.visible === true && m.displaySlot === "foreground" && m.tabId === "fg-slot-9"),
    true,
  );
});

test("Foreground hydration + watch bringToFront reuses hydrated foreground slot without reload and persists cs.open across chat switch", async () => {
  const chatA = {
    id: "chat_watch_a",
    title: "主对话 A",
    activeBrowserWatches: [],
    resources: [],
    previewServers: [],
    members: [],
  };
  const chatB = {
    id: "chat_watch_b",
    title: "后台对话 B",
    activeBrowserWatches: [],
    resources: [],
    previewServers: [],
    members: [],
  };

  const h = createWorkbenchWatchHarness({
    chats: [chatA, chatB],
    activeChatId: "chat_watch_a",
    native: true,
    onApi(url) {
      if (url === "/api/chats/chat_watch_a/browser/tabs") {
        return {
          ok: true,
          tabs: [],
          activeBackgroundTabId: "",
          foregroundTabs: [
            { tabId: "fg-1", url: "https://docs.example/a", title: "Docs A", loading: false, active: false, updatedAt: 100 },
            { tabId: "fg-2", url: "https://login.example/qr", title: "QR Login", loading: false, active: true, updatedAt: 101 },
          ],
          activeForegroundTabId: "fg-2",
          foregroundNavState: { url: "https://login.example/qr", title: "QR Login", loading: false },
        };
      }
      return { ok: true };
    },
  });

  // Hydrate chat_watch_a foreground tabs passively while workbench is still collapsed
  await h.wb._automation.hydrateBackgroundTabsIfNeeded("chat_watch_a", { force: true });
  const csA = h.wb._automation.getChatState("chat_watch_a");
  assert.equal(csA.open, false, "passive foreground hydration must keep workbench collapsed");
  assert.deepEqual(
    Array.from(csA.tabs.filter((t) => t.kind === "browser").map((t) => t.id)),
    ["fg-1", "fg-2"],
  );
  assert.equal(h.wb._automation.getNativeCurrentUrl("chat_watch_a", "fg-2"), "https://login.example/qr");

  // Watch triggers bringToFront on hydrated fg-2 -> expands workbench directly onto fg-2 without duplicate navigate
  h.nativeMessages.length = 0;
  const watchFg2 = {
    id: "watch_hydrated_fg2",
    chatId: "chat_watch_a",
    target: "foreground",
    tabId: "fg-2",
    reason: "等待扫码完成",
    status: "watching",
    lastUrl: "https://login.example/qr",
    lastTitle: "QR Login",
    bringToFront: true,
  };
  h.wb.onBrowserWatchUpdatedEvent({
    phase: "started",
    chatId: "chat_watch_a",
    watch: watchFg2,
    activeWatches: [watchFg2],
    bringToFront: true,
  });
  h.flushRaf();

  assert.equal(csA.open, true);
  assert.equal(csA.activeTabId, "fg-2");
  assert.equal(csA.tabs.filter((t) => t.kind === "browser").length, 2, "must reuse hydrated fg-2 without creating duplicates");
  assert.equal(h.nativeMessages.some((m) => m.action === "navigate"), false, "must NOT reload hydrated fg-2");
  assert.equal(
    h.nativeMessages.some(
      (m) => m.action === "syncBounds" && m.visible === true && m.displaySlot === "foreground" && m.tabId === "fg-2",
    ),
    true,
  );

  // Non-current chat_watch_b receives foreground activity bringToFront -> persists cs.open = true and reveals on switch
  h.nativeMessages.length = 0;
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "watch_foreign_btf",
    chatId: "chat_watch_b",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: "fg-b-watch",
    activeForegroundTabId: "fg-b-watch",
    ok: true,
    url: "https://verify.b.example/step",
    title: "B Verify",
    loading: false,
  });
  const csB = h.wb._automation.getChatState("chat_watch_b");
  assert.equal(csB.open, true, "non-current chat foreground bringToFront must persist cs.open = true");
  assert.equal(csB.activeTabId, "fg-b-watch");

  h.state.activeView = { kind: "chat", id: "chat_watch_b" };
  h.wb.onWorkspaceRendered();
  h.flushRaf();
  assert.equal(h.wbHost.classList.contains("hidden"), false);
  assert.equal(h.nativeMessages.some((m) => m.chatId === "chat_watch_b" && m.action === "navigate"), false);
  assert.equal(
    h.nativeMessages.some(
      (m) =>
        m.chatId === "chat_watch_b" &&
        m.action === "syncBounds" &&
        m.visible === true &&
        m.displaySlot === "foreground" &&
        m.tabId === "fg-b-watch",
    ),
    true,
  );
});
