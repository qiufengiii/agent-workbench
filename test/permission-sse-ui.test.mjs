import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");
const appSrc = fs.readFileSync(path.join(ROOT, "src/ui/app.js"), "utf8");
const roleChatSrc = fs.readFileSync(path.join(ROOT, "src/ui/modules/role-chat-view.js"), "utf8");
const permDockSrc = fs.readFileSync(path.join(ROOT, "src/ui/permission-dock.js"), "utf8");

function countLines(text) {
  const parts = String(text ?? "").split(/\r?\n/);
  return String(text ?? "").endsWith("\n") ? parts.length - 1 : parts.length;
}

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `Missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end > start, `Missing end marker after ${startMarker}: ${endMarker}`);
  return src.slice(start, end);
}

class FakeClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  syncFromAttr(v) {
    this.set = new Set(String(v || "").split(/\s+/).filter(Boolean));
  }
  syncToAttr() {
    this.el._attrs.set("class", [...this.set].join(" "));
  }
  add(...names) {
    for (const n of names) if (n) this.set.add(n);
    this.syncToAttr();
  }
  remove(...names) {
    for (const n of names) this.set.delete(n);
    this.syncToAttr();
  }
  toggle(name, force) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(name);
    if (next) this.set.add(name);
    else this.set.delete(name);
    this.syncToAttr();
    return next;
  }
  contains(name) {
    return this.set.has(name);
  }
}

class FakeElement {
  constructor(tag = "div") {
    this.tagName = String(tag).toUpperCase();
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this._attrs = new Map();
    this._listeners = new Map();
    this._html = "";
    this._text = "";
    this.classList = new FakeClassList(this);
    this.dataset = new Proxy(
      {},
      {
        get: (_t, key) => this._attrs.get(`data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`),
        set: (_t, key, val) => {
          this._attrs.set(`data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`, String(val));
          return true;
        },
      },
    );
  }
  get innerHTML() {
    return this._html;
  }
  set innerHTML(val) {
    this._html = String(val ?? "");
    this.children = parseMiniHtml(this._html, this);
    this._text = this._html.replace(/<[^>]*>/g, "");
  }
  get textContent() {
    return this.children.length ? this.children.map((c) => c.textContent).join("") : this._text;
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v ?? "");
    this._html = this._text;
  }
  setAttribute(k, v) {
    const key = String(k);
    const val = String(v ?? "");
    this._attrs.set(key, val);
    if (key === "class") this.classList.syncFromAttr(val);
  }
  getAttribute(k) {
    return this._attrs.has(String(k)) ? this._attrs.get(String(k)) : null;
  }
  hasAttribute(k) {
    return this._attrs.has(String(k));
  }
  matches(selector) {
    return selector.split(",").map((s) => s.trim()).filter(Boolean).some((sel) => {
      let rest = sel;
      const tag = rest.match(/^[a-zA-Z0-9_-]+/);
      if (tag) {
        if (this.tagName !== tag[0].toUpperCase()) return false;
        rest = rest.slice(tag[0].length);
      }
      const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
      let m;
      while ((m = attrRe.exec(rest))) {
        if (!this.hasAttribute(m[1])) return false;
        if (m[2] !== undefined && this.getAttribute(m[1]) !== m[2]) return false;
      }
      rest = rest.replace(attrRe, "");
      const clsRe = /\.([a-zA-Z0-9_-]+)/g;
      while ((m = clsRe.exec(rest))) {
        if (!this.classList.contains(m[1])) return false;
      }
      return true;
    });
  }
  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(sel)) return cur;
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
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const ch of n.children) {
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
  click() {
    const ev = { type: "click", target: this };
    let cur = this;
    while (cur) {
      for (const fn of cur._listeners.get("click") || []) fn.call(cur, ev);
      cur = cur.parentNode;
    }
  }
}

function parseMiniHtml(html, rootParent) {
  const root = { children: [] };
  const stack = [root];
  const re = /<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[1]) {
      const closeTag = m[1].toUpperCase();
      while (stack.length > 1) if (stack.pop().tagName === closeTag) break;
      continue;
    }
    if (m[2]) {
      const el = new FakeElement(m[2]);
      const rawAttrs = m[3] || "";
      const selfClose = /\/\s*$/.test(rawAttrs) || new Set(["input", "br", "hr", "img"]).has(m[2].toLowerCase());
      const ar = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = ar.exec(rawAttrs.replace(/\/\s*$/, "")))) {
        el.setAttribute(am[1], (am[2] ?? am[3] ?? am[4] ?? "").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
      }
      const top = stack[stack.length - 1];
      el.parentNode = top === root ? rootParent : top;
      top.children.push(el);
      if (!selfClose) stack.push(el);
      continue;
    }
    if (m[4]) {
      const top = stack[stack.length - 1];
      if (top && top !== root) top._text += m[4];
    }
  }
  return root.children;
}

function createHarness() {
  const primaryPane = new FakeElement("main");
  primaryPane.setAttribute("id", "primaryPane");
  primaryPane.innerHTML = '<div class="perm-dock-host hidden" data-permission-dock-host></div>';

  const secondaryPane = new FakeElement("main");
  secondaryPane.setAttribute("id", "secondaryPane");
  secondaryPane.innerHTML = '<div class="perm-dock-host hidden" data-permission-dock-host></div>';

  const roleMount = new FakeElement("div");
  roleMount.innerHTML = '<div class="perm-dock-host hidden" data-permission-dock-host></div>';

  const events = new Map();
  const es = {
    addEventListener(type, fn) {
      events.set(type, fn);
    },
  };
  const notified = [];
  const inboxEvents = [];
  const toasts = [];
  const apiCalls = [];
  let sidebarRenders = 0;
  let hydratedCalls = 0;
  let activeRoleMember = { id: "m_dev", role: "dev", label: "研发·前端", runtime: {} };
  const workbenchUpdates = [];

  const state = {
    chats: [],
    activeView: { kind: "chat", id: "c1" },
    secondaryView: { kind: "chat", id: "c1" },
    splitView: true,
    workspaces: [],
    collapsedWorkspaces: {},
    showArchivedChats: false,
    slotKeys: { primary: "", secondary: "" },
    notifiedInboxIds: new Set(),
    chatMemberFilter: new Map(),
    chatEditingMember: new Map(),
    chatReplyTo: new Map(),
    chatStreamMode: "focus",
    expandTraces: false,
    forceExpandAllRows: false,
    groupMembersOpen: false,
  };

  const windowObj = {
    addEventListener() {},
    WorkbenchInboxPanel: { handleEvent: (ev) => inboxEvents.push(ev) },
    AgentWorkbench: {
      onChatUpdated(updated) {
        workbenchUpdates.push(updated);
        if (updated?.id === "c1" && activeRoleMember) {
          roleChatBridge.syncAndRender(updated);
        }
      },
    },
  };

  const roleChatBridge = {
    state,
    api: async (url, opts = {}) => {
      apiCalls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true };
    },
    showToast: (m) => toasts.push(m),
    ensureChatHydrated: async () => { hydratedCalls++; },
    upsertChatInState(updated) {
      const idx = state.chats.findIndex((c) => c.id === updated.id);
      if (idx >= 0) state.chats[idx] = updated;
      else state.chats.push(updated);
      ctx.syncPermissionViewsForChat(updated);
      sidebarRenders++;
    },
    syncAndRender(chat) {
      windowObj.WorkbenchPermissionDock.renderInto(roleMount, chat, {
        memberId: activeRoleMember.id,
        apiFetch: roleChatBridge.api,
        onDecided: null,
      });
      // Re-run real role-chat-view onDecided wiring by invoking mount helper below
      syncRoleDock(chat);
    },
  };

  const ctx = {
    window: windowObj,
    document: {
      getElementById: (id) => (id === "primaryPane" ? primaryPane : id === "secondaryPane" ? secondaryPane : null),
    },
    state,
    es,
    console,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    esc: (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    SVG: { pinSm: "", folderMove: "" },
    fmtShortAgo: () => "刚刚",
    normalizeChatRecovery: () => null,
    normalizeLiveActivityText: (s) => String(s || ""),
    formatRecoveryReason: (s) => String(s || ""),
    getLinkedSession: () => null,
    renderStatusIndicator: (busy, color) => `<span class="dot ${color || ""}" data-busy="${busy ? 1 : 0}"></span>`,
    showToast: (m) => toasts.push(m),
    api: roleChatBridge.api,
    ensureChatHydrated: roleChatBridge.ensureChatHydrated,
    renderSidebar: () => { sidebarRenders++; },
    patchSingleCollabSidebarRow: () => false,
    compareCollabChatsDesc: (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0),
    getVisibleChatPanes: (cid) => {
      const out = [];
      if (state.activeView?.kind === "chat" && state.activeView.id === cid) out.push({ slotName: "primary", container: primaryPane });
      if (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === cid) out.push({ slotName: "secondary", container: secondaryPane });
      return out;
    },
    getWorkbenchModules: () => null,
    scheduleUiFlush: () => { sidebarRenders++; },
    resolveChatWorkspace: () => null,
    formatWorkspaceFoldersTooltip: () => "",
    notifyNativeDesktopForInboxItems: (items) => { notified.push(...items); },
    upsertChatInState: (chat) => {
      const idx = state.chats.findIndex((c) => c.id === chat.id);
      if (idx >= 0) {
        const prev = state.chats[idx];
        const merged = { ...prev, ...chat };
        if (Array.isArray(chat.pendingPermissions) && chat.pendingApprovals === undefined && Object.prototype.hasOwnProperty.call(prev, "pendingApprovals")) {
          ctx.setChatPendingPermissions(merged, chat.pendingPermissions);
        } else if (Array.isArray(chat.pendingApprovals) && chat.pendingPermissions === undefined) {
          ctx.setChatPendingPermissions(merged, chat.pendingApprovals);
        }
        state.chats[idx] = merged;
      } else {
        state.chats.push(chat);
      }
      sidebarRenders++;
    },
    scheduleChatsSummarySync: () => {},
    hasMessageInTimeline: () => true,
    getRecentMessageUpdate: () => null,
    markChatTimelineGap: () => {},
    scheduleChatSelfHeal: () => {},
    syncContextMeterForContainer: () => {},
    syncTopbarMembersPill: () => {},
    syncChatWorkbenchBadgeInDom: () => {},
    updateLiveAreaForSlot: () => {},
    preserveChatStreamingState: () => {},
    extractReviewerUserId: () => "",
    computeChatRecoverySig: () => "",
    computeCollabRowPreviewText: () => "",
  };

  vm.createContext(ctx);
  vm.runInContext(permDockSrc, ctx);

  // Also load the real syncPermissionAndAskDocks from role-chat-view.js via a tiny wrapper
  const roleSyncChunk = sliceBetween(roleChatSrc, "  function syncPermissionAndAskDocks(", "\n  function syncQueueTray(");
  vm.runInContext(
    `const getChat = (B, id) => B?.state?.chats?.find((c) => c && c.id === id) || null;\n${roleSyncChunk}\nthis.__syncRoleDock = syncPermissionAndAskDocks;`,
    ctx,
  );
  const syncRoleDock = (chat) => ctx.__syncRoleDock(roleMount, chat, activeRoleMember, roleChatBridge);
  roleChatBridge.syncAndRender = syncRoleDock;

  const pendingHelpers = sliceBetween(appSrc, "function getChatPendingQuestionCount(", "\nfunction computeCollabRowPreviewText(");
  const rowRenderChunk = sliceBetween(appSrc, "function renderCollabChatRowHtml(", "\nlet _lastCollabSidebarStructSig =");
  const permSyncChunk = sliceBetween(appSrc, "function getChatPendingPermissionsSource(", "\nfunction syncContextMeterForContainer(");
  const viewKeyChunk = `${sliceBetween(appSrc, "function computeViewRenderKey(", '\n  if (view.kind === "autoreply") {')}\n}`;
  const rowMetaChunk = sliceBetween(appSrc, "function computeCollabSidebarRowMeta(", "\nfunction updateCollabSidebarRowEl(");
  const wsHeaderChunk = sliceBetween(appSrc, "function buildWorkspaceGroupHeader(", "\nfunction renderCollabSidebarWithKeyedPatch(");
  const metaDeltaChunk = sliceBetween(appSrc, "function handleSseChatMetaDeltaEvent(", "\nif (typeof window !== \"undefined\"");
  const permSseChunk = sliceBetween(appSrc, "  // Permission approval gateway events", "\n  es.addEventListener(\"locked_use_updated\"");

  vm.runInContext(
    `${pendingHelpers}\n${rowRenderChunk}\n${permSyncChunk}\n${viewKeyChunk}\n${rowMetaChunk}\n${wsHeaderChunk}\n${metaDeltaChunk}\n${permSseChunk}`,
    ctx,
  );

  return {
    ctx,
    state,
    events,
    primaryPane,
    secondaryPane,
    roleMount,
    notified,
    inboxEvents,
    toasts,
    apiCalls,
    workbenchUpdates,
    syncRoleDock,
    getSidebarRenders: () => sidebarRenders,
    getHydratedCalls: () => hydratedCalls,
    setActiveRoleMember: (m) => { activeRoleMember = m; },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 15));

test("handlePermissionSse syncs primaryPane, secondaryPane, role-chat-view, pendingApprovals, and risk-scoped desktop notifications", () => {
  const h = createHarness();
  const chat = {
    id: "c1",
    title: "权限弹窗联调",
    status: "active",
    busy: false,
    updatedAt: 1000,
    unreadCount: 0,
    members: [
      { id: "m_dev", role: "dev", label: "研发·前端", runtime: {} },
      { id: "m_qa", role: "qa", label: "测试", runtime: {} },
    ],
    pendingPermissions: [],
    pendingApprovals: [],
    pendingPermissionCount: 0,
  };
  h.state.chats.push(chat);

  // 1. Low-risk routine command from codex targeting m_dev
  h.events.get("permission_requested")({
    data: JSON.stringify({
      chatId: "c1",
      request: {
        id: "p_low",
        chatId: "c1",
        memberId: "m_dev",
        memberLabel: "研发·前端",
        provider: "codex",
        toolName: "run_command",
        command: "npm test",
        cwd: "/Users/dev/demo-repo",
        riskLevel: "low",
        category: "workspace_command",
        summary: "npm test",
        status: "pending",
      },
    }),
  });

  assert.equal(chat.pendingPermissions.length, 1);
  assert.equal(chat.pendingApprovals.length, 1);
  assert.equal(chat.pendingPermissionCount, 1);
  assert.match(h.primaryPane.querySelector("[data-permission-dock-host]").innerHTML, /npm test/);
  assert.match(h.secondaryPane.querySelector("[data-permission-dock-host]").innerHTML, /npm test/);
  assert.match(h.roleMount.querySelector("[data-permission-dock-host]").innerHTML, /npm test/);
  assert.equal(h.workbenchUpdates.length, 1);
  assert.ok(h.getSidebarRenders() >= 1);
  assert.equal(h.notified[0].title, "工具权限待确认 (研发·前端)");
  assert.equal(h.notified[0].priority, "normal");
  assert.doesNotMatch(h.notified[0].title, /高危操作/);

  // 2. Medium-risk MCP request targeting m_qa -> visible in main/secondary, hidden from m_dev drawer
  h.events.get("permission_requested")({
    data: JSON.stringify({
      chatId: "c1",
      request: {
        id: "p_med",
        chatId: "c1",
        memberId: "m_qa",
        memberLabel: "测试",
        riskLevel: "medium",
        category: "mcp_tool",
        toolName: "mcp_search",
        summary: "mcp_search",
        status: "pending",
      },
    }),
  });
  assert.equal(chat.pendingPermissions.length, 2);
  assert.equal(chat.pendingApprovals.length, 2);
  assert.equal(chat.pendingPermissionCount, 2);
  assert.equal(h.primaryPane.querySelector(".perm-queue-count")?.textContent, "1/2");
  assert.equal(h.roleMount.querySelector(".perm-queue-count"), null, "m_dev drawer filters out m_qa request");
  assert.equal(h.notified[1].title, "工具权限待确认 (测试)");
  assert.equal(h.notified[1].priority, "normal");

  // 3. High-risk and critical-risk notifications keep high-risk title & critical priority
  h.events.get("permission_requested")({
    data: JSON.stringify({
      chatId: "c1",
      request: { id: "p_high", chatId: "c1", memberId: "m_dev", memberLabel: "研发·前端", riskLevel: "high", category: "git_hard_reset", command: "git reset --hard", status: "pending" },
    }),
  });
  assert.equal(h.notified[2].title, "高危操作待审批 (研发·前端)");
  assert.equal(h.notified[2].priority, "critical");

  h.events.get("permission_requested")({
    data: JSON.stringify({
      chatId: "c1",
      request: { id: "p_crit", chatId: "c1", memberId: "m_dev", memberLabel: "研发·前端", riskLevel: "critical", category: "rm_recursive", command: "rm -rf /tmp/x", status: "pending" },
    }),
  });
  assert.equal(h.notified[3].title, "高危操作待审批 (研发·前端)");
  assert.equal(h.notified[3].priority, "critical");

  // 4. Updating same request id replaces instead of duplicating
  h.events.get("permission_requested")({
    data: JSON.stringify({
      chatId: "c1",
      request: { id: "p_low", chatId: "c1", memberId: "m_dev", memberLabel: "研发·前端", riskLevel: "low", category: "workspace_command", command: "npm run lint", status: "pending" },
    }),
  });
  assert.equal(chat.pendingPermissions.length, 4);
  assert.match(h.roleMount.querySelector("[data-permission-dock-host]").innerHTML, /npm run lint/);

  // 5. permission_decided & permission_timeout keep pendingPermissions and pendingApprovals consistent
  h.events.get("permission_decided")({ data: JSON.stringify({ chatId: "c1", reqId: "p_low" }) });
  h.events.get("permission_timeout")({ data: JSON.stringify({ chatId: "c1", reqId: "p_med" }) });
  assert.deepEqual([...chat.pendingPermissions.map((p) => p.id)], ["p_high", "p_crit"]);
  assert.deepEqual([...chat.pendingApprovals.map((p) => p.id)], ["p_high", "p_crit"]);
  assert.equal(chat.pendingPermissionCount, 2);

  // 6. Single-item permission_cancelled removes only the targeted reqId without wiping sibling members' approvals
  h.events.get("permission_cancelled")({ data: JSON.stringify({ chatId: "c1", reqId: "p_high" }) });
  assert.deepEqual([...chat.pendingPermissions.map((p) => p.id)], ["p_crit"]);
  assert.deepEqual([...chat.pendingApprovals.map((p) => p.id)], ["p_crit"]);
  assert.equal(chat.pendingPermissionCount, 1);
  assert.match(h.primaryPane.querySelector("[data-permission-dock-host]").innerHTML, /rm -rf \/tmp\/x/);
  assert.match(h.roleMount.querySelector("[data-permission-dock-host]").innerHTML, /rm -rf \/tmp\/x/);

  // 7. Chat-wide permission_cancelled (without reqId) clears remaining approvals across all views
  h.events.get("permission_cancelled")({ data: JSON.stringify({ chatId: "c1" }) });
  assert.equal(chat.pendingPermissions.length, 0);
  assert.equal(chat.pendingApprovals.length, 0);
  assert.equal(chat.pendingPermissionCount, 0);
  assert.equal(h.primaryPane.querySelector("[data-permission-dock-host]").classList.contains("hidden"), true);
  assert.equal(h.secondaryPane.querySelector("[data-permission-dock-host]").classList.contains("hidden"), true);
  assert.equal(h.roleMount.querySelector("[data-permission-dock-host]").classList.contains("hidden"), true);

  // 7. permission_decided carrying data.chat reconciles stale pendingApprovals
  chat.pendingApprovals = [{ id: "stale", status: "pending" }];
  chat.pendingPermissions = [{ id: "stale", status: "pending" }];
  h.events.get("permission_decided")({
    data: JSON.stringify({
      chatId: "c1",
      reqId: "stale",
      chat: { id: "c1", pendingPermissions: [] },
    }),
  });
  assert.deepEqual([...h.state.chats[0].pendingPermissions], []);
  assert.deepEqual([...h.state.chats[0].pendingApprovals], []);
  assert.equal(h.state.chats[0].pendingPermissionCount, 0);
});

test("handleSseChatMetaDeltaEvent mirrors pendingPermissions and pendingApprovals and refreshes role drawer", () => {
  const h = createHarness();
  const chat = {
    id: "c1",
    title: "Meta Delta",
    status: "active",
    updatedAt: 1000,
    unreadCount: 0,
    members: [{ id: "m_dev", role: "dev", label: "研发·前端", runtime: {} }],
    pendingPermissions: [],
    pendingApprovals: [],
    pendingPermissionCount: 0,
  };
  h.state.chats.push(chat);

  // Only pendingPermissions in delta -> mirrors to pendingApprovals and syncs all docks
  const req1 = { id: "d1", memberId: "m_dev", memberLabel: "研发·前端", riskLevel: "low", category: "workspace_command", command: "node -v", status: "pending" };
  assert.equal(h.ctx.handleSseChatMetaDeltaEvent({ chatId: "c1", patch: { pendingPermissions: [req1] } }), true);
  assert.deepEqual([...chat.pendingApprovals.map((p) => p.id)], ["d1"]);
  assert.equal(chat.pendingPermissionCount, 1);
  assert.match(h.primaryPane.querySelector("[data-permission-dock-host]").innerHTML, /node -v/);
  assert.match(h.roleMount.querySelector("[data-permission-dock-host]").innerHTML, /node -v/);

  // Only pendingApprovals in delta (even when pendingApprovals already matches []) -> clears stale pendingPermissions
  chat.pendingApprovals = [];
  assert.equal(h.ctx.handleSseChatMetaDeltaEvent({ chatId: "c1", patch: { pendingApprovals: [] } }), true);
  assert.deepEqual([...chat.pendingPermissions], []);
  assert.equal(chat.pendingPermissionCount, 0);
  assert.equal(h.primaryPane.querySelector("[data-permission-dock-host]").classList.contains("hidden"), true);
  assert.equal(h.roleMount.querySelector("[data-permission-dock-host]").classList.contains("hidden"), true);
});

test("deciding inside role-chat-view or primaryPane clears both stores immediately without bounce-back flicker", async () => {
  const h = createHarness();
  const chat = {
    id: "c1",
    title: "双向同步",
    status: "active",
    updatedAt: 1000,
    members: [
      { id: "m_dev", role: "dev", label: "研发·前端", runtime: {} },
      { id: "m_qa", role: "qa", label: "测试", runtime: {} },
    ],
    pendingPermissions: [
      { id: "r_dev", chatId: "c1", memberId: "m_dev", memberLabel: "研发·前端", riskLevel: "low", category: "workspace_command", command: "npm test", status: "pending" },
      { id: "r_qa", chatId: "c1", memberId: "m_qa", memberLabel: "测试", riskLevel: "medium", category: "mcp_tool", toolName: "mcp_x", status: "pending" },
    ],
    pendingApprovals: [
      { id: "r_dev", chatId: "c1", memberId: "m_dev", memberLabel: "研发·前端", riskLevel: "low", category: "workspace_command", command: "npm test", status: "pending" },
      { id: "r_qa", chatId: "c1", memberId: "m_qa", memberLabel: "测试", riskLevel: "medium", category: "mcp_tool", toolName: "mcp_x", status: "pending" },
    ],
    pendingPermissionCount: 2,
  };
  h.state.chats.push(chat);
  h.ctx.syncPermissionViewsForChat(chat);

  // Approve r_dev inside role-chat-view
  h.roleMount.querySelector('[data-perm-decision="allow_once"]').click();
  await flush();
  assert.deepEqual([...h.state.chats[0].pendingPermissions.map((p) => p.id)], ["r_qa"]);
  assert.deepEqual([...h.state.chats[0].pendingApprovals.map((p) => p.id)], ["r_qa"]);
  assert.equal(h.state.chats[0].pendingPermissionCount, 1);
  assert.equal(h.roleMount.querySelector("[data-permission-dock-host]").classList.contains("hidden"), true);
  assert.doesNotMatch(h.primaryPane.querySelector("[data-permission-dock-host]").innerHTML, /npm test/);
  assert.match(h.primaryPane.querySelector("[data-permission-dock-host]").innerHTML, /mcp_x/);

  // Re-syncing role-chat-view from state must NOT bounce r_dev back
  h.syncRoleDock(h.state.chats[0]);
  assert.equal(h.roleMount.querySelector("[data-permission-dock-host]").classList.contains("hidden"), true);

  // Deny r_qa from primaryPane -> clears state, secondaryPane, and sidebar
  const beforeRenders = h.getSidebarRenders();
  h.primaryPane.querySelector('[data-perm-decision="deny"]').click();
  await flush();
  assert.deepEqual([...h.state.chats[0].pendingPermissions], []);
  assert.deepEqual([...h.state.chats[0].pendingApprovals], []);
  assert.equal(h.state.chats[0].pendingPermissionCount, 0);
  assert.equal(h.secondaryPane.querySelector("[data-permission-dock-host]").classList.contains("hidden"), true);
  assert.ok(h.getSidebarRenders() > beforeRenders);
});

test("sidebar displays restrained Calm Monochrome pending permission hint, dot color, row meta, and view key", () => {
  const h = createHarness();
  const baseChat = {
    id: "c_bg",
    title: "后台对话",
    status: "active",
    busy: false,
    updatedAt: 500,
    unreadCount: 0,
    members: [],
    timeline: [],
    pendingPermissions: [{ id: "bp1", status: "pending" }],
    pendingQuestions: [],
  };

  assert.equal(h.ctx.getChatPendingPermissionCount(baseChat), 1);
  assert.equal(h.ctx.getChatPendingPermissionCount({ ...baseChat, status: "archived" }), 0);
  assert.equal(h.ctx.collabChatDotColor(baseChat), "amber");

  const rowHtml = h.ctx.renderCollabChatRowHtml(baseChat);
  assert.match(rowHtml, /sidebar-role-pill ask-pending/);
  assert.match(rowHtml, /1 项权限等待你的确认/);
  assert.match(rowHtml, /待确认<\/span>/);
  assert.doesNotMatch(rowHtml, /status-dot red|count-pill/);

  const meta0 = h.ctx.computeCollabSidebarRowMeta({ ...baseChat, pendingPermissions: [] });
  const meta1 = h.ctx.computeCollabSidebarRowMeta(baseChat);
  assert.notEqual(meta0.structKey, meta1.structKey);

  // Combined question + permission count & collapsed workspace hint
  const bothChat = { ...baseChat, pendingQuestions: [{ id: "q1", status: "pending" }] };
  const bothHtml = h.ctx.renderCollabChatRowHtml(bothChat);
  assert.match(bothHtml, /1 个问题、1 项权限等待你的确认/);
  assert.match(bothHtml, /待确认 2/);

  h.state.collapsedWorkspaces.ws1 = true;
  const wsHeader = h.ctx.buildWorkspaceGroupHeader({ id: "ws1", ws: { id: "ws1", name: "Core", folders: [] }, chats: [bothChat], isUngrouped: false });
  assert.match(wsHeader.metaRightHtml, /ws-collapsed-pending/);
  assert.match(wsHeader.metaRightHtml, /1 个问题、1 项权限待确认/);
  assert.match(wsHeader.metaRightHtml, />2<\/span>/);

  // computeViewRenderKey reacts to pendingApprovals fallback
  const k1 = h.ctx.computeViewRenderKey({ kind: "chat", id: "c_bg" });
  h.state.chats = [{ ...baseChat, pendingPermissions: undefined, pendingApprovals: [{ id: "ap1" }] }];
  const k2 = h.ctx.computeViewRenderKey({ kind: "chat", id: "c_bg" });
  assert.notEqual(k1, k2);
  assert.ok(k2.includes("ap1"));
});

test("app.js and role-chat-view.js stay within file-size limits", () => {
  assert.ok(countLines(roleChatSrc) <= 500, `role-chat-view.js exceeds 500 lines (${countLines(roleChatSrc)})`);
  assert.ok(countLines(appSrc) <= 26615, `app.js exceeds allowance 26615 (${countLines(appSrc)})`);
});

test("waiting-for-permission status overrides running command text without affecting sibling members", () => {
  const h = createHarness();
  const chat = {
    id: "c_wait",
    title: "审批等待文案",
    status: "active",
    busy: true,
    members: [
      { id: "m_dev", role: "dev", label: "研发", runtime: { busy: true, lastActivity: "正在执行命令: npm test" } },
      { id: "m_qa", role: "qa", label: "测试", runtime: { busy: true, lastActivity: "正在读取 README.md" } },
    ],
    pendingPermissions: [
      { id: "pw1", memberId: "m_dev", memberLabel: "研发", command: "npm test", toolName: "run_command", status: "pending" },
    ],
    pendingApprovals: [
      { id: "pw1", memberId: "m_dev", memberLabel: "研发", command: "npm test", toolName: "run_command", status: "pending" },
    ],
  };

  assert.equal(h.ctx.getMemberPendingPermissionText(chat, chat.members[0]), "等待权限确认: npm test");
  assert.equal(h.ctx.getMemberPendingPermissionText(chat, chat.members[1]), "");
  assert.equal(
    h.ctx.getMemberPendingPermissionText({ pendingPermissions: [] }, { id: "m_x", runtime: { lastActivity: "WAITING_APPROVAL" } }),
    "等待权限确认",
  );
  assert.equal(
    h.ctx.getMemberPendingPermissionText({ pendingPermissions: [] }, { id: "m_x", runtime: { lastActivity: "等待权限审批..." } }),
    "等待权限确认",
  );
});
