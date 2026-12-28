import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");
const appSrc = fs.readFileSync(path.join(ROOT, "src/ui/app.js"), "utf8");
const workbenchSrc = fs.readFileSync(path.join(ROOT, "src/ui/workbench.js"), "utf8");
const stylesCss = fs.readFileSync(path.join(ROOT, "src/ui/styles.css"), "utf8");
const workbenchCss = fs.readFileSync(path.join(ROOT, "src/ui/workbench.css"), "utf8");

function extractFn(src, fnName, nextMarker) {
  const start = src.indexOf(`function ${fnName}(`);
  assert.ok(start >= 0, `Could not find function ${fnName}`);
  const end = src.indexOf(nextMarker, start);
  assert.ok(end > start, `Could not find end marker for ${fnName}: ${nextMarker}`);
  return src.slice(start, end);
}

class FakeClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  _syncFromAttr(val) {
    this.set = new Set(String(val || "").split(/\s+/).filter(Boolean));
  }
  _syncToAttr() {
    this.el._attrs.set("class", [...this.set].join(" "));
  }
  add(...names) {
    for (const n of names) if (n) this.set.add(n);
    this._syncToAttr();
  }
  remove(...names) {
    for (const n of names) this.set.delete(n);
    this._syncToAttr();
  }
  toggle(name, force) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(name);
    if (next) this.set.add(name);
    else this.set.delete(name);
    this._syncToAttr();
    return next;
  }
  contains(name) {
    return this.set.has(name);
  }
}

