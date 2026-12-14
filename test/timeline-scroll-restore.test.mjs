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

// ==================== Minimal Realistic Scroll + Layout DOM Harness ====================

class MockStyle {
  constructor() {
    this._props = new Map();
  }
  setProperty(name, value) {
    this._props.set(String(name), String(value));
  }
  getPropertyValue(name) {
    return this._props.get(String(name)) || "";
  }
  removeProperty(name) {
    this._props.delete(String(name));
  }
}

class MockClassList {
  constructor(initial = []) {
    this._set = new Set(initial);
  }
  add(...names) {
    for (const n of names) if (n) this._set.add(n);
  }
  remove(...names) {
    for (const n of names) this._set.delete(n);
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) {
        this._set.delete(name);
        return false;
      }
      this._set.add(name);
      return true;
    }
    if (force) {
      this._set.add(name);
      return true;
    }
    this._set.delete(name);
    return false;
  }
  contains(name) {
    return this._set.has(name);
  }
}

class MockElement {
  constructor(tag = "div", { id = "", classes = [], attrs = {} } = {}) {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.dataset = {};
    this.style = new MockStyle();
    this.classList = new MockClassList(classes);
    this._attrs = new Map();
    this._listeners = new Map();
    this.children = [];
    this.parentNode = null;
    this.isConnected = true;
    this._scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.offsetTop = 0;
    this.offsetHeight = 0;
    this.value = "";
    this.selectionStart = null;
    this.selectionEnd = null;
    this._innerHTML = "";
    this._rect = null;
    for (const [k, v] of Object.entries(attrs)) {
      this.setAttribute(k, v);
    }
    if (id) this.setAttribute("id", id);
  }

  get firstElementChild() {
    return this.children[0] || null;
  }

  get scrollTop() {
    return this._scrollTop;
  }

  set scrollTop(val) {
    const raw = Math.max(0, Number(val) || 0);
    const maxTop = this.clientHeight > 0 ? Math.max(0, this.scrollHeight - this.clientHeight) : raw;
    this._scrollTop = this.clientHeight > 0 ? Math.min(maxTop, raw) : raw;
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(val) {
    this._innerHTML = String(val ?? "");
    for (const ch of this.children) {
      ch.isConnected = false;
      ch.parentNode = null;
    }
    this.children = [];
  }

  appendChild(child) {
    child.parentNode = this;
    child.isConnected = this.isConnected;
    this.children.push(child);
    return child;
  }

  setAttribute(name, value) {
    const k = String(name);
    const v = String(value);
    this._attrs.set(k, v);
    if (k.startsWith("data-")) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
      this.dataset[camel] = v;
    }
    if (k === "id") this.id = v;
  }

  getAttribute(name) {
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }

  hasAttribute(name) {
    return this._attrs.has(name);
  }

  removeAttribute(name) {
    this._attrs.delete(name);
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
      delete this.dataset[camel];
    }
  }

  addEventListener(type, fn, opts) {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    const key = `${type}:${capture ? 1 : 0}`;
    if (!this._listeners.has(key)) this._listeners.set(key, new Set());
    this._listeners.get(key).add(fn);
  }

  removeEventListener(type, fn, opts) {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    const key = `${type}:${capture ? 1 : 0}`;
    this._listeners.get(key)?.delete(fn);
  }

  dispatchEvent(type, ev = {}) {
    const eventObj = { type, target: this, ...ev };
    for (const capture of [1, 0]) {
      const set = this._listeners.get(`${type}:${capture}`);
      if (!set) continue;
      for (const fn of [...set]) fn(eventObj);
    }
  }

  focus() {}
  setSelectionRange(s, e) {
    this.selectionStart = s;
    this.selectionEnd = e;
  }

  matches(selector) {
    const parts = String(selector || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      if (this._matchesSimple(part)) return true;
    }
    return false;
  }

  _matchesSimple(sel) {
    let rest = sel.trim();
    if (!rest) return false;
    const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
    let m;
    while ((m = attrRe.exec(rest)) !== null) {
      const attr = m[1];
      const expected = m[2];
      if (!this.hasAttribute(attr)) return false;
      if (expected !== undefined && this.getAttribute(attr) !== expected) return false;
    }
    rest = rest.replace(attrRe, "");
    const clsMatches = rest.match(/\.([a-zA-Z0-9_-]+)/g) || [];
    for (const c of clsMatches) {
      if (!this.classList.contains(c.slice(1))) return false;
    }
    rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
    if (rest && rest !== "*" && this.tagName.toLowerCase() !== rest.toLowerCase()) return false;
    return true;
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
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
    const list = this.querySelectorAll(selector);
    return list[0] || null;
  }

  getBoundingClientRect() {
    if (typeof this._rect === "function") return this._rect();
    if (this._rect) return this._rect;
    return { top: 0, bottom: this.clientHeight || this.offsetHeight, height: this.clientHeight || this.offsetHeight, width: 700 };
  }
}

