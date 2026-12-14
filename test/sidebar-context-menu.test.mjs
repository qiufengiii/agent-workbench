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

function toPlain(val) {
  return JSON.parse(JSON.stringify(val));
}

function createClassList(initial = "") {
  const set = new Set(String(initial).split(/\s+/).filter(Boolean));
  return {
    add: (...names) => names.forEach((n) => n && set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    toggle: (name, force) => {
      if (typeof force === "boolean") {
        if (force) set.add(name);
        else set.delete(name);
        return force;
      }
      if (set.has(name)) {
        set.delete(name);
        return false;
      }
      set.add(name);
      return true;
    },
    contains: (name) => set.has(name),
    toString: () => Array.from(set).join(" "),
  };
}

function createMockElement(tagName, { id = "", className = "", attrs = {}, rect = null } = {}) {
  const listeners = new Map();
  const attrMap = new Map(Object.entries(attrs));
  const classList = createClassList(className);
  let _innerHTML = "";
  let _children = [];

  const el = {
    nodeType: 1,
    tagName: String(tagName || "DIV").toUpperCase(),
    id,
    classList,
    style: {},
    disabled: Boolean(attrs.disabled),
    isContentEditable: attrs.contenteditable === "" || attrs.contenteditable === "true",
    isConnected: true,
    parentNode: null,
    parentElement: null,
    focusedCount: 0,
    get className() {
      return classList.toString();
    },
    set className(val) {
      const next = createClassList(val);
      el.classList = next;
    },
    get children() {
      return _children;
    },
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(html) {
      _innerHTML = String(html || "");
      _children = parseRenderedMenuItems(_innerHTML, el);
    },
    setAttribute(k, v) {
      const val = String(v);
      attrMap.set(k, val);
      if (k === "disabled") el.disabled = true;
      if (k === "contenteditable") el.isContentEditable = val === "" || val === "true";
    },
    getAttribute(k) {
      return attrMap.has(k) ? attrMap.get(k) : null;
    },
    hasAttribute(k) {
      return attrMap.has(k);
    },
    appendChild(child) {
      if (child.parentNode && typeof child.parentNode.removeChild === "function") {
        child.parentNode.removeChild(child);
      }
      child.parentNode = el;
      child.parentElement = el;
      _children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = _children.indexOf(child);
      if (idx >= 0) {
        _children.splice(idx, 1);
        child.parentNode = null;
        child.parentElement = null;
      }
      return child;
    },
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode || cur.parentElement;
      }
      return false;
    },
    matches(selector) {
      return selector
        .split(",")
        .map((s) => s.trim())
        .some((part) => matchesSimpleSelector(el, part));
    },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (typeof cur.matches === "function" && cur.matches(selector)) return cur;
        cur = cur.parentElement || cur.parentNode;
      }
      return null;
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children || []) {
          if (typeof child.matches === "function" && child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(el);
      return out;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] || null;
    },
    getBoundingClientRect() {
      return rect || { width: 220, height: 320, left: 0, top: 0, right: 220, bottom: 320 };
    },
    focus() {
      el.focusedCount += 1;
      if (el._ownerDoc) el._ownerDoc.activeElement = el;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const event = {
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
        target: el,
        currentTarget: el,
        ...ev,
      };
      for (const fn of Array.from(listeners.get(event.type) || [])) {
        fn(event);
      }
      return event;
    },
  };
  return el;
}

function matchesSingleCompound(el, compound) {
  let rest = compound.trim();
  if (!rest) return false;

  const idMatch = rest.match(/#([A-Za-z0-9_-]+)/);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    rest = rest.replace(idMatch[0], "");
  }

  const attrRe = /\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/g;
  let m;
  while ((m = attrRe.exec(rest)) !== null) {
    const [, attrName, expected] = m;
    if (expected === undefined) {
      if (!el.hasAttribute(attrName)) return false;
    } else if (el.getAttribute(attrName) !== expected) {
      return false;
    }
  }
  rest = rest.replace(attrRe, "");

  const classes = [];
  const clsRe = /\.([A-Za-z0-9_-]+)/g;
  while ((m = clsRe.exec(rest)) !== null) classes.push(m[1]);
  rest = rest.replace(clsRe, "").trim();

  if (rest && el.tagName !== rest.toUpperCase()) return false;
  for (const c of classes) {
    if (!el.classList.contains(c)) return false;
  }
  return true;
}

function matchesSimpleSelector(el, selector) {
  const parts = selector.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  if (!matchesSingleCompound(el, parts[parts.length - 1])) return false;
  let cur = el.parentElement || el.parentNode;
  for (let i = parts.length - 2; i >= 0; i--) {
    let found = false;
    while (cur) {
      if (matchesSingleCompound(cur, parts[i])) {
        found = true;
        cur = cur.parentElement || cur.parentNode;
        break;
      }
      cur = cur.parentElement || cur.parentNode;
    }
    if (!found) return false;
  }
  return true;
}

function parseRenderedMenuItems(html, parent) {
  const out = [];
  const btnRe = /<button\b([^>]*)>/g;
  let m;
  while ((m = btnRe.exec(html)) !== null) {
    const attrStr = m[1];
    const attrs = {};
    const kvRe = /([A-Za-z0-9_-]+)="([^"]*)"/g;
    let kv;
    while ((kv = kvRe.exec(attrStr)) !== null) {
      attrs[kv[1]] = kv[2];
    }
    if (/\bdisabled\b/.test(attrStr)) attrs.disabled = true;
    const btn = createMockElement("button", {
      className: attrs.class || "",
      attrs,
    });
    btn.parentNode = parent;
    btn.parentElement = parent;
    btn._ownerDoc = parent._ownerDoc;
    out.push(btn);
  }
  return out;
}

