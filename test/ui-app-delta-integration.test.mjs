import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  WORKBENCH_MODULES,
  installWorkbenchModules,
  handleStreamEvent,
  StreamBubbleController,
} from "../src/ui/modules/bootstrap.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "src", "ui");

/* ==================== Lightweight Mock DOM for Integration Tests ==================== */

class MockClassList {
  constructor(el) {
    this._el = el;
  }
  _set() {
    return new Set(String(this._el._className || "").split(/\s+/).filter(Boolean));
  }
  _commit(set) {
    this._el._className = Array.from(set).join(" ");
  }
  contains(cls) {
    return this._set().has(cls);
  }
  add(...names) {
    const s = this._set();
    for (const n of names) if (n) s.add(n);
    this._commit(s);
  }
  remove(...names) {
    const s = this._set();
    for (const n of names) s.delete(n);
    this._commit(s);
  }
  toggle(name, force) {
    const s = this._set();
    const want = force === undefined ? !s.has(name) : Boolean(force);
    if (want) s.add(name);
    else s.delete(name);
    this._commit(s);
    return want;
  }
}

class MockTextNode {
  constructor(val, doc) {
    this.nodeType = 3;
    this.nodeValue = String(val ?? "");
    this.parentNode = null;
    this.ownerDocument = doc;
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(v) {
    this.nodeValue = String(v ?? "");
  }
}

function parseSimpleHtmlFragment(html, doc) {
  // Minimal deterministic tag parser for test markup (<div class="..." data-x="...">...</div>)
  const str = String(html || "").trim();
  if (!str) return [];
  const root = new MockElement("fragment", doc);
  const stack = [root];
  const tokenRe = /<(\/)?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>|([^<]+)/g;
  const VOID_TAGS = new Set(["input", "img", "br", "hr", "meta", "link"]);
  let m;
  while ((m = tokenRe.exec(str))) {
    if (m[4] !== undefined) {
      const txt = m[4];
      if (txt.trim() || stack.length > 1) {
        const parent = stack[stack.length - 1];
        parent.appendChild(doc.createTextNode(txt));
      }
      continue;
    }
    const isClose = Boolean(m[1]);
    const tag = m[2].toLowerCase();
    const rawAttrs = m[3] || "";
    const selfClose = /\/\s*$/.test(rawAttrs) || VOID_TAGS.has(tag);

    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName.toLowerCase() === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const el = doc.createElement(tag);
    const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;
    let am;
    while ((am = attrRe.exec(rawAttrs))) {
      const name = am[1];
      if (name === "/") continue;
      const val = am[2] !== undefined ? am[2] : am[3] !== undefined ? am[3] : "";
      if (name === "class") el.className = val;
      else el.setAttribute(name, val);
    }
    stack[stack.length - 1].appendChild(el);
    if (!selfClose) stack.push(el);
  }
  const out = [...root.childNodes];
  for (const c of out) c.parentNode = null;
  return out;
}

class MockElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1;
    this.tagName = String(tagName || "div").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this._className = "";
    this._rawInnerHTML = "";
    this.style = {};
    this.dataset = {};
    this.classList = new MockClassList(this);
    this._listeners = new Map();
    this.scrollTop = 0;
    this.clientHeight = 600;
    this._scrollHeight = null;
    this.offsetHeight = 140;
    this._counters = { innerHTMLWrites: 0, insertBeforeCalls: 0 };

