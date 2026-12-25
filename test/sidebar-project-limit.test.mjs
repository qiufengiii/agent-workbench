import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  patchKeyedList,
  setTextIfChanged,
  setAttrIfChanged,
  toggleClassIfChanged,
} from "../src/ui/modules/dom-patcher.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "src", "ui");
const APP_SRC = fs.readFileSync(path.join(UI_DIR, "app.js"), "utf8");
const STYLES_SRC = fs.readFileSync(path.join(UI_DIR, "styles.css"), "utf8");
const WORKBENCH_CSS_SRC = fs.readFileSync(path.join(UI_DIR, "workbench.css"), "utf8");
const PROJECT_GROUP_SRC = fs.readFileSync(path.join(UI_DIR, "project-group-helper.js"), "utf8");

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
  constructor(val, ownerDocument) {
    this.nodeType = 3;
    this.nodeValue = String(val ?? "");
    this.parentNode = null;
    this.ownerDocument = ownerDocument;
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(v) {
    this.nodeValue = String(v ?? "");
  }
}

function parseSimpleHtmlFragment(html, doc) {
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
        stack[stack.length - 1].appendChild(doc.createTextNode(txt));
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
    this.dataset = {};
    this.classList = new MockClassList(this);
    this._listeners = new Map();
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
    if (this.childNodes.length && !this._rawInnerHTML) {
      return this.childNodes.map((n) => n.textContent || "").join("");
    }
    return this._rawInnerHTML;
  }
  set innerHTML(v) {
    this._rawInnerHTML = String(v ?? "");
    const target = this.tagName === "TEMPLATE" ? this.content : this;
    target.childNodes.forEach((c) => { c.parentNode = null; });
    target.childNodes = [];
    for (const node of parseSimpleHtmlFragment(this._rawInnerHTML, this.ownerDocument)) {
      target.appendChild(node);
    }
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
    if (node.parentNode) node.parentNode.removeChild(node);
    if (!refNode) return this.appendChild(node);
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) return this.appendChild(node);
    node.parentNode = this;
    this.childNodes.splice(idx, 0, node);
    return node;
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
  after(...nodes) {
    if (!this.parentNode) return;
    let ref = this.nextSibling;
    for (const node of nodes) {
      this.parentNode.insertBefore(node, ref);
      ref = node.nextSibling;
    }
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  dispatchEvent(ev) {
    const type = typeof ev === "string" ? ev : ev?.type;
    const set = this._listeners.get(type);
    if (!set) return true;
    for (const fn of Array.from(set)) fn(ev);
    return true;
  }
  _matchesToken(token) {
    const rest = token.trim();
    if (!rest) return false;
    const re = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]|\.([a-zA-Z0-9_-]+)|#([a-zA-Z0-9_-]+)|([a-zA-Z][a-zA-Z0-9-]*)/g;
    let m;
    let count = 0;
    while ((m = re.exec(rest))) {
      count++;
      if (m[1]) {
        if (m[2] !== undefined) {
          if (this.getAttribute(m[1]) !== m[2]) return false;
        } else if (!this.hasAttribute(m[1])) {
          return false;
        }
      } else if (m[3]) {
        if (!this.classList.contains(m[3])) return false;
      } else if (m[4]) {
        if (this.id !== m[4] && this.getAttribute("id") !== m[4]) return false;
      } else if (m[5]) {
        if (this.tagName !== m[5].toUpperCase()) return false;
      }
    }
    return count > 0;
  }
  _matchesChain(chain, scopeRoot = null) {
    const steps = [];
    const stepRe = /([^\s>]+)|(\s*>\s*)/g;
    let m;
    let pendingComb = null;
    while ((m = stepRe.exec(chain.trim()))) {
      if (m[2]) {
        pendingComb = ">";
      } else {
        steps.push({ token: m[1], comb: pendingComb });
        pendingComb = " ";
      }
    }
    if (!steps.length) return false;
    let idx = steps.length - 1;
    if (steps[idx].token === ":scope") return false;
    if (!this._matchesToken(steps[idx].token)) return false;
    let cur = this;
    while (idx > 0) {
      const comb = steps[idx].comb;
      idx--;
      const tok = steps[idx].token;
      if (tok === ":scope") {
        if (comb === ">") return cur.parentNode === scopeRoot;
        let p = cur.parentNode;
        while (p) {
          if (p === scopeRoot) return true;
          p = p.parentNode;
        }
        return false;
      }
      if (comb === ">") {
        cur = cur.parentNode;
        if (!cur || cur.nodeType !== 1 || !cur._matchesToken(tok)) return false;
      } else {
        let p = cur.parentNode;
        let matched = null;
        while (p && p.nodeType === 1) {
          if (p._matchesToken(tok)) {
            matched = p;
            break;
          }
          p = p.parentNode;
        }
        if (!matched) return false;
        cur = matched;
      }
    }
    return true;
  }
  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (sel.split(",").some((alt) => cur._matchesChain(alt.trim(), null))) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(sel) {
    const alts = sel.split(",").map((s) => s.trim()).filter(Boolean);
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (alts.some((alt) => child._matchesChain(alt, this))) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
}