function createMockEnvironment({ viewportWidth = 1280, viewportHeight = 800, menuRect = null } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const byId = new Map();

  const body = createMockElement("body");
  const document = {
    body,
    activeElement: body,
    createElement(tag) {
      const el = createMockElement(tag, { rect: menuRect });
      el._ownerDoc = document;
      return el;
    },
    getElementById(id) {
      if (byId.has(id)) return byId.get(id);
      const found = body.querySelector(`#${id}`);
      if (found) return found;
      return null;
    },
    registerById(el) {
      el._ownerDoc = document;
      if (el.id) byId.set(el.id, el);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const event = {
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
        ...ev,
      };
      for (const fn of Array.from(docListeners.get(event.type) || [])) {
        fn(event);
      }
      return event;
    },
  };
  body._ownerDoc = document;

  const window = {
    innerWidth: viewportWidth,
    innerHeight: viewportHeight,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const event = {
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
        ...ev,
      };
      for (const fn of Array.from(winListeners.get(event.type) || [])) {
        fn(event);
      }
      return event;
    },
  };

  const sandbox = {
    window,
    document,
    globalThis: null,
    CSS: { escape: (s) => String(s) },
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
  };
  sandbox.globalThis = sandbox;

  const src = readUi("sidebar-context-menu.js");
  vm.runInNewContext(src, sandbox, { filename: "sidebar-context-menu.js" });
  return {
    api: sandbox.window.WorkbenchSidebarContextMenu,
    window,
    document,
    body,
  };
}

// ==================== 1. Pure Positioning & Clamping ====================

test("computeMenuPosition places menu inside viewport and flips near right/bottom edges", () => {
  const { api } = createMockEnvironment();

  const normal = api.computeMenuPosition({
    clientX: 120,
    clientY: 160,
    menuWidth: 210,
    menuHeight: 300,
    viewportWidth: 1280,
    viewportHeight: 800,
    margin: 8,
  });
  assert.deepEqual(toPlain(normal), {
    left: 120,
    top: 160,
    maxHeight: 784,
    flippedX: false,
    flippedY: false,
    transformOrigin: "top left",
  });

  const rightEdge = api.computeMenuPosition({
    clientX: 1200,
    clientY: 160,
    menuWidth: 210,
    menuHeight: 300,
    viewportWidth: 1280,
    viewportHeight: 800,
    margin: 8,
  });
  assert.equal(rightEdge.flippedX, true);
  assert.equal(rightEdge.flippedY, false);
  assert.equal(rightEdge.left, 990);
  assert.equal(rightEdge.transformOrigin, "top right");

  const bottomEdge = api.computeMenuPosition({
    clientX: 120,
    clientY: 720,
    menuWidth: 210,
    menuHeight: 300,
    viewportWidth: 1280,
    viewportHeight: 800,
    margin: 8,
  });
  assert.equal(bottomEdge.flippedX, false);
  assert.equal(bottomEdge.flippedY, true);
  assert.equal(bottomEdge.top, 420);
  assert.equal(bottomEdge.transformOrigin, "bottom left");

  const corner = api.computeMenuPosition({
    clientX: 1275,
    clientY: 795,
    menuWidth: 210,
    menuHeight: 300,
    viewportWidth: 1280,
    viewportHeight: 800,
    margin: 8,
  });
  assert.equal(corner.flippedX, true);
  assert.equal(corner.flippedY, true);
  assert.ok(corner.left >= 8 && corner.left + 210 <= 1280 - 8);
  assert.ok(corner.top >= 8 && corner.top + 300 <= 800 - 8);
  assert.equal(corner.transformOrigin, "bottom right");

  const topLeftClamp = api.computeMenuPosition({
    clientX: -15,
    clientY: 2,
    menuWidth: 210,
    menuHeight: 300,
    viewportWidth: 1280,
    viewportHeight: 800,
    margin: 8,
  });
  assert.equal(topLeftClamp.left, 8);
  assert.equal(topLeftClamp.top, 8);

  const tinyViewport = api.computeMenuPosition({
    clientX: 280,
    clientY: 230,
    menuWidth: 220,
    menuHeight: 400,
    viewportWidth: 300,
    viewportHeight: 240,
    margin: 8,
  });
  assert.equal(tinyViewport.maxHeight, 224);
  assert.equal(tinyViewport.top, 8);
  assert.ok(tinyViewport.left >= 8 && tinyViewport.left <= 72);
});

// ==================== 2. Menu Item Generation by Chat State ====================