class FakeElement {
  constructor(tag = "div", owner = null) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = owner;
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this._attrs = new Map();
    this.dataset = new Proxy(
      {},
      {
        get: (_t, key) => this._attrs.get(`data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`),
        set: (_t, key, val) => {
          const attr = `data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          this._attrs.set(attr, String(val));
          return true;
        },
        deleteProperty: (_t, key) => {
          const attr = `data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          this._attrs.delete(attr);
          return true;
        },
      },
    );
    this.classList = new FakeClassList(this);
    this.style = {
      height: "",
      setProperty() {},
      removeProperty() {},
    };
    this._listeners = new Map();
    this._textContent = "";
    this._innerHTML = "";
    this.value = "";
    this.disabled = false;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.scrollHeight = 400;
    this.clientHeight = 300;
    this.clientWidth = 380;
    this.offsetWidth = 380;
    this.isConnected = true;
    this.focused = false;
  }

  get id() {
    return this._attrs.get("id") || "";
  }
  set id(v) {
    this.setAttribute("id", v);
  }
  get className() {
    return this._attrs.get("class") || "";
  }
  set className(v) {
    this._attrs.set("class", String(v || ""));
    this.classList._syncFromAttr(v);
  }
  get title() {
    return this._attrs.get("title") || "";
  }
  set title(v) {
    this.setAttribute("title", v);
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.children = [];
    this._textContent = String(v ?? "");
    this._innerHTML = this._textContent;
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(html) {
    this._innerHTML = String(html ?? "");
    this.children = parseMiniHtml(this._innerHTML, this.ownerDocument, this);
    if (this.tagName === "TEXTAREA") {
      this.value = decodeMiniEntities(this._innerHTML);
    }
    this._textContent = decodeMiniEntities(this._innerHTML.replace(/<[^>]*>/g, ""));
  }
  setAttribute(k, v) {
    const key = String(k);
    const val = String(v ?? "");
    this._attrs.set(key, val);
    if (key === "class") this.classList._syncFromAttr(val);
    if (key === "disabled") this.disabled = true;
    if (key === "value") this.value = val;
  }
  getAttribute(k) {
    const val = this._attrs.get(String(k));
    return val === undefined ? null : val;
  }
  hasAttribute(k) {
    return this._attrs.has(String(k));
  }
  removeAttribute(k) {
    const key = String(k);
    this._attrs.delete(key);
    if (key === "disabled") this.disabled = false;
  }
  appendChild(node) {
    if (!node) return node;
    if (node._isFragment) {
      for (const ch of [...node.children]) this.appendChild(ch);
      node.children = [];
      return node;
    }
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  insertBefore(node, ref) {
    if (!node) return node;
    if (node._isFragment) {
      const list = [...node.children];
      for (const ch of list) this.insertBefore(ch, ref);
      node.children = [];
      return node;
    }
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx < 0) this.children.push(node);
    else this.children.splice(idx, 0, node);
    return node;
  }
  replaceChild(nextNode, oldNode) {
    const idx = this.children.indexOf(oldNode);
    if (idx < 0) return oldNode;
    if (nextNode.parentNode) nextNode.parentNode.removeChild(nextNode);
    nextNode.parentNode = this;
    oldNode.parentNode = null;
    this.children[idx] = nextNode;
    return oldNode;
  }
  removeChild(node) {
    const idx = this.children.indexOf(node);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  getBoundingClientRect() {
    return { width: this.clientWidth, height: this.clientHeight, top: 0, bottom: this.clientHeight };
  }
  scrollIntoView() {}
  focus() {
    this.focused = true;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatchEvent(ev) {
    const event = {
      type: ev.type,
      target: ev.target || this,
      currentTarget: this,
      key: ev.key,
      shiftKey: Boolean(ev.shiftKey),
      isComposing: Boolean(ev.isComposing),
      keyCode: ev.keyCode || 0,
      defaultPrevented: false,
      stopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.stopped = true;
      },
    };
    let cur = this;
    while (cur && !event.stopped) {
      event.currentTarget = cur;
      const list = cur._listeners?.get(event.type) || [];
      for (const fn of [...list]) fn.call(cur, event);
      cur = cur.parentNode;
    }
    return !event.defaultPrevented;
  }
  matches(selector) {
    return selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .some((part) => matchesCompoundChain(this, part));
  }
  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  querySelectorAll(selector) {
    const out = [];
    const parts = selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const walk = (node) => {
      for (const ch of node.children) {
        if (parts.some((p) => matchesCompoundChain(ch, p))) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
}

function decodeMiniEntities(s) {
  return String(s || "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function matchesSimple(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  let rest = sel.trim();
  if (!rest) return false;
  const notRe = /:not\(\.([a-zA-Z0-9_-]+)\)/g;
  let nm;
  while ((nm = notRe.exec(rest))) {
    if (el.classList.contains(nm[1])) return false;
  }
  rest = rest.replace(notRe, "");
  const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
  let m;
  while ((m = attrRe.exec(rest))) {
    const attrName = m[1];
    const attrVal = m[2];
    if (!el.hasAttribute(attrName)) return false;
    if (attrVal !== undefined && el.getAttribute(attrName) !== attrVal) return false;
  }
  rest = rest.replace(attrRe, "");
  const idRe = /#([a-zA-Z0-9_-]+)/g;
  while ((m = idRe.exec(rest))) {
    if (el.id !== m[1]) return false;
  }
  rest = rest.replace(idRe, "");
  const clsRe = /\.([a-zA-Z0-9_-]+)/g;
  while ((m = clsRe.exec(rest))) {
    if (!el.classList.contains(m[1])) return false;
  }
  return true;
}

function matchesCompoundChain(el, chain) {
  const tokens = chain.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  if (!matchesSimple(el, tokens[tokens.length - 1])) return false;
  let cur = el.parentNode;
  for (let i = tokens.length - 2; i >= 0; i--) {
    let found = false;
    while (cur && cur.nodeType === 1) {
      if (matchesSimple(cur, tokens[i])) {
        found = true;
        cur = cur.parentNode;
        break;
      }
      cur = cur.parentNode;
    }
    if (!found) return false;
  }
  return true;
}

const VOID_TAGS = new Set(["input", "br", "hr", "img", "meta", "link"]);

function parseMiniHtml(html, doc, rootParent) {
  const root = { children: [] };
  const stack = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
  let match;
  while ((match = tokenRe.exec(html))) {
    if (match[1]) {
      const closeTag = match[1].toUpperCase();
      while (stack.length > 1) {
        const popped = stack.pop();
        if (popped.tagName === closeTag) break;
      }
      continue;
    }
    if (match[2]) {
      const tag = match[2].toLowerCase();
      const rawAttrs = match[3] || "";
      const selfClose = /\/\s*$/.test(rawAttrs) || VOID_TAGS.has(tag);
      const el = new FakeElement(tag, doc);
      const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs.replace(/\/\s*$/, "")))) {
        const k = am[1];
        const v = am[2] ?? am[3] ?? am[4] ?? "";
        el.setAttribute(k, decodeMiniEntities(v));
      }
      const top = stack[stack.length - 1];
      if (top === root) el.parentNode = rootParent;
      else el.parentNode = top;
      top.children.push(el);
      if (!selfClose) stack.push(el);
      continue;
    }
    if (match[4]) {
      const text = decodeMiniEntities(match[4]);
      const top = stack[stack.length - 1];
      if (top && top !== root) {
        if (top.tagName === "TEXTAREA") {
          top.value += text;
        }
        top._textContent += text;
      }
    }
  }
  return root.children;
}

function createFakeDocument() {
  const byId = new Map();
  const doc = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag, doc),
    createDocumentFragment: () => ({ _isFragment: true, children: [], appendChild(n) { this.children.push(n); } }),
    getElementById: (id) => byId.get(id) || null,
    registerId(id, el) {
      el.id = id;
      byId.set(id, el);
      return el;
    },
    querySelector: (sel) => {
      for (const el of byId.values()) {
        if (el.matches(sel)) return el;
        const found = el.querySelector(sel);
        if (found) return found;
      }
      return null;
    },
    querySelectorAll: (sel) => {
      const out = [];
      for (const el of byId.values()) {
        if (el.matches(sel)) out.push(el);
        out.push(...el.querySelectorAll(sel));
      }
      return out;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  return doc;
}

function createHelpersSandbox() {
  const helpersStart = appSrc.indexOf("function isModeratorMemberLike(");
  const helpersEnd = appSrc.indexOf("function getSortedBusyMembers(", helpersStart);
  assert.ok(helpersStart >= 0 && helpersEnd > helpersStart, "role filtering helpers missing in app.js");
  const helpersChunk = appSrc.slice(helpersStart, helpersEnd);
  const busyChunk = extractFn(appSrc, "getSortedBusyMembers", "function getNormalizedPendingJobs(");
  const drawerStart = appSrc.indexOf("function renderCollabMemberDrawerHtml(");
  const drawerEnd = appSrc.indexOf("// ==================== T3 Code Unified Composer Engine ====================", drawerStart);
  assert.ok(drawerStart >= 0 && drawerEnd > drawerStart, "renderCollabMemberDrawerHtml missing");
  const drawerChunk = appSrc.slice(drawerStart, drawerEnd);

  const doc = createFakeDocument();
  const wbStub = {
    isViewingRoleMessages: () => false,
    onChatUpdated: () => {},
    openRoleMessages: () => {},
  };
  const sandbox = {
    window: { AgentWorkbench: wbStub },
    document: doc,
    Element: FakeElement,
    CSS: { escape: (s) => String(s) },
    SVG: new Proxy({}, { get: () => "<svg/>" }),
    EFFORT_ORDER: ["low", "medium", "high"],
    EFFORT_LABELS: { low: "Low", medium: "Medium", high: "High" },
    state: {
      chats: [],
      config: { collab: { dynamicScalingEnabled: true } },
      chatRoleUnread: new Map(),
      chatEditingMember: new Map(),
      chatMemberFilter: new Map(),
      drawerStepsExpanded: new Set(),
      liveRenderKeys: { primary: "", secondary: "" },
    },
    esc: (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    sortMembersForDisplay: (list) => [...(list || [])],
    normalizeLiveActivityText: (s) => String(s || "").trim(),
    getVisibleChatPanes: () => [],
    getChatTeamStats: () => ({ devCount: 1, maxDev: 4, devBusy: 0, qaCount: 1, maxQa: 3, qaBusy: 0, dynamicCount: 0, maxTotalDynamic: 8 }),
    getIdleDynamicMembers: () => [],
    getMemberInstanceBadge: () => "",
    getMemberTooltip: (m) => m.label || "",
    renderRoleAvatar: () => '<span class="av"></span>',
    mrStatusTag: (s) => `<span>${s}</span>`,
    renderMemberDrawerProgressHtml: () => "",
    normalizeCliProviderId: (p) => String(p || "agy"),
    formatProviderModelDisplay: (p, m) => `${p}:${m}`,
    getSortedProvidersList: () => [{ id: "agy", available: true }],
    getCliProviderDisplayName: (p) => p,
    sortEffortLevels: (arr) => arr,
    getModelCatalogForProvider: () => [],
    getProviderDefaultModel: () => "model-a",
    renderOwnedPathsHtml: () => "",
    normalizeChatRecovery: () => null,
    renderSpecialtyPillHtml: () => "",
    shortDirLabel: (p) => String(p || "").split("/").pop() || "",
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${helpersChunk}\n${busyChunk}\n${drawerChunk}`, sandbox);
  return { sandbox, wbStub, doc };
}

function makeSampleChat() {
  return {
    id: "chat_1",
    title: "UI refactor",
    status: "active",
    members: [
      { id: "m_mod", role: "moderator", label: "主管理", runtime: { busy: false, lastActivity: "" }, status: "idle" },
      {
        id: "m_dev",
        role: "dev",
        label: "研发·前端",
        specialty: "UI 改造",
        currentTask: "拆分角色消息抽屉",
        effectiveCwd: "/repo/app",
        runtime: { busy: true, inTurn: true, lastActivity: "正在修改 workbench.js", startedAt: 1000, liveWorkLog: [] },
        status: "active",
      },
      {
        id: "m_qa",
        role: "qa",
        label: "测试",
        specialty: "验收",
        effectiveCwd: "/repo/app",
        runtime: { busy: false, lastActivity: "" },
        status: "idle",
      },
    ],
    timeline: [
      { id: "e_sys_create", kind: "system", ts: 1, text: "已创建协作对话「UI refactor」" },
      { id: "e_owner_plain", kind: "owner", ts: 2, text: "你好主管理", mentions: [] },
      { id: "e_owner_mod", kind: "owner", ts: 3, text: "@主管理 统筹一下", mentions: [{ memberId: "m_mod", role: "moderator", label: "主管理" }] },
      { id: "e_owner_sub_only", kind: "owner", ts: 4, text: "@研发·前端 改下抽屉", mentions: [{ memberId: "m_dev", role: "dev", label: "研发·前端" }] },
      {
        id: "e_owner_both",
        kind: "owner",
        ts: 5,
        text: "@主管理 @研发·前端 同步一下",
        mentions: [
          { memberId: "m_mod", role: "moderator", label: "主管理" },
          { memberId: "m_dev", role: "dev", label: "研发·前端" },
        ],
      },
      { id: "e_mod", kind: "member", ts: 6, sender: { memberId: "m_mod", role: "moderator", label: "主管理" }, text: "收到，已安排" },
      { id: "e_dev", kind: "member", ts: 7, sender: { memberId: "m_dev", role: "dev", label: "研发·前端" }, text: "抽屉改造完成" },
      { id: "e_qa", kind: "member", ts: 8, sender: { memberId: "m_qa", role: "qa", label: "测试" }, text: "回归通过" },
      {
        id: "e_sys_alloc",
        kind: "system",
        ts: 9,
        text: "动态分配",
        meta: { eventType: "team_allocated", workers: [{ memberId: "m_dev", role: "dev", label: "研发·前端" }] },
      },
      {
        id: "e_sys_batch",
        kind: "system",
        ts: 10,
        text: "并行批次已汇总",
        meta: { eventType: "dispatch_batch_done", workers: [{ memberId: "m_dev", role: "dev", label: "研发·前端" }, { memberId: "m_qa", role: "qa", label: "测试" }] },
      },
      {
        id: "e_sys_reset_dev",
        kind: "system",
        ts: 11,
        text: "已重置上下文",
        meta: { eventType: "member_context_reset", memberId: "m_dev", role: "dev" },
      },
      {
        id: "e_sys_reset_mod",
        kind: "system",
        ts: 12,
        text: "已重置主管理上下文",
        meta: { eventType: "member_context_reset", memberId: "m_mod", role: "moderator" },
      },
      {
        id: "e_sys_wt_dev",
        kind: "system",
        ts: 13,
        sender: { memberId: "system", role: "system", label: "Worktree" },
        text: "为「研发·前端」创建独立隔离 worktree：/tmp/wt",
      },
      {
        id: "e_sys_mr",
        kind: "system",
        ts: 14,
        sender: { memberId: "m_mr", role: "mr_review", label: "MR评审", roleTag: "MR 评审" },
        text: "已暂停自动合并",
      },
      { id: "e_sys_fork", kind: "system", ts: 15, text: "已从对话分叉", meta: { eventType: "chat_forked" } },
    ],
  };
}

test("main timeline vs role drawer filtering strictly separates owner, sub-roles, and system events", () => {
  const { sandbox } = createHelpersSandbox();
  const chat = makeSampleChat();

  const mainIds = chat.timeline.filter((ev) => sandbox.shouldShowInMainTimeline(chat, ev)).map((e) => e.id);
  assert.deepEqual(mainIds, [
    "e_sys_create",
    "e_owner_plain",
    "e_owner_mod",
    "e_owner_both",
    "e_mod",
    "e_sys_reset_mod",
    "e_sys_fork",
  ]);

  const allRoleIds = sandbox.getRoleDrawerTimelineItems(chat, "").map((e) => e.id);
  assert.deepEqual(allRoleIds, [
    "e_owner_sub_only",
    "e_owner_both",
    "e_dev",
    "e_qa",
    "e_sys_alloc",
    "e_sys_batch",
    "e_sys_reset_dev",
    "e_sys_wt_dev",
    "e_sys_mr",
  ]);

  const devIds = sandbox.getRoleDrawerTimelineItems(chat, "m_dev").map((e) => e.id);
  assert.deepEqual(devIds, [
    "e_owner_sub_only",
    "e_owner_both",
    "e_dev",
    "e_sys_alloc",
    "e_sys_batch",
    "e_sys_reset_dev",
    "e_sys_wt_dev",
  ]);

  const qaIds = sandbox.getRoleDrawerTimelineItems(chat, "m_qa").map((e) => e.id);
  assert.deepEqual(qaIds, ["e_qa", "e_sys_batch"]);

  // Moderator-only busy filter excludes sub-roles
  const modBusy = Array.from(sandbox.getSortedBusyMembers(chat, { onlyModerator: true, onlyActiveBubble: true }), (m) => m.id);
  assert.deepEqual(modBusy, []);
  chat.members[0].runtime.busy = true;
  const modBusy2 = Array.from(sandbox.getSortedBusyMembers(chat, { onlyModerator: true, onlyActiveBubble: true }), (m) => m.id);
  assert.deepEqual(modBusy2, ["m_mod"]);
});

test("topbar pill state & unread tracking reflect sub-role running and unread visibility", () => {
  const { sandbox, wbStub } = createHelpersSandbox();
  const chat = makeSampleChat();
  sandbox.state.chats.push(chat);

  // Hidden sub-role message triggers unread
  assert.equal(sandbox.markSubRoleUnreadIfHidden(chat, chat.timeline.find((e) => e.id === "e_dev")), true);
  assert.equal(sandbox.markSubRoleUnreadIfHidden(chat, chat.timeline.find((e) => e.id === "e_mod")), false);
  const pill = sandbox.buildTopbarMembersPillState(chat);
  assert.equal(pill.totalCount, 3);
  assert.equal(pill.subBusyCount, 1);
  assert.equal(pill.unreadCount, 1);
  assert.match(pill.title, /1 运行中.*研发·前端.*workbench\.js/);
  assert.match(pill.title, /有新消息.*研发·前端/);

  // Visible in drawer suppresses unread
  wbStub.isViewingRoleMessages = (cid, mid) => cid === "chat_1" && mid === "m_qa";
  assert.equal(sandbox.markSubRoleUnreadIfHidden(chat, chat.timeline.find((e) => e.id === "e_qa")), false);
  assert.equal(sandbox.clearRoleUnread("chat_1", "m_dev"), true);
  assert.equal(sandbox.buildTopbarMembersPillState(chat).unreadCount, 0);

  // Member manage card replaces 只看TA with 看消息 for sub-roles only
  const manageHtml = sandbox.renderCollabMemberDrawerHtml(chat, { embedded: true });
  assert.ok(!manageHtml.includes("只看TA"), "只看TA should be removed");
  assert.ok(!manageHtml.includes("gc-drawer-head"), "embedded mode omits duplicate drawer header");
  assert.equal((manageHtml.match(/data-view-role-messages="/g) || []).length, 2, "only sub-roles get 看消息 button");
});

test("workbench dual-view role messages drawer preserves draft, scroll, live isolation, and routing", async () => {
  const doc = createFakeDocument();
  const wbPane = doc.registerId("workbenchPane", new FakeElement("aside", doc));
  wbPane.classList.add("hidden");
  const primaryPane = doc.registerId("primaryPane", new FakeElement("main", doc));
  primaryPane.innerHTML = `<button class="gc-topbar-members-pill" data-toggle-members><span class="gc-member-count-text">3人</span><span class="status-dot is-running gc-topbar-busy-dot hidden" data-topbar-busy-dot></span><span class="gc-topbar-running-count hidden" data-topbar-running-count></span><span class="status-dot amber gc-topbar-interrupted-dot hidden" data-topbar-interrupted-dot></span><span class="gc-topbar-unread-dot hidden" data-topbar-unread-dot></span></button>`;

  const apiCalls = [];
  const chat = makeSampleChat();
  const { sandbox: h } = createHelpersSandbox();
  h.state.chats.push(chat);
  h.state.activeView = { kind: "chat", id: "chat_1" };
  h.state.splitView = false;

  const windowObj = {
    location: { origin: "http://localhost:18766" },
    addEventListener() {},
    removeEventListener() {},
    localStorage: { getItem: () => null, setItem() {} },
    dispatchEvent() {},
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
  };
  const wbCtx = {
    window: windowObj,
    document: doc,
    Element: FakeElement,
    Event: class { constructor(type) { this.type = type; } },
    CSS: { escape: (s) => String(s) },
    localStorage: windowObj.localStorage,
    requestAnimationFrame: windowObj.requestAnimationFrame,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    URL,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    JSON,
  };
  vm.createContext(wbCtx);
  vm.runInContext(workbenchSrc, wbCtx);

  const wb = windowObj.AgentWorkbench;
  wb.init({
    state: h.state,
    esc: h.esc,
    showToast() {},
    fmtTime: (t) => String(t),
    fmtDateTime: (t) => String(t),
    fmtAgo: () => "",
    fmtShortAgo: () => "",
    fmtDuration: () => "1s",
    fmtBytes: () => "1B",
    shortDirLabel: (p) => String(p || "").split("/").pop() || "",
    renderSafeMarkdown: (s) => `<p>${h.esc(s)}</p>`,
    renderDiffStatHtml: () => "",
    renderCollabMemberDrawerHtml: (c, opts) => h.renderCollabMemberDrawerHtml(c, opts),
    bindCollabMemberDrawer() {},
    getChatSubRoleMembers: (c) => h.getChatSubRoleMembers(c),
    getRoleDrawerTimelineItems: (c, f) => h.getRoleDrawerTimelineItems(c, f),
    getOwnerMessageTargets: (c, ev) => h.getOwnerMessageTargets(c, ev),
    shouldShowInMainTimeline: (c, ev) => h.shouldShowInMainTimeline(c, ev),
    getUnreadSubRoleIds: (c) => h.getUnreadSubRoleIds(c),
    clearRoleUnread: (cid, mid) => h.clearRoleUnread(cid, mid),
    syncAllTopbarMembersPillsForChat: () => {},
    getMemberTooltip: (m) => m.label,
    getMemberInstanceBadge: () => "",
    renderRoleAvatar: () => '<span class="av"></span>',
    normalizeLiveActivityText: (s) => String(s || ""),
    renderLiveMemberBubbleHtml: (c, m, { idPrefix = "gc-live-" } = {}) =>
      `<div class="gc-row-live" id="${idPrefix}${m.id}">${m.label}: ${m.runtime?.lastActivity || ""}</div>`,
    getTargetComposerSettings: () => ({ mode: "auto" }),
    openInviteRoleModal() {},
    upsertChatInState(updated) {
      const idx = h.state.chats.findIndex((c) => c.id === updated.id);
      if (idx >= 0) h.state.chats[idx] = updated;
    },
    async api(url, opts = {}) {
      apiCalls.push({ url, opts, body: opts.body ? JSON.parse(opts.body) : null });
      return { chat };
    },
  });

  // Mark dev unread before opening drawer
  h.state.chatRoleUnread.set("chat_1", new Set(["m_dev"]));

  // Open members tab -> defaults to 角色消息 (messages) view and clears unread
  wb.openTab("chat_1", { kind: "members", title: "群成员" });
  wb.onWorkspaceRendered();
  assert.equal(wb.isViewingRoleMessages("chat_1", "m_dev"), true);
  assert.equal(h.getUnreadSubRoleIds(chat).length, 0);
  const shell = wbPane.querySelector("[data-wb-members-shell]");
  assert.ok(shell, "members shell rendered");
  assert.equal(shell.getAttribute("data-view"), "messages");
  assert.ok(wbPane.querySelector("#wb-role-live-m_dev"), "sub-role live stream renders in drawer");
  assert.ok(!wbPane.querySelector("#wb-role-msg-e_mod"), "moderator messages stay out of drawer");
  assert.ok(wbPane.querySelector("#wb-role-msg-e_dev"), "dev message renders in drawer");

  // Type a draft, scroll away from bottom, trigger SSE chat update -> draft & scroll & input element stay intact
  const inputBefore = wbPane.querySelector("[data-wb-role-input]");
  assert.equal(inputBefore.getAttribute("placeholder"), "发给 @研发·前端...");
  assert.equal(inputBefore.getAttribute("title"), "发给 @研发·前端（Enter 发送，Shift+Enter 换行）");
  const scroller = wbPane.querySelector("[data-wb-role-msg-scroll]");
  inputBefore.value = "草稿内容保留测试";
  inputBefore.dispatchEvent({ type: "input" });
  scroller.scrollHeight = 1000;
  scroller.clientHeight = 300;
  scroller.scrollTop = 120;
  chat.timeline.push({ id: "e_dev_2", kind: "member", ts: 16, sender: { memberId: "m_dev", role: "dev", label: "研发·前端" }, text: "增量消息" });
  wb.onChatUpdated(chat);
  const inputAfter = wbPane.querySelector("[data-wb-role-input]");
  assert.equal(inputAfter, inputBefore, "SSE patch must not recreate textarea DOM node");
  assert.equal(inputAfter.value, "草稿内容保留测试", "draft preserved across SSE update");
  assert.equal(scroller.scrollTop, 120, "user scroll position preserved when scrolled up");
  assert.ok(wbPane.querySelector("#wb-role-msg-e_dev_2"), "incremental message appended in drawer");

  // IME composing Enter must NOT submit
  const postCalls = () => apiCalls.filter((c) => c.opts?.method === "POST" && c.url.endsWith("/messages"));
  inputAfter.dispatchEvent({ type: "keydown", key: "Enter", isComposing: true });
  assert.equal(postCalls().length, 0);

  // Real Enter routes to selected quick target with explicit @label mention
  inputAfter.dispatchEvent({ type: "keydown", key: "Enter", isComposing: false });
  await new Promise((r) => setTimeout(r, 15));
  const msgPosts = postCalls();
  assert.equal(msgPosts.length, 1);
  assert.equal(msgPosts[0].url, "/api/chats/chat_1/messages");
  assert.equal(msgPosts[0].body.text, "@研发·前端 草稿内容保留测试");
  assert.deepEqual([...msgPosts[0].body.mentions], [{ memberId: "m_dev", role: "dev", label: "研发·前端" }]);

  // Switching to single role shows info strip with 打断 when busy and 设置 button jumping to manage
  const devChip = wbPane.querySelector('[data-wb-select-role="m_dev"]');
  devChip.dispatchEvent({ type: "click" });
  const infoStrip = wbPane.querySelector("[data-wb-role-info-strip]");
  assert.ok(!infoStrip.classList.contains("hidden"));
  assert.ok(infoStrip.querySelector('[data-abort-member="m_dev"]'));
  infoStrip.querySelector('[data-wb-role-open-settings="m_dev"]').dispatchEvent({ type: "click" });
  assert.equal(wbPane.querySelector("[data-wb-members-shell]").getAttribute("data-view"), "manage");
  assert.equal(h.state.chatEditingMember.get("chat_1"), "m_dev");

  // Clicking 看消息 in manage view jumps back to messages view for m_qa
  wb.openRoleMessages("chat_1", "m_qa");
  assert.equal(wbPane.querySelector("[data-wb-members-shell]").getAttribute("data-view"), "messages");
  assert.ok(wbPane.querySelector("#wb-role-msg-e_qa"));
  assert.ok(!wbPane.querySelector("#wb-role-msg-e_dev"));

  // Removing all sub-roles hides the orphaned 全部角色 chip bar above the empty state
  chat.members = [chat.members[0]];
  chat.timeline = [chat.timeline[0]];
  wb.onChatUpdated(chat);
  assert.ok(wbPane.querySelector("[data-wb-role-chips-bar]").classList.contains("hidden"));
  assert.ok(wbPane.querySelector("[data-wb-role-empty]"));
  assert.equal(wbPane.querySelector("[data-wb-role-input]").disabled, true);
});

test("empty sub-role state and CSS satisfy Calm Monochrome rules", () => {
  const newCssStart = workbenchCss.indexOf("/* ==================== Dual-View Members & Role Messages Drawer");
  assert.ok(newCssStart >= 0, "new drawer CSS section present");
  const drawerCss = workbenchCss.slice(newCssStart);
  const mobileCss = fs.readFileSync(path.join(ROOT, "src/ui/mobile.css"), "utf8");
  assert.ok(!/border-left\s*:\s*[2-9]px\s+solid/i.test(drawerCss), "no colored left thick border");
  assert.ok(!/dashed/i.test(drawerCss), "no dashed empty state border");
  assert.ok(!/animation\s*:/i.test(drawerCss), "no pulse/glow/spinner animation in drawer CSS");
  assert.ok(!/gc-member-filter-bar/.test(appSrc), "old gc-member-filter-bar removed from app.js");
  assert.ok(!/gc-member-filter-bar/.test(stylesCss), "old gc-member-filter-bar CSS removed from styles.css");
  assert.match(mobileCss, /\.wb-role-input\s*\{[^}]*font-size:\s*16px;[^}]*min-height:\s*38px;[^}]*padding:\s*7px 10px;[^}]*line-height:\s*1\.4;/s);
  assert.match(mobileCss, /\.wb-role-send-btn\s*\{[^}]*min-height:\s*38px;[^}]*height:\s*38px;/s);
  assert.ok(/window\.AgentWorkbench\.openRoleMessages\(chat\.id,\s*subMentionTarget\.memberId\)/.test(appSrc), "main composer @subrole auto-opens role drawer");
  assert.ok(!/gc-topbar-unread-dot/.test(stylesCss) ? false : !/animation\s*:/i.test(stylesCss.slice(stylesCss.indexOf(".gc-topbar-unread-dot"), stylesCss.indexOf(".gc-topbar-unread-dot") + 200)), "unread dot has no animation");
});

test("single-role view uses flatMainStream, unified T3 Composer, isolated draftKey, docks, compact, model patch, and Calm Monochrome CSS", async () => {
  const roleChatSrc = fs.readFileSync(path.join(ROOT, "src/ui/modules/role-chat-view.js"), "utf8");
  const roleChatCss = fs.readFileSync(path.join(ROOT, "src/ui/modules/role-chat-view.css"), "utf8");
  const indexHtml = fs.readFileSync(path.join(ROOT, "src/ui/index.html"), "utf8");
  const permDockSrc = fs.readFileSync(path.join(ROOT, "src/ui/permission-dock.js"), "utf8");
  const auqSrc = fs.readFileSync(path.join(ROOT, "src/ui/ask-user-question.js"), "utf8");
  const selCommentSrc = fs.readFileSync(path.join(ROOT, "src/ui/selection-comment.js"), "utf8");
  const traySrc = fs.readFileSync(path.join(ROOT, "src/ui/modules/queued-messages-tray.js"), "utf8");
  const mobileCss = fs.readFileSync(path.join(ROOT, "src/ui/mobile.css"), "utf8");

  // 1. Asset registration order & Calm Monochrome CSS guardrails
  assert.ok(indexHtml.indexOf('/modules/role-chat-view.css') > indexHtml.indexOf('/modules/queued-messages-tray.css'));
  assert.ok(indexHtml.indexOf('/modules/role-chat-view.css') < indexHtml.indexOf('/mobile.css'));
  assert.ok(indexHtml.indexOf('/modules/role-chat-view.js') < indexHtml.indexOf('/workbench.js'));
  for (const [label, css] of [["role-chat-view.css", roleChatCss], ["mobile.css", mobileCss.slice(mobileCss.indexOf("Single-role drawer flat stream"))]]) {
    assert.ok(!/border-left\s*:\s*[2-9]px\s+solid/i.test(css), `${label}: no thick colored left border`);
    assert.ok(!/dashed/i.test(css), `${label}: no dashed border`);
    assert.ok(!/animation\s*:/i.test(css), `${label}: no animation/pulse/spinner`);
  }
  assert.match(workbenchCss, /\.wb-role-msg-scroll \.gc-bubble-worker:not\(\.is-flat\)/, "legacy card styles must not override .is-flat");
  assert.match(workbenchCss, /#workbenchPane textarea:not\(\.composer-textarea\):focus/, "textarea focus ring must not pollute T3 composer");
  assert.match(selCommentSrc, /startScroll\.closest\("\.wb-role-msg-view"\)/, "selection-comment resolves single-role view pane");
  assert.match(traySrc, /!ctx\.supportsAttachments && ctx\.scope !== "main"/, "tray respects single-role attachment support");

  // 2. clearComposerDraft/restoreComposerDraftIfEmpty isolate chat:c1:member:m1 from main chat controller
  const draftHelperSrc = appSrc.slice(appSrc.indexOf("function clearComposerDraft("), appSrc.indexOf("function syncComposerSendStateForDraft("));
  assert.match(draftHelperSrc, /isMain = !key \|\| key === `chat:\$\{cid\}`/);
  assert.match(draftHelperSrc, /isMain && cid \? state\.chatComposerCtrls\.get\(cid\) : null/);

  // 3. Full interactive single-role Workbench harness with mocked T3 Composer, ContextMeter, PermissionDock, AUQ & QueueTray
  const doc = createFakeDocument();
  const wbPane = doc.registerId("workbenchPane", new FakeElement("aside", doc));
  wbPane.classList.add("hidden");
  const apiCalls = [];
  const chat = makeSampleChat();
  chat.members.push({
    id: "m_gw",
    role: "mr_review",
    engine: "mr_gateway",
    label: "MR评审",
    status: "active",
    runtime: { busy: false },
    mr: { mrId: 99, repoName: "demo", autoMerge: false },
  });
  chat.members[1].effectiveModel = "claude-sonnet-4-5";
  chat.members[1].provider = "claude";
  chat.members[1].mode = "auto";
  chat.members[1].runtime.liveStreamingText = "初始流式正文";
  chat.members[1].runtime.liveThinkingText = "初始思考";
  chat.members[1].runtime.liveStreamSeq = 1;
  chat.members[1].runtime.usage = { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, contextTokens: 1200, contextWindowMax: 200000, contextUsagePct: 0.6 };
  chat.members[1].runtime.pendingCount = 1;
  chat.members[1].runtime.pendingJobs = [{ id: "q1", index: 0, fromLabel: "我", snippet: "排队任务", delivery: "queue", pendingOwnerMessage: true }];
  chat.pendingPermissions = [
    { id: "p_dev", chatId: "chat_1", memberId: "m_dev", memberLabel: "研发·前端", command: "rm -rf dist", riskLevel: "high", status: "pending" },
    { id: "p_qa", chatId: "chat_1", memberId: "m_qa", memberLabel: "测试", command: "curl x", riskLevel: "medium", status: "pending" },
  ];
  chat.pendingQuestions = [
    { id: "q_dev", chatId: "chat_1", memberId: "m_dev", memberLabel: "研发·前端", questions: [{ id: "qq1", question: "选方案?", options: [{ id: "a", label: "A" }] }] },
    { id: "q_qa", chatId: "chat_1", memberId: "m_qa", memberLabel: "测试", questions: [{ id: "qq2", question: "测环境?", options: [{ id: "b", label: "B" }] }] },
  ];

  const state = {
    chats: [chat],
    activeView: { kind: "chat", id: "chat_1" },
    splitView: false,
    config: { agent: { model: "gemini-2.5-pro" } },
    drafts: new Map([["chat:chat_1", "主对话草稿"]]),
    draftAttachments: new Map(),
    chatEditingMember: new Map(),
    chatRoleUnread: new Map(),
    chatNextStepRunning: new Map(),
    chatNextStepExecuted: new Map(),
    workGroupState: new Map(),
    liveStepsCollapsed: new Set(),
    openQueuePopover: null,
  };
  const draftContexts = new Map();
  const selectionComments = new Map();
  const livePatchCalls = [];
  const composerMounts = [];
  const liveRenderCalls = [];
  let modelUpdateHandler = null;
  let compactCalls = 0;

  const windowObj = {
    location: { origin: "http://localhost:18766" },
    addEventListener() {},
    removeEventListener() {},
    localStorage: { getItem: () => null, setItem() {} },
    dispatchEvent() {},
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    WorkbenchComposerPro: {
      getDraftContexts: (dk) => draftContexts.get(dk) || [],
      addDraftContext: (dk, c) => { draftContexts.set(dk, [...(draftContexts.get(dk) || []), c]); },
      clearDraftContexts: (dk) => draftContexts.delete(dk),
      getDeliveryMode: () => "queue",
      renderBusyDeliveryPillHtml: () => '<button class="cp-deliv-pill">排队中</button>',
    },
    WorkbenchComposerSnippets: { saveDraft() {}, clearDraft() {} },
    WorkbenchSelectionComment: {
      hasDraftComments: (dk) => (selectionComments.get(dk) || []).length > 0,
      getDraftComments: (dk) => selectionComments.get(dk) || [],
      setDraftComments: (dk, list) => selectionComments.set(dk, [...list]),
      syncComposerComments() {},
      consumeDraftCommentsForSend: (dk, text) => {
        const items = selectionComments.get(dk) || [];
        selectionComments.delete(dk);
        return items.length ? `${items.map((x) => `> 「${x.quote}」`).join("\n\n")}${text ? `\n\n${text}` : ""}` : text;
      },
    },
    WorkbenchContextMeter: {
      renderHtml: (usage, opts) => `<div data-ctx-rendered="${opts.memberId}" data-ctx-pct="${usage.contextUsagePct}"><button data-ctx-action="compact" data-ctx-member-id="${opts.memberId}">压缩</button></div>`,
      bindEvents: (host, { onCompact }) => {
        const btn = host.querySelector('[data-ctx-action="compact"]');
        if (btn && !btn.dataset.boundCtx) {
          btn.dataset.boundCtx = "1";
          btn.addEventListener("click", () => { compactCalls++; onCompact?.({ chatId: "chat_1" }); });
        }
      },
    },
  };
  const ctx = {
    window: windowObj,
    document: doc,
    Element: FakeElement,
    Event: class { constructor(type) { this.type = type; } },
    CSS: { escape: (s) => String(s) },
    localStorage: windowObj.localStorage,
    requestAnimationFrame: windowObj.requestAnimationFrame,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    URL, Date, Math, Map, Set, Array, Object, String, Number, Boolean, RegExp, JSON,
  };
  vm.createContext(ctx);
  vm.runInContext(permDockSrc, ctx);
  vm.runInContext(auqSrc, ctx);
  vm.runInContext(traySrc, ctx);
  vm.runInContext(roleChatSrc, ctx);
  vm.runInContext(workbenchSrc, ctx);

  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const wb = windowObj.AgentWorkbench;
  wb.init({
    state,
    esc,
    SVG: new Proxy({}, { get: () => "<svg/>" }),
    MODE_META: { auto: { label: "Auto" }, plan: { label: "Plan" } },
    EFFORT_LABELS: { high: "High" },
    PERMISSION_MODE_OPTIONS: [{ value: "safe_auto", label: "安全自动", title: "安全自动" }],
    showToast() {},
    fmtTime: (t) => String(t),
    fmtDateTime: (t) => String(t),
    fmtAgo: () => "",
    fmtShortAgo: () => "",
    fmtDuration: () => "1s",
    fmtBytes: () => "1B",
    shortDirLabel: (p) => String(p || "").split("/").pop() || "",
    renderSafeMarkdown: (s) => `<p>${esc(s)}</p>`,
    renderDiffStatHtml: () => "",
    renderCollabMemberDrawerHtml: () => "<div>manage</div>",
    bindCollabMemberDrawer() {},
    getChatSubRoleMembers: (c) => (c.members || []).filter((m) => m.role && m.role !== "moderator"),
    getRoleDrawerTimelineItems: (c, f) => (c.timeline || []).filter((e) => e.kind === "member" && (!f || e.sender?.memberId === f) && e.sender?.role !== "moderator"),
    getUnreadSubRoleIds: () => [],
    clearRoleUnread: () => false,
    syncAllTopbarMembersPillsForChat() {},
    getMemberTooltip: (m) => m.label,
    getMemberInstanceBadge: () => "",
    renderRoleAvatar: () => '<span class="av"></span>',
    normalizeLiveActivityText: (s) => String(s || ""),
    normalizeCliProviderId: (p) => String(p || "agy"),
    formatProviderModelDisplay: (p, m) => `${p}:${m}`,
    describeActiveModel: () => ({ contextWindowMax: 200000 }),
    resolveChatPermissionMode: () => "safe_auto",
    setChatPermissionMode: async () => {},
    makeClientRequestId: () => "req_fixed_1",
    getDraftAttachments: (dk) => state.draftAttachments.get(dk) || [],
    setDraftAttachments: (dk, list) => { if (!list?.length) state.draftAttachments.delete(dk); else state.draftAttachments.set(dk, list); },
    syncComposerSendStateForDraft() {},
    autoResizeTextarea() {},
    renderCollabTimelineItemsHtml: ({ items, flatMainStream }) => ({
      html: items.map((e) => `<article class="gc-row${flatMainStream ? " gc-row-flat" : ""}" id="wb-role-msg-${esc(e.id)}" data-msg-id="${esc(e.id)}"><div class="gc-bubble gc-bubble-worker${flatMainStream ? " is-flat" : ""}"><p>${esc(e.text)}</p></div>${flatMainStream ? `<button data-quote-id="${esc(e.id)}" data-quote-author="${esc(e.sender?.label || "研发")}" data-quote-role="${esc(e.sender?.role || "dev")}" data-quote-sender-id="${esc(e.sender?.memberId || "")}" data-quote-snippet="${esc(e.text)}">引用</button>` : ""}</article>`).join(""),
      lastTs: items.length ? Number(items[items.length - 1]?.ts || 0) : 0,
      lastSenderId: items.length ? items[items.length - 1]?.sender?.memberId || "" : "",
      lastKind: items.length ? items[items.length - 1]?.kind || "" : "",
    }),
    renderLiveMemberBubbleHtml: (_c, m, opts = {}) => {
      liveRenderCalls.push({ id: m.id, opts });
      return `<div class="gc-row gc-row-live${opts.flatMainStream ? " gc-row-live-flat" : ""}" id="${opts.idPrefix || "gc-live-"}${esc(m.id)}"><span data-stream-text>${esc(m.runtime?.liveStreamingText || "")}</span></div>`;
    },
    patchFlatLiveMemberElement: (el, _cContainer, _c, m, opts = {}) => {
      livePatchCalls.push({ id: el.id, memberId: m.id, isParallel: opts.isParallel, text: m.runtime?.liveStreamingText || "" });
      const st = el.querySelector("[data-stream-text]");
      if (st) st.textContent = m.runtime?.liveStreamingText || "";
      return { patched: true, dirty: true };
    },
    renderT3ComposerHtml: (opts) => {
      composerMounts.push(opts);
      return `<div class="composer-dock t3-dock"><div class="composer-container t3-composer-container ${opts.containerClass || ""}">${opts.permissionDockHostHtml || ""}${opts.askQuestionHostHtml || ""}${opts.showQueueTray ? '<div class="composer-queue-tray hidden" data-composer-queue-tray></div>' : ""}${opts.replyBarHtml || ""}<div class="composer-box t3-composer-box" data-t3-box><div class="t3-attach-strip hidden" data-t3-attach-strip></div><textarea class="composer-textarea" data-composer-input data-draft-key="${esc(opts.draftKey)}" placeholder="${esc(opts.placeholder)}"></textarea>${opts.showModelControls ? '<button data-t3-model-btn>model</button>' : ""}${opts.allowStop ? '<button class="t3-inline-stop" data-t3-inline-stop>stop</button>' : ""}<button class="send-circle-btn" ${opts.sendBtnAttr}>send</button></div><div class="t3-subfooter">${opts.subfooterLeftHtml || ""}</div></div></div>`;
    },
    bindT3Composer: (mountEl, opts) => {
      modelUpdateHandler = opts.onUpdateSettings;
      const ctrl = {
        closePopovers() {}, refreshAttachments() {}, refreshComposerPro() {}, syncExpandBtnVisibility() {},
        syncSendState() {}, syncModelSettings(s) { mountEl._lastModelSync = s; }, stopVoice() {}, cancelVoiceRefine() {},
        handleSubmit: () => opts.onSend?.(),
      };
      mountEl.querySelector("[data-composer-input]")?.addEventListener("input", () => opts.onInputChange?.());
      mountEl.querySelector("[data-t3-inline-stop]")?.addEventListener("click", () => opts.onAbort?.());
      return ctrl;
    },
    performMemberAbort: async (cid, mid, opts) => { apiCalls.push({ url: `/abort/${cid}/${mid}`, opts: { method: "POST" }, body: opts }); },
    performClearMemberQueue: async () => {},
    upsertChatInState(updated) { const i = state.chats.findIndex((c) => c.id === updated.id); if (i >= 0) state.chats[i] = updated; },
    async api(url, opts = {}) {
      apiCalls.push({ url, opts, body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, chat };
    },
  });

  // Open single role m_dev -> flatMainStream + T3 Composer + isolated draftKey + member-filtered docks + compact
  wb.openRoleMessages("chat_1", "m_dev");
  wb.onWorkspaceRendered();
  const singleView = wbPane.querySelector('[data-wb-role-mode="single"]');
  assert.ok(singleView, "single-role shell rendered");
  assert.ok(wbPane.querySelector(".chat-scroll.wb-role-single-scroll"), "uses .chat-scroll");
  assert.ok(wbPane.querySelector(".chat-column.gc-column.gc-main-flat"), "uses .gc-main-flat");
  assert.equal(composerMounts[0].draftKey, "chat:chat_1:member:m_dev");
  assert.equal(composerMounts[0].showModelControls, true);
  assert.equal(composerMounts[0].allowAttachments, true);
  assert.equal(liveRenderCalls[0].opts.isParallel, false);
  assert.equal(liveRenderCalls[0].opts.idPrefix, "wb-role-live-");
  assert.equal(liveRenderCalls[0].opts.flatMainStream, true);

  // Docks filtered to m_dev only (never leak m_qa)
  assert.ok(wbPane.querySelector("[data-permission-dock-host]").innerHTML.includes("rm -rf dist"));
  assert.ok(!wbPane.querySelector("[data-permission-dock-host]").innerHTML.includes("curl x"));
  assert.ok(wbPane.querySelector("[data-ask-user-question-host]").innerHTML.includes("选方案?"));
  assert.ok(!wbPane.querySelector("[data-ask-user-question-host]").innerHTML.includes("测环境?"));

  // Queue tray embedded inside .t3-composer-container
  assert.ok(wbPane.querySelector("[data-composer-queue-tray]").innerHTML.includes("排队任务"));

  // Context meter uses m_dev usage & triggers compact with { memberId: "m_dev" }
  assert.ok(wbPane.querySelector('[data-ctx-rendered="m_dev"]'));
  wbPane.querySelector('[data-ctx-action="compact"]').dispatchEvent({ type: "click" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(compactCalls, 1);
  const compactCall = apiCalls.find((c) => c.url === "/api/chats/chat_1/compact");
  assert.deepEqual({ ...compactCall.body }, { memberId: "m_dev" });

  // Model update PATCHes /api/chats/:chatId/members/:memberId
  await modelUpdateHandler({ provider: "codex", model: "gpt-5-codex", effort: "high" });
  const patchCall = apiCalls.find((c) => c.opts.method === "PATCH" && c.url === "/api/chats/chat_1/members/m_dev");
  assert.deepEqual({ ...patchCall.body }, { provider: "codex", model: "gpt-5-codex", effort: "high" });

  // Draft isolation & SSE non-destructive update + in-place live stream patch
  const devInput = wbPane.querySelector("[data-composer-input]");
  devInput.value = "研发专属草稿";
  devInput.dispatchEvent({ type: "input" });
  assert.equal(state.drafts.get("chat:chat_1"), "主对话草稿", "main chat draft untouched");
  assert.equal(state.drafts.get("chat:chat_1:member:m_dev"), "研发专属草稿");

  chat.members[1].runtime.liveStreamingText = "增量流式更新";
  chat.members[1].runtime.liveStreamSeq = 2;
  assert.equal(wb.isViewingSingleRole("chat_1", "m_dev"), true);
  assert.equal(wb.flushRoleStream("chat_1", "m_dev", { patchProse: true }), true);
  assert.equal(wbPane.querySelector("[data-composer-input]"), devInput, "live patch never rebuilds composer DOM");
  assert.equal(livePatchCalls.length, 1);
  assert.equal(livePatchCalls[0].isParallel, false);
  assert.equal(livePatchCalls[0].text, "增量流式更新");
  wb.onChatUpdated(chat);
  assert.equal(wbPane.querySelector("[data-composer-input]"), devInput, "SSE onChatUpdated never rebuilds composer DOM");

  // Quote reply bar + send carries mentions, attachments, composerContexts, replyTo, requestId, mode, delivery, interrupt
  wbPane.querySelector('[data-quote-id="e_dev"]').dispatchEvent({ type: "click" });
  assert.ok(wbPane.querySelector("[data-reply-bar]"), "quote click opens reply bar");
  state.draftAttachments.set("chat:chat_1:member:m_dev", [{ id: "att_1", name: "a.png", localText: "drop" }]);
  draftContexts.set("chat:chat_1:member:m_dev", [{ id: "ctx_1", label: "diff" }]);
  wbPane.querySelector("[data-send-role-chat]").dispatchEvent({ type: "click" });
  await new Promise((r) => setTimeout(r, 15));
  const msgPost = apiCalls.find((c) => c.opts.method === "POST" && c.url === "/api/chats/chat_1/messages");
  assert.equal(msgPost.body.text, "@研发·前端 研发专属草稿");
  assert.deepEqual([...msgPost.body.mentions], [{ memberId: "m_dev", role: "dev", label: "研发·前端" }]);
  assert.equal(msgPost.body.replyTo.id, "e_dev");
  assert.equal(msgPost.body.requestId, "req_fixed_1");
  assert.equal(msgPost.body.attachments[0].id, "att_1");
  assert.equal(msgPost.body.attachments[0].localText, undefined);
  assert.equal(msgPost.body.composerContexts[0].id, "ctx_1");
  assert.equal(msgPost.body.delivery, "queue");
  assert.equal(msgPost.body.interrupt, false);
  assert.equal(msgPost.body.mode, "auto");
  assert.equal(wbPane.querySelector("[data-reply-bar]"), null, "reply bar cleared after send");

  // Pure attachment + comment send succeeds without text
  selectionComments.set("chat:chat_1:member:m_dev", [{ id: "sc1", quote: "选中段落" }]);
  wbPane.querySelector("[data-send-role-chat]").dispatchEvent({ type: "click" });
  await new Promise((r) => setTimeout(r, 15));
  const commentPost = apiCalls.filter((c) => c.opts.method === "POST" && c.url === "/api/chats/chat_1/messages")[1];
  assert.equal(commentPost.body.text, "@研发·前端\n\n> 「选中段落」");

  // Switching to m_qa isolates draftKey and docks; mr_gateway hides model switch & context meter
  state.drafts.set("chat:chat_1:member:m_qa", "测试草稿");
  wbPane.querySelector('[data-wb-select-role="m_qa"]').dispatchEvent({ type: "click" });
  assert.equal(wbPane.querySelector("[data-composer-input]").value, "测试草稿");
  assert.ok(wbPane.querySelector("[data-permission-dock-host]").innerHTML.includes("curl x"));
  assert.ok(!wbPane.querySelector("[data-permission-dock-host]").innerHTML.includes("rm -rf dist"));
  assert.ok(wbPane.querySelector("[data-ask-user-question-host]").innerHTML.includes("测环境?"));

  wbPane.querySelector('[data-wb-select-role="m_gw"]').dispatchEvent({ type: "click" });
  assert.equal(wbPane.querySelector("[data-t3-model-btn]"), null, "mr_gateway hides model switcher");
  assert.equal(wbPane.querySelector("[data-context-meter-host]"), null, "mr_gateway hides context meter");

  // Switching back to 全部角色 restores legacy quick input cleanly
  wbPane.querySelector('[data-wb-select-role=""]').dispatchEvent({ type: "click" });
  assert.equal(wbPane.querySelector('[data-wb-role-mode="all"]') !== null, true);
  assert.ok(wbPane.querySelector("[data-wb-role-input]"), "all-roles quick input restored");

  // Selection comment resolves single-role .wb-role-msg-view pane & draftKey cleanly
  vm.runInContext(selCommentSrc, ctx);
  const scFakePane = doc.createElement("div");
  scFakePane.className = "wb-role-msg-view is-single-role";
  scFakePane.innerHTML = `<div class="chat-scroll"><div class="prose"><p>hello</p></div></div><textarea data-composer-input data-draft-key="chat:chat_1:member:m_dev"></textarea>`;
  assert.equal(windowObj.WorkbenchSelectionComment._internal.extractDraftKeyFromPane(scFakePane, scFakePane.querySelector(".prose")), "chat:chat_1:member:m_dev");
});

test("QA regressions: cross-panel Escape guard, popover reset, VERSIONED_UI_ASSETS, idle queue deliveryMode, mobile shrink, and dark var(--canvas)", async () => {
  const roleChatSrc = fs.readFileSync(path.join(ROOT, "src/ui/modules/role-chat-view.js"), "utf8");
  const roleChatCss = fs.readFileSync(path.join(ROOT, "src/ui/modules/role-chat-view.css"), "utf8");
  const auqSrc = fs.readFileSync(path.join(ROOT, "src/ui/ask-user-question.js"), "utf8");
  const adminServerSrc = fs.readFileSync(path.join(ROOT, "src/admin-server.mjs"), "utf8");
  const mobileCss = fs.readFileSync(path.join(ROOT, "src/ui/mobile.css"), "utf8");

  // 1. Cross-panel Escape: document-level popover blocks AUQ, and focus in .wb-role-msg-view never collapses main AUQ card
  const doc = createFakeDocument();
  const docListeners = new Map();
  doc.addEventListener = (t, fn) => { if (!docListeners.has(t)) docListeners.set(t, []); docListeners.get(t).push(fn); };
  doc.removeEventListener = () => {};
  const mainSlot = doc.registerId("primaryPane", new FakeElement("div", doc));
  mainSlot.className = "pane-slot";
  mainSlot.innerHTML = '<div class="auq-dock-host hidden" data-ask-user-question-host></div>';
  const mainHost = mainSlot.querySelector("[data-ask-user-question-host]");
  const wbPane = doc.registerId("workbenchPane", new FakeElement("aside", doc));
  wbPane.className = "wb-shell";
  wbPane.innerHTML = '<div class="wb-role-msg-view is-single-role"><div class="t3-composer-container"><div class="t3-popover hidden" data-t3-popover></div><button data-t3-plus-btn>+</button></div></div>';
  const wbPlus = wbPane.querySelector("[data-t3-plus-btn]");
  const wbPop = wbPane.querySelector("[data-t3-popover]");
  const auqWin = { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout };
  const auqCtx = { window: auqWin, document: doc, Element: FakeElement, setTimeout, clearTimeout, Date, Math, Map, Set, Array, Object, String, Number, Boolean, RegExp, JSON };
  vm.createContext(auqCtx);
  vm.runInContext(auqSrc, auqCtx);
  auqWin.WorkbenchAskUserQuestion.syncHost(mainHost, {
    id: "chat_1",
    pendingQuestions: [{ id: "q1", chatId: "chat_1", memberId: "m_mod", memberLabel: "主管理", questions: [{ id: "qq1", question: "继续吗?", options: [{ id: "y", label: "是" }] }] }],
  });
  assert.ok(mainHost.querySelector("[data-auq-card]"), "main AUQ card starts expanded");

  const fireDocEsc = () => {
    const ev = { key: "Escape", defaultPrevented: false, metaKey: false, ctrlKey: false, altKey: false, isComposing: false, keyCode: 27, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
    for (const fn of docListeners.get("keydown") || []) fn(ev);
    return ev;
  };
  // Focus in single-role drawer (even with popover hidden) must NOT collapse main chat's single AUQ card
  doc.activeElement = wbPlus;
  const evFocus = fireDocEsc();
  assert.equal(evFocus.defaultPrevented, false);
  assert.ok(mainHost.querySelector("[data-auq-card]"), "main AUQ card remains expanded when focus is in role drawer");
  // Document-level open [data-t3-popover] blocks AUQ even when activeElement is null
  doc.activeElement = null;
  wbPop.classList.remove("hidden");
  const evPop = fireDocEsc();
  assert.equal(evPop.defaultPrevented, false);
  assert.ok(mainHost.querySelector("[data-auq-card]"), "main AUQ card remains expanded while drawer popover is open");
  // Global Escape in app.js resets trigger active & aria-expanded="false"
  assert.match(appSrc, /\[data-t3-plus-btn\]\.active,\s*\[data-cp-perm-btn\]\.active,\s*\[data-t3-model-btn\]\.active/);

  // 2. Mobile 390px toolbar shrink, spacing, overflow & info-strip ellipsis
  assert.match(roleChatCss, /\.wb-role-t3-mount \.t3-model-pill\s*\{[^}]*flex:\s*0 1 auto;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
  assert.match(roleChatCss, /\.wb-role-t3-mount \.cp-perm-trigger\s*\{[^}]*flex:\s*0 0 auto;[^}]*white-space:\s*nowrap;/s);
  assert.match(roleChatCss, /\.wb-role-msg-view\.is-single-role\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;[^}]*overflow-x:\s*hidden;/s);
  assert.match(workbenchCss, /\.wb-role-info-meta\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
  assert.match(workbenchCss, /\.wb-role-info-act\s*\{[^}]*flex:\s*1 1 0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
  assert.match(mobileCss, /\.wb-role-t3-mount \.cp-perm-trigger\s*\{[^}]*flex:\s*0 0 auto;/);

  // 3. VERSIONED_UI_ASSETS includes role-chat-view.{css,js}
  assert.match(adminServerSrc, /name:\s*"modules\/role-chat-view\.css"/);
  assert.match(adminServerSrc, /name:\s*"modules\/role-chat-view\.js"/);

  // 4. Idle + pendingCount > 0 with global deliveryMode="steer" sends queue & interrupt:false (matches hidden delivery pill)
  const sentBodies = [];
  const doc2 = createFakeDocument();
  const stageEl = doc2.createElement("div");
  const idleQueuedMember = { id: "m_dev", role: "dev", label: "研发·前端", engine: "agy", mode: "auto", runtime: { busy: false, inTurn: false, pendingCount: 2, pendingJobs: [] } };
  const c2 = { id: "c2", members: [idleQueuedMember], timeline: [] };
  const win2 = {
    location: { origin: "http://localhost:18766" }, setTimeout, clearTimeout,
    WorkbenchComposerPro: { getDeliveryMode: () => "steer", getDraftContexts: () => [], clearDraftContexts() {} },
    WorkbenchComposerSnippets: { saveDraft() {}, clearDraft() {} },
    WorkbenchSelectionComment: { hasDraftComments: () => false },
  };
  const ctx2 = { window: win2, document: doc2, Element: FakeElement, CSS: { escape: (s) => String(s) }, setTimeout, clearTimeout, Date, Math, Map, Set, Array, Object, String, Number, Boolean, RegExp, JSON };
  vm.createContext(ctx2);
  vm.runInContext(roleChatSrc, ctx2);
  stageEl.innerHTML = win2.WorkbenchRoleChatView.buildShellHtml(c2, idleQueuedMember, { esc: (s) => String(s) });
  win2.WorkbenchRoleChatView.mountComposer(stageEl, c2, idleQueuedMember, {
    state: { chats: [c2], drafts: new Map([["chat:c2:member:m_dev", "排队测试"]]) },
    esc: (s) => String(s), SVG: {}, MODE_META: { auto: { label: "Auto" } },
    getDraftAttachments: () => [], setDraftAttachments() {}, syncComposerSendStateForDraft() {}, autoResizeTextarea() {},
    showToast() {}, upsertChatInState() {}, makeClientRequestId: () => "r_idle_q",
    renderT3ComposerHtml: (o) => `<div class="t3-composer-container"><div data-t3-box><textarea data-composer-input data-draft-key="${o.draftKey}"></textarea><button class="send-circle-btn" ${o.sendBtnAttr}>send</button></div></div>`,
    bindT3Composer: (el, o) => { el._o = o; return { closePopovers() {}, refreshAttachments() {}, refreshComposerPro() {}, syncExpandBtnVisibility() {}, syncSendState() {}, syncModelSettings() {}, stopVoice() {}, cancelVoiceRefine() {}, handleSubmit: () => o.onSend() }; },
    api: async (_url, opts) => { sentBodies.push(JSON.parse(opts.body)); return { ok: true, chat: c2 }; },
  });
  stageEl.querySelector("[data-send-role-chat]").dispatchEvent({ type: "click" });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].delivery, "queue", "idle member with pendingCount>0 must send queue even when global deliveryMode=steer");
  assert.equal(sentBodies[0].interrupt, false, "idle member with pendingCount>0 must not send interrupt:true");

  // 5. Dark theme & main-chat visual token alignment
  const darkSection = roleChatCss.slice(roleChatCss.indexOf("/* Dark theme balance"));
  assert.ok(darkSection.includes("var(--canvas)"), "dark mode uses var(--canvas)");
  assert.ok(!darkSection.includes("var(--surface)"), "dark mode must not diverge to var(--surface)");
  assert.match(roleChatCss, /\.wb-role-single-scroll \.prose\s*\{[^}]*font-size:\s*15px;[^}]*line-height:\s*1\.68;/s);
  assert.match(roleChatCss, /\.wb-role-single-scroll \.gc-bubble-owner\s*\{[^}]*border-radius:\s*20px;/s);
  assert.match(roleChatCss, /#workbenchPane \.wb-role-t3-mount \.t3-composer-box\s*\{[^}]*border-radius:\s*24px;/s);
});