function createMockDocument() {
  const byId = new Map();
  const doc = {
    createElement: (tag) => new MockElement(tag, doc),
    createTextNode: (txt) => new MockTextNode(txt, doc),
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: () => [],
    registerId(id, el) {
      el.setAttribute("id", id);
      byId.set(id, el);
      return el;
    },
  };
  return doc;
}

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end > start, `missing end marker after ${startMarker}: ${endMarker}`);
  return src.slice(start, end);
}

function loadSidebarHarness({ keyedPatch = true, groupMode = "flat" } = {}) {
  const doc = createMockDocument();
  const sidebarCategories = doc.registerId("sidebarCategories", doc.createElement("div"));
  const collabListEl = doc.registerId("sidebarListCollab", doc.createElement("div"));
  sidebarCategories.appendChild(collabListEl);
  doc.registerId("catCountCollab", doc.createElement("span"));
  doc.registerId("catCountAutoreply", doc.createElement("span"));
  doc.registerId("sidebarListAutoreply", doc.createElement("div"));

  const mockWindow = {};
  const modules = keyedPatch
    ? {
        patchKeyedList,
        setTextIfChanged,
        setAttrIfChanged,
        toggleClassIfChanged,
      }
    : null;

  const sandbox = {
    window: mockWindow,
    globalThis: mockWindow,
    document: doc,
    CSS: { escape: (s) => String(s) },
    Map,
    Set,
    Object,
    Array,
    Number,
    String,
    Boolean,
    console,
    SVG: { wsChevron: "", plus: "", gearSm: "" },
    _lastCollabSidebarStructSig: "",
    _lastArSidebarSig: "",
    state: {
      chats: [],
      workspaces: [],
      collapsedWorkspaces: {},
      expandedWorkspaceLists: {},
      collapsedProjects: {},
      expandedProjectLists: {},
      sidebarGroupMode: groupMode,
      showArchivedChats: false,
      hideNoiseGroups: false,
      activeView: { kind: "new", id: "new" },
      secondaryView: null,
      splitView: false,
      inlineRename: null,
      collapsedCategories: { collab: false, autoreply: false },
    },
    esc: (s) =>
      String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;"),
    setText: (el, v) => {
      if (el) el.textContent = String(v ?? "");
    },
    fmtShortAgo: () => "刚刚",
    normalizeChatRecovery: () => null,
    getChatPendingQuestionCount: () => 0,
    computeCollabRowPreviewText: (c) => c.lastMessagePreview?.text || "",
    collabChatDotColor: () => "",
    getLinkedSession: () => null,
    resolveChatWorkspace: (c) => sandbox.state.workspaces.find((w) => w.id === c.workspaceId) || null,
    formatWorkspaceFoldersTooltip: (ws) => ws?.name || "",
    compareCollabChatsDesc: (a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0),
    getMergedAutoReplyChats: () => [],
    autoReplyDotColor: () => "",
    getAutoReplyChannelMeta: () => ({ isPluginChannel: false }),
    getWorkbenchModules: () => modules,
    savePref: () => {},
    persistCollapsedWorkspaces: () => {},
    openMoveChatWorkspaceModal: () => {},
    openNewChatHome: () => {},
    openWorkspaceModal: () => {},
    navigateTo: () => {},
    renderCollabChatRowHtml: (c, { showMoveAction = false } = {}) =>
      `<div class="thread-item" data-chat-key="${sandbox.esc(c.id)}" data-move="${showMoveAction ? 1 : 0}"><button class="thread-row" data-nav-kind="chat" data-nav-id="${sandbox.esc(c.id)}"><span class="thread-row-title">${sandbox.esc(c.title)}</span><span class="thread-row-preview">${sandbox.esc(c.lastMessagePreview?.text || "")}</span></button></div>`,
  };

  const limitConstSrc = APP_SRC.match(/const SIDEBAR_PROJECT_DEFAULT_LIMIT\s*=\s*[^;]+;/)?.[0];
  assert.ok(limitConstSrc, "SIDEBAR_PROJECT_DEFAULT_LIMIT constant must exist in src/ui/app.js");

  const projectHelpersSrc = sliceBetween(
    APP_SRC,
    "const getSidebarGroupListSlice =",
    "function postNativeDesktopMessage(",
  );
  const wsHelpersSrc = sliceBetween(
    APP_SRC,
    "function toggleWorkspaceCollapsed(",
    "function applyWorkspacesFromServer(",
  );
  const renderSidebarSrc = sliceBetween(
    APP_SRC,
    "function renderSidebar() {",
    "  // 2. Independent Auto-Reply Channel Sessions",
  ) + "\n}";
  const keyedHelpersSrc = sliceBetween(
    APP_SRC,
    "function parseSingleElementFromHtml(",
    "function patchSingleCollabSidebarRow(",
  );
  const clickHandlerStart = APP_SRC.indexOf('document.getElementById("sidebarCategories").addEventListener("click",');
  assert.ok(clickHandlerStart >= 0, "sidebarCategories click handler must exist in src/ui/app.js");
  const clickHandlerSrc = sliceBetween(
    APP_SRC.slice(clickHandlerStart),
    'document.getElementById("sidebarCategories").addEventListener("click",',
    "window.WorkbenchSidebarContextMenu?.init?.",
  );

  vm.createContext(sandbox);
  vm.runInContext(PROJECT_GROUP_SRC, sandbox, { filename: "src/ui/project-group-helper.js" });
  vm.runInContext(
    [limitConstSrc, projectHelpersSrc, wsHelpersSrc, renderSidebarSrc, keyedHelpersSrc, clickHandlerSrc].join("\n\n"),
    sandbox,
    { filename: "src/ui/app.js (sidebar-limit-slice)" },
  );

  const clickButton = (btn) => {
    assert.ok(btn, "expected clickable toggle button");
    let stopped = false;
    sidebarCategories.dispatchEvent({
      type: "click",
      target: btn,
      stopPropagation() {
        stopped = true;
      },
    });
    return stopped;
  };

  return { doc, sandbox, collabListEl, sidebarCategories, clickButton };
}