test("buildCollabMenuItems reflects unread, pinned, archived, previewDomain, and workspace states", () => {
  const { api } = createMockEnvironment();

  const activeUnread = api.buildCollabMenuItems(
    {
      id: "chat_1",
      title: "右键菜单需求",
      status: "active",
      pinned: false,
      unreadCount: 5,
      previewDomain: "contextmenu.localhost",
    },
    { workspaceName: "Agent Workbench" },
  );
  const ids = Array.from(activeUnread.filter((x) => x.type === "item").map((x) => x.id));
  assert.deepEqual(ids, [
    "split",
    "mark_read",
    "rename",
    "toggle_pin",
    "move_workspace",
    "copy_title",
    "copy_id",
    "copy_preview_url",
    "distill_memory",
    "toggle_archive",
    "delete",
  ]);
  assert.equal(activeUnread.find((x) => x.id === "mark_read")?.pill, "5");
  assert.equal(activeUnread.find((x) => x.id === "toggle_pin")?.label, "置顶对话");
  assert.equal(activeUnread.find((x) => x.id === "toggle_pin")?.disabled, undefined);
  assert.equal(activeUnread.find((x) => x.id === "move_workspace")?.pill, "Agent Workbench");
  assert.equal(activeUnread.find((x) => x.id === "toggle_archive")?.label, "归档对话");
  assert.equal(activeUnread.find((x) => x.id === "delete")?.danger, true);

  const pinnedRead = api.buildCollabMenuItems({
    id: "chat_2",
    title: "置顶对话",
    status: "active",
    pinned: true,
    pinnedAt: 1700000000000,
    unreadCount: 0,
  });
  assert.equal(pinnedRead.some((x) => x.id === "mark_read"), false);
  assert.equal(pinnedRead.some((x) => x.id === "copy_preview_url"), false);
  const unpinItem = pinnedRead.find((x) => x.id === "toggle_pin");
  assert.equal(unpinItem?.label, "取消置顶");
  assert.equal(unpinItem?.active, true);
  assert.equal(unpinItem?.disabled, undefined);

  const archivedUnpinned = api.buildCollabMenuItems({
    id: "chat_3",
    title: "历史对话",
    status: "archived",
    pinned: false,
    unreadCount: 0,
  });
  const pinDisabled = archivedUnpinned.find((x) => x.id === "toggle_pin");
  assert.equal(pinDisabled?.disabled, true);
  assert.equal(pinDisabled?.pill, "已归档");
  assert.match(pinDisabled?.title || "", /已归档/);
  assert.equal(archivedUnpinned.find((x) => x.id === "toggle_archive")?.label, "恢复对话");

  // Edge case: if an archived chat somehow still has pinned=true, allow unpinning
  const archivedPinned = api.buildCollabMenuItems({
    id: "chat_4",
    title: "异常已归档置顶",
    status: "archived",
    pinned: true,
  });
  const unpinArchived = archivedPinned.find((x) => x.id === "toggle_pin");
  assert.equal(unpinArchived?.label, "取消置顶");
  assert.equal(unpinArchived?.disabled, undefined);
});

test("buildAutoReplyMenuItems generates unified channel auto-reply session actions", () => {
  const { api } = createMockEnvironment();

  const normal = api.buildAutoReplyMenuItems({
    sessionId: "4_12345",
    sessionTitle: "研发群",
    humanCooldownActive: false,
  });
  assert.deepEqual(
    Array.from(normal.filter((x) => x.type === "item").map((x) => x.id)),
    ["split", "escalate", "copy_name", "copy_id"],
  );

  const cooling = api.buildAutoReplyMenuItems({
    sessionId: "0_67890",
    sessionTitle: "张三",
    humanCooldownActive: true,
  });
  assert.deepEqual(
    Array.from(cooling.filter((x) => x.type === "item").map((x) => x.id)),
    ["split", "clear_cooldown", "escalate", "copy_name", "copy_id"],
  );
});

// ==================== 3. Sorting, Preview URL, Editable Guard & Keyboard Helpers ====================

test("compareCollabChatsDesc orders pinned chats first by pinnedAt||updatedAt desc, then updatedAt desc", () => {
  const { api } = createMockEnvironment();
  const list = [
    { id: "c_new_unpinned", pinned: false, updatedAt: 5000 },
    { id: "c_pin_older", pinned: true, pinnedAt: 1000, updatedAt: 9000 },
    { id: "c_pin_fallback_updated", pinned: true, pinnedAt: 0, updatedAt: 2500 },
    { id: "c_pin_newer", pinned: true, pinnedAt: 2000, updatedAt: 1000 },
    { id: "c_old_unpinned", pinned: false, updatedAt: 3000 },
  ];
  list.sort(api.compareCollabChatsDesc);
  assert.deepEqual(
    list.map((x) => x.id),
    ["c_pin_fallback_updated", "c_pin_newer", "c_pin_older", "c_new_unpinned", "c_old_unpinned"],
  );
});

test("resolveChatPreviewUrl normalizes previewUrl and previewDomain cleanly", () => {
  const { api } = createMockEnvironment();
  assert.equal(api.resolveChatPreviewUrl({ previewUrl: "https://foo.example.test/app" }), "https://foo.example.test/app");
  assert.equal(api.resolveChatPreviewUrl({ previewDomain: "contextmenu.localhost" }), "https://contextmenu.localhost");
  assert.equal(api.resolveChatPreviewUrl({ previewDomain: "https://already.example.com" }), "https://already.example.com");
  assert.equal(api.resolveChatPreviewUrl({ id: "chat_none" }), "");
});