function buildTimelinePane(container, { draftKey, rows = [], clientHeight = 500, ready = true, hasComposer = true }) {
  container.innerHTML = "";
  const pane = new MockElement("div", { classes: ["chat-pane", "gc-pane"] });
  const scroller = new MockElement("div", {
    classes: ["chat-scroll"],
    attrs: {
      "data-timeline-scroll": "",
      "data-timeline-key": draftKey,
      "data-timeline-ready": ready ? "1" : "0",
      "data-timeline-restored": "0",
    },
  });
  scroller.clientHeight = clientHeight;
  scroller._rect = () => ({ top: 60, bottom: 60 + scroller.clientHeight, height: scroller.clientHeight, width: 760 });

  let cursorY = 20; // matches .chat-scroll padding-top
  const rowElements = [];
  for (const r of rows) {
    const attrs = {};
    if (r.msgId) attrs["data-msg-id"] = r.msgId;
    if (r.auditId) {
      attrs["data-audit-id"] = r.auditId;
      attrs["data-audit-role"] = r.auditRole || "incoming";
    }
    const rowEl = new MockElement("article", { classes: ["gc-row"], attrs });
    rowEl._docTop = cursorY;
    rowEl._rowHeight = r.height ?? 180;
    rowEl.offsetTop = cursorY;
    rowEl.offsetHeight = rowEl._rowHeight;
    rowEl._rect = () => ({
      top: 60 + rowEl._docTop - scroller.scrollTop,
      bottom: 60 + rowEl._docTop + rowEl._rowHeight - scroller.scrollTop,
      height: rowEl._rowHeight,
      width: 720,
    });
    scroller.appendChild(rowEl);
    rowElements.push(rowEl);
    cursorY += rowEl._rowHeight + 14;
  }
  scroller.scrollHeight = Math.max(cursorY + 16, ready ? cursorY + 16 : 0);
  pane.appendChild(scroller);

  let input = null;
  if (hasComposer) {
    input = new MockElement("textarea", {
      attrs: { "data-composer-input": "", "data-draft-key": draftKey },
    });
    input.scrollHeight = 52;
    pane.appendChild(input);
  }
  container.appendChild(pane);

  const reflowRows = (heightAdjustments = {}) => {
    let y = 20;
    for (const el of rowElements) {
      const id = el.getAttribute("data-msg-id") || el.getAttribute("data-audit-id");
      if (id && heightAdjustments[id] !== undefined) {
        el._rowHeight = heightAdjustments[id];
        el.offsetHeight = el._rowHeight;
      }
      el._docTop = y;
      el.offsetTop = y;
      y += el._rowHeight + 14;
    }
    scroller.scrollHeight = y + 16;
  };

  return { pane, scroller, input, rowElements, reflowRows };
}

