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

// ==================== Lightweight DOM Harness ====================

function decodeEntities(str) {
  return String(str ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function splitTopLevelSelectors(sel) {
  return String(sel || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function matchesSimpleSelector(el, simple) {
  if (!el || el.nodeType !== 1) return false;
  let rest = simple.trim();
  if (!rest) return false;

  if (rest.includes(":checked")) {
    if (!el.checked) return false;
    rest = rest.replace(/:checked/g, "");
  }

  const attrRegex = /\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let m;
  while ((m = attrRegex.exec(rest)) !== null) {
    const attrName = m[1];
    const hasVal = m[2] !== undefined || m[3] !== undefined || m[4] !== undefined;
    const expected = m[2] ?? m[3] ?? m[4];
    const actual = el.getAttribute(attrName);
    if (actual === null) return false;
    if (hasVal && actual !== expected) return false;
  }
  rest = rest.replace(attrRegex, "");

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
  for (const part of splitTopLevelSelectors(selector)) {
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

const VOID_TAGS = new Set(["input", "br", "hr", "img", "meta", "link"]);

function parseHtmlInto(parentEl, html, ownerDoc) {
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
          const closed = stack[i];
          stack.length = i;
          if (closed.tagName === "TEXTAREA") {
            closed.value = closed.textContent;
          } else if (closed.tagName === "SELECT") {
            const opts = closed.querySelectorAll("option");
            const selected = opts.find((o) => o.getAttribute("selected") !== null) || opts[0];
            closed.value = selected ? selected.value : "";
          }
          break;
        }
      }
      continue;
    }
    if (m[2]) {
      const tag = m[2].toLowerCase();
      const rawAttrs = m[3] || "";
      const selfClosing = Boolean(m[4]) || VOID_TAGS.has(tag);
      const child = new MiniElement(tag, ownerDoc);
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
  constructor(tagName, ownerDocument) {
    this.nodeType = 1;
    this.tagName = String(tagName || "div").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this.classList = new MiniClassList(this);
    this._listeners = new Map();
    this._innerHTML = "";
    this.value = "";
    this.checked = false;
    this.indeterminate = false;
    this.disabled = false;
    this.selectionStart = null;
    this.selectionEnd = null;
  }

  get id() {
    return this.getAttribute("id") || "";
  }

  set id(v) {
    this.setAttribute("id", v);
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(val) {
    this._innerHTML = String(val ?? "");
    parseHtmlInto(this, this._innerHTML, this.ownerDocument);
  }

  get textContent() {
    return this.childNodes.map((n) => n.textContent || "").join("");
  }

  set textContent(val) {
    this.childNodes = [{ nodeType: 3, textContent: String(val ?? ""), parentNode: this }];
    this._innerHTML = String(val ?? "");
  }

  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  setAttribute(name, value) {
    const k = String(name);
    const v = String(value ?? "");
    this._attrs.set(k, v);
    if (k === "class") this.classList._syncFromAttr(v);
    if (k === "value") this.value = v;
    if (k === "disabled") this.disabled = true;
    if (k === "checked") this.checked = true;
  }

  getAttribute(name) {
    const k = String(name);
    return this._attrs.has(k) ? this._attrs.get(k) : null;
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
    ev.target = ev.target || this;
    ev.defaultPrevented = Boolean(ev.defaultPrevented);
    ev.propagationStopped = Boolean(ev.propagationStopped);
    ev.preventDefault = () => {
      ev.defaultPrevented = true;
    };
    ev.stopPropagation = () => {
      ev.propagationStopped = true;
    };
    const bubbles = ev.bubbles !== undefined ? Boolean(ev.bubbles) : ev.type === "click";
    let cur = this;
    while (cur && cur.nodeType === 1) {
      ev.currentTarget = cur;
      const fns = cur._listeners.get(ev.type) || [];
      for (const fn of fns) fn(ev);
      if (!bubbles || ev.propagationStopped) break;
      cur = cur.parentNode;
    }
    return !ev.defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    if (this.tagName === "INPUT" && this.getAttribute("type") === "checkbox") {
      this.checked = !this.checked;
      this.dispatchEvent({ type: "click" });
      this.dispatchEvent({ type: "change" });
      return;
    }
    this.dispatchEvent({ type: "click" });
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  scrollIntoView() {}
}

class MiniDocument {
  constructor() {
    this.body = new MiniElement("body", this);
    this.activeElement = this.body;
  }
  createElement(tag) {
    return new MiniElement(tag, this);
  }
  getElementById(id) {
    return this.body.querySelector(`#${id}`);
  }
  querySelector(selector) {
    return this.body.querySelector(selector);
  }
  querySelectorAll(selector) {
    return this.body.querySelectorAll(selector);
  }
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function createMemoryPanelSandbox({ apiHandler, confirmResult = true } = {}) {
  const doc = new MiniDocument();
  const toasts = [];
  const modalCalls = [];
  const openedChats = [];
  const confirmCalls = [];
  let confirmNext = confirmResult;

  // Mount Settings modal, Memory tab panel, pending badge, and injected memories modal
  const settingsModal = doc.createElement("div");
  settingsModal.setAttribute("id", "settingsModal");
  const settingsPanel = doc.createElement("section");
  settingsPanel.setAttribute("id", "settings-panel-memory");
  settingsPanel.classList.add("settings-panel", "active");
  const root = doc.createElement("div");
  root.setAttribute("id", "memoryPanelRoot");
  settingsPanel.appendChild(root);
  settingsModal.appendChild(settingsPanel);
  doc.body.appendChild(settingsModal);

  const pendingBadge = doc.createElement("span");
  pendingBadge.setAttribute("id", "memoryPendingBadge");
  pendingBadge.classList.add("count-pill", "hidden");
  pendingBadge.textContent = "0";
  doc.body.appendChild(pendingBadge);

  const injectedTitle = doc.createElement("h3");
  injectedTitle.setAttribute("id", "injectedMemoriesTitle");
  const injectedList = doc.createElement("div");
  injectedList.setAttribute("id", "injectedMemoriesList");
  doc.body.appendChild(injectedTitle);
  doc.body.appendChild(injectedList);

  const apiCalls = [];
  const api = async (url, req = {}) => {
    const method = (req.method || "GET").toUpperCase();
    const body = req.body ? JSON.parse(req.body) : undefined;
    apiCalls.push({ url, method, body });
    if (apiHandler) return apiHandler(url, method, body);
    return { ok: true, items: [], stats: { total: 0, active: 0, pending: 0, archived: 0, superseded: 0, repos: [] } };
  };

  const win = {
    confirm: (msg) => {
      confirmCalls.push(msg);
      return typeof confirmNext === "function" ? confirmNext(msg) : Boolean(confirmNext);
    },
  };

  const sandbox = {
    window: win,
    document: doc,
    confirm: win.confirm,
    URLSearchParams,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    Date,
    JSON,
    Promise,
    Error,
  };

  const src = readUi("memory-panel.js");
  vm.runInNewContext(src, sandbox, { filename: "src/ui/memory-panel.js" });

  const panel = win.WorkbenchMemoryPanel;
  panel.init({
    api,
    showToast: (msg, isErr = false) => toasts.push({ msg, isErr }),
    openSettingsModal: (tab) => modalCalls.push({ action: "openSettings", tab }),
    openModal: (id) => modalCalls.push({ action: "openModal", id }),
    closeModal: (id) => modalCalls.push({ action: "closeModal", id }),
    onOpenChat: (chatId) => openedChats.push(chatId),
    fmtShortAgo: () => "刚刚",
  });

  return {
    window: win,
    document: doc,
    panel,
    root,
    pendingBadge,
    injectedTitle,
    injectedList,
    apiCalls,
    toasts,
    modalCalls,
    openedChats,
    confirmCalls,
    setConfirm: (val) => {
      confirmNext = val;
    },
  };
}

function makeSampleMemories() {
  return [
    {
      id: "mem_1",
      kind: "preference",
      scope: "global",
      repoKey: "",
      roles: ["all"],
      title: "极简克制单色风格偏好",
      trigger: "修改前端页面样式时",
      summary: "保持无边框柔和表面色阶与紧凑列表",
      content: "保持无边框柔和表面色阶与紧凑列表，避免堆叠彩色药丸与强调竖条。",
      antiPatterns: ["不要使用虚线大空态框"],
      tags: ["ui", "style"],
      pinned: true,
      status: "active",
      confidence: 0.92,
      hitCount: 5,
      version: 2,
      updatedAt: 1700000000000,
      evidence: [{ chatId: "chat_1", chatTitle: "样式规范讨论" }],
    },
    {
      id: "mem_2",
      kind: "workflow",
      scope: "repo",
      repoKey: "demo-service",
      roles: ["dev", "qa"],
      title: "发布前执行隔离回归单测",
      trigger: "提交核心改动前",
      summary: "使用隔离环境运行定向单测",
      content: "提交改动前先清理临时环境变量并运行对应模块的定向单元测试。",
      antiPatterns: [],
      tags: ["testing"],
      pinned: false,
      status: "active",
      confidence: 0.88,
      hitCount: 2,
      version: 1,
      updatedAt: 1700000000000,
      evidence: [],
    },
    {
      id: "mem_3",
      kind: "pitfall",
      scope: "repo",
      repoKey: "demo-service",
      roles: ["all"],
      title: "避免覆盖全局开发路由端口",
      trigger: "启动本地预览服务时",
      summary: "使用独立空闲端口绑定预览域名",
      content: "启动隔离预览服务时应监听独立空闲端口，切勿抢占默认开发端口。",
      antiPatterns: [],
      tags: ["preview"],
      pinned: false,
      status: "pending",
      confidence: 0.78,
      hitCount: 0,
      version: 1,
      updatedAt: 1700000000000,
      evidence: [],
    },
    {
      id: "mem_4",
      kind: "repo_knowledge",
      scope: "global",
      repoKey: "",
      roles: ["all"],
      title: "临时排查备忘噪音条目",
      trigger: "一次性调试",
      summary: "一次性临时日志记录",
      content: "临时记录某次调试输出，无长期复用价值。",
      antiPatterns: [],
      tags: [],
      pinned: false,
      status: "pending",
      confidence: 0.65,
      hitCount: 0,
      version: 1,
      updatedAt: 1700000000000,
      evidence: [],
    },
  ];
}

// ==================== Tests ====================

test("Calm Monochrome CSS gate forbids left accent rails, dashed empty boxes, and spinner/pulse animations", () => {
  const css = readUi("memory-panel.css");

  assert.doesNotMatch(css, /\bborder-left\s*:/i, "CSS must not use border-left accent rails");
  assert.doesNotMatch(css, /inset\s+\d+px\s+0\s+0/i, "CSS must not use inset left rail box-shadows");
  assert.doesNotMatch(css, /\bdashed\b/i, "CSS must not use dashed placeholder borders");
  assert.doesNotMatch(css, /@keyframes\b/i, "CSS must not introduce pulse/glow/spinner keyframe animations");
  assert.doesNotMatch(css, /\.mem-card-badges\b/i, "CSS must remove legacy stacked badge container");
  assert.doesNotMatch(css, /\.mem-badge\b/i, "CSS must remove legacy stacked pill badges");

  // Dark mode semantic preservation: neutral dark override must not clobber archive/error/warning semantic tokens
  assert.match(css, /html\.dark\s+\.mem-hygiene-type:not\(\.type-archive\)/);
  assert.match(css, /\.mem-error-bar[\s\S]*var\(--red-soft\)/);
  assert.match(css, /\.mem-flag-banner[\s\S]*var\(--amber-soft\)/);
  // Anti-pattern detail block uses restrained label semantics instead of a glaring full-row red banner
  assert.match(css, /\.mem-card-anti-label[\s\S]*var\(--red-fg\)/);
  assert.match(css, /html\.dark\s+\.mem-card-anti\b/);
  assert.match(css, /\.mem-row-flag-hint[\s\S]*var\(--amber-fg\)/);
});

test("Calm Monochrome rendering uses compact middot metadata line without stacked pill badges and preserves public API", async () => {
  const store = makeSampleMemories();
  const { panel, root, pendingBadge, injectedTitle, injectedList, modalCalls } = createMemoryPanelSandbox({
    apiHandler: (url) => {
      if (url.startsWith("/api/memories?")) {
        const u = new URL(url, "http://localhost");
        const status = u.searchParams.get("status") || "active";
        return {
          ok: true,
          items: store.filter((m) => m.status === status),
          stats: {
            total: store.length,
            active: store.filter((m) => m.status === "active").length,
            pending: store.filter((m) => m.status === "pending").length,
            archived: 0,
            superseded: 0,
            repos: ["demo-service"],
          },
        };
      }
      return { ok: true };
    },
  });

  // Verify every required public method is exported
  for (const methodName of [
    "init",
    "load",
    "onOpenTab",
    "onStatusUpdate",
    "onMemoryUpdatedEvent",
    "onDistillStatusEvent",
    "distillChat",
    "openInjectedMemoriesModal",
    "isDistilling",
  ]) {
    assert.equal(typeof panel[methodName], "function", `WorkbenchMemoryPanel.${methodName} must be exported`);
  }

  await panel.load();

  // No legacy stacked badge pills
  assert.equal(root.querySelector(".mem-card-badges"), null);
  assert.equal(root.querySelector(".mem-badge"), null);

  // Compact plain-text middot metadata line
  const metaLines = root.querySelectorAll(".mem-meta-line").map((el) => el.textContent.trim());
  assert.equal(metaLines[0], "偏好口径 · 全局 · 置顶");
  assert.equal(metaLines[1], "工作流 · 仓库 demo-service · 研发/测试");

  // Pending badge updated
  assert.equal(pendingBadge.textContent, "2");
  assert.equal(pendingBadge.classList.contains("hidden"), false);

  // onStatusUpdate updates badge cleanly
  panel.onStatusUpdate({ memory: { stats: { pending: 0, active: 2 } } });
  assert.equal(pendingBadge.textContent, "0");
  assert.equal(pendingBadge.classList.contains("hidden"), true);

  // openInjectedMemoriesModal also renders middot metadata without stacked pills
  panel.openInjectedMemoriesModal({
    id: "chat_9",
    injectedMemories: [
      { id: "mem_1", kind: "preference", scope: "global", title: "极简风格", summary: "保持克制", memberLabel: "研发" },
      { id: "mem_2", kind: "workflow", scope: "global", title: "新建对话流程", summary: "POST /api/chats", memberLabel: "主管理", recallMode: "incremental" },
    ],
  });
  assert.equal(injectedTitle.textContent, "本对话已注入的长期记忆（2 条）");
  assert.equal(injectedList.querySelector(".mem-card-badges"), null);
  const injectedMetas = injectedList.querySelectorAll(".mem-meta-line").map((el) => el.textContent.trim());
  assert.equal(injectedMetas[0], "偏好口径 · 全局 · 注入给 研发");
  assert.equal(injectedMetas[1], "工作流 · 全局 · 注入给 主管理 · 本轮增量召回");
  assert.deepEqual(modalCalls[modalCalls.length - 1], { action: "openModal", id: "injectedMemoriesModal" });
});

test("Batch selection in active and pending views calls POST /api/memories/batch and refreshes list + pending badge", async () => {
  let store = makeSampleMemories();
  const buildStats = () => ({
    total: store.length,
    active: store.filter((m) => m.status === "active").length,
    pending: store.filter((m) => m.status === "pending").length,
    archived: store.filter((m) => m.status === "archived").length,
    superseded: 0,
    repos: ["demo-service"],
  });

  const sb = createMemoryPanelSandbox({
    apiHandler: (url, method, body) => {
      if (method === "GET" && url.startsWith("/api/memories?")) {
        const u = new URL(url, "http://localhost");
        const status = u.searchParams.get("status") || "active";
        const items =
          status === "inactive"
            ? store.filter((m) => m.status === "archived" || m.status === "superseded")
            : store.filter((m) => m.status === status);
        return { ok: true, items, stats: buildStats() };
      }
      if (method === "POST" && url === "/api/memories/batch") {
        const idSet = new Set(body.ids || []);
        if (body.action === "approve") {
          store = store.map((m) => (idSet.has(m.id) ? { ...m, status: "active" } : m));
        } else if (body.action === "archive") {
          store = store.map((m) => (idSet.has(m.id) ? { ...m, status: "archived", pinned: false } : m));
        } else if (body.action === "delete") {
          store = store.filter((m) => !idSet.has(m.id));
        }
        return { ok: true, count: idSet.size, stats: buildStats() };
      }
      return { ok: true };
    },
  });

  // 1. Active tab: select one item -> verify selected count & clear -> select again -> batch archive
  await sb.panel.load();
  const cb1 = sb.root.querySelector('[data-mem-select="mem_1"]');
  assert.ok(cb1, "active row should render selection checkbox");
  cb1.click();
  assert.equal(sb.root.querySelector("#memBatchSelectedCount").textContent.trim(), "已选 1 条");

  // Cancel selection clears checkboxes
  sb.root.querySelector("#btnMemBatchClear").click();
  assert.equal(sb.root.querySelector("#memBatchSelectedCount"), null);

  // Re-select mem_2 and click 批量归档
  sb.root.querySelector('[data-mem-select="mem_2"]').click();
  sb.root.querySelector('[data-mem-batch-action="archive"]').click();
  await flushMicrotasks();

  const archiveCall = sb.apiCalls.find((c) => c.url === "/api/memories/batch" && c.body?.action === "archive");
  assert.ok(archiveCall, "should call POST /api/memories/batch with archive action");
  assert.deepEqual(archiveCall.body, { ids: ["mem_2"], action: "archive" });
  assert.equal(sb.root.querySelectorAll(".mem-card").length, 1, "active list should refresh to 1 remaining item");

  // 2. Pending tab: quick action 清空全部待审 cancels cleanly when confirm returns false
  sb.root.querySelector('[data-mem-subtab="pending"]').click();
  await flushMicrotasks();
  assert.equal(sb.root.querySelectorAll(".mem-card").length, 2);

  sb.setConfirm(false);
  const callsBeforeCancel = sb.apiCalls.length;
  sb.root.querySelector("#btnMemClearAllPending").click();
  await flushMicrotasks();
  assert.equal(sb.confirmCalls.length, 1, "clearing all pending must prompt confirmation");
  assert.equal(sb.apiCalls.length, callsBeforeCancel, "cancelled confirm must not call API");

  // 3. Pending tab: select all + 批量采纳
  sb.root.querySelector("#memSelectAllCheckbox").click();
  assert.equal(sb.root.querySelector("#memBatchSelectedCount").textContent.trim(), "已选 2 条");
  sb.root.querySelector('[data-mem-batch-action="approve"]').click();
  await flushMicrotasks();

  const approveCall = sb.apiCalls.find((c) => c.url === "/api/memories/batch" && c.body?.action === "approve");
  assert.ok(approveCall, "should call POST /api/memories/batch with approve action");
  assert.deepEqual(approveCall.body, { ids: ["mem_3", "mem_4"], action: "approve" });
  assert.equal(sb.pendingBadge.textContent, "0");
  assert.equal(sb.pendingBadge.classList.contains("hidden"), true);
});

test("Pending quick action '全部采纳' confirms and submits all pending IDs", async () => {
  let store = makeSampleMemories();
  const sb = createMemoryPanelSandbox({
    confirmResult: true,
    apiHandler: (url, method, body) => {
      if (method === "GET" && url.startsWith("/api/memories?")) {
        const u = new URL(url, "http://localhost");
        const status = u.searchParams.get("status") || "active";
        return {
          ok: true,
          items: store.filter((m) => m.status === status),
          stats: {
            total: store.length,
            active: store.filter((m) => m.status === "active").length,
            pending: store.filter((m) => m.status === "pending").length,
            archived: 0,
            superseded: 0,
            repos: ["demo-service"],
          },
        };
      }
      if (method === "POST" && url === "/api/memories/batch") {
        const idSet = new Set(body.ids || []);
        store = store.map((m) => (idSet.has(m.id) ? { ...m, status: "active" } : m));
        return {
          ok: true,
          count: idSet.size,
          stats: { total: 4, active: 4, pending: 0, archived: 0, superseded: 0, repos: ["demo-service"] },
        };
      }
      return { ok: true };
    },
  });

  await sb.panel.load();
  sb.root.querySelector('[data-mem-subtab="pending"]').click();
  await flushMicrotasks();

  sb.root.querySelector("#btnMemApproveAllPending").click();
  await flushMicrotasks();

  assert.equal(sb.confirmCalls.length, 1);
  const batchCall = sb.apiCalls.find((c) => c.url === "/api/memories/batch");
  assert.deepEqual(batchCall.body, { ids: ["mem_3", "mem_4"], action: "approve" });
  assert.equal(sb.pendingBadge.textContent, "0");
});

test("Hygiene workflow: analyze (fast & LLM toggle), merge draft preview, filtered apply, and rollback", async () => {
  const proposalsFast = [
    {
      id: "prop_merge_1",
      type: "merge",
      defaultSelected: true,
      sourceIds: ["mem_1", "mem_2"],
      sourceTitles: ["极简克制单色风格偏好", "发布前执行隔离回归单测"],
      reason: "两条记忆主题高度重叠，可合并为统一开发规范",
      mergedDraft: {
        title: "统一开发与样式交付规范",
        trigger: "修改前端页面与提交代码前",
        content: "1. 保持 Calm Monochrome 单色样式。\n2. 提交前运行定向隔离单测。",
        antiPatterns: ["不要使用虚线空态框"],
      },
    },
    {
      id: "prop_archive_1",
      type: "archive",
      defaultSelected: true,
      memoryId: "mem_4",
      memoryTitle: "临时排查备忘噪音条目",
      reason: "属于一次性调试日志，缺少长期复用价值",
    },
    {
      id: "prop_scope_1",
      type: "fix_scope",
      defaultSelected: false,
      memoryId: "mem_3",
      memoryTitle: "避免覆盖全局开发路由端口",
      suggestedScope: "repo",
      suggestedRepoKey: "demo-service",
      reason: "正文绑定特定仓库预览脚本，建议归属到指定仓库",
    },
    {
      id: "prop_approve_1",
      type: "approve",
      defaultSelected: true,
      memoryId: "mem_3",
      memoryTitle: "避免覆盖全局开发路由端口",
      reason: "规则清晰且可复用，建议采纳生效",
    },
  ];

  const store = makeSampleMemories();
  let currentBackup = null;
  let currentStats = { total: 4, active: 2, pending: 2, archived: 0, superseded: 0, repos: ["demo-service"] };

  const sb = createMemoryPanelSandbox({
    apiHandler: (url, method, body) => {
      if (method === "GET" && url.startsWith("/api/memories?")) {
        return {
          ok: true,
          items: store.filter((m) => m.status === "active"),
          stats: { ...currentStats },
          latestBackup: currentBackup,
        };
      }
      if (method === "POST" && url === "/api/memories/hygiene/analyze") {
        return {
          ok: true,
          scannedCount: 18,
          useLlm: Boolean(body?.useLlm),
          proposals: proposalsFast,
          latestBackup: currentBackup,
        };
      }
      if (method === "POST" && url === "/api/memories/hygiene/apply") {
        currentBackup = { backupId: "bkp_20261216_01", createdAt: 1700000100000, count: 4 };
        currentStats = { total: 3, active: 2, pending: 0, archived: 1, superseded: 0, repos: ["demo-service"] };
        return {
          ok: true,
          appliedCount: (body?.proposals || []).length,
          backupId: currentBackup.backupId,
          latestBackup: currentBackup,
          stats: { ...currentStats },
        };
      }
      if (method === "POST" && url === "/api/memories/hygiene/rollback") {
        currentBackup = null;
        currentStats = { total: 4, active: 2, pending: 2, archived: 0, superseded: 0, repos: ["demo-service"] };
        return {
          ok: true,
          restored: true,
          latestBackup: null,
          stats: { ...currentStats },
        };
      }
      return { ok: true };
    },
  });

  await sb.panel.load();

  // 1. Click '体检整理' -> triggers fast analyze ({ useLlm: false })
  sb.root.querySelector("#btnMemHygiene").click();
  await flushMicrotasks();

  const fastCall = sb.apiCalls.find((c) => c.url === "/api/memories/hygiene/analyze");
  assert.ok(fastCall, "clicking hygiene button must call /api/memories/hygiene/analyze");
  assert.deepEqual(fastCall.body, { useLlm: false });

  // Verify summary string & defaultSelected counts (3 of 4 checked)
  assert.equal(
    sb.root.querySelector("#memHygieneSummary").textContent.trim(),
    "共扫描 18 条 · 重复合并 1 · 建议归档 1 · 修正归属 1 · 建议采纳 1",
  );
  assert.equal(sb.root.querySelector("#memHygieneSelectedCount").textContent.trim(), "已选 3 / 4 条");
  assert.equal(sb.root.querySelector('[data-hygiene-select="prop_merge_1"]').checked, true);
  assert.equal(sb.root.querySelector('[data-hygiene-select="prop_scope_1"]').checked, false);

  // 2. Toggle to '深度 AI 体检' -> triggers analyze ({ useLlm: true })
  sb.root.querySelector('[data-hygiene-mode="llm"]').click();
  await flushMicrotasks();
  const llmCalls = sb.apiCalls.filter((c) => c.url === "/api/memories/hygiene/analyze");
  assert.equal(llmCalls.length, 2);
  assert.deepEqual(llmCalls[1].body, { useLlm: true });

  // 3. Expand mergedDraft preview on merge proposal
  assert.equal(sb.root.querySelector('[data-hygiene-draft-box="prop_merge_1"]'), null);
  sb.root.querySelector('[data-hygiene-toggle-draft="prop_merge_1"]').click();
  const draftBox = sb.root.querySelector('[data-hygiene-draft-box="prop_merge_1"]');
  assert.ok(draftBox, "merge proposal draft preview should expand");
  assert.match(draftBox.textContent, /统一开发与样式交付规范/);
  assert.match(draftBox.textContent, /修改前端页面与提交代码前/);
  assert.match(draftBox.textContent, /保持 Calm Monochrome 单色样式/);

  // 4. Uncheck prop_approve_1 so only prop_merge_1 and prop_archive_1 are submitted
  sb.root.querySelector('[data-hygiene-select="prop_approve_1"]').click();
  assert.equal(sb.root.querySelector("#memHygieneSelectedCount").textContent.trim(), "已选 2 / 4 条");

  // Apply selected proposals -> POST /api/memories/hygiene/apply
  sb.root.querySelector("#btnMemHygieneApply").click();
  await flushMicrotasks();

  const applyCall = sb.apiCalls.find((c) => c.url === "/api/memories/hygiene/apply");
  assert.ok(applyCall, "should call POST /api/memories/hygiene/apply");
  assert.equal(applyCall.body.proposals.length, 2);
  assert.deepEqual(
    applyCall.body.proposals.map((p) => p.id),
    ["prop_merge_1", "prop_archive_1"],
  );
  // Original mergedDraft preserved losslessly
  assert.equal(applyCall.body.proposals[0].mergedDraft.title, "统一开发与样式交付规范");

  // Pending badge updated & rollback button appears
  assert.equal(sb.pendingBadge.textContent, "0");
  assert.ok(sb.root.querySelector("#btnMemHygieneRollback"), "rollback button should appear after apply");

  // Closing hygiene panel also exposes rollback in toolbar
  sb.root.querySelector("#btnMemHygieneClose").click();
  assert.equal(sb.root.querySelector("#memHygienePanel"), null);
  const toolbarRollback = sb.root.querySelector("#btnMemToolbarRollback");
  assert.ok(toolbarRollback, "toolbar should offer rollback when latestBackup is available");

  // 5. Trigger rollback -> POST /api/memories/hygiene/rollback with { backupId }
  toolbarRollback.click();
  await flushMicrotasks();

  const rollbackCall = sb.apiCalls.find((c) => c.url === "/api/memories/hygiene/rollback");
  assert.ok(rollbackCall, "should call POST /api/memories/hygiene/rollback");
  assert.deepEqual(rollbackCall.body, { backupId: "bkp_20261216_01" });
  assert.equal(sb.pendingBadge.textContent, "2");
  assert.equal(sb.root.querySelector("#btnMemToolbarRollback"), null, "rollback button hides after rollback completes");
});

test("Existing single-memory CRUD (create, edit, pin, delete) stays intact", async () => {
  let store = makeSampleMemories();
  const buildStats = () => ({
    total: store.length,
    active: store.filter((m) => m.status === "active").length,
    pending: store.filter((m) => m.status === "pending").length,
    archived: store.filter((m) => m.status === "archived").length,
    superseded: 0,
    repos: ["demo-service"],
  });

  const sb = createMemoryPanelSandbox({
    confirmResult: true,
    apiHandler: (url, method, body) => {
      if (method === "GET" && url.startsWith("/api/memories?")) {
        const u = new URL(url, "http://localhost");
        const status = u.searchParams.get("status") || "active";
        const items =
          status === "inactive"
            ? store.filter((m) => m.status === "archived" || m.status === "superseded")
            : store.filter((m) => m.status === status);
        return { ok: true, items, stats: buildStats() };
      }
      if (method === "POST" && url === "/api/memories") {
        const next = { id: "mem_new_1", hitCount: 0, version: 1, confidence: 0.9, updatedAt: Date.now(), ...body };
        store.unshift(next);
        return { ok: true, memory: next, stats: buildStats() };
      }
      if (method === "PATCH" && url.startsWith("/api/memories/")) {
        const id = decodeURIComponent(url.slice("/api/memories/".length));
        store = store.map((m) => (m.id === id ? { ...m, ...body } : m));
        return { ok: true, stats: buildStats() };
      }
      if (method === "DELETE" && url.startsWith("/api/memories/")) {
        const id = decodeURIComponent(url.slice("/api/memories/".length));
        store = store.filter((m) => m.id !== id);
        return { ok: true, deleted: true, stats: buildStats() };
      }
      return { ok: true };
    },
  });

  await sb.panel.load();

  // Create new memory via inline editor
  sb.root.querySelector("#btnMemNew").click();
  sb.root.querySelector("#memEdTitle").value = "新建测试记忆";
  sb.root.querySelector("#memEdContent").value = "验证新建与保存链路完整可用";
  sb.root.querySelector("#btnMemEdSave").click();
  await flushMicrotasks();

  const createCall = sb.apiCalls.find((c) => c.method === "POST" && c.url === "/api/memories");
  assert.ok(createCall, "should POST /api/memories when saving new memory");
  assert.equal(createCall.body.title, "新建测试记忆");

  // Expand mem_2 row first to access full action bar (置顶 / 导出 AGY), then toggle pin
  assert.equal(sb.root.querySelector('[data-mem-pin="mem_2"]'), null, "pin button stays hidden while row is collapsed");
  sb.root.querySelector('.mem-card[data-mem-id="mem_2"] .mem-card-title').click();
  assert.ok(sb.root.querySelector('[data-mem-pin="mem_2"]'), "expanding row reveals pin button in full action bar");
  sb.root.querySelector('[data-mem-pin="mem_2"]').click();
  await flushMicrotasks();
  const pinCall = sb.apiCalls.find((c) => c.method === "PATCH" && c.url === "/api/memories/mem_2");
  assert.deepEqual(pinCall.body, { pinned: true, bumpVersion: false });
  assert.ok(
    sb.root.querySelector('[data-mem-detail="mem_2"]'),
    "pinning an expanded row preserves its expanded state after silent reload",
  );

  // Edit existing memory directly from collapsed row quick action -> PATCH /api/memories/:id
  sb.root.querySelector('[data-mem-edit="mem_1"]').click();
  assert.ok(sb.root.querySelector("#memEditorCard"), "edit button should open editor card");
  assert.equal(
    sb.root.querySelector('[data-mem-detail="mem_1"]'),
    null,
    "clicking inline edit button must not toggle row expansion",
  );
  sb.root.querySelector("#memEdTitle").value = "极简克制单色风格偏好（修订）";
  sb.root.querySelector("#btnMemEdSave").click();
  await flushMicrotasks();
  const patchEditCall = sb.apiCalls.find(
    (c) => c.method === "PATCH" && c.url === "/api/memories/mem_1" && c.body?.title === "极简克制单色风格偏好（修订）",
  );
  assert.ok(patchEditCall, "saving edited memory should PATCH /api/memories/mem_1");

  // Single archive + switch to inactive -> batch delete with confirm
  sb.root.querySelector('[data-mem-archive="mem_2"]').click();
  await flushMicrotasks();
  sb.root.querySelector('[data-mem-subtab="inactive"]').click();
  await flushMicrotasks();
  assert.equal(sb.root.querySelectorAll(".mem-card").length, 1);

  sb.root.querySelector('[data-mem-delete="mem_2"]').click();
  await flushMicrotasks();
  const delCall = sb.apiCalls.find((c) => c.method === "DELETE" && c.url === "/api/memories/mem_2");
  assert.ok(delCall, "single delete in inactive view should call DELETE /api/memories/mem_2");
});

test("Hygiene analyze surfacing existing latestBackup rolls back and auto-rescans proposals when hygiene view is open", async () => {
  let stats = { total: 2, active: 2, pending: 0, archived: 0, superseded: 0, repos: [] };
  let backup = { id: "bkp_existing_99", createdAt: 1700000000000 };
  let analyzeCount = 0;

  const sb = createMemoryPanelSandbox({
    apiHandler: (url, method, body) => {
      if (method === "GET" && url.startsWith("/api/memories?")) {
        return {
          ok: true,
          items: [],
          stats: { ...stats },
          latestBackup: backup,
        };
      }
      if (method === "POST" && url === "/api/memories/hygiene/analyze") {
        analyzeCount++;
        if (analyzeCount === 1) {
          return {
            ok: true,
            scannedCount: 2,
            proposals: [],
            latestBackup: backup,
          };
        }
        return {
          ok: true,
          scannedCount: 3,
          useLlm: Boolean(body?.useLlm),
          proposals: [
            {
              id: "prop_restored_1",
              type: "archive",
              defaultSelected: true,
              items: [{ id: "mem_restored", title: "恢复后的临时记录" }],
              title: "归档低价值/过期记忆：恢复后的临时记录",
              reason: "恢复后重新检出低复用记录",
            },
          ],
          latestBackup: backup,
        };
      }
      if (method === "POST" && url === "/api/memories/hygiene/rollback") {
        backup = null;
        stats = { total: 3, active: 2, pending: 1, archived: 0, superseded: 0, repos: [] };
        return {
          ok: true,
          restored: true,
          backupId: "bkp_existing_99",
          latestBackup: null,
          stats: { ...stats },
        };
      }
      return { ok: true };
    },
  });

  await sb.panel.load();
  sb.root.querySelector("#btnMemHygiene").click();
  await flushMicrotasks();

  const rollbackBtn = sb.root.querySelector("#btnMemHygieneRollback");
  assert.ok(rollbackBtn, "existing latestBackup from analyze should expose rollback button");
  rollbackBtn.click();
  await flushMicrotasks(12);

  const rollbackCall = sb.apiCalls.find((c) => c.url === "/api/memories/hygiene/rollback");
  assert.deepEqual(rollbackCall.body, { backupId: "bkp_existing_99" });
  assert.equal(sb.pendingBadge.textContent, "1");

  // P2-2: hygiene panel stays open and automatically rescans proposals & summary after rollback
  const analyzeCalls = sb.apiCalls.filter((c) => c.url === "/api/memories/hygiene/analyze");
  assert.equal(analyzeCalls.length, 2, "rollback while hygiene panel is open must trigger automatic rescan");
  assert.deepEqual(analyzeCalls[1].body, { useLlm: false });
  assert.equal(
    sb.root.querySelector("#memHygieneSummary").textContent.trim(),
    "共扫描 3 条 · 重复合并 0 · 建议归档 1 · 修正归属 0 · 建议采纳 0",
  );
  assert.equal(sb.root.querySelector("#btnMemHygieneRollback"), null, "rollback button clears when no backup remains");
});

test("P1-1 fallback selects proposals with confidence >= 0.8 when defaultSelected is absent, and '仅选推荐' uses same rule", async () => {
  const sb = createMemoryPanelSandbox({
    apiHandler: (url, method) => {
      if (method === "GET" && url.startsWith("/api/memories?")) {
        return { ok: true, items: [], stats: { total: 3, active: 3, pending: 0, archived: 0, superseded: 0, repos: [] } };
      }
      if (method === "POST" && url === "/api/memories/hygiene/analyze") {
        return {
          ok: true,
          scannedCount: 3,
          proposals: [
            { id: "p_high_conf", type: "archive", confidence: 0.84, items: [{ id: "m1", title: "高置信无defaultSelected" }], reason: "噪音" },
            { id: "p_low_conf", type: "archive", confidence: 0.72, items: [{ id: "m2", title: "低置信无defaultSelected" }], reason: "可疑" },
            { id: "p_explicit_false", type: "fix_scope", defaultSelected: false, confidence: 0.95, items: [{ id: "m3", title: "显式false优先" }], reason: "保守" },
            { id: "p_explicit_true", type: "approve", defaultSelected: true, confidence: 0.65, items: [{ id: "m4", title: "显式true优先" }], reason: "推荐" },
          ],
        };
      }
      return { ok: true };
    },
  });

  await sb.panel.load();
  sb.root.querySelector("#btnMemHygiene").click();
  await flushMicrotasks();

  assert.equal(sb.root.querySelector('[data-hygiene-select="p_high_conf"]').checked, true);
  assert.equal(sb.root.querySelector('[data-hygiene-select="p_low_conf"]').checked, false);
  assert.equal(sb.root.querySelector('[data-hygiene-select="p_explicit_false"]').checked, false);
  assert.equal(sb.root.querySelector('[data-hygiene-select="p_explicit_true"]').checked, true);
  assert.equal(sb.root.querySelector("#memHygieneSelectedCount").textContent.trim(), "已选 2 / 4 条");

  // Clear all, then click '仅选推荐' -> restores exact same recommended set
  sb.root.querySelector('[data-hygiene-select-preset="none"]').click();
  assert.equal(sb.root.querySelector("#memHygieneSelectedCount").textContent.trim(), "已选 0 / 4 条");

  sb.root.querySelector('[data-hygiene-select-preset="recommended"]').click();
  assert.equal(sb.root.querySelector('[data-hygiene-select="p_high_conf"]').checked, true);
  assert.equal(sb.root.querySelector('[data-hygiene-select="p_low_conf"]').checked, false);
  assert.equal(sb.root.querySelector('[data-hygiene-select="p_explicit_false"]').checked, false);
  assert.equal(sb.root.querySelector('[data-hygiene-select="p_explicit_true"]').checked, true);
});

test("P1-2 SSE hygiene_rollback never resurrects rolled-back backupId and GET /api/memories syncs latestBackup on initial load", async () => {
  let serverBackup = { id: "bkp_from_reload", createdAt: 1700000000000 };

  const sb = createMemoryPanelSandbox({
    apiHandler: (url, method) => {
      if (method === "GET" && url.startsWith("/api/memories?")) {
        return {
          ok: true,
          items: [],
          stats: { total: 2, active: 2, pending: 0, archived: 0, superseded: 0, repos: [] },
          latestBackup: serverBackup,
        };
      }
      return { ok: true };
    },
  });

  // 1. Page reload: GET /api/memories exposes latestBackup -> toolbar rollback button renders immediately
  await sb.panel.load();
  assert.ok(
    sb.root.querySelector("#btnMemToolbarRollback"),
    "GET /api/memories latestBackup should show toolbar rollback button immediately after load",
  );

  // 2. SSE hygiene_rollback without latestBackup field clears matching backup and never resurrects it
  serverBackup = null;
  sb.panel.onMemoryUpdatedEvent({
    action: "hygiene_rollback",
    backupId: "bkp_from_reload",
    stats: { total: 3, active: 2, pending: 1, archived: 0, superseded: 0, repos: [] },
  });
  await flushMicrotasks();
  assert.equal(
    sb.root.querySelector("#btnMemToolbarRollback"),
    null,
    "hygiene_rollback SSE must clear matching backup and hide rollback button",
  );

  // 3. Another delayed SSE hygiene_rollback with same backupId when latestBackup is already null must NOT resurrect it
  sb.panel.onMemoryUpdatedEvent({
    action: "hygiene_rollback",
    backupId: "bkp_from_reload",
    stats: { total: 3, active: 2, pending: 1, archived: 0, superseded: 0, repos: [] },
  });
  await flushMicrotasks();
  assert.equal(
    sb.root.querySelector("#btnMemToolbarRollback"),
    null,
    "delayed hygiene_rollback SSE must never resurrect backupId as latestBackup",
  );

  // 4. SSE hygiene_rollback carrying an older latestBackup switches cleanly to that older backup
  serverBackup = { id: "bkp_older_01", createdAt: 1699999000000 };
  sb.panel.onMemoryUpdatedEvent({
    action: "hygiene_rollback",
    backupId: "bkp_from_reload",
    latestBackup: serverBackup,
    stats: { total: 3, active: 2, pending: 1, archived: 0, superseded: 0, repos: [] },
  });
  await flushMicrotasks();
  assert.ok(
    sb.root.querySelector("#btnMemToolbarRollback"),
    "hygiene_rollback SSE with remaining older latestBackup should keep rollback available for older backup",
  );
});

test("P2-1 resolveProposalTitles avoids duplicating proposal.title when items or targetTitles already provide source titles", async () => {
  const sb = createMemoryPanelSandbox({
    apiHandler: (url, method) => {
      if (method === "GET" && url.startsWith("/api/memories?")) {
        return { ok: true, items: [], stats: { total: 4, active: 4, pending: 0, archived: 0, superseded: 0, repos: [] } };
      }
      if (method === "POST" && url === "/api/memories/hygiene/analyze") {
        return {
          ok: true,
          scannedCount: 4,
          proposals: [
            {
              id: "p_from_items",
              type: "archive",
              defaultSelected: true,
              items: [{ id: "m1", title: "单次临时排查笔记" }],
              title: "归档低价值/过期记忆：单次临时排查笔记",
              reason: "一次性排查记录",
            },
            {
              id: "p_from_target_titles",
              type: "merge",
              defaultSelected: true,
              targetTitles: ["部署前端口检查规范", "开发版与正式版端口隔离规范"],
              title: "合并 2 条重复记忆：部署前端口检查规范",
              reason: "主题重叠",
            },
            {
              id: "p_fallback_title",
              type: "fix_scope",
              defaultSelected: false,
              title: "仅由 proposal.title 兜底的标题",
              reason: "归属修正",
            },
          ],
        };
      }
      return { ok: true };
    },
  });

  await sb.panel.load();
  sb.root.querySelector("#btnMemHygiene").click();
  await flushMicrotasks();

  const row1Title = sb.root.querySelector('[data-hygiene-key="p_from_items"] .mem-hygiene-target-title').textContent.trim();
  const row2Title = sb.root.querySelector('[data-hygiene-key="p_from_target_titles"] .mem-hygiene-target-title').textContent.trim();
  const row3Title = sb.root.querySelector('[data-hygiene-key="p_fallback_title"] .mem-hygiene-target-title').textContent.trim();

  assert.equal(row1Title, "单次临时排查笔记");
  assert.equal(row2Title, "部署前端口检查规范 / 开发版与正式版端口隔离规范");
  assert.equal(row3Title, "仅由 proposal.title 兜底的标题");
});

test("Compact collapsed list hides full details by default, expands on row click, and collapses on second click", async () => {
  const store = makeSampleMemories();
  // Add a flagged active memory without explicit summary (tests content first-line fallback + 需复审 cue)
  store.push({
    id: "mem_flagged",
    kind: "pitfall",
    scope: "global",
    repoKey: "",
    roles: ["dev"],
    title: "旧版命令参数已废弃",
    trigger: "执行本地脚本时",
    summary: "",
    content: "第一行摘要内容应作为折叠兜底\n第二行详细解释仅在展开后展示",
    antiPatterns: ["不要继续使用废弃参数 --legacy"],
    tags: ["cli", "deprecated"],
    pinned: false,
    status: "active",
    confidence: 0.81,
    hitCount: 12,
    version: 3,
    flagCount: 2,
    lastFlagReason: "最新脚本已移除该参数，建议复审更新",
    updatedAt: 1700000000000,
    evidence: [{ chatId: "chat_flag", chatTitle: "脚本迁移记录" }],
  });

  const sb = createMemoryPanelSandbox({
    apiHandler: (url) => {
      if (url.startsWith("/api/memories?")) {
        const u = new URL(url, "http://localhost");
        const status = u.searchParams.get("status") || "active";
        return {
          ok: true,
          items: store.filter((m) => m.status === status),
          stats: {
            total: store.length,
            active: store.filter((m) => m.status === "active").length,
            pending: store.filter((m) => m.status === "pending").length,
            archived: 0,
            superseded: 0,
            repos: ["demo-service"],
          },
        };
      }
      return { ok: true };
    },
  });

  await sb.panel.load();

  // 1. Default state: every row is compact & collapsed — no detail body, trigger, antiPatterns, tags, or evidence
  const cards = sb.root.querySelectorAll(".mem-card");
  assert.equal(cards.length, 3);
  assert.equal(sb.root.querySelector(".mem-card.is-expanded"), null);
  assert.equal(sb.root.querySelector(".mem-card-detail"), null);
  assert.equal(sb.root.querySelector(".mem-card-body"), null);
  assert.equal(sb.root.querySelector(".mem-card-trigger"), null);
  assert.equal(sb.root.querySelector(".mem-card-anti"), null);
  assert.equal(sb.root.querySelector(".mem-card-tags"), null);
  assert.equal(sb.root.querySelector(".mem-evidence-links"), null);
  assert.equal(sb.root.querySelector(".mem-flag-banner"), null);

  // Active compact row quick actions: 编辑 & 停用 (and no 置顶/导出 AGY while collapsed)
  const mem1QuickTexts = sb.root
    .querySelectorAll('.mem-card[data-mem-id="mem_1"] .mem-row-quick-actions .mem-action-btn')
    .map((b) => b.textContent.trim());
  assert.deepEqual(mem1QuickTexts, ["编辑", "停用"]);
  assert.equal(sb.root.querySelector('[data-mem-export="mem_1"]'), null);

  // Compact row summary fallback & restrained 需复审 indicator
  const flaggedCard = sb.root.querySelector('.mem-card[data-mem-id="mem_flagged"]');
  assert.equal(flaggedCard.querySelector(".mem-row-summary").textContent.trim(), "第一行摘要内容应作为折叠兜底");
  assert.equal(flaggedCard.querySelector(".mem-row-flag-hint").textContent.trim(), "需复审");

  // Clicking selection checkbox must NOT expand the row
  sb.root.querySelector('[data-mem-select="mem_1"]').click();
  assert.equal(sb.root.querySelector('[data-mem-detail="mem_1"]'), null, "checkbox click must not expand row");
  sb.root.querySelector("#btnMemBatchClear").click();

  // 2. Click row title -> expands full detail including trigger, body, antiPatterns, tags, evidence & full actions
  sb.root.querySelector('.mem-card[data-mem-id="mem_1"] .mem-card-title').click();
  const detail1 = sb.root.querySelector('[data-mem-detail="mem_1"]');
  assert.ok(detail1, "clicking row body should expand detail container");
  assert.equal(sb.root.querySelector('.mem-card[data-mem-id="mem_1"]').classList.contains("is-expanded"), true);
  assert.equal(
    sb.root.querySelector('.mem-card[data-mem-id="mem_1"] .mem-row-summary'),
    null,
    "expanded row hides redundant 1-line preview summary",
  );
  assert.match(detail1.querySelector(".mem-card-trigger").textContent, /修改前端页面样式时/);
  assert.match(detail1.querySelector(".mem-card-body").textContent, /避免堆叠彩色药丸与强调竖条/);
  assert.match(detail1.querySelector(".mem-card-anti").textContent, /不要使用虚线大空态框/);
  assert.deepEqual(
    detail1.querySelectorAll(".mem-tag").map((el) => el.textContent.trim()),
    ["#ui", "#style"],
  );
  const evidenceBtn = detail1.querySelector('[data-mem-open-chat="chat_1"]');
  assert.ok(evidenceBtn, "expanded detail should expose source chat link");
  assert.equal(evidenceBtn.textContent.trim(), "样式规范讨论");

  const fullActionTexts = detail1.querySelectorAll(".mem-card-actions .mem-action-btn").map((b) => b.textContent.trim());
  assert.deepEqual(fullActionTexts, ["取消置顶", "编辑", "导出 AGY", "停用"]);

  // Clicking body inside detail area must NOT collapse row (keeps text selection/copying ergonomic)
  detail1.querySelector(".mem-card-body").click();
  assert.ok(sb.root.querySelector('[data-mem-detail="mem_1"]'), "clicking inside detail body must not collapse row");

  // Clicking evidence link navigates to source chat
  evidenceBtn.click();
  assert.deepEqual(sb.openedChats, ["chat_1"]);

  // Expanding flagged memory reveals full Agent 纠偏反馈 banner
  sb.root.querySelector('.mem-card[data-mem-id="mem_flagged"] .mem-row-summary').click();
  const flagBanner = sb.root.querySelector('[data-mem-detail="mem_flagged"] .mem-flag-banner');
  assert.ok(flagBanner, "expanded flagged row should show full flag reason banner");
  assert.match(flagBanner.textContent, /最新脚本已移除该参数/);

  // 3. Click header / toggle again -> collapses mem_1 back to compact 2-line row
  sb.root.querySelector('.mem-card[data-mem-id="mem_1"] .mem-card-title').click();
  assert.equal(sb.root.querySelector('[data-mem-detail="mem_1"]'), null, "clicking row header again should collapse detail");
  assert.equal(sb.root.querySelector('.mem-card[data-mem-id="mem_1"]').classList.contains("is-expanded"), false);
  assert.ok(sb.root.querySelector('.mem-card[data-mem-id="mem_1"] .mem-row-summary'), "collapsed row restores 1-line summary");

  // Dedicated toggle button on mem_flagged also collapses cleanly (single toggle, no double-trigger)
  sb.root.querySelector('[data-mem-toggle-expand="mem_flagged"]').click();
  assert.equal(sb.root.querySelector('[data-mem-detail="mem_flagged"]'), null);

  // 4. Toolbar '展开全部 / 全部收起' toggles all visible rows and preserves state across refresh
  const toggleAllBtn = sb.root.querySelector("#btnMemToggleExpandAll");
  assert.ok(toggleAllBtn, "toolbar should render subtle expand-all button");
  assert.equal(toggleAllBtn.textContent.trim(), "展开全部");

  toggleAllBtn.click();
  assert.equal(sb.root.querySelectorAll(".mem-card-detail").length, 3, "expand-all should open every visible row");
  assert.equal(sb.root.querySelector("#btnMemToggleExpandAll").textContent.trim(), "全部收起");

  // Silent refresh keeps expanded items open
  await sb.panel.load({ silent: true });
  assert.equal(sb.root.querySelectorAll(".mem-card-detail").length, 3, "silent refresh should retain expandedItemIds");

  sb.root.querySelector("#btnMemToggleExpandAll").click();
  assert.equal(sb.root.querySelectorAll(".mem-card-detail").length, 0, "collapse-all should close every visible row");
  assert.equal(sb.root.querySelector("#btnMemToggleExpandAll").textContent.trim(), "展开全部");

  // 5. Pending subtab starts cleanly collapsed & exposes '采纳' / '忽略' quick actions
  sb.root.querySelector('.mem-card[data-mem-id="mem_1"] .mem-card-title').click();
  assert.ok(sb.root.querySelector('[data-mem-detail="mem_1"]'));
  sb.root.querySelector('[data-mem-subtab="pending"]').click();
  await flushMicrotasks();
  assert.equal(sb.root.querySelector(".mem-card-detail"), null, "switching subtab clears expanded state cleanly");
  const pendingQuickTexts = sb.root
    .querySelectorAll('.mem-card[data-mem-id="mem_3"] .mem-row-quick-actions .mem-action-btn')
    .map((b) => b.textContent.trim());
  assert.deepEqual(pendingQuickTexts, ["采纳", "忽略"]);
});