test("isEditableTarget preserves native context menus on inputs, textareas, and contenteditable", () => {
  const { api } = createMockEnvironment();
  assert.equal(api.isEditableTarget(createMockElement("input")), true);
  assert.equal(api.isEditableTarget(createMockElement("textarea")), true);
  assert.equal(api.isEditableTarget(createMockElement("select")), true);
  assert.equal(api.isEditableTarget(createMockElement("div", { attrs: { contenteditable: "true" } })), true);

  const editableHost = createMockElement("div", { attrs: { contenteditable: "true" } });
  const childSpan = createMockElement("span");
  editableHost.appendChild(childSpan);
  assert.equal(api.isEditableTarget(childSpan), true);

  assert.equal(api.isEditableTarget(createMockElement("button")), false);
  assert.equal(api.isEditableTarget(createMockElement("span")), false);
});

test("keyboard navigation helpers skip separators and disabled items and wrap cleanly", () => {
  const { api } = createMockEnvironment();
  const items = [
    { type: "item", id: "a" },
    { type: "item", id: "b", disabled: true },
    { type: "separator" },
    { type: "item", id: "c" },
    { type: "item", id: "d" },
  ];

  assert.deepEqual(Array.from(api.getNavigableIndexes(items)), [0, 3, 4]);
  assert.equal(api.nextMenuIndex(items, -1, "next"), 0);
  assert.equal(api.nextMenuIndex(items, 0, "next"), 3);
  assert.equal(api.nextMenuIndex(items, 4, "next"), 0);
  assert.equal(api.nextMenuIndex(items, -1, "prev"), 4);
  assert.equal(api.nextMenuIndex(items, 3, "prev"), 0);
  assert.equal(api.nextMenuIndex(items, 0, "prev"), 4);
  assert.equal(api.nextMenuIndex(items, 3, "first"), 0);
  assert.equal(api.nextMenuIndex(items, 0, "last"), 4);
  assert.equal(api.nextMenuIndex([{ type: "separator" }, { type: "item", id: "x", disabled: true }], -1, "next"), -1);
});

// ==================== 4. DOM Controller Interaction Tests ====================