function makeChats(prefix, count, extra = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}_${i + 1}`,
    title: `${prefix} 对话 ${i + 1}`,
    status: "active",
    updatedAt: 10_000 - i * 10,
    unreadCount: 0,
    busy: false,
    members: [],
    lastMessagePreview: { text: `preview ${i + 1}` },
    ...extra,
  }));
}

function getGroupChatIds(groupEl) {
  const listEl = groupEl.querySelector(":scope > .ws-list");
  assert.ok(listEl, "expected .ws-list inside .ws-group");
  return listEl.children.map((n) => n.getAttribute("data-chat-key"));
}

test("workspace keyed-patch mode limits each group and __ungrouped__ to 6 chats with sibling toggle button and preserves DOM nodes", () => {
  const { sandbox, collabListEl, clickButton } = loadSidebarHarness({ keyedPatch: true, groupMode: "flat" });
  sandbox.state.workspaces = [
    { id: "ws_small", name: "小工作区", folders: ["/repo/small"] },
    { id: "ws_big", name: "大工作区", folders: ["/repo/big"] },
  ];
  sandbox.state.chats = [
    ...makeChats("sm", 6, { workspaceId: "ws_small" }),
    ...makeChats("bg", 9, { workspaceId: "ws_big" }),
    ...makeChats("ug", 8, { workspaceId: "" }),
  ];

  sandbox.renderSidebar();

  const wsSmall = collabListEl.querySelector('.ws-group[data-ws-id="ws_small"]');
  const wsBig = collabListEl.querySelector('.ws-group[data-ws-id="ws_big"]');
  const wsUg = collabListEl.querySelector('.ws-group[data-ws-id="__ungrouped__"]');
  assert.ok(wsSmall && wsBig && wsUg);

  // <= 6 chats: show all, no toggle button
  assert.equal(getGroupChatIds(wsSmall).length, 6);
  assert.equal(wsSmall.querySelector(":scope > .ws-list-more"), null);

  // > 6 chats (workspace): default 6 rows, header count stays 9, button is sibling of .ws-list (not inside it)
  assert.deepEqual(getGroupChatIds(wsBig), ["bg_1", "bg_2", "bg_3", "bg_4", "bg_5", "bg_6"]);
  assert.equal(wsBig.querySelector(".ws-count").textContent, "9");
  assert.equal(wsBig.querySelector(":scope > .ws-list").querySelector(".ws-list-more"), null);
  const bigMoreWrap = wsBig.querySelector(":scope > .ws-list-more");
  assert.ok(bigMoreWrap, "expected .ws-list-more as direct child of .ws-group");
  assert.strictEqual(wsBig.children[wsBig.children.length - 1], bigMoreWrap);
  const bigBtn = bigMoreWrap.querySelector("[data-toggle-ws-more]");
  assert.equal(bigBtn.textContent, "展开");
  assert.equal(bigBtn.getAttribute("aria-expanded"), "false");
  assert.equal(bigBtn.getAttribute("title"), "展开其余 3 个对话");

  // > 6 chats (__ungrouped__)
  assert.deepEqual(getGroupChatIds(wsUg), ["ug_1", "ug_2", "ug_3", "ug_4", "ug_5", "ug_6"]);
  assert.equal(wsUg.querySelector(".ws-count").textContent, "8");
  const ugBtn = wsUg.querySelector(":scope > .ws-list-more [data-toggle-ws-more]");
  assert.equal(ugBtn.textContent, "展开");
  assert.equal(ugBtn.getAttribute("aria-expanded"), "false");
  assert.equal(ugBtn.getAttribute("title"), "展开其余 2 个对话");

  // Remember initial 6 DOM nodes to verify patchKeyedList reuse
  const firstSixNodes = [...wsBig.querySelector(":scope > .ws-list").children];

  // Expand ws_big -> shows all 9, button becomes "收起", __ungrouped__ remains capped at 6
  assert.equal(clickButton(bigBtn), true);
  assert.deepEqual(getGroupChatIds(wsBig), ["bg_1", "bg_2", "bg_3", "bg_4", "bg_5", "bg_6", "bg_7", "bg_8", "bg_9"]);
  assert.strictEqual(wsBig.querySelector(":scope > .ws-list-more [data-toggle-ws-more]"), bigBtn, "toggle button reused in place");
  assert.equal(bigBtn.textContent, "收起");
  assert.equal(bigBtn.getAttribute("aria-expanded"), "true");
  assert.equal(bigBtn.getAttribute("title"), "收起至前 6 个对话");
  assert.deepEqual(wsBig.querySelector(":scope > .ws-list").children.slice(0, 6), firstSixNodes);
  assert.equal(getGroupChatIds(wsUg).length, 6);
  assert.equal(ugBtn.textContent, "展开");

  // Collapse ws_big -> back to first 6, button text "展开"
  assert.equal(clickButton(bigBtn), true);
  assert.deepEqual(getGroupChatIds(wsBig), ["bg_1", "bg_2", "bg_3", "bg_4", "bg_5", "bg_6"]);
  assert.equal(bigBtn.textContent, "展开");
  assert.equal(bigBtn.getAttribute("aria-expanded"), "false");

  // Direct memory-state change invalidates collabStructSig and triggers update
  sandbox.state.expandedWorkspaceLists.ws_big = true;
  sandbox.renderSidebar();
  assert.equal(getGroupChatIds(wsBig).length, 9);
  assert.equal(wsBig.querySelector("[data-toggle-ws-more]").textContent, "收起");

  // Shrinking back to <= 6 removes .ws-list-more cleanly
  sandbox.state.chats = sandbox.state.chats.filter((c) => !["bg_7", "bg_8", "bg_9"].includes(c.id));
  sandbox.renderSidebar();
  assert.equal(getGroupChatIds(wsBig).length, 6);
  assert.equal(wsBig.querySelector(":scope > .ws-list-more"), null);
});

test("workspace fallback render path limits groups and __ungrouped__ to 6 chats and toggles cleanly", () => {
  const { sandbox, collabListEl, clickButton } = loadSidebarHarness({ keyedPatch: false, groupMode: "flat" });
  sandbox.state.workspaces = [
    { id: "ws_exact", name: "刚好六个", folders: ["/repo/exact"] },
    { id: "ws_over", name: "超出六个", folders: ["/repo/over"] },
  ];
  sandbox.state.chats = [
    ...makeChats("ex", 6, { workspaceId: "ws_exact" }),
    ...makeChats("ov", 8, { workspaceId: "ws_over" }),
    ...makeChats("ug", 7, { workspaceId: "" }),
  ];

  sandbox.renderSidebar();

  const wsExact = collabListEl.querySelector('.ws-group[data-ws-id="ws_exact"]');
  const wsOver = collabListEl.querySelector('.ws-group[data-ws-id="ws_over"]');
  const wsUg = collabListEl.querySelector('.ws-group[data-ws-id="__ungrouped__"]');

  assert.equal(getGroupChatIds(wsExact).length, 6);
  assert.equal(wsExact.querySelector(":scope > .ws-list-more"), null);

  assert.equal(getGroupChatIds(wsOver).length, 6);
  const overBtn = wsOver.querySelector(":scope > .ws-list-more [data-toggle-ws-more]");
  assert.equal(overBtn.textContent, "展开");
  assert.equal(overBtn.getAttribute("aria-expanded"), "false");

  assert.equal(getGroupChatIds(wsUg).length, 6);
  assert.equal(wsUg.querySelector(":scope > .ws-list-more [data-toggle-ws-more]").textContent, "展开");

  clickButton(overBtn);
  const wsOverExpanded = collabListEl.querySelector('.ws-group[data-ws-id="ws_over"]');
  assert.equal(getGroupChatIds(wsOverExpanded).length, 8);
  const collapseBtn = wsOverExpanded.querySelector(":scope > .ws-list-more [data-toggle-ws-more]");
  assert.equal(collapseBtn.textContent, "收起");
  assert.equal(collapseBtn.getAttribute("aria-expanded"), "true");

  clickButton(collapseBtn);
  const wsOverCollapsed = collabListEl.querySelector('.ws-group[data-ws-id="ws_over"]');
  assert.equal(getGroupChatIds(wsOverCollapsed).length, 6);
  assert.equal(wsOverCollapsed.querySelector(":scope > .ws-list-more [data-toggle-ws-more]").textContent, "展开");
});

test("project grouping mode limits each project and __ungrouped__ to 6 chats and toggles cleanly", () => {
  const { sandbox, collabListEl, clickButton } = loadSidebarHarness({ keyedPatch: true, groupMode: "project" });
  sandbox.state.chats = [
    ...makeChats("alpha", 6, { defaultCwd: "/Users/dev/alpha" }),
    ...makeChats("beta", 8, { defaultCwd: "/Users/dev/beta" }),
    ...makeChats("pgug", 7, { defaultCwd: "" }),
  ];

  sandbox.renderSidebar();

  const alphaGroup = collabListEl.querySelector('.ws-group[data-proj-id="/Users/dev/alpha"]');
  const betaGroup = collabListEl.querySelector('.ws-group[data-proj-id="/Users/dev/beta"]');
  const ugGroup = collabListEl.querySelector('.ws-group[data-proj-id="__ungrouped__"]');
  assert.ok(alphaGroup && betaGroup && ugGroup);

  assert.equal(getGroupChatIds(alphaGroup).length, 6);
  assert.equal(alphaGroup.querySelector(":scope > .ws-list-more"), null);

  assert.equal(getGroupChatIds(betaGroup).length, 6);
  assert.equal(betaGroup.querySelector(".ws-count").textContent, "8");
  assert.equal(betaGroup.querySelector(":scope > .ws-list").querySelector(".ws-list-more"), null);
  const betaBtn = betaGroup.querySelector(":scope > .ws-list-more [data-toggle-project-more]");
  assert.equal(betaBtn.textContent, "展开");
  assert.equal(betaBtn.getAttribute("aria-expanded"), "false");
  assert.equal(betaBtn.getAttribute("title"), "展开其余 2 个对话");

  assert.equal(getGroupChatIds(ugGroup).length, 6);
  assert.equal(ugGroup.querySelector(".ws-count").textContent, "7");
  assert.equal(ugGroup.querySelector(":scope > .ws-list-more [data-toggle-project-more]").getAttribute("title"), "展开其余 1 个对话");

  clickButton(betaBtn);
  const betaExpanded = collabListEl.querySelector('.ws-group[data-proj-id="/Users/dev/beta"]');
  assert.equal(getGroupChatIds(betaExpanded).length, 8);
  const betaCollapseBtn = betaExpanded.querySelector(":scope > .ws-list-more [data-toggle-project-more]");
  assert.equal(betaCollapseBtn.textContent, "收起");
  assert.equal(betaCollapseBtn.getAttribute("aria-expanded"), "true");
  assert.equal(getGroupChatIds(collabListEl.querySelector('.ws-group[data-proj-id="__ungrouped__"]')).length, 6);

  clickButton(betaCollapseBtn);
  const betaCollapsed = collabListEl.querySelector('.ws-group[data-proj-id="/Users/dev/beta"]');
  assert.equal(getGroupChatIds(betaCollapsed).length, 6);
  assert.equal(betaCollapsed.querySelector(":scope > .ws-list-more [data-toggle-project-more]").textContent, "展开");

  // Direct memory-state change invalidates collabStructSig
  sandbox.state.expandedProjectLists.__ungrouped__ = true;
  sandbox.renderSidebar();
  const ugExpanded = collabListEl.querySelector('.ws-group[data-proj-id="__ungrouped__"]');
  assert.equal(getGroupChatIds(ugExpanded).length, 7);
  assert.equal(ugExpanded.querySelector("[data-toggle-project-more]").textContent, "收起");
});

test("workbench.css hides .ws-list-more in collapsed groups, stays calm monochrome, and widens .chat-scroll scrollbar hitbox", () => {
  assert.match(WORKBENCH_CSS_SRC, /\.ws-group\.collapsed\s+\.ws-list,\s*\.ws-group\.collapsed\s+\.ws-list-more\s*\{\s*display:\s*none;/);
  assert.match(WORKBENCH_CSS_SRC, /\.ws-list-more-btn\s*\{[\s\S]*?border:\s*none;/);
  assert.match(WORKBENCH_CSS_SRC, /\.chat-scroll::-webkit-scrollbar\s*\{\s*width:\s*10px;/);
  assert.match(
    WORKBENCH_CSS_SRC,
    /\.chat-scroll::-webkit-scrollbar-thumb[\s\S]*?html\.dark\s+\.chat-scroll::-webkit-scrollbar-thumb:hover\s*\{\s*border:\s*2px solid transparent;\s*background-clip:\s*content-box;/,
  );
  assert.match(WORKBENCH_CSS_SRC, /html\.dark\s+\.chat-scroll::-webkit-scrollbar-thumb\s*\{/);
  assert.match(WORKBENCH_CSS_SRC, /html\.dark\s+\.chat-scroll::-webkit-scrollbar-thumb:hover\s*\{/);
  assert.equal(STYLES_SRC.includes(".ws-list-more"), false, "styles.css should not duplicate .ws-list-more");
  assert.equal(STYLES_SRC.includes(".chat-scroll::-webkit-scrollbar"), false, "styles.css should not duplicate .chat-scroll scrollbar rules");
});

test("WorkbenchProjectGrouping exposes sidebar limit helpers cleanly", () => {
  const { sandbox } = loadSidebarHarness({ keyedPatch: true, groupMode: "flat" });
  const pg = sandbox.window.WorkbenchProjectGrouping;
  assert.equal(pg.DEFAULT_GROUP_CHAT_LIMIT, 6);
  for (const fn of ["sliceGroupChats", "toggleExpandedKey", "renderGroupMoreHtml", "syncGroupMoreEl"]) {
    assert.equal(typeof pg[fn], "function", `missing helper ${fn}`);
  }
  const map = pg.toggleExpandedKey(null, "proj_a");
  assert.equal(map.proj_a, true);
  assert.equal(pg.sliceGroupChats(makeChats("p", 8), "proj_a", map).visibleChats.length, 8);
  assert.equal(pg.toggleExpandedKey(map, "proj_a").proj_a, undefined);
  assert.equal(pg.sliceGroupChats(makeChats("p", 8), "proj_a", map).visibleChats.length, 6);
});