    if (this.tagName === "TEMPLATE") {
      this.content = new MockElement("fragment", ownerDocument);
    }
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }
  get className() {
    return this._className;
  }
  set className(v) {
    this._className = String(v ?? "");
  }
  get textContent() {
    return this.childNodes.map((n) => n.textContent || "").join("");
  }
  set textContent(v) {
    this.childNodes.forEach((c) => { c.parentNode = null; });
    this.childNodes = [];
    const s = String(v ?? "");
    if (s) this.appendChild(this.ownerDocument.createTextNode(s));
    this._rawInnerHTML = s;
  }
  get innerHTML() {
    return this._rawInnerHTML;
  }
  set innerHTML(v) {
    this._counters.innerHTMLWrites++;
    this._rawInnerHTML = String(v ?? "");
    const target = this.tagName === "TEMPLATE" ? this.content : this;
    target.childNodes.forEach((c) => { c.parentNode = null; });
    target.childNodes = [];
    const parsed = parseSimpleHtmlFragment(this._rawInnerHTML, this.ownerDocument);
    for (const node of parsed) target.appendChild(node);
  }
  get scrollHeight() {
    if (this._scrollHeight !== null) return this._scrollHeight;
    let total = 0;
    for (const child of this.children) {
      if (child.style?.height && String(child.style.height).endsWith("px")) {
        total += parseFloat(child.style.height) || 0;
      } else if (child.getAttribute("data-virtual-items") === "true") {
        total += child.children.reduce((acc, c) => acc + (Number(c.offsetHeight) || 140), 0);
      } else if (child.children.length > 0) {
        total += child.scrollHeight;
      } else {
        total += Number(child.offsetHeight) || 60;
      }
    }
    return total;
  }
  set scrollHeight(v) {
    this._scrollHeight = v;
  }
  setAttribute(name, value) {
    const str = String(value);
    this._attrs.set(name, str);
    if (name === "id") this.id = str;
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = str;
    }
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
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      delete this.dataset[camel];
    }
  }
  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  insertBefore(node, refNode) {
    this._counters.insertBeforeCalls++;
    if (node.parentNode) node.parentNode.removeChild(node);
    if (!refNode) return this.appendChild(node);
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) return this.appendChild(node);
    node.parentNode = this;
    this.childNodes.splice(idx, 0, node);
    return node;
  }
  replaceChild(nextNode, oldNode) {
    const idx = this.childNodes.indexOf(oldNode);
    if (idx < 0) return oldNode;
    if (nextNode.parentNode) nextNode.parentNode.removeChild(nextNode);
    oldNode.parentNode = null;
    nextNode.parentNode = this;
    this.childNodes[idx] = nextNode;
    return oldNode;
  }
  removeChild(node) {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  getBoundingClientRect() {
    return { width: 720, height: this.offsetHeight || 140 };
  }
  _matchesToken(token) {
    let rest = token.trim();
    if (!rest) return false;
    const parts = [];
    const re = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]|\.([a-zA-Z0-9_-]+)|#([a-zA-Z0-9_-]+)|([a-zA-Z][a-zA-Z0-9-]*)/g;
    let m;
    while ((m = re.exec(rest))) parts.push(m);
    if (!parts.length) return false;
    for (const p of parts) {
      if (p[1]) {
        if (p[2] !== undefined) {
          if (this.getAttribute(p[1]) !== p[2]) return false;
        } else if (!this.hasAttribute(p[1])) return false;
      } else if (p[3]) {
        if (!this.classList.contains(p[3])) return false;
      } else if (p[4]) {
        if (this.id !== p[4] && this.getAttribute("id") !== p[4]) return false;
      } else if (p[5]) {
        if (this.tagName !== p[5].toUpperCase()) return false;
      }
    }
    return true;
  }
  _matchesSelector(sel) {
    const alts = sel.split(",").map((s) => s.trim()).filter(Boolean);
    for (const alt of alts) {
      const clean = alt.replace(/^:scope\s*>\s*/, "");
      const chain = clean.split(/\s*>\s*|\s+/).filter(Boolean);
      if (chain.length === 1 && this._matchesToken(chain[0])) return true;
      if (chain.length > 1 && this._matchesToken(chain[chain.length - 1])) {
        let cur = this.parentNode;
        let ok = true;
        for (let i = chain.length - 2; i >= 0; i--) {
          while (cur && !cur._matchesToken?.(chain[i])) cur = cur.parentNode;
          if (!cur) { ok = false; break; }
          cur = cur.parentNode;
        }
        if (ok) return true;
      }
    }
    return false;
  }
  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur._matchesSelector(sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelector(sel) {
    const directScope = sel.trim().startsWith(":scope >");
    if (directScope) {
      const rest = sel.trim().replace(/^:scope\s*>\s*/, "");
      for (const c of this.children) {
        if (c._matchesSelector(rest)) return c;
      }
      return null;
    }
    for (const c of this.children) {
      if (c._matchesSelector(sel)) return c;
      const deep = c.querySelector(sel);
      if (deep) return deep;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    for (const c of this.children) {
      if (c._matchesSelector(sel)) out.push(c);
      out.push(...c.querySelectorAll(sel));
    }
    return out;
  }
}

function createMockDocument() {
  const byId = new Map();
  const doc = {
    createElement(tag) {
      return new MockElement(tag, doc);
    },
    createTextNode(text) {
      return new MockTextNode(text, doc);
    },
    registerId(id, el) {
      el.id = id;
      byId.set(id, el);
      return el;
    },
    getElementById(id) {
      return byId.get(id) || null;
    },
  };
  return doc;
}

function loadAppDeltaHarness() {
  const appSrc = fs.readFileSync(path.join(UI_DIR, "app.js"), "utf8");
  const startMarker = "// ==================== Native ESM Delta, Stream Bubble, Virtualizer, Prewarm & Perf HUD ====================";
  const endMarker = '  es.addEventListener("context_compacting"';
  const startIdx = appSrc.indexOf(startMarker);
  const endIdx = appSrc.indexOf(endMarker, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, "Delta & connectSse section not found in src/ui/app.js");
  // Close connectSse cleanly for isolated VM execution
  const chunk = `${appSrc.slice(startIdx, endIdx)}\n}\n`;

  const doc = createMockDocument();
  const dispatchedEvents = [];
  const winListeners = new Map();
  const mockWindow = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    dispatchEvent(ev) {
      dispatchedEvents.push(ev);
      for (const fn of winListeners.get(ev.type) || []) fn(ev);
      return true;
    },
    CustomEvent: class MockCustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    AgentWorkbench: { reconcileNativeBrowserActivity() {} },
    WorkbenchAskUserQuestion: { syncHost() {} },
    WorkbenchInboxPanel: { handleEvent() {} },
  };
  installWorkbenchModules(mockWindow);

  const apiCalls = [];
  let nextPerfMetricsResponse = {
    ok: true,
    turns: {
      prewarmHitRatePct: 86.5,
      ttftAvgMs: 320,
      ttftP50Ms: 280,
      ttftP95Ms: 610,
      promptTokenSavedPct: 61.2,
      sseCompressionRatio: 0,
      hits: { warm: 15, standby: 2, cold: 3, total: 20, prewarmHitRatePct: 85 },
      byProvider: {
        agy: { count: 16, totalAvgMs: 1900, totalP95Ms: 3200, ttftAvgMs: 290, prewarmHitRatePct: 90 },
      },
    },
    sse: {
      deltaBytesSent: 10000,
      legacyEquivalentBytes: 74000,
      bandwidthSavedPct: 86.5,
    },
  };
  let shouldFailPrewarm = false;

  const eventSources = [];
  class MockEventSource {
    static CLOSED = 2;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this._listeners = new Map();
      eventSources.push(this);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    emit(type, data) {
      const payload = typeof data === "string" ? data : JSON.stringify(data);
      for (const fn of this._listeners.get(type) || []) fn({ data: payload });
    }
    close() {
      this.readyState = MockEventSource.CLOSED;
    }
  }

  const rafQueue = [];
  const calls = {
    updateLiveArea: [],
    syncContextMeter: [],
    renderSidebar: 0,
    renderCollabChatPane: 0,
    upsertChatInState: [],
  };

  const sandbox = {
    window: mockWindow,
    document: doc,
    EventSource: MockEventSource,
    CSS: { escape: (s) => String(s) },
    navigator: { onLine: true },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
    Date,
    Math,
    Map,
    Set,
    WeakMap,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    console,
    // App globals referenced by the delta section
    authRedirecting: false,
    pageUnloading: false,
    sseSource: null,
    sseConnected: false,
    sseEverConnected: false,
    sseReconnectTimer: null,
    sseReconnectAttempt: 0,
    _lastCollabSidebarStructSig: "",
    SVG: { wsChevron: "", plus: "", gearSm: "", pinSm: "", folderMove: "" },
    state: {
      chats: [],
      workspaces: [],
      collapsedWorkspaces: {},
      showArchivedChats: false,
      activeView: { kind: "chat", id: "chat_1" },
      secondaryView: null,
      splitView: false,
      settingsOpen: false,
      settingsTab: "config",
      chatStreamMode: "focus",
      chatMemberFilter: new Map(),
      chatComposerCtrls: new Map(),
      slotKeys: { primary: "", secondary: "" },
      liveRenderKeys: { primary: "", secondary: "" },
      newChat: { workspaceId: "ws_1", cwd: "/repo", provider: "agy", model: "gemini-2.5-pro", effort: "high", mode: "auto" },
    },
    esc: (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    fmtShortAgo: () => "刚刚",
    normalizeCliProviderId: (p) => String(p || "agy").trim().toLowerCase() || "agy",
    normalizeChatRecovery: () => null,
    getChatPendingQuestionCount: () => 0,
    computeCollabRowPreviewText: (c) => c.members?.find((m) => m.runtime?.busy)?.runtime?.lastActivity || c.lastMessagePreview?.text || "",
    collabChatDotColor: () => "",
    renderStatusIndicator: () => '<span class="status-dot"></span>',
    resolveChatWorkspace: (c) => sandbox.state.workspaces.find((w) => w.id === c.workspaceId) || null,
    formatWorkspaceFoldersTooltip: (ws) => ws?.name || "",
    compareCollabChatsDesc: (a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0),
    getEffectiveNewChatSettings: () => ({ ...sandbox.state.newChat }),
    renderSafeMarkdown: (text) => `<p>${sandbox.esc(text)}</p>`,
    shouldSuppressTimelineAutoScroll: () => false,
    computeViewRenderKey: (view) => {
      const c = sandbox.state.chats.find((x) => x.id === view?.id);
      return `chat:${view?.id}:${c?.timeline?.length || 0}:${c?.updatedAt || 0}`;
    },
    renderCollabChatRowHtml: (c) =>
      `<div class="thread-item"><button class="thread-row" data-nav-kind="chat" data-nav-id="${sandbox.esc(c.id)}"><div class="thread-row-main"><span class="thread-row-title">${sandbox.esc(c.title)}</span><span class="thread-row-right"><span class="thread-row-time">刚刚</span></span></div><div class="thread-row-sub"><span class="thread-row-preview">${sandbox.esc(c.lastMessagePreview?.text || "")}</span></div></button></div>`,
    renderCollabTimelineItemsHtml: ({ items }) => ({
      html: items
        .map(
          (item) =>
            `<article class="gc-row" id="gc-msg-${sandbox.esc(item.id)}" data-msg-id="${sandbox.esc(item.id)}">${sandbox.esc(item.text || "")}</article>`,
        )
        .join(""),
      lastTs: items.length ? Number(items[items.length - 1].ts || 0) : 0,
      lastSenderId: items.length ? items[items.length - 1].sender?.memberId || "" : "",
      lastKind: items.length ? items[items.length - 1].kind || "" : "",
    }),
    bindWorkLogInteractions: () => {},
    bindImagePreviewClicks: () => {},
    bindChatRefClicks: () => {},
    bindWorkbenchChatLinks: () => {},
    bindCollabMemberDrawer: () => {},
    hydrateCollapsibleProse: () => {},
    hydrateSystemPills: () => {},
    hydrateMermaidInContainer: () => {},
    syncNextStepButtonsInContainer: () => {},
    syncExpandAllButton: () => {},
    syncAttachedBarVisibility: () => {},
    syncPermissionDockForContainer: () => {},
    syncFailedMessageRetryButtons: () => {},
    setSseReconnectBanner: () => {},
    probeAuthOnSseError: () => Promise.resolve(),
    scheduleSseReconnect: () => {},
    refreshStateAfterReconnect: () => Promise.resolve(),
    applyWorkspacesFromServer: () => {},
    scheduleUiFlush: () => {},
    updateLiveAreaForSlot: (slotName, _container, view) => {
      calls.updateLiveArea.push({ slotName, view });
    },
    syncContextMeterForContainer: (_container, chat) => {
      calls.syncContextMeter.push(chat.id);
    },
    renderSidebar: () => {
      calls.renderSidebar++;
    },
    renderCollabChatPane: () => {
      calls.renderCollabChatPane++;
    },
    upsertChatInState: (chat) => {
      calls.upsertChatInState.push(chat.id);
    },
    api: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      apiCalls.push({ url, method: opts.method || "GET", body });
      if (url === "/api/pool/prewarm" && shouldFailPrewarm) {
        throw new Error("prewarm unavailable");
      }
      if (url === "/api/perf/metrics") {
        return nextPerfMetricsResponse;
      }
      return { ok: true };
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(chunk, sandbox, { filename: "app-delta-integration.vm.js" });

  return {
    sandbox,
    doc,
    mockWindow,
    dispatchedEvents,
    eventSources,
    apiCalls,
    rafQueue,
    calls,
    setShouldFailPrewarm: (v) => { shouldFailPrewarm = v; },
    flushRafAll: () => {
      while (rafQueue.length > 0) rafQueue.shift()(Date.now());
    },
  };
}

/* ==================== Tests ==================== */

test("bootstrap.js mounts all Wave 1 modules to window.WorkbenchModules, dispatches ready event, and adapts handleStreamEvent", () => {
  const events = [];
  const mockWin = {
    CustomEvent: class FakeCustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    dispatchEvent(ev) {
      events.push(ev);
      return true;
    },
  };

  const mounted = installWorkbenchModules(mockWin);
  assert.equal(mounted.ready, true);
  assert.strictEqual(mockWin.WorkbenchModules, mounted);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "workbench:modules-ready");
  assert.strictEqual(events[0].detail, mounted);

  for (const fnName of [
    "applyChatMetaDelta",
    "applyMessageAppended",
    "applyMessageUpdated",
    "applyMemberProgress",
    "StreamStateStore",
    "createFocusReporter",
    "StreamBubbleController",
    "handleStreamEvent",
    "computeVirtualWindow",
    "TimelineVirtualizer",
    "patchKeyedList",
    "renderPerfMetricsHtml",
    "mountPerfHud",
  ]) {
    assert.equal(typeof mounted[fnName], "function", `missing export ${fnName} on window.WorkbenchModules`);
  }
  assert.equal(typeof StreamBubbleController.prototype.handleStreamEvent, "function");
  assert.equal(WORKBENCH_MODULES.ready, true);

  // Verify handleStreamEvent compatibility adapter on StreamBubbleController
  const doc = createMockDocument();
  const host = doc.createElement("div");
  const rafs = [];
  const ctrl = new StreamBubbleController(host, {
    documentRef: doc,
    raf: (cb) => { rafs.push(cb); return rafs.length; },
    cancelRaf: () => {},
  });

  assert.equal(ctrl.handleStreamEvent({ memberId: "dev_1", label: "研发", textDelta: "hello " }), true);
  assert.equal(handleStreamEvent(ctrl, { memberId: "dev_1", textDelta: "world" }), true);
  assert.equal(rafs.length, 1);
  rafs.shift()();
  const bubble = ctrl.getBubbleElement("dev_1");
  assert.ok(bubble);
  assert.equal(bubble.querySelector(".sb-content").textContent, "hello world");

  // Reset + done handling
  ctrl.handleStreamEvent({ memberId: "dev_1", reset: true, textDelta: "fresh" });
  rafs.shift()();
  assert.equal(ctrl.getBubbleElement("dev_1").querySelector(".sb-content").textContent, "fresh");
  ctrl.handleStreamEvent({ memberId: "dev_1", done: true });
  assert.equal(ctrl.getBubbleElement("dev_1").getAttribute("data-streaming"), "false");
  ctrl.destroy();
});

test("src/ui/index.html loads stream-bubble.css before mobile.css, loads bootstrap.js module, and includes monitorPerfHudSlot", () => {
  const html = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
  const streamCssIdx = html.indexOf('<link rel="stylesheet" href="/modules/stream-bubble.css"');
  const mobileCssIdx = html.indexOf('<link rel="stylesheet" href="/mobile.css"');
  const bootstrapIdx = html.indexOf('<script type="module" src="/modules/bootstrap.js"></script>');
  const monitorPanelIdx = html.indexOf('id="settings-panel-monitor"');
  const hudSlotIdx = html.indexOf('id="monitorPerfHudSlot"');
  const auditPanelIdx = html.indexOf('id="settings-panel-audit"');

  assert.ok(streamCssIdx >= 0, "stream-bubble.css stylesheet link missing");
  assert.ok(mobileCssIdx > streamCssIdx, "stream-bubble.css must appear before mobile.css");
  assert.ok(bootstrapIdx >= 0, "bootstrap.js module script tag missing");
  assert.ok(monitorPanelIdx >= 0 && hudSlotIdx > monitorPanelIdx && hudSlotIdx < auditPanelIdx, "monitorPerfHudSlot must live inside settings-panel-monitor");
});

test("app.js connectSse connects /api/events?delta=1, reports focus on sse_hello, and avoids duplicate focus POSTs", async () => {
  const h = loadAppDeltaHarness();
  h.sandbox.connectSse();

  assert.equal(h.eventSources.length, 1);
  const es = h.eventSources[0];
  assert.equal(es.url, "/api/events?delta=1");

  // Emit sse_hello -> immediately POSTs /api/events/focus with active chat_1
  es.emit("sse_hello", { clientId: "client_abc" });
  await new Promise((r) => setTimeout(r, 15));

  const focusCalls = () => h.apiCalls.filter((c) => c.url === "/api/events/focus");
  assert.equal(focusCalls().length, 1);
  assert.deepEqual(focusCalls()[0].body, { clientId: "client_abc", activeChatIds: ["chat_1"] });

  // Unchanged focus -> ZERO extra POSTs
  h.sandbox.reportActiveFocusToServer({ immediate: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(focusCalls().length, 1);

  // Enable split view -> reports both active chats
  h.sandbox.state.splitView = true;
  h.sandbox.state.secondaryView = { kind: "chat", id: "chat_2" };
  h.sandbox.reportActiveFocusToServer({ immediate: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(focusCalls().length, 2);
  assert.deepEqual(focusCalls()[1].body, { clientId: "client_abc", activeChatIds: ["chat_1", "chat_2"] });
});

test("app.js handles turn_stream -> message_appended seamless handoff, member_progress, message_updated, and chat_meta_delta without full timeline rebuild", () => {
  const h = loadAppDeltaHarness();
  const { doc, sandbox } = h;

  const histMsg = { id: "hist_1", kind: "owner", text: "请优化架构", ts: 1000 };
  const timelineRef = [histMsg];
  const chat = {
    id: "chat_1",
    title: "架构优化",
    status: "active",
    updatedAt: 1000,
    unreadCount: 0,
    busy: true,
    busyCount: 1,
    timeline: timelineRef,
    members: [
      { id: "mem_dev", role: "dev", label: "研发·前端", runtime: { busy: true, liveWorkLog: [] } },
    ],
  };
  sandbox.state.chats = [chat];

  // Mount primary pane with existing historical DOM node
  const primaryPane = doc.registerId("primaryPane", doc.createElement("div"));
  primaryPane.innerHTML = `
    <div class="gc-pane" data-chat-pane-id="chat_1">
      <header class="chat-topbar">
        <button class="topbar-title btn-link" data-rename-chat>架构优化</button>
      </header>
      <div class="chat-scroll" data-timeline-scroll>
        <div class="chat-column gc-column">
          <article class="gc-row" id="gc-msg-hist_1" data-msg-id="hist_1">请优化架构</article>
          <div class="gc-stream-bubbles-host" data-stream-bubbles-host></div>
          <div class="live-stream-area hidden" data-live-stream></div>
        </div>
      </div>
    </div>`;

  const gcCol = primaryPane.querySelector(".gc-column");
  const histEl = primaryPane.querySelector('[data-msg-id="hist_1"]');
  const colInnerWritesBefore = gcCol._counters.innerHTMLWrites;

  // Connect SSE
  sandbox.connectSse();
  const es = h.eventSources[0];

  // 1. Burst turn_stream deltas + stale out-of-order seq
  es.emit("turn_stream", { chatId: "chat_1", memberId: "mem_dev", seq: 1, textDelta: "正在", activity: "Read src/ui/app.js" });
  es.emit("turn_stream", { chatId: "chat_1", memberId: "mem_dev", seq: 2, textDelta: "优化中" });
  es.emit("turn_stream", { chatId: "chat_1", memberId: "mem_dev", seq: 1, textDelta: "STALE_DUP" }); // ignored!

  // Flush single rAF
  h.flushRafAll();
  const streamBubble = primaryPane.querySelector('[data-stream-bubble="mem_dev"]');
  assert.ok(streamBubble, "stream bubble should mount under [data-stream-bubbles-host]");
  assert.ok(streamBubble.querySelector(".sb-content").innerHTML.includes("正在优化中"));
  assert.ok(!streamBubble.querySelector(".sb-content").innerHTML.includes("STALE_DUP"));
  assert.strictEqual(primaryPane.querySelector('[data-msg-id="hist_1"]'), histEl, "history DOM node must never be touched");
  assert.equal(gcCol._counters.innerHTMLWrites, colInnerWritesBefore, "gc-column must not rewrite innerHTML");

  // 2. member_progress with workLogPatch -> updates liveWorkLog in place, never clones timeline
  es.emit("member_progress", {
    chatId: "chat_1",
    memberId: "mem_dev",
    busy: true,
    activity: "正在运行单测",
    workLogPatch: { mode: "patch", ops: [{ op: "append", item: { id: "wl_1", title: "运行单测", state: "running" } }] },
  });
  assert.strictEqual(chat.timeline, timelineRef);
  assert.strictEqual(chat.timeline[0], histMsg);
  assert.equal(chat.members[0].runtime.liveWorkLog.length, 1);
  assert.equal(h.calls.updateLiveArea.length, 1);

  // 3. message_appended -> clears streaming bubble seamlessly and inserts ONLY 1 new message node!
  es.emit("message_appended", {
    chatId: "chat_1",
    message: {
      id: "msg_2",
      kind: "member",
      sender: { memberId: "mem_dev", role: "dev", label: "研发·前端" },
      text: "优化已完成！",
      ts: 2000,
    },
    updatedAt: 2000,
    lastMessagePreview: { id: "msg_2", author: "研发·前端", text: "优化已完成！" },
  });

  assert.equal(primaryPane.querySelector('[data-stream-bubble="mem_dev"]'), null, "stream bubble must clear on message_appended");
  assert.strictEqual(primaryPane.querySelector('[data-msg-id="hist_1"]'), histEl, "historical message node preserved identically");
  const newMsgEl = primaryPane.querySelector('[data-msg-id="msg_2"]');
  assert.ok(newMsgEl, "new message node inserted incrementally");
  assert.equal(newMsgEl.textContent, "优化已完成！");
  assert.equal(gcCol._counters.innerHTMLWrites, colInnerWritesBefore, "0 full timeline innerHTML rebuilds");
  assert.equal(h.calls.renderCollabChatPane, 0, "must not fall back to full pane render");

  // 4. message_updated -> replaces ONLY target message node in place
  es.emit("message_updated", {
    chatId: "chat_1",
    messageId: "msg_2",
    patch: { text: "优化已完成（已验证）" },
    updatedAt: 2100,
  });
  assert.strictEqual(primaryPane.querySelector('[data-msg-id="hist_1"]'), histEl);
  assert.equal(primaryPane.querySelector('[data-msg-id="msg_2"]').textContent, "优化已完成（已验证）");

  // 5. chat_meta_delta -> updates topbar title & context meter without touching timeline
  es.emit("chat_meta_delta", {
    chatId: "chat_1",
    patch: { title: "架构优化（已完成）", usage: { contextUsagePct: 24 } },
    updatedAt: 2200,
  });
  assert.equal(chat.title, "架构优化（已完成）");
  assert.equal(primaryPane.querySelector(".topbar-title").textContent, "架构优化（已完成）");
  assert.ok(h.calls.syncContextMeter.includes("chat_1"));
  assert.strictEqual(chat.timeline, timelineRef);
});

test("app.js triggerPoolPrewarm enforces 15s cooldown per target and swallows network errors silently", async () => {
  const h = loadAppDeltaHarness();
  const prewarmCalls = () => h.apiCalls.filter((c) => c.url === "/api/pool/prewarm");

  assert.equal(h.sandbox.triggerPoolPrewarm(), true);
  assert.equal(prewarmCalls().length, 1);
  assert.deepEqual(prewarmCalls()[0].body, {
    workspaceId: "ws_1",
    cwd: "/repo",
    provider: "agy",
    model: "gemini-2.5-pro",
    effort: "high",
  });

  // Same target within 15s cooldown -> suppressed
  assert.equal(h.sandbox.triggerPoolPrewarm(), false);
  assert.equal(prewarmCalls().length, 1);

  // Switching workspace / provider triggers new prewarm immediately
  assert.equal(h.sandbox.triggerPoolPrewarm({ workspaceId: "ws_2", cwd: "/other", provider: "claude" }), true);
  assert.equal(prewarmCalls().length, 2);

  // Network failure is silently ignored (fire-and-forget)
  h.setShouldFailPrewarm(true);
  assert.equal(h.sandbox.triggerPoolPrewarm({ workspaceId: "ws_3", cwd: "/fail" }), true);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(prewarmCalls().length, 3);
});

test("app.js mounts Calm Monochrome Perf HUD on #monitorPerfHudSlot, patches sidebar keyed list, and virtualizes >40 messages", async () => {
  const h = loadAppDeltaHarness();
  const { doc, sandbox } = h;

  // 1. Perf HUD mount in Settings -> Monitor
  const hudSlot = doc.registerId("monitorPerfHudSlot", doc.createElement("div"));
  const hud = sandbox.mountOrRefreshMonitorPerfHud();
  assert.ok(hud);
  try {
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(hudSlot.innerHTML.includes("预热命中率"));
    assert.ok(hudSlot.innerHTML.includes("85.0%") || hudSlot.innerHTML.includes("86.5%"));
    assert.ok(hudSlot.innerHTML.includes("320 ms"));
    assert.ok(hudSlot.innerHTML.includes("61.2%"));
    assert.ok(hudSlot.innerHTML.includes("7.4×"));
    assert.ok(hudSlot.innerHTML.includes("agy"));
  } finally {
    sandbox.pauseMonitorPerfHud();
    hud.destroy();
  }

  // 2. Keyed sidebar list patch preserves DOM nodes and avoids innerHTML rebuild
  const sidebarList = doc.registerId("sidebarListCollab", doc.createElement("div"));
  const chats = [
    { id: "c1", title: "会话 A", updatedAt: 300, members: [], lastMessagePreview: { text: "p1" } },
    { id: "c2", title: "会话 B", updatedAt: 200, members: [], lastMessagePreview: { text: "p2" } },
    { id: "c3", title: "会话 C", updatedAt: 100, members: [], lastMessagePreview: { text: "p3" } },
  ];
  assert.equal(sandbox.renderCollabSidebarWithKeyedPatch(sidebarList, chats, { hasWorkspaces: false }), true);
  const [row1, row2, row3] = sidebarList.children;
  const writesBefore = sidebarList._counters.innerHTMLWrites;

  // Move c3 to top and update its title
  const reordered = [
    { id: "c3", title: "会话 C（最新）", updatedAt: 400, members: [], lastMessagePreview: { text: "p3" } },
    chats[0],
    chats[1],
  ];
  assert.equal(sandbox.renderCollabSidebarWithKeyedPatch(sidebarList, reordered, { hasWorkspaces: false }), true);
  assert.equal(sidebarList._counters.innerHTMLWrites, writesBefore, "keyed patch must not overwrite sidebar innerHTML");
  assert.deepEqual(sidebarList.children, [row3, row1, row2], "DOM node instances must be reused in place");
  assert.equal(row3.querySelector(".thread-row-title").textContent, "会话 C（最新）");

  // 3. Long conversation virtualization (> 40 items)
  const longPane = doc.createElement("div");
  longPane.innerHTML = `
    <div class="gc-pane" data-chat-pane-id="chat_long">
      <div class="chat-scroll" data-timeline-scroll>
        <div class="chat-column gc-column">
          <div class="gc-virtual-timeline" data-virtual-timeline></div>
        </div>
      </div>
    </div>`;
  const longTimeline = Array.from({ length: 65 }, (_, i) => ({
    id: `lm_${i}`,
    kind: i % 2 === 0 ? "owner" : "member",
    text: `Message ${i}`,
    ts: 1000 + i * 10,
  }));
  const longChat = { id: "chat_long", title: "Long", members: [], timeline: longTimeline };
  const tv = sandbox.mountCollabTimelineVirtualizer(longPane, longChat, longTimeline, {
    chat: longChat,
    members: [],
    memberById: new Map(),
    streamMode: "focus",
    activeFilter: "",
    lastOwnerMsgId: "lm_64",
    lastMemberMsgId: "lm_63",
    lastModeratorMsgId: "",
    container: longPane,
  });
  assert.ok(tv);
  const st = tv.getState();
  assert.equal(st.mode, "virtual");
  assert.equal(st.itemCount, 65);
  assert.ok(st.mountedCount < 25, `expected virtualized DOM count < 25, got ${st.mountedCount}`);
  tv.destroy();
});

test("Wave 4 P0-4 regression: renderCollabChatPane with >40 messages keeps container._gcVirtualizer alive after observeCollabProseResize", () => {
  const appSrc = fs.readFileSync(path.join(UI_DIR, "app.js"), "utf8");
  const obsStart = appSrc.indexOf("function observeCollabProseResize(");
  const obsEnd = appSrc.indexOf("function syncExpandAllButton(", obsStart);
  const renderStart = appSrc.indexOf("function renderCollabChatPane(");
  const renderEnd = appSrc.indexOf("// ==================== Pane 2: Independent Auto-Reply Channel Session ====================", renderStart);
  const deltaStart = appSrc.indexOf("// ==================== Native ESM Delta, Stream Bubble, Virtualizer, Prewarm & Perf HUD ====================");
  const deltaEnd = appSrc.indexOf("function connectSse()", deltaStart);
  assert.ok(obsStart >= 0 && obsEnd > obsStart, "observeCollabProseResize not found");
  assert.ok(renderStart >= 0 && renderEnd > renderStart, "renderCollabChatPane not found");
  assert.ok(deltaStart >= 0 && deltaEnd > deltaStart, "delta helpers not found");

  const doc = createMockDocument();
  const mockWin = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    CustomEvent: class { constructor(t, i) { this.type = t; this.detail = i?.detail; } },
    AgentWorkbench: null,
    WorkbenchAskUserQuestion: null,
    WorkbenchSelectionComment: null,
  };
  installWorkbenchModules(mockWin);

  const container = doc.createElement("div");
  container.isConnected = true;

  let proseObserveRan = false;
  const origQuerySelector = container.querySelector.bind(container);
  container.querySelector = (sel) => {
    const res = origQuerySelector(sel);
    if (res) res.isConnected = true;
    return res;
  };

  const sandbox = {
    window: mockWin,
    document: doc,
    CSS: { escape: (s) => String(s) },
    ResizeObserver: class MockRO {
      observe() { proseObserveRan = true; }
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Map,
    Set,
    WeakMap,
    Array,
    Object,
    Number,
    String,
    Boolean,
    JSON,
    console,
    SVG: new Proxy({}, { get: () => "<svg/>" }),
    COLLAB_STARTERS: [],
    WORKSPACE_NONE: "__none__",
    MODE_META: { auto: { label: "Auto" }, plan: { label: "Plan" }, "accept-edits": { label: "Accept Edits" } },
    PERMISSION_MODE_OPTIONS: [{ value: "full_auto", label: "全自动", title: "全自动" }],
    shortDirLabel: (p) => String(p || "").split("/").pop() || "",
    getWorkspaceFolderEntries: () => [],
    state: {
      chats: [],
      workspaces: [],
      config: {},
      splitView: false,
      expandTraces: false,
      forceExpandAllRows: false,
      chatStreamMode: "focus",
      chatMemberFilter: new Map(),
      chatReplyTo: new Map(),
      chatComposerCtrls: new Map(),
      chatSelectedMentions: new Map(),
      chatNextStepRunning: new Map(),
      chatNextStepExecuted: new Map(),
      drafts: new Map(),
      liveRenderKeys: { primary: "", secondary: "" },
      slotKeys: { primary: "", secondary: "" },
    },
    esc: (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    sortMembersForDisplay: (ms) => [...(ms || [])],
    getSortedBusyMembers: () => [],
    normalizeCliProviderId: (p) => String(p || "agy"),
    getProviderDefaultModel: () => "gemini-2.5-pro",
    getProviderDefaultEffort: () => "",
    resolveChatWorkspace: () => null,
    getLinkedSession: () => null,
    getChatPrimaryResourceCount: () => 0,
    resolveChatPermissionMode: () => "full_auto",
    computeChatRecoverySig: () => "",
    getModelsCatalogRenderSig: () => "",
    captureComposerState: () => null,
    restoreComposerState: () => {},
    shouldSuppressTimelineAutoScroll: () => false,
    renderCollabTimelineItemsHtml: ({ items }) => ({
      html: items.map((ev) => `<article class="gc-row" id="gc-msg-${ev.id}" data-msg-id="${ev.id}">${ev.text || ""}</article>`).join(""),
      lastTs: items.length ? items[items.length - 1].ts : 0,
      lastSenderId: "",
      lastKind: items.length ? items[items.length - 1].kind : "",
    }),
    renderRoleAvatar: () => '<span class="av"></span>',
    getMemberInstanceBadge: () => "",
    getMemberTooltip: () => "",
    renderMobileNavBtnHtml: () => "",
    renderSidebarExpandBtnHtml: () => "",
    renderT3ComposerHtml: () => '<div data-t3-box><textarea data-composer-input data-draft-key="chat:chat_big"></textarea></div>',
    bindT3Composer: () => ({ syncModelSettings() {}, syncSendState() {}, handleSubmit() {} }),
    createChatMentionController: () => ({ close() {}, syncFromInput() {}, handleKeydown: () => false, selectItem() {} }),
    getTargetComposerSettings: () => ({ provider: "agy", model: "gemini-2.5-pro", effort: "", mode: "auto", targetMemberLabel: "" }),
    resolveOwnerTargetMembers: () => [],
    resolveTargetComposerMember: () => null,
    computeExplicitTargetHint: () => null,
    getActiveChatWorktreeLabel: () => "",
    formatWorkspaceFoldersTooltip: () => "",
    normalizeChatRecovery: () => null,
    renderChatRecoveryBannerHtml: () => "",
    bindWorkLogInteractions: () => {},
    bindChatRecoveryBanner: () => {},
    bindImagePreviewClicks: () => {},
    bindChatRefClicks: () => {},
    bindWorkbenchChatLinks: () => {},
    bindCollabMemberDrawer: () => {},
    hydrateCollapsibleProse: () => {},
    hydrateSystemPills: () => {},
    hydrateMermaidInContainer: () => {},
    syncExpandAllButton: () => {},
    updateLiveAreaForSlot: () => {},
    syncAttachedBarVisibility: () => {},
    syncPermissionDockForContainer: () => {},
    syncContextMeterForContainer: () => {},
    reapplyPendingTimelineScroll: () => {},
    syncNextStepButtonsInContainer: () => {},
    renderSafeMarkdown: (t) => `<p>${t}</p>`,
    api: async () => ({ ok: true }),
    showToast: () => {},
    upsertChatInState: () => {},
  };

  vm.createContext(sandbox);
  vm.runInContext(
    `${appSrc.slice(obsStart, obsEnd)}\n${appSrc.slice(deltaStart, deltaEnd)}\n${appSrc.slice(renderStart, renderEnd)}`,
    sandbox,
    { filename: "app-p04-virtualizer-lifecycle.vm.js" },
  );

  const bigTimeline = Array.from({ length: 55 }, (_, i) => ({
    id: `m_${i}`,
    kind: i % 2 === 0 ? "owner" : "member",
    sender: i % 2 === 0 ? { role: "owner", label: "我" } : { memberId: "mod", role: "moderator", label: "主管理" },
    text: `Msg ${i}`,
    ts: 10_000 + i * 100,
  }));
  const bigChat = {
    id: "chat_big",
    title: "超长对话虚拟化回归",
    status: "active",
    defaultCwd: "/repo",
    members: [{ id: "mod", role: "moderator", label: "主管理", provider: "agy", runtime: {} }],
    timeline: bigTimeline,
  };
  sandbox.state.chats = [bigChat];

  sandbox.renderCollabChatPane(container, bigChat, { slotName: "primary" });

  assert.equal(proseObserveRan, true, "observeCollabProseResize should have run during renderCollabChatPane");
  assert.ok(typeof container._gcProseResizeCleanup === "function", "_gcProseResizeCleanup should be installed");
  assert.ok(typeof container._gcVirtualizerCleanup === "function", "_gcVirtualizerCleanup should be decoupled from _gcProseResizeCleanup");
  assert.ok(container._gcVirtualizer, "container._gcVirtualizer must remain alive after observeCollabProseResize");
  assert.equal(container._gcVirtualizer._destroyed, false, "TimelineVirtualizer must NOT be destroyed");
  const st = container._gcVirtualizer.getState();
  assert.equal(st.mode, "virtual");
  assert.equal(st.itemCount, 55);
  assert.ok(st.mountedCount < 25, `expected virtualized DOM count < 25, got ${st.mountedCount}`);

  // Calling observeCollabProseResize again must NEVER touch or destroy _gcVirtualizer
  sandbox.observeCollabProseResize(container, bigChat.id);
  assert.ok(container._gcVirtualizer && container._gcVirtualizer._destroyed === false, "re-running observeCollabProseResize must not destroy virtualizer");

  // Explicit _gcVirtualizerCleanup tears it down cleanly
  container._gcVirtualizerCleanup();
  assert.equal(container._gcVirtualizer, null);
});

test("Wave 4 P2-1 & P2-2 regressions: extractChatUsageSnapshot prefers live member.runtime.usage and workbench:modules-ready disposes prior focusReporter", () => {
  const appSrc = fs.readFileSync(path.join(UI_DIR, "app.js"), "utf8");
  const fnStart = appSrc.indexOf("function extractChatUsageSnapshot(");
  const fnEnd = appSrc.indexOf("function syncContextMeterForContainer(", fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart, "extractChatUsageSnapshot not found");

  const sandbox = {
    state: { config: { agent: { model: "gemini-2.5-pro" } } },
    describeActiveModel: () => ({ contextWindowMax: 1_000_000 }),
    Array,
    Number,
    String,
    Boolean,
  };
  vm.runInNewContext(`${appSrc.slice(fnStart, fnEnd)}\nthis.extractChatUsageSnapshot = extractChatUsageSnapshot;`, sandbox);

  // 1. Busy member's runtime.usage overrides stale chat.usage immediately during active turn
  const chatDuringTurn = {
    id: "chat_live_u",
    usage: {
      inputTokens: 12_000,
      outputTokens: 500,
      totalTokens: 12_500,
      contextTokens: 12_000,
      contextWindowMax: 200_000,
      contextUsagePct: 6,
      cumulativeTotalTokens: 30_000,
    },
    members: [
      {
        id: "m1",
        role: "moderator",
        runtime: {
          busy: true,
          usage: {
            inputTokens: 84_000,
            outputTokens: 1_200,
            totalTokens: 85_200,
            contextTokens: 84_000,
            contextWindowMax: 200_000,
            contextUsagePct: 42,
            contextUsageReliable: true,
          },
        },
      },
    ],
    timeline: [],
  };
  const liveSnap = sandbox.extractChatUsageSnapshot(chatDuringTurn);
  assert.equal(liveSnap.contextTokens, 84_000);
  assert.equal(liveSnap.contextUsagePct, 42);
  assert.equal(liveSnap.cumulativeTotalTokens, 30_000, "preserves cumulative chat usage metadata");

  // 2. Idle member with newer/higher runtime.usage (e.g. member_progress just arrived) also beats stale chat.usage
  const chatJustFinished = {
    ...chatDuringTurn,
    members: [
      {
        id: "m1",
        role: "moderator",
        runtime: {
          busy: false,
          usage: {
            inputTokens: 96_000,
            outputTokens: 2_000,
            totalTokens: 98_000,
            contextTokens: 96_000,
            contextWindowMax: 200_000,
            contextUsagePct: 48,
            contextUsageReliable: true,
          },
        },
      },
    ],
  };
  const idleSnap = sandbox.extractChatUsageSnapshot(chatJustFinished);
  assert.equal(idleSnap.contextTokens, 96_000);
  assert.equal(idleSnap.contextUsagePct, 48);

  // 3. P2-1: workbench:modules-ready disposes existing _focusReporter before replacing it
  let disposedCount = 0;
  const h = loadAppDeltaHarness();
  h.sandbox.connectSse();
  h.eventSources[0].emit("sse_hello", { clientId: "cli_dispose_test" });
  const prevReporter = h.sandbox.getFocusReporter();
  const origDispose = prevReporter.dispose.bind(prevReporter);
  prevReporter.dispose = () => {
    disposedCount++;
    origDispose();
  };
  h.mockWindow.dispatchEvent(new h.mockWindow.CustomEvent("workbench:modules-ready", { detail: h.mockWindow.WorkbenchModules }));
  assert.equal(disposedCount, 1, "workbench:modules-ready must dispose previous _focusReporter before resetting");
});