test("WorkbenchSidebarContextMenu handles open, highlight, keyboard nav, seamless switch, editable bypass, and close triggers", () => {
  const { api, window, document, body } = createMockEnvironment({ viewportWidth: 1000, viewportHeight: 600 });

  const sidebarCategories = createMockElement("div", { id: "sidebarCategories", className: "sidebar-scroll" });
  const collabList = createMockElement("div", { id: "sidebarListCollab", className: "cat-list" });
  const arList = createMockElement("div", { id: "sidebarListAutoreply", className: "cat-list" });
  sidebarCategories.appendChild(collabList);
  sidebarCategories.appendChild(arList);
  body.appendChild(sidebarCategories);
  document.registerById(sidebarCategories);
  document.registerById(collabList);
  document.registerById(arList);

  const item1 = createMockElement("div", { className: "thread-item" });
  const row1 = createMockElement("button", {
    className: "thread-row",
    attrs: { "data-nav-kind": "chat", "data-nav-id": "chat_1" },
  });
  const title1 = createMockElement("span", { className: "thread-row-title" });
  row1.appendChild(title1);
  item1.appendChild(row1);
  collabList.appendChild(item1);

  const item2 = createMockElement("div", { className: "thread-item" });
  const row2 = createMockElement("button", {
    className: "thread-row",
    attrs: { "data-nav-kind": "chat", "data-nav-id": "chat_2" },
  });
  item2.appendChild(row2);
  collabList.appendChild(item2);

  const arRow = createMockElement("button", {
    className: "thread-row",
    attrs: { "data-nav-kind": "autoreply", "data-nav-id": "4_999" },
  });
  arList.appendChild(arRow);

  const chatsById = new Map([
    ["chat_1", { id: "chat_1", title: "归档对话", status: "archived", pinned: false, unreadCount: 0 }],
    ["chat_2", { id: "chat_2", title: "活跃对话", status: "active", pinned: true, unreadCount: 2 }],
  ]);
  const arById = new Map([
    ["4_999", { sessionId: "4_999", sessionTitle: "测试群", humanCooldownActive: false }],
  ]);

  let beforeOpenCalls = 0;
  const triggered = [];

  const ok = api.init({
    containerEl: sidebarCategories,
    scrollEl: sidebarCategories,
    getCollabChat: (id) => chatsById.get(id) || null,
    getAutoReplySession: (id) => arById.get(id) || null,
    getWorkspaceName: () => "默认工作区",
    onBeforeOpen: () => {
      beforeOpenCalls += 1;
    },
    onAction: (actionId, ctx) => {
      triggered.push({ actionId, kind: ctx.kind, id: ctx.id });
    },
  });
  assert.equal(ok, true);

  // 1) Right-click collab row 1 -> opens menu, highlights row, flips near bottom edge
  const ev1 = sidebarCategories.dispatchEvent({
    type: "contextmenu",
    target: title1,
    clientX: 140,
    clientY: 560,
  });
  assert.equal(ev1.defaultPrevented, true);
  assert.equal(beforeOpenCalls, 1);
  assert.equal(api.isOpen(), true);
  assert.equal(item1.classList.contains("is-context-open"), true);
  assert.equal(row1.classList.contains("is-context-open"), true);

  const menuEl = document.getElementById("sidebarContextMenu");
  assert.ok(menuEl);
  assert.equal(menuEl.getAttribute("role"), "menu");
  assert.equal(menuEl.classList.contains("hidden"), false);
  // Clamped above bottom edge (height 320, viewport 600, margin 8 -> top = 240)
  assert.equal(menuEl.style.top, "240px");

  // 2) Keyboard nav skips disabled toggle_pin on archived chat_1:
  // items for archived chat_1: 0=split, 1=rename, 2=toggle_pin(disabled), 3=move_workspace, ...
  document.dispatchEvent({ type: "keydown", key: "ArrowDown" });
  assert.equal(api.getTarget().activeIndex, 0);
  document.dispatchEvent({ type: "keydown", key: "ArrowDown" });
  assert.equal(api.getTarget().activeIndex, 1);
  document.dispatchEvent({ type: "keydown", key: "ArrowDown" });
  assert.equal(api.getTarget().activeIndex, 3); // skipped disabled index 2!

  document.dispatchEvent({ type: "keydown", key: "End" });
  const endIdx = api.getTarget().activeIndex;
  assert.equal(api.getTarget().items[endIdx].id, "delete");

  document.dispatchEvent({ type: "keydown", key: "Home" });
  assert.equal(api.getTarget().activeIndex, 0);

  // Enter executes split and closes menu
  document.dispatchEvent({ type: "keydown", key: "Enter" });
  assert.equal(api.isOpen(), false);
  assert.equal(item1.classList.contains("is-context-open"), false);
  assert.deepEqual(triggered[0], { actionId: "split", kind: "chat", id: "chat_1" });

  // 3) Reopen on row1 then seamlessly right-click row2 (highlight switches cleanly)
  sidebarCategories.dispatchEvent({ type: "contextmenu", target: row1, clientX: 80, clientY: 120 });
  assert.equal(item1.classList.contains("is-context-open"), true);
  // Right-click mousedown on row2 should NOT close prematurely before contextmenu
  document.dispatchEvent({ type: "mousedown", button: 2, target: row2 });
  assert.equal(api.isOpen(), true);
  sidebarCategories.dispatchEvent({ type: "contextmenu", target: row2, clientX: 90, clientY: 160 });
  assert.equal(item1.classList.contains("is-context-open"), false);
  assert.equal(item2.classList.contains("is-context-open"), true);
  assert.equal(api.getTarget().id, "chat_2");

  // 4) Escape closes and restores focus to row2
  const prevFocus = row2.focusedCount;
  const escEv = document.dispatchEvent({ type: "keydown", key: "Escape" });
  assert.equal(escEv.defaultPrevented, true);
  assert.equal(api.isOpen(), false);
  assert.equal(item2.classList.contains("is-context-open"), false);
  assert.equal(row2.focusedCount, prevFocus + 1);

  // 5) Right-clicking editable input inside sidebar row preserves native menu
  const renameInput = createMockElement("input", { className: "thread-row-rename-input" });
  item2.appendChild(renameInput);
  const inputEv = sidebarCategories.dispatchEvent({
    type: "contextmenu",
    target: renameInput,
    clientX: 90,
    clientY: 160,
  });
  assert.equal(inputEv.defaultPrevented, false);
  assert.equal(api.isOpen(), false);
  item2.removeChild(renameInput);

  // 6) Right-clicking auto-reply row opens auto-reply menu & scroll/resize/blur/outside click close it
  const arEv = sidebarCategories.dispatchEvent({
    type: "contextmenu",
    target: arRow,
    clientX: 100,
    clientY: 220,
  });
  assert.equal(arEv.defaultPrevented, true);
  assert.equal(api.isOpen(), true);
  assert.equal(api.getTarget().kind, "autoreply");
  assert.equal(arRow.classList.contains("is-context-open"), true);

  // Scroll inside the menu itself should NOT close it
  window.dispatchEvent({ type: "scroll", target: menuEl });
  assert.equal(api.isOpen(), true);

  // Scroll on sidebar closes it
  sidebarCategories.dispatchEvent({ type: "scroll", target: sidebarCategories });
  assert.equal(api.isOpen(), false);
  assert.equal(arRow.classList.contains("is-context-open"), false);

  // Resize & blur close it
  sidebarCategories.dispatchEvent({ type: "contextmenu", target: arRow, clientX: 100, clientY: 220 });
  assert.equal(api.isOpen(), true);
  window.dispatchEvent({ type: "resize" });
  assert.equal(api.isOpen(), false);

  sidebarCategories.dispatchEvent({ type: "contextmenu", target: arRow, clientX: 100, clientY: 220 });
  assert.equal(api.isOpen(), true);
  window.dispatchEvent({ type: "blur" });
  assert.equal(api.isOpen(), false);

  // 7) syncOpenRowHighlight reapplies highlight after DOM redraw & closes if row removed
  sidebarCategories.dispatchEvent({ type: "contextmenu", target: row2, clientX: 100, clientY: 140 });
  assert.equal(api.isOpen(), true);
  item2.classList.remove("is-context-open");
  row2.classList.remove("is-context-open");
  api.syncOpenRowHighlight();
  assert.equal(item2.classList.contains("is-context-open"), true);
  assert.equal(row2.classList.contains("is-context-open"), true);

  collabList.removeChild(item2);
  api.syncOpenRowHighlight();
  assert.equal(api.isOpen(), false);

  api.destroy();
});

// ==================== 5. Asset Wiring & Theme CSS Consistency ====================