function loadScrollOrchestrationHarness() {
  const appSrc = readUi("app.js");

  const startMarker = "// ==================== Workspace Slot Orchestration ====================";
  const endMarker = "function normalizeCwdPath(";
  const startIdx = appSrc.indexOf(startMarker);
  const endIdx = appSrc.indexOf(endMarker, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, "Workspace Slot Orchestration section not found in src/ui/app.js");
  const scrollChunk = appSrc.slice(startIdx, endIdx);

  const proseStart = appSrc.indexOf("function setWorkerCardExpanded(");
  const proseEnd = appSrc.indexOf("function closeAllTopbarMoreMenus(", proseStart);
  assert.ok(proseStart >= 0 && proseEnd > proseStart, "hydrateCollapsibleProse section not found in src/ui/app.js");
  const proseChunk = appSrc.slice(proseStart, proseEnd);

  const slotStart = appSrc.indexOf("function renderSlot(");
  const slotEnd = appSrc.indexOf("// ==================== In-Place Live WorkLog & Attached Composer Bar ====================", slotStart);
  assert.ok(slotStart >= 0 && slotEnd > slotStart, "renderSlot / renderWorkspace section not found in src/ui/app.js");
  const slotChunk = appSrc.slice(slotStart, slotEnd);

  let rafSeq = 0;
  const rafQueue = new Map();
  let timerSeq = 0;
  const timers = new Map();
  let fakeNow = 1_700_000_000_000;

  const primaryPane = new MockElement("section", { id: "primaryPane" });
  const secondaryPane = new MockElement("section", { id: "secondaryPane", classes: ["hidden"] });
  const workspaceMain = new MockElement("main", { id: "workspaceMain" });
  const pluginViewHost = new MockElement("div", { id: "pluginViewHost", classes: ["hidden"] });

  const sandbox = {
    state: {
      chats: [],
      autoReplyChats: [],
      drafts: new Map(),
      timelineScrollState: new Map(),
      chatWorkerExpandState: new Map(),
      chatLongMsgExpandState: new Map(),
      chatSystemGroupExpandState: new Map(),
      activeView: { kind: "new", id: "new" },
      secondaryView: null,
      splitView: false,
      slotKeys: { primary: "", secondary: "" },
      liveRenderKeys: { primary: "", secondary: "" },
      openQueuePopover: null,
    },
    _arStructuralKeys: { primary: "", secondary: "" },
    _chatHydrateErrors: new Map(),
    document: {
      activeElement: null,
      getElementById(id) {
        if (id === "primaryPane") return primaryPane;
        if (id === "secondaryPane") return secondaryPane;
        if (id === "workspaceMain") return workspaceMain;
        if (id === "pluginViewHost") return pluginViewHost;
        return null;
      },
    },
    window: {
      AgentWorkbench: {
        onWorkspaceRendered() {
          sandbox._onWorkspaceRenderedHook?.();
        },
      },
    },
    mountPluginViewIntoHost(container) {
      container.innerHTML = '<div class="plugin-view"></div>';
    },
    CSS: { escape: (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') },
    Date: {
      now: () => fakeNow,
    },
    requestAnimationFrame(fn) {
      const id = ++rafSeq;
      rafQueue.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    setTimeout(fn, ms) {
      const id = ++timerSeq;
      timers.set(id, { fn, runAt: fakeNow + (ms || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    esc: (s) => String(s ?? ""),
    getChatStateMap(outer, chatId) {
      if (!outer.has(chatId)) outer.set(chatId, new Map());
      return outer.get(chatId);
    },
    hydrateWorkerCardBody() {},
    renderMobileNavBtnHtml: () => "",
    renderSidebarExpandBtnHtml: () => "",
    ensureWorkbenchDragRegions: () => {},
    closeQueuePopover: () => {},
    isMobileViewport: () => false,
    isValidView: (v) => Boolean(v && v.kind && v.id),
    pickDefaultPrimaryView: () => ({ kind: "new", id: "new" }),
    pickFallbackSecondaryView: () => sandbox.state.secondaryView,
    computeViewRenderKey: (v) => {
      if (!v) return "none";
      if (v.kind === "chat") {
        const c = sandbox.state.chats.find((x) => x.id === v.id);
        return `chat|${v.id}|s:${c?._summary ? 1 : 0}|n:${(c?.timeline || []).length}`;
      }
      if (v.kind === "autoreply") {
        const a = sandbox.state.autoReplyChats.find((x) => x.sessionId === v.id);
        return `ar|${v.id}|n:${(a?.entries || []).length}`;
      }
      return `${v.kind}|${v.id}`;
    },
    computeAutoReplyStructuralKey: () => "",
    updateAutoReplyLiveAreaInPlace: () => false,
    updateLiveAreaForSlot: () => {},
    ensureChatHydrated: () => {},
    getMergedAutoReplyChats: () => sandbox.state.autoReplyChats,
    shouldSuppressTimelineAutoScroll: () => Boolean(sandbox._suppressAutoScroll),
    renderNewChatPane(container) {
      const prev = sandbox.captureComposerState(container);
      container.innerHTML = "";
      const pane = new MockElement("div", { classes: ["chat-pane", "new-chat-pane"] });
      const input = new MockElement("textarea", {
        attrs: { "data-composer-input": "", "data-draft-key": "new-chat" },
      });
      pane.appendChild(input);
      container.appendChild(pane);
      sandbox.restoreComposerState(container, prev, "new-chat");
    },
    renderCollabChatPane(container, chat, { slotName = "primary" } = {}) {
      const draftKey = `chat:${chat.id}`;
      const snap = sandbox.captureComposerState(container, { slotName });
      const rows = (chat.timeline || []).map((m) => ({ msgId: m.id, height: m.height ?? 180 }));
      const ready = !chat._summary && rows.length > 0;
      const built = buildTimelinePane(container, {
        draftKey,
        rows,
        clientHeight: sandbox._paneClientHeight ?? 500,
        ready,
      });
      sandbox._lastBuilt.set(slotName, built);
      sandbox.restoreComposerState(container, snap, draftKey, {
        slotName,
        skipTimelineScroll: sandbox.shouldSuppressTimelineAutoScroll(container, "chat", chat.id),
      });
      sandbox._afterCollabRestoreHook?.(container, chat, built);
      sandbox.reapplyPendingTimelineScroll(container);
    },
    renderAutoReplyPane(container, chat, { slotName = "primary", isSecondary = false } = {}) {
      const resolvedSlot = slotName || (isSecondary ? "secondary" : "primary");
      const draftKey = `autoreply:${chat.sessionId}`;
      const snap = sandbox.captureComposerState(container, { slotName: resolvedSlot });
      const rows = (chat.entries || []).map((e) => ({
        auditId: e.id,
        auditRole: e.role || "incoming",
        height: e.height ?? 160,
      }));
      const built = buildTimelinePane(container, {
        draftKey,
        rows,
        clientHeight: sandbox._paneClientHeight ?? 500,
        ready: rows.length > 0,
      });
      sandbox._lastBuilt.set(resolvedSlot, built);
      sandbox.restoreComposerState(container, snap, draftKey, {
        slotName: resolvedSlot,
        skipTimelineScroll: sandbox.shouldSuppressTimelineAutoScroll(container, "autoreply", chat.sessionId),
      });
      sandbox.reapplyPendingTimelineScroll(container);
    },
    _lastBuilt: new Map(),
    _suppressAutoScroll: false,
    _paneClientHeight: 500,
    _afterCollabRestoreHook: null,
    _onWorkspaceRenderedHook: null,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    Infinity,
  };

  vm.createContext(sandbox);
  vm.runInContext(`${scrollChunk}\n${proseChunk}\n${slotChunk}`, sandbox);

  const flushRafs = (maxPasses = 4) => {
    for (let pass = 0; pass < maxPasses && rafQueue.size > 0; pass++) {
      const batch = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, fn] of batch) fn(fakeNow);
    }
  };

  const advanceTime = (ms) => {
    fakeNow += ms;
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.runAt <= fakeNow) {
        timers.delete(id);
        entry.fn();
      }
    }
  };

  return { sandbox, primaryPane, secondaryPane, workspaceMain, flushRafs, advanceTime };
}

function makeMessages(prefix, count, height = 180) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}_m${i + 1}`,
    height: typeof height === "function" ? height(i) : height,
  }));
}

// ==================== Tests ====================

test("A -> B -> A preserves each chat's own scroll position (middle vs bottom vs top) without cross-chat leakage", () => {
  const { sandbox, primaryPane, flushRafs, advanceTime } = loadScrollOrchestrationHarness();
  const chatA = { id: "chat_A", timeline: makeMessages("a", 24, 180) };
  const chatB = { id: "chat_B", timeline: makeMessages("b", 28, 170) };
  sandbox.state.chats = [chatA, chatB];

  // 1. Open Chat A for the first time -> unvisited defaults to bottom
  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  let scrollerA = primaryPane.querySelector("[data-timeline-scroll]");
  const maxTopA = scrollerA.scrollHeight - scrollerA.clientHeight;
  assert.ok(maxTopA > 2000, "Chat A should be tall enough to scroll");
  assert.equal(scrollerA.scrollTop, maxTopA, "Unvisited Chat A should default to bottom");

  // Scroll Chat A to ~35%
  advanceTime(300);
  const targetA = Math.round(maxTopA * 0.35);
  scrollerA.scrollTop = targetA;
  scrollerA.dispatchEvent("scroll");
  flushRafs();
  const recA = sandbox.state.timelineScrollState.get("primary:chat:chat_A");
  assert.ok(recA && recA.wasAtBottom === false, "Chat A should record wasAtBottom=false");
  assert.equal(recA.scrollTop, targetA);
  assert.ok(recA.anchorId.startsWith("msg:a_m"), "Chat A should record a valid message anchorId");

  // 2. Switch to unvisited Chat B -> MUST default to bottom (NOT inherit Chat A's 35% scrollTop!)
  sandbox.state.activeView = { kind: "chat", id: "chat_B" };
  sandbox.renderWorkspace();
  flushRafs();
  let scrollerB = primaryPane.querySelector("[data-timeline-scroll]");
  const maxTopB = scrollerB.scrollHeight - scrollerB.clientHeight;
  assert.equal(scrollerB.scrollTop, maxTopB, "Unvisited Chat B must default to bottom, not copy Chat A's scrollTop");

  // 3. Switch back to Chat A -> MUST restore exact 35% scrollTop
  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  scrollerA = primaryPane.querySelector("[data-timeline-scroll]");
  assert.ok(Math.abs(scrollerA.scrollTop - targetA) <= 2, `Chat A should restore ${targetA}, got ${scrollerA.scrollTop}`);

  // 4. Switch back to Chat B -> MUST still be at bottom
  sandbox.state.activeView = { kind: "chat", id: "chat_B" };
  sandbox.renderWorkspace();
  flushRafs();
  scrollerB = primaryPane.querySelector("[data-timeline-scroll]");
  assert.equal(scrollerB.scrollTop, maxTopB, "Chat B should stay pinned at bottom");

  // 5. Scroll Chat A to very top (scrollTop = 0) -> switch to B -> switch back to A -> stays at 0
  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  advanceTime(300);
  scrollerA = primaryPane.querySelector("[data-timeline-scroll]");
  scrollerA.scrollTop = 0;
  scrollerA.dispatchEvent("scroll");
  flushRafs();

  sandbox.state.activeView = { kind: "chat", id: "chat_B" };
  sandbox.renderWorkspace();
  flushRafs();

  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  scrollerA = primaryPane.querySelector("[data-timeline-scroll]");
  assert.equal(scrollerA.scrollTop, 0, "Deliberate scrollTop=0 on Chat A must be preserved after switching away and back");
});

test("Switching through New Chat and Plugin view preserves prior conversation scroll position", () => {
  const { sandbox, primaryPane, flushRafs, advanceTime } = loadScrollOrchestrationHarness();
  const chatA = { id: "chat_A", timeline: makeMessages("a", 22, 180) };
  sandbox.state.chats = [chatA];

  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  advanceTime(300);

  // Set scrollTop directly without waiting for rAF scroll event -> switch directly to New Chat
  const scroller1 = primaryPane.querySelector("[data-timeline-scroll]");
  scroller1.scrollTop = 1260;

  sandbox.state.activeView = { kind: "new", id: "new" };
  sandbox.renderWorkspace();
  flushRafs();
  assert.equal(primaryPane.querySelector("[data-timeline-scroll]"), null, "New Chat pane has no timeline scroller");

  // Return to Chat A -> exact position restored
  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  const scroller2 = primaryPane.querySelector("[data-timeline-scroll]");
  assert.ok(Math.abs(scroller2.scrollTop - 1260) <= 2, `Expected 1260 after New Chat round-trip, got ${scroller2.scrollTop}`);

  // Also test round-trip through Plugin view (which mounts into #pluginViewHost without captureComposerState)
  advanceTime(300);
  scroller2.scrollTop = 640;
  sandbox.state.activeView = { kind: "plugin", id: "demo" };
  sandbox.renderWorkspace();
  flushRafs();

  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  const scroller3 = primaryPane.querySelector("[data-timeline-scroll]");
  assert.ok(Math.abs(scroller3.scrollTop - 640) <= 2, `Expected 640 after Plugin view round-trip, got ${scroller3.scrollTop}`);
});

test("Async hydration skeleton and empty timeline never overwrite saved scroll position or poison unvisited default-bottom", () => {
  const { sandbox, primaryPane, flushRafs, advanceTime } = loadScrollOrchestrationHarness();
  const chatA = { id: "chat_A", timeline: makeMessages("a", 25, 180) };
  const chatSummaryB = { id: "chat_B", _summary: true, timeline: [] };
  sandbox.state.chats = [chatA, chatSummaryB];

  // Visit Chat A and scroll to 1450
  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  advanceTime(300);
  let scroller = primaryPane.querySelector("[data-timeline-scroll]");
  scroller.scrollTop = 1450;
  scroller.dispatchEvent("scroll");
  flushRafs();

  // Switch to unvisited Chat B while still a _summary skeleton
  sandbox.state.activeView = { kind: "chat", id: "chat_B" };
  sandbox.renderWorkspace();
  flushRafs();
  assert.equal(sandbox.state.timelineScrollState.has("primary:chat:chat_B"), false, "Skeleton must not write scroll state for Chat B");

  // Async hydration finishes for Chat B -> second render should default to bottom
  sandbox.state.chats[1] = { id: "chat_B", _summary: false, timeline: makeMessages("b", 20, 190) };
  sandbox.renderWorkspace();
  flushRafs();
  scroller = primaryPane.querySelector("[data-timeline-scroll]");
  assert.equal(scroller.scrollTop, scroller.scrollHeight - scroller.clientHeight, "Hydrated unvisited Chat B must scroll to bottom");

  // Now simulate SSE reconnect resetting Chat A back to _summary temporarily before switching back
  sandbox.state.chats[0] = { id: "chat_A", _summary: true, timeline: [] };
  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  assert.equal(
    sandbox.state.timelineScrollState.get("primary:chat:chat_A")?.scrollTop,
    1450,
    "Loading skeleton for Chat A must NOT overwrite saved scrollTop=1450 with 0",
  );

  // Full Chat A arrives from /api/chats/chat_A -> restores exact 1450!
  sandbox.state.chats[0] = { id: "chat_A", _summary: false, timeline: makeMessages("a", 25, 180) };
  sandbox.renderWorkspace();
  flushRafs();
  scroller = primaryPane.querySelector("[data-timeline-scroll]");
  assert.ok(Math.abs(scroller.scrollTop - 1450) <= 2, `Hydrated Chat A should restore 1450, got ${scroller.scrollTop}`);
});

test("Split view primary and secondary slots maintain strictly independent scroll memory", () => {
  const { sandbox, primaryPane, secondaryPane, flushRafs, advanceTime } = loadScrollOrchestrationHarness();
  const chatA = { id: "chat_A", timeline: makeMessages("a", 24, 180) };
  const chatB = { id: "chat_B", timeline: makeMessages("b", 24, 180) };
  const chatC = { id: "chat_C", timeline: makeMessages("c", 24, 180) };
  sandbox.state.chats = [chatA, chatB, chatC];

  sandbox.state.splitView = true;
  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.state.secondaryView = { kind: "chat", id: "chat_B" };
  sandbox.renderWorkspace();
  flushRafs();
  advanceTime(300);

  // Scroll primary (Chat A) to 520, secondary (Chat B) to 1680
  primaryPane.querySelector("[data-timeline-scroll]").scrollTop = 520;
  primaryPane.querySelector("[data-timeline-scroll]").dispatchEvent("scroll");
  secondaryPane.querySelector("[data-timeline-scroll]").scrollTop = 1680;
  secondaryPane.querySelector("[data-timeline-scroll]").dispatchEvent("scroll");
  flushRafs();

  // Switch primary to Chat C while secondary stays on Chat B
  sandbox.state.activeView = { kind: "chat", id: "chat_C" };
  sandbox.renderWorkspace();
  flushRafs();
  const scrollerC = primaryPane.querySelector("[data-timeline-scroll]");
  assert.equal(scrollerC.scrollTop, scrollerC.scrollHeight - scrollerC.clientHeight, "Unvisited Chat C in primary defaults to bottom");
  assert.equal(secondaryPane.querySelector("[data-timeline-scroll]").scrollTop, 1680, "Secondary Chat B stays at 1680");

  // Also open Chat A inside secondary at a DIFFERENT scroll position (2100)
  sandbox.state.secondaryView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  advanceTime(300);
  const secScrollerA = secondaryPane.querySelector("[data-timeline-scroll]");
  assert.equal(
    secScrollerA.scrollTop,
    secScrollerA.scrollHeight - secScrollerA.clientHeight,
    "Chat A never visited in secondary slot must NOT inherit primary:chat:chat_A",
  );
  secScrollerA.scrollTop = 2100;
  secScrollerA.dispatchEvent("scroll");
  flushRafs();

  // Exit split view (should save secondary before hiding!) and return primary to Chat A
  sandbox.state.splitView = false;
  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  assert.ok(Math.abs(primaryPane.querySelector("[data-timeline-scroll]").scrollTop - 520) <= 2, "Primary Chat A restores 520");

  // Re-enter split view with Chat A on secondary -> restores secondary's own 2100!
  sandbox.state.splitView = true;
  sandbox.state.activeView = { kind: "chat", id: "chat_C" };
  sandbox.state.secondaryView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  assert.ok(Math.abs(secondaryPane.querySelector("[data-timeline-scroll]").scrollTop - 2100) <= 2, "Secondary Chat A restores its own 2100");
});

test("Post-restore layout shrink keeps wasAtBottom pinned, while user wheel/scroll cancels stabilization immediately", () => {
  const { sandbox, primaryPane, flushRafs } = loadScrollOrchestrationHarness();
  const chatA = { id: "chat_A", timeline: makeMessages("a", 22, 180) };
  sandbox.state.chats = [chatA];

  // Simulate AgentWorkbench.onWorkspaceRendered inserting overview card (shrinking clientHeight by 160px) AFTER renderSlot
  sandbox._onWorkspaceRenderedHook = () => {
    const scroller = primaryPane.querySelector("[data-timeline-scroll]");
    if (scroller && scroller.clientHeight === 500) {
      scroller.clientHeight = 340;
    }
  };

  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  const scroller = primaryPane.querySelector("[data-timeline-scroll]");
  const expectedBottom = scroller.scrollHeight - scroller.clientHeight;
  assert.equal(
    scroller.scrollTop,
    expectedBottom,
    "reapplyPendingTimelineScroll after onWorkspaceRendered must keep wasAtBottom pinned after clientHeight shrinks",
  );

  // Now test that if user wheels UP before next rAF, rAF stabilization does NOT yank scrollTop back to bottom
  sandbox._onWorkspaceRenderedHook = null;
  sandbox.renderWorkspace({ force: true });
  const scroller2 = primaryPane.querySelector("[data-timeline-scroll]");
  scroller2.dispatchEvent("wheel");
  scroller2.scrollTop = 900;
  scroller2.dispatchEvent("scroll");
  flushRafs();
  assert.equal(scroller2.scrollTop, 900, "User scroll during settle window must cancel stabilization and stay at 900");
});

test("Anchor alignment recovers reading position when offscreen prose height changes between visits", () => {
  const { sandbox, primaryPane, flushRafs, advanceTime } = loadScrollOrchestrationHarness();
  const chatA = { id: "chat_A", timeline: makeMessages("a", 24, 180) };
  const chatB = { id: "chat_B", timeline: makeMessages("b", 12, 180) };
  sandbox.state.chats = [chatA, chatB];

  // Open Chat A and scroll to reading msg a_m12 (offset slightly into the message)
  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  advanceTime(300);

  const built1 = sandbox._lastBuilt.get("primary");
  const targetRow1 = built1.rowElements[11]; // a_m12
  const desiredTop = targetRow1._docTop + 36; // 36px below top of a_m12 => anchorOffset = -36
  built1.scroller.scrollTop = desiredTop;
  built1.scroller.dispatchEvent("scroll");
  flushRafs();

  const saved = sandbox.state.timelineScrollState.get("primary:chat:chat_A");
  assert.equal(saved.anchorId, "msg:a_m12");
  assert.equal(saved.anchorOffset, -36);

  // Switch away to Chat B
  sandbox.state.activeView = { kind: "chat", id: "chat_B" };
  sandbox.renderWorkspace();
  flushRafs();

  // While away, message a_m3 (above a_m12) expands from 180px to 480px (+300px)
  chatA.timeline[2].height = 480;

  // Switch back to Chat A -> anchor alignment shifts scrollTop by +300px so a_m12 stays at anchorOffset = -36!
  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  const built2 = sandbox._lastBuilt.get("primary");
  const targetRow2 = built2.rowElements[11];
  const restoredOffset = targetRow2.getBoundingClientRect().top - built2.scroller.getBoundingClientRect().top;
  assert.ok(Math.abs(restoredOffset - -36) <= 1.5, `Anchor a_m12 should stay at offset -36, got ${restoredOffset}`);
  assert.ok(Math.abs(built2.scroller.scrollTop - (desiredTop + 300)) <= 1.5);
});

test("hydrateCollapsibleProse sets exact contain-intrinsic-size on prose and worker rows before data-prose-hydrated=1", () => {
  const { sandbox } = loadScrollOrchestrationHarness();
  const root = new MockElement("div", { classes: ["gc-column"] });

  // 1. Short prose row (naturalHeight <= threshold, stays 245.5px)
  const rowShort = new MockElement("article", { classes: ["gc-row"], attrs: { "data-msg-id": "m1" } });
  rowShort._rect = () => ({ height: 245.5, width: 700 });
  const wrapShort = new MockElement("div", {
    classes: ["gc-prose-wrap"],
    attrs: { "data-prose-wrap": "m1", "data-prose-threshold": "410", "data-prose-clamp": "360", "data-prose-default-expanded": "0" },
  });
  const innerShort = new MockElement("div", { classes: ["gc-prose-inner"] });
  innerShort.scrollHeight = 190;
  wrapShort.appendChild(innerShort);
  rowShort.appendChild(wrapShort);
  root.appendChild(rowShort);

  // 2. Long prose row (naturalHeight > threshold -> collapses to clamp 360 -> row shrinks from 920px to 418px!)
  const rowLong = new MockElement("article", { classes: ["gc-row"], attrs: { "data-msg-id": "m2" } });
  const wrapLong = new MockElement("div", {
    classes: ["gc-prose-wrap"],
    attrs: { "data-prose-wrap": "m2", "data-prose-threshold": "410", "data-prose-clamp": "360", "data-prose-default-expanded": "0" },
  });
  const innerLong = new MockElement("div", { classes: ["gc-prose-inner"] });
  innerLong.scrollHeight = 860;
  wrapLong.appendChild(innerLong);
  rowLong.appendChild(wrapLong);
  rowLong._rect = () => ({ height: wrapLong.classList.contains("is-collapsed") ? 418.25 : 920, width: 700 });
  root.appendChild(rowLong);

  // 2b. Default-expanded long prose row (naturalHeight > threshold -> gains +30px toggle footer bar!)
  const rowLongExpanded = new MockElement("article", { classes: ["gc-row"], attrs: { "data-msg-id": "m2b" } });
  const wrapLongExpanded = new MockElement("div", {
    classes: ["gc-prose-wrap"],
    attrs: { "data-prose-wrap": "m2b", "data-prose-threshold": "410", "data-prose-clamp": "360", "data-prose-default-expanded": "1" },
  });
  const innerLongExpanded = new MockElement("div", { classes: ["gc-prose-inner"] });
  innerLongExpanded.scrollHeight = 1120;
  wrapLongExpanded.appendChild(innerLongExpanded);
  rowLongExpanded.appendChild(wrapLongExpanded);
  rowLongExpanded._rect = () => ({ height: wrapLongExpanded.classList.contains("is-collapsible") ? 1209 : 1179, width: 700 });
  root.appendChild(rowLongExpanded);

  // 3. Worker card row (no data-prose-wrap, measured height 142px)
  const rowWorker = new MockElement("article", {
    classes: ["gc-row", "gc-row-worker-card"],
    attrs: { "data-msg-id": "m3" },
  });
  rowWorker._rect = () => ({ height: 142, width: 700 });
  root.appendChild(rowWorker);

  sandbox.hydrateCollapsibleProse(root, "chat_1", { colWidth: 700 });

  assert.equal(rowShort.getAttribute("data-prose-hydrated"), "1");
  assert.equal(rowShort.style.getPropertyValue("contain-intrinsic-size"), "auto 245.5px");

  assert.equal(rowLong.getAttribute("data-prose-hydrated"), "1");
  assert.equal(wrapLong.classList.contains("is-collapsed"), true);
  assert.equal(
    rowLong.style.getPropertyValue("contain-intrinsic-size"),
    "auto 418.25px",
    "Collapsed prose row must lock clamped height (418.25px), not pre-collapse height or CSS 96px fallback",
  );

  assert.equal(rowLongExpanded.getAttribute("data-prose-hydrated"), "1");
  assert.equal(wrapLongExpanded.classList.contains("is-collapsible"), true);
  assert.equal(wrapLongExpanded.classList.contains("is-collapsed"), false);
  assert.equal(
    rowLongExpanded.style.getPropertyValue("contain-intrinsic-size"),
    "auto 1209px",
    "Default-expanded collapsible prose row must lock post-.is-collapsible height including toggle footer",
  );

  assert.equal(rowWorker.getAttribute("data-prose-hydrated"), "1");
  assert.equal(rowWorker.style.getPropertyValue("contain-intrinsic-size"), "auto 142px");
});

test("Auto-reply pane scroll memory works independently and respects search-jump suppression", () => {
  const { sandbox, primaryPane, flushRafs, advanceTime } = loadScrollOrchestrationHarness();
  const chatA = { id: "chat_A", timeline: makeMessages("a", 20, 180) };
  const ar1 = {
    sessionId: "sess_1",
    entries: Array.from({ length: 24 }, (_, i) => ({ id: `e${i + 1}`, role: i % 2 ? "reply" : "incoming", height: 160 })),
  };
  sandbox.state.chats = [chatA];
  sandbox.state.autoReplyChats = [ar1];

  // Open auto-reply session -> defaults to bottom
  sandbox.state.activeView = { kind: "autoreply", id: "sess_1" };
  sandbox.renderWorkspace();
  flushRafs();
  advanceTime(300);
  let arScroller = primaryPane.querySelector("[data-timeline-scroll]");
  assert.equal(arScroller.scrollTop, arScroller.scrollHeight - arScroller.clientHeight);

  // Scroll auto-reply to 880 -> switch to collab Chat A -> switch back to auto-reply
  arScroller.scrollTop = 880;
  arScroller.dispatchEvent("scroll");
  flushRafs();

  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace();
  flushRafs();
  const chatScroller = primaryPane.querySelector("[data-timeline-scroll]");
  assert.equal(chatScroller.scrollTop, chatScroller.scrollHeight - chatScroller.clientHeight, "Unvisited Chat A defaults to bottom");

  sandbox.state.activeView = { kind: "autoreply", id: "sess_1" };
  sandbox.renderWorkspace();
  flushRafs();
  arScroller = primaryPane.querySelector("[data-timeline-scroll]");
  assert.ok(Math.abs(arScroller.scrollTop - 880) <= 2, `Auto-reply should restore 880, got ${arScroller.scrollTop}`);

  // When search-jump suppresses timeline auto-scroll, restoreComposerState must leave scrollTop untouched (0)
  sandbox._suppressAutoScroll = true;
  sandbox.state.activeView = { kind: "chat", id: "chat_A" };
  sandbox.renderWorkspace({ force: true });
  flushRafs();
  const jumpScroller = primaryPane.querySelector("[data-timeline-scroll]");
  assert.equal(jumpScroller.scrollTop, 0, "Pending search jump must suppress automatic scroll restoration");
});