test("index.html, app.js, and styles.css wire sidebar-context-menu, pin sorting, inline rename, and dark/light CSS", () => {
  const indexHtml = readUi("index.html");
  const appJs = readUi("app.js");
  const stylesCss = readUi("styles.css");

  const ctxScriptIdx = indexHtml.indexOf('<script src="/sidebar-context-menu.js"></script>');
  const appScriptIdx = indexHtml.indexOf('<script src="/app.js"></script>');
  assert.ok(ctxScriptIdx > 0 && appScriptIdx > ctxScriptIdx, "sidebar-context-menu.js must load before app.js in index.html");

  // Shared collab actions reused by topbar and context menu
  assert.ok(appJs.includes("async function renameCollabChat("), "renameCollabChat helper missing");
  assert.ok(appJs.includes("async function togglePinCollabChat("), "togglePinCollabChat helper missing");
  assert.ok(appJs.includes("async function toggleArchiveCollabChat("), "toggleArchiveCollabChat helper missing");
  assert.ok(appJs.includes("async function markCollabChatRead("), "markCollabChatRead helper missing");
  assert.ok(appJs.includes("async function deleteCollabChat("), "deleteCollabChat helper missing");
  assert.ok(appJs.includes("function startSidebarInlineRename("), "startSidebarInlineRename helper missing");
  assert.ok(appJs.includes("isInlineRenamingCollab"), "renderSidebar must guard active inline rename input");
  assert.ok(appJs.includes("${c.pinned ? 1 : 0}|${Number(c.pinnedAt) || 0}"), "collabRowsSig must include pinned and pinnedAt");
  assert.ok(appJs.includes("window.WorkbenchSidebarContextMenu?.init?.("), "app.js must initialize WorkbenchSidebarContextMenu");

  // CSS rules for light & dark themes, highlight, pin icon, and inline rename input
  assert.ok(stylesCss.includes(".sidebar-ctx-menu"), "missing .sidebar-ctx-menu styles");
  assert.ok(stylesCss.includes("html.dark .sidebar-ctx-menu"), "missing dark theme .sidebar-ctx-menu styles");
  assert.ok(stylesCss.includes(".sidebar-ctx-item.is-danger"), "missing danger item styles");
  assert.ok(stylesCss.includes(".is-context-open"), "missing .is-context-open highlight styles");
  assert.ok(stylesCss.includes(".thread-pin-icon"), "missing .thread-pin-icon styles");
  assert.ok(stylesCss.includes(".thread-row-rename-input"), "missing .thread-row-rename-input styles");
});

// ==================== 6. Shared Collab Action Helpers & Inline Rename Behavior ====================

test("shared collab helpers enforce archived-pin guard, skip empty/unchanged rename, and protect inline rename input", async () => {
  const appJs = readUi("app.js");
  const start = appJs.indexOf("// ==================== Shared Collaboration & Auto-Reply Chat Actions ====================");
  const end = appJs.indexOf("// ==================== Sidebar: Workspace-Grouped Collaboration Chats + Auto-Reply ====================", start);
  assert.ok(start >= 0 && end > start, "shared collab actions block not found in app.js");
  const actionsChunk = appJs.slice(start, end);

  const apiCalls = [];
  const toasts = [];
  let renderSidebarCalls = 0;
  let renderWorkspaceCalls = 0;
  let promptResult = "";

  const sandbox = {
    window: {},
    CSS: { escape: (s) => String(s) },
    state: {
      chats: [
        { id: "c1", title: "原始标题", status: "active", pinned: false, unreadCount: 3, updatedAt: 100 },
        { id: "c2", title: "归档会话", status: "archived", pinned: false, unreadCount: 0, updatedAt: 200 },
      ],
      activeView: { kind: "chat", id: "c1" },
      secondaryView: null,
      splitView: false,
      inlineRename: null,
    },
    _lastCollabSidebarStructSig: "sig",
    document: {
      querySelector: () => null,
      createElement: (tag) => createMockElement(tag),
    },
    api: async (url, opts = {}) => {
      apiCalls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
      if (url.endsWith("/read")) return { ok: true };
      if (opts.method === "PATCH" && url.includes("c1")) {
        const body = JSON.parse(opts.body);
        const cur = sandbox.state.chats.find((c) => c.id === "c1");
        const updated = { ...cur, ...body, pinnedAt: body.pinned ? 9999 : cur?.pinnedAt || 0 };
        return { ok: true, chat: updated };
      }
      if (opts.method === "DELETE") return { ok: true };
      return { ok: true };
    },
    upsertChatInState: (chat) => {
      const idx = sandbox.state.chats.findIndex((x) => x.id === chat.id);
      if (idx >= 0) sandbox.state.chats[idx] = chat;
      sandbox.state.chats.sort(sandbox.compareCollabChatsDesc);
    },
    cleanupRemovedChatState: () => {},
    pickDefaultPrimaryView: () => ({ kind: "new", id: "new" }),
    renderSidebar: () => {
      renderSidebarCalls += 1;
    },
    renderWorkspace: () => {
      renderWorkspaceCalls += 1;
    },
    loadAutoReplyChats: async () => {},
    navigateTo: () => {},
    copyTextWithFallback: async () => true,
    showToast: (msg, isErr = false) => toasts.push({ msg, isErr }),
    prompt: () => promptResult,
    confirm: () => true,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    encodeURIComponent,
  };

  vm.runInNewContext(actionsChunk, sandbox, { filename: "shared-collab-actions.js" });

  // Empty or unchanged rename sends no API call
  assert.equal(await sandbox.renameCollabChat("c1", "   "), false);
  assert.equal(await sandbox.renameCollabChat("c1", "原始标题"), false);
  assert.equal(apiCalls.length, 0);

  // Valid rename sends PATCH { title }
  assert.equal(await sandbox.renameCollabChat("c1", "新标题"), true);
  assert.deepEqual(apiCalls[0], { url: "/api/chats/c1", method: "PATCH", body: { title: "新标题" } });
  assert.equal(sandbox.state.chats.find((c) => c.id === "c1")?.title, "新标题");

  // Archiving guard blocks pinning archived chat without calling API
  assert.equal(await sandbox.togglePinCollabChat("c2"), false);
  assert.equal(apiCalls.length, 1);
  assert.equal(toasts[toasts.length - 1].isErr, true);

  // Pinning active chat sends PATCH { pinned: true } and re-sorts c1 ahead of c2
  assert.equal(await sandbox.togglePinCollabChat("c1"), true);
  assert.deepEqual(apiCalls[1], { url: "/api/chats/c1", method: "PATCH", body: { pinned: true } });
  assert.equal(sandbox.state.chats[0].id, "c1");
  assert.equal(sandbox.state.chats[0].pinned, true);

  // Mark read clears unreadCount and sends POST /api/chats/:id/read
  assert.equal(await sandbox.markCollabChatRead("c1"), true);
  assert.deepEqual(apiCalls[2], { url: "/api/chats/c1/read", method: "POST", body: null });
  assert.equal(sandbox.state.chats.find((c) => c.id === "c1")?.unreadCount, 0);

  // Fallback to prompt when sidebar row is absent
  promptResult = "弹窗新标题";
  sandbox.startSidebarInlineRename("c1");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(apiCalls[3], { url: "/api/chats/c1", method: "PATCH", body: { title: "弹窗新标题" } });

  // Delete removes chat and switches activeView to default primary view
  assert.equal(await sandbox.deleteCollabChat("c1"), true);
  assert.equal(sandbox.state.chats.some((c) => c.id === "c1"), false);
  assert.equal(sandbox.state.activeView.kind, "new");
  assert.ok(renderSidebarCalls > 0 && renderWorkspaceCalls > 0);
});

test("startSidebarInlineRename handles IME composition, Enter submit, Escape cancel, and blur unchanged no-op", async () => {
  const appJs = readUi("app.js");
  const start = appJs.indexOf("// ==================== Shared Collaboration & Auto-Reply Chat Actions ====================");
  const end = appJs.indexOf("// ==================== Sidebar: Workspace-Grouped Collaboration Chats + Auto-Reply ====================", start);
  const actionsChunk = appJs.slice(start, end);

  const enhanceDomNode = (el) => {
    el.selectCount = 0;
    el.select = () => {
      el.selectCount += 1;
    };
    Object.defineProperty(el, "firstChild", {
      configurable: true,
      get() {
        return el.children[0] || null;
      },
    });
    el.replaceChild = (newChild, oldChild) => {
      const idx = el.children.indexOf(oldChild);
      assert.ok(idx >= 0, "oldChild not found in parent");
      el.children.splice(idx, 1, newChild);
      newChild.parentNode = el;
      newChild.parentElement = el;
      oldChild.parentNode = null;
      oldChild.parentElement = null;
      return oldChild;
    };
    el.replaceWith = (newNode) => {
      if (el.parentNode) el.parentNode.replaceChild(newNode, el);
    };
    return el;
  };

  const apiCalls = [];
  let rowBtn = null;
  const rebuildRow = (title) => {
    const item = enhanceDomNode(createMockElement("div", { className: "thread-item" }));
    rowBtn = enhanceDomNode(
      createMockElement("button", {
        className: "thread-row",
        attrs: { "data-nav-kind": "chat", "data-nav-id": "c1" },
      }),
    );
    const main = enhanceDomNode(createMockElement("div", { className: "thread-row-main" }));
    const titleSpan = enhanceDomNode(createMockElement("span", { className: "thread-row-title" }));
    main.appendChild(titleSpan);
    rowBtn.appendChild(main);
    item.appendChild(rowBtn);
    rowBtn._title = title;
    return { item, rowBtn, main, titleSpan };
  };

  let dom = rebuildRow("原标题");
  const sandbox = {
    window: {},
    CSS: { escape: (s) => String(s) },
    state: {
      chats: [{ id: "c1", title: "原标题", status: "active", pinned: false, updatedAt: 100 }],
      inlineRename: null,
    },
    _lastCollabSidebarStructSig: "sig",
    document: {
      querySelector: (sel) => (sel.includes('data-nav-id="c1"') ? dom.rowBtn : null),
      createElement: (tag) => enhanceDomNode(createMockElement(tag)),
    },
    api: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      apiCalls.push({ url, method: opts.method, body });
      const cur = sandbox.state.chats[0];
      return { ok: true, chat: { ...cur, ...body } };
    },
    upsertChatInState: (chat) => {
      sandbox.state.chats[0] = chat;
    },
    cleanupRemovedChatState: () => {},
    pickDefaultPrimaryView: () => ({ kind: "new", id: "new" }),
    renderSidebar: () => {
      dom = rebuildRow(sandbox.state.chats[0].title);
    },
    renderWorkspace: () => {},
    loadAutoReplyChats: async () => {},
    navigateTo: () => {},
    copyTextWithFallback: async () => true,
    showToast: () => {},
    prompt: () => null,
    confirm: () => true,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    encodeURIComponent,
    setTimeout: (fn) => {
      scheduledTimers.push(fn);
      return scheduledTimers.length;
    },
  };

  const scheduledTimers = [];
  vm.runInNewContext(actionsChunk, sandbox, { filename: "inline-rename-actions.js" });

  // 1) Start inline rename -> swaps row into editing input, focuses & selects text
  sandbox.startSidebarInlineRename("c1");
  assert.ok(sandbox.state.inlineRename?.inputEl);
  const input1 = sandbox.state.inlineRename.inputEl;
  assert.equal(input1.value, "原标题");
  assert.equal(input1.focusedCount, 1);
  assert.equal(input1.selectCount, 1);
  assert.equal(dom.item.classList.contains("is-renaming"), true);

  // 2) Enter during IME composition must NOT submit
  input1.value = "拼音输入中";
  input1.dispatchEvent({ type: "compositionstart" });
  input1.dispatchEvent({ type: "keydown", key: "Enter", isComposing: true });
  assert.equal(apiCalls.length, 0);
  assert.ok(sandbox.state.inlineRename, "inlineRename must stay open during IME");

  // 3) Escape cancels without calling API and restores row
  input1.dispatchEvent({ type: "compositionend" });
  const escEv = input1.dispatchEvent({ type: "keydown", key: "Escape" });
  assert.equal(escEv.defaultPrevented, true);
  assert.equal(apiCalls.length, 0);
  assert.equal(sandbox.state.inlineRename, null);

  // 4) Blur with unchanged or whitespace-only title sends NO request
  sandbox.startSidebarInlineRename("c1");
  const input2 = sandbox.state.inlineRename.inputEl;
  input2.value = "   ";
  input2.dispatchEvent({ type: "blur" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(apiCalls.length, 0);
  assert.equal(sandbox.state.inlineRename, null);

  // 5) Enter with changed title sends PATCH { title } once (subsequent blur is ignored)
  sandbox.startSidebarInlineRename("c1");
  const input3 = sandbox.state.inlineRename.inputEl;
  input3.value = "  就地编辑新标题  ";
  input3.dispatchEvent({ type: "keydown", key: "Enter" });
  input3.dispatchEvent({ type: "blur" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(apiCalls.length, 1);
  assert.deepEqual(apiCalls[0], { url: "/api/chats/c1", method: "PATCH", body: { title: "就地编辑新标题" } });
  assert.equal(sandbox.state.chats[0].title, "就地编辑新标题");
  assert.equal(sandbox.state.inlineRename, null);
});

test("computeViewRenderKey invalidates chat slot cache when pinned or pinnedAt toggles without updatedAt change", () => {
  const appJs = readUi("app.js");
  const start = appJs.indexOf("function computeViewRenderKey(");
  const end = appJs.indexOf("function renderNewChatPane(", start);
  assert.ok(start >= 0 && end > start, "computeViewRenderKey function not found in app.js");
  const chunk = appJs.slice(start, end);

  const chat = {
    id: "chat_pin_sync",
    _summary: false,
    title: "测试置顶同步",
    status: "active",
    pinned: false,
    pinnedAt: 0,
    updatedAt: 1700000000000,
    workspaceId: "",
    defaultCwd: "/tmp",
    members: [{ id: "m1", role: "moderator", label: "主管理", status: "idle" }],
    timeline: [{ id: "msg_1", kind: "owner", text: "hello" }],
  };

  const sandbox = {
    state: {
      chats: [chat],
      workspaces: [],
      models: [],
      newChat: { roles: new Set(), submitting: false },
      splitView: false,
      expandTraces: false,
      forceExpandAllRows: false,
      chatStreamMode: "focus",
      groupMembersOpen: false,
      chatMemberFilter: new Map(),
      chatEditingMember: new Map(),
      chatReplyTo: new Map(),
      inlineAuditTraceOpen: new Set(),
      conversationTraces: new Map(),
    },
    resolveChatWorkspace: () => null,
    computeChatRecoverySig: () => "",
    getEffectiveNewChatSettings: () => ({ workspace: null, workspaceId: "", cwd: "", model: "", effort: "", mode: "" }),
    getMergedAutoReplyChats: () => [],
    getLinkedSession: () => null,
    extractReviewerUserId: (r) => String(r?.userId || r?.id || "").trim(),
    extractChannelBindingId: () => "",
    extractChannelBotName: () => "",
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
  };

  vm.runInNewContext(chunk, sandbox, { filename: "compute-view-render-key.js" });

  const keyBefore = sandbox.computeViewRenderKey({ kind: "chat", id: chat.id });
  chat.pinned = true;
  chat.pinnedAt = 1700000005000;
  const keyPinned = sandbox.computeViewRenderKey({ kind: "chat", id: chat.id });
  assert.notEqual(keyPinned, keyBefore, "toggling pinned=true must invalidate computeViewRenderKey even if updatedAt/timeline are unchanged");

  chat.pinnedAt = 1700000009000;
  const keyRepinned = sandbox.computeViewRenderKey({ kind: "chat", id: chat.id });
  assert.notEqual(keyRepinned, keyPinned, "changing pinnedAt must invalidate computeViewRenderKey");

  chat.pinned = false;
  chat.pinnedAt = 0;
  const keyUnpinned = sandbox.computeViewRenderKey({ kind: "chat", id: chat.id });
  assert.equal(keyUnpinned, keyBefore, "unpinning must restore unpinned render key and differ from pinned key");
  assert.notEqual(keyUnpinned, keyPinned);
});
