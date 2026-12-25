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

function createClassList(initial = "") {
  const set = new Set(String(initial || "").split(/\s+/).filter(Boolean));
  return {
    add(...cls) {
      for (const c of cls) if (c) set.add(c);
    },
    remove(...cls) {
      for (const c of cls) set.delete(c);
    },
    toggle(c, force) {
      if (force === undefined) {
        if (set.has(c)) {
          set.delete(c);
          return false;
        }
        set.add(c);
        return true;
      }
      if (force) {
        set.add(c);
        return true;
      }
      set.delete(c);
      return false;
    },
    contains(c) {
      return set.has(c);
    },
    toString() {
      return [...set].join(" ");
    },
  };
}

function createMiniElement({ tag = "div", className = "", attrs = {}, id = "", connected = true } = {}) {
  const listeners = new Map();
  let _innerHTML = "";
  let _textContent = "";
  let _childElementCount = 0;

  const el = {
    tagName: tag.toUpperCase(),
    id,
    dataset: {},
    classList: createClassList(className),
    isConnected: connected,
    scrollTop: 0,
    scrollHeight: 1200,
    clientHeight: 400,
    scrollLeft: 0,
    scrollWidth: 400,
    value: "",
    get className() {
      return this.classList.toString();
    },
    set className(v) {
      this.classList = createClassList(v);
    },
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(html) {
      _innerHTML = String(html ?? "");
      const stripped = _innerHTML.replace(/<!--[\s\S]*?-->/g, "");
      const tags = stripped.match(/<[a-zA-Z][^>]*>/g) || [];
      _childElementCount = tags.length;
      _textContent = stripped.replace(/<[^>]+>/g, "");
    },
    get textContent() {
      return _textContent;
    },
    set textContent(v) {
      _textContent = String(v ?? "");
      _innerHTML = _textContent;
      _childElementCount = 0;
    },
    get childElementCount() {
      return _childElementCount;
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    setAttribute(name, val) {
      attrs[name] = String(val);
    },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(type, ev = {}) {
      for (const fn of listeners.get(type) || []) fn(ev);
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    getBoundingClientRect() {
      return { top: 0, bottom: 400, left: 0, right: 600, width: 600, height: 400 };
    },
    focus() {},
  };
  return el;
}

/**
 * Lightweight pane container that parses key rendered landmarks from `container.innerHTML`
 * (`.gc-pane[data-chat-pane-id]`, `[data-attached-bar]`, `[data-timeline-scroll]`,
 * `[data-live-stream]`, `[data-live-member-slot]`, `[data-t3-inline-stop]`) and marks old
 * nodes `isConnected = false` whenever `container.innerHTML` is overwritten.
 */
function createPaneContainer({ id = "primaryPane", slotName = "primary" } = {}) {
  let _html = "";
  let currentNodes = [];
  let paneEl = null;
  let attachedBarEl = null;
  let scrollerEl = null;
  let liveStreamEl = null;
  let stopBtnEl = null;
  let liveSlotEls = [];
  let liveBubbleByMemberId = new Map();

  const register = (node) => {
    currentNodes.push(node);
    return node;
  };

  const container = {
    id,
    dataset: { slotName },
    _gcRenderMeta: null,
    get innerHTML() {
      return _html;
    },
    set innerHTML(html) {
      for (const node of currentNodes) node.isConnected = false;
      currentNodes = [];
      liveBubbleByMemberId = new Map();

      _html = String(html ?? "");

      const paneMatch = _html.match(/<div\s+class="([^"]*\bgc-pane\b[^"]*)"([^>]*)>/);
      if (paneMatch) {
        const idMatch = paneMatch[2].match(/data-chat-pane-id="([^"]*)"/);
        const skelMatch = paneMatch[2].match(/data-chat-loading-skeleton="([^"]*)"/);
        const attrs = {};
        if (idMatch) attrs["data-chat-pane-id"] = idMatch[1];
        if (skelMatch) attrs["data-chat-loading-skeleton"] = skelMatch[1];
        paneEl = register(createMiniElement({ className: paneMatch[1], attrs, connected: true }));
      } else {
        paneEl = null;
      }

      const barMatch = _html.match(/<div\s+class="([^"]*\bcomposer-attached-bar\b[^"]*)"[^>]*data-attached-bar[^>]*>([\s\S]*?)<\/div>/);
      if (barMatch) {
        attachedBarEl = register(createMiniElement({ className: barMatch[1], connected: true }));
        if (barMatch[2]) attachedBarEl.innerHTML = barMatch[2];
      } else {
        attachedBarEl = null;
      }

      if (_html.includes("data-timeline-scroll")) {
        scrollerEl = register(createMiniElement({ className: "chat-scroll", attrs: { "data-timeline-scroll": "" }, connected: true }));
      } else {
        scrollerEl = null;
      }

      if (_html.includes("data-live-stream")) {
        liveStreamEl = register(createMiniElement({ className: "live-stream-area hidden", connected: true }));
      } else {
        liveStreamEl = null;
      }

      if (_html.includes("data-t3-inline-stop")) {
        stopBtnEl = register(createMiniElement({ className: "t3-inline-stop hidden", connected: true }));
      } else {
        stopBtnEl = null;
      }

      liveSlotEls = [];
      const slotRegex = /data-live-member-slot="([^"]+)"/g;
      let m;
      while ((m = slotRegex.exec(_html))) {
        const mid = m[1];
        const slotEl = register(createMiniElement({ className: "gc-live-slot", attrs: { "data-live-member-slot": mid }, connected: true }));
        liveSlotEls.push(slotEl);
      }
    },
    setLiveBubbleRect(memberId, rect) {
      const bubble = register(createMiniElement({ id: `gc-live-${memberId}`, connected: true }));
      bubble.getBoundingClientRect = () => rect;
      liveBubbleByMemberId.set(memberId, bubble);
      return bubble;
    },
    injectArtificialAttachedBar(el) {
      attachedBarEl = register(el);
    },
    getPaneEl: () => paneEl,
    getAttachedBarEl: () => attachedBarEl,
    getScrollerEl: () => scrollerEl,
    querySelector(sel) {
      if (sel === ".gc-pane") return paneEl;
      if (sel === '[data-chat-loading-skeleton="1"]') {
        return paneEl && paneEl.getAttribute("data-chat-loading-skeleton") === "1" ? paneEl : null;
      }
      if (sel === "[data-attached-bar]") return attachedBarEl;
      if (sel === "[data-timeline-scroll]") return scrollerEl;
      if (sel === "[data-live-stream]") return liveStreamEl;
      if (sel === "[data-t3-inline-stop]") return stopBtnEl;
      if (sel.startsWith("#gc-live-")) {
        const mid = sel.slice("#gc-live-".length);
        return liveBubbleByMemberId.get(mid) || null;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "[data-live-member-slot]") return liveSlotEls;
      return [];
    },
    addEventListener() {},
  };

  return container;
}

function loadComposerAttachedBarHarness() {
  const appSrc = readUi("app.js");

  const escStart = appSrc.indexOf("function esc(");
  const escEnd = appSrc.indexOf("function fmtTime(", escStart);
  assert.ok(escStart >= 0 && escEnd > escStart, "esc helper not found");

  const newChatStart = appSrc.indexOf("function renderNewChatPane(");
  const newChatEnd = appSrc.indexOf("const _arStructuralKeys =", newChatStart);
  assert.ok(newChatStart >= 0 && newChatEnd > newChatStart, "renderNewChatPane not found");

  const liveStart = appSrc.indexOf("function renderLiveMemberBubbleHtml(");
  const liveEnd = appSrc.indexOf("// ==================== Multi-Role Collaboration Chat Helpers ====================", liveStart);
  assert.ok(liveStart >= 0 && liveEnd > liveStart, "live worklog / attached bar section not found");

  const composerStart = appSrc.indexOf("function buildComposerModelTriggerMeta(");
  const composerEnd = appSrc.indexOf("function bindT3Composer(", composerStart);
  assert.ok(composerStart >= 0 && composerEnd > composerStart, "renderT3ComposerHtml not found");

  const collabStart = appSrc.indexOf("function renderCollabChatPane(");
  const collabEnd = appSrc.indexOf("function getAutoReplyChannelMeta(", collabStart);
  assert.ok(collabStart >= 0 && collabEnd > collabStart, "renderCollabChatPane not found");

  const rafQueue = [];
  let nextRafId = 1;

  const sandbox = {
    window: {},
    document: { activeElement: null },
    getPerfBridge: () => null,
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    },
    flushRaf() {
      const batch = rafQueue.splice(0, rafQueue.length);
      for (const item of batch) item.cb();
      return batch.length;
    },
    pendingRafCount() {
      return rafQueue.length;
    },
    state: {
      config: { agent: { model: "gemini-2.5-pro" } },
      chats: [],
      workspaces: [],
      models: [],
      newChat: { roles: new Set(), submitting: false },
      splitView: false,
      expandTraces: false,
      forceExpandAllRows: false,
      chatStreamMode: "focus",
      chatMemberFilter: new Map(),
      chatReplyTo: new Map(),
      chatComposerCtrls: new Map(),
      composerExpanded: new Set(),
      workGroupState: new Map(),
      workRowState: new Map(),
      liveRenderKeys: { primary: "", secondary: "" },
      liveStepsCollapsed: new Set(),
      liveBarExpanded: new Set(),
      liveLastPercent: new Map(),
      openQueuePopover: null,
      drafts: new Map(),
    },
    SVG: new Proxy({}, { get: (_t, k) => `<svg data-icon="${String(k)}"></svg>` }),
    CSS: { escape: (s) => String(s) },
    EFFORT_LABELS: { low: "Low", medium: "Medium", high: "High" },
    MODE_META: {
      auto: { label: "Auto", desc: "自动模式" },
      plan: { label: "Plan", desc: "规划模式" },
      "accept-edits": { label: "Accept Edits", desc: "自动接受编辑" },
    },
    PERMISSION_MODE_OPTIONS: [
      { value: "safe_auto", label: "安全自动", title: "安全自动" },
    ],
    COLLAB_STARTERS: [],
    WORKSPACE_NONE: "__none__",
    normalizeCliProviderId: (raw) => String(raw || "agy").trim().toLowerCase() || "agy",
    getCliProviderShortName: (id) => (String(id || "").toLowerCase() === "codex" ? "Codex" : "Antigravity"),
    getCliProviderDisplayName: (id) => (String(id || "").toLowerCase() === "codex" ? "Codex CLI" : "Antigravity"),
    getProviderDefaultModel: () => "gemini-2.5-pro",
    getProviderDefaultEffort: () => "",
    getModelsCatalogRenderSig: () => "0|",
    formatProviderModelDisplay: (_p, m) => String(m || "默认模型"),
    resolveOwnerTargetMembers: (chat) => {
      const members = chat?.members || [];
      const mod = members.find((m) => m.role === "moderator") || members[0];
      return mod ? [mod] : [];
    },
    describeActiveModel: (model, effort, cliProvider = "agy") => ({
      id: model || "gemini-2.5-pro",
      baseLabel: "Gemini 2.5 Pro",
      effort: effort || "",
      cliProvider: cliProvider || "agy",
    }),
    getDraftAttachments: () => [],
    setDraftAttachments: () => {},
    renderComposerAttachmentStripHtml: (list) => (list && list.length ? list.map((a) => `<span>${a.name}</span>`).join("") : ""),
    shortDirLabel: (p) => String(p || "").split("/").pop() || "",
    getEffectiveNewChatSettings: () => ({ workspace: null, workspaceId: "", cwd: "", provider: "agy", model: "gemini-2.5-pro", effort: "", mode: "auto" }),
    captureComposerState: () => ({}),
    restoreComposerState: () => {},
    renderMobileNavBtnHtml: () => "",
    renderSidebarExpandBtnHtml: () => "",
    createChatMentionController: () => ({ close: () => {}, syncFromInput: () => {}, handleKeydown: () => false }),
    bindT3Composer: () => ({ closePopovers: () => {}, refreshAttachments: () => {}, syncExpandBtnVisibility: () => {}, handleSubmit: () => {} }),
    getSortedBusyMembers: (chat, { activeFilter = "" } = {}) =>
      (chat.members || []).filter((m) => (m.runtime?.busy || m.runtime?.inTurn) && (!activeFilter || m.id === activeFilter)),
    sortMembersForDisplay: (members) => [...(members || [])],
    resolveChatWorkspace: () => null,
    getLinkedSession: () => null,
    resolveChatPermissionMode: () => "safe_auto",
    computeChatRecoverySig: () => "",
    renderChatRecoveryBannerHtml: () => "",
    renderRoleAvatar: () => '<span class="avatar"></span>',
    getMemberInstanceBadge: () => "",
    getMemberTooltip: (m) => m.label || "",
    renderCollabTimelineItemsHtml: ({ activeBusyMembers = [] }) => ({
      html: activeBusyMembers.map((m) => `<div class="gc-live-slot" data-live-member-slot="${m.id}"></div>`).join(""),
      lastTs: 0,
      lastSenderId: "",
      lastKind: "",
    }),
    getWorkspaceFolderEntries: () => [],
    computeExplicitTargetHint: () => null,
    bindWorkLogInteractions: () => {},
    bindChatRecoveryBanner: () => {},
    bindImagePreviewClicks: () => {},
    bindChatRefClicks: () => {},
    bindWorkbenchChatLinks: () => {},
    bindCollabMemberDrawer: () => {},
    hydrateCollapsibleProse: () => {},
    hydrateSystemPills: () => {},
    hydrateMermaidInContainer: () => {},
    observeCollabProseResize: () => {},
    syncExpandAllButton: () => {},
    shouldSuppressTimelineAutoScroll: () => false,
    syncQueuePopoverForContainer: () => {},
    bindQueuePopoverTriggers: () => {},
    bindMemberInterruptButtons: () => {},
    bindLiveProgressInteractions: () => {},
    focusMemberInChat: () => {},
    computePendingJobsSig: () => "",
    computeLiveWorkLogSig: (wl, act) => `${(wl || []).length}:${act || ""}`,
    computeMemberProgressSig: () => "",
    normalizeMemberProgress: () => null,
    formatCompactRemainingHint: () => "",
    formatLiveWorkLogSummary: (wl, opts) => opts?.fallbackActivity || "正在处理...",
    normalizeLiveActivityText: (s) => String(s || "").trim(),
    normalizeMemberVerification: () => null,
    renderDiffStatHtml: () => "",
    fmtDuration: (ms) => `${Math.round(ms / 1000)}s`,
    shouldShowRoleBadge: () => false,
    renderOwnedPathsHtml: () => "",
    renderLiveProgressBlockHtml: () => "",
    renderWorkLogGroup: () => "<div>worklog</div>",
    renderWorkLogRowsHtml: () => "",
    upsertChatInState: () => {},
    showToast: () => {},
    api: async () => ({}),
    Date,
    Math,
    RegExp,
    Object,
    Array,
    Set,
    Map,
    String,
    Number,
    Boolean,
  };

  vm.runInNewContext(
    [
      appSrc.slice(escStart, escEnd),
      appSrc.slice(newChatStart, newChatEnd),
      appSrc.slice(liveStart, liveEnd),
      appSrc.slice(composerStart, composerEnd),
      appSrc.slice(collabStart, collabEnd),
    ].join("\n\n"),
    sandbox,
    { filename: "composer-attached-bar-harness.js" },
  );

  return sandbox;
}

function makeBusyChat(id, busyCount = 1) {
  const members = [
    {
      id: "m_mod",
      role: "moderator",
      label: "主管理",
      runtime: {
        busy: busyCount >= 1,
        inTurn: busyCount >= 1,
        startedAt: Date.now() - 5000,
        lastActivity: "正在读取 src/ui/app.js",
        liveWorkLog: [{ kind: "tool", state: "running", toolName: "read_file", target: "src/ui/app.js" }],
      },
    },
  ];
  if (busyCount >= 2) {
    members.push({
      id: "m_dev",
      role: "dev",
      label: "研发·前端",
      runtime: {
        busy: true,
        inTurn: true,
        startedAt: Date.now() - 3000,
        lastActivity: "正在修复空白条问题",
        liveWorkLog: [],
      },
    });
  }
  return {
    id,
    title: `测试对话 ${id}`,
    status: "active",
    members,
    timeline: [],
  };
}

test("renderT3ComposerHtml only renders composer-attached-bar when showAttachedBar is explicitly enabled", () => {
  const sb = loadComposerAttachedBarHarness();

  const defaultHtml = sb.renderT3ComposerHtml({ draftKey: "new-chat" });
  assert.doesNotMatch(defaultHtml, /composer-attached-bar|data-attached-bar/);
  // Empty attach strip must not contain whitespace text nodes so :empty CSS guard matches reliably
  assert.match(defaultHtml, /<div class="t3-attach-strip hidden" data-t3-attach-strip><\/div>/);

  const collabHtml = sb.renderT3ComposerHtml({ draftKey: "chat:c1", showAttachedBar: true });
  assert.match(collabHtml, /<div class="composer-attached-bar hidden" data-attached-bar><\/div>/);
});

test("Regression 1: stale scroll rAF from busy collab chat switching to New Chat or another chat never exposes an empty attached bar", () => {
  const sb = loadComposerAttachedBarHarness();
  const busyChat = makeBusyChat("chat_busy_1", 1);
  const idleChat = makeBusyChat("chat_idle_2", 0);
  sb.state.chats = [busyChat, idleChat];

  const container = createPaneContainer({ id: "primaryPane", slotName: "primary" });

  // 1. Render busy collab chat and trigger a timeline scroll that schedules scrollRaf
  sb.renderCollabChatPane(container, busyChat, { slotName: "primary" });
  const oldScroller = container.getScrollerEl();
  assert.ok(oldScroller, "collab chat must have a timeline scroller");
  assert.ok(sb.state.liveRenderKeys.primary, "liveRenderKeys should be populated for active collab chat");

  oldScroller.dispatchEvent("scroll");
  assert.ok(sb.pendingRafCount() > 0, "scroll listener should queue a rAF callback");

  // 2. Switch immediately to New Chat before rAF fires
  sb.renderNewChatPane(container);
  assert.equal(oldScroller.isConnected, false, "old scroller must be disconnected after DOM replacement");
  assert.equal(sb.state.liveRenderKeys.primary, "", "renderNewChatPane must clear liveRenderKeys for its slot");
  assert.equal(container.getAttachedBarEl(), null, "new-chat-pane must not render [data-attached-bar]");
  assert.doesNotMatch(container.innerHTML, /composer-attached-bar|data-attached-bar/);

  // Even if an empty bar existed in new-chat-pane, flushing the stale rAF or calling syncAttachedBarVisibility directly must not unhide it
  const strayEmptyBar = createMiniElement({ className: "composer-attached-bar hidden", connected: true });
  container.injectArtificialAttachedBar(strayEmptyBar);
  sb.flushRaf();
  assert.equal(strayEmptyBar.classList.contains("hidden"), true, "stale scrollRaf must ignore disconnected scroller");

  sb.syncAttachedBarVisibility(container, busyChat);
  assert.equal(strayEmptyBar.classList.contains("hidden"), true, "syncAttachedBarVisibility must ignore non-matching pane");

  // 3. Also verify switching from busyChat -> idleChat cannot be polluted by busyChat's stale syncAttachedBarVisibility
  sb.renderCollabChatPane(container, idleChat, { slotName: "primary" });
  const idleBar = container.getAttachedBarEl();
  assert.ok(idleBar, "collab chat renders attached bar placeholder");
  assert.equal(idleBar.classList.contains("hidden"), true);
  assert.equal(idleBar.childElementCount, 0);

  sb.syncAttachedBarVisibility(container, busyChat);
  assert.equal(idleBar.classList.contains("hidden"), true, "mismatched chat.id must never unhide another chat's attached bar");
});

test("Regression 2: full re-render hitting identical liveKey resets cache, hydrates bar content, and never unhides an empty bar", () => {
  const sb = loadComposerAttachedBarHarness();
  const busyChat = makeBusyChat("chat_rerender_1", 2);
  sb.state.chats = [busyChat];

  const container = createPaneContainer({ id: "primaryPane", slotName: "primary" });

  // First render populates bar & caches liveRenderKeys.primary
  sb.renderCollabChatPane(container, busyChat, { slotName: "primary" });
  const cachedKey = sb.state.liveRenderKeys.primary;
  assert.ok(cachedKey, "liveRenderKeys.primary should be set after first render");

  const firstBar = container.getAttachedBarEl();
  assert.ok(firstBar && firstBar.childElementCount > 0, "first render populates attached bar rows");
  assert.equal(firstBar.classList.contains("hidden"), false, "2 busy members show attached bar");

  // Simulate full re-render where chrome changed (container.innerHTML rebuilt) while liveKey is unchanged
  container._gcRenderMeta = null;
  sb.renderCollabChatPane(container, busyChat, { slotName: "primary" });

  const rebuiltBar = container.getAttachedBarEl();
  assert.notEqual(rebuiltBar, firstBar, "full re-render must create a fresh DOM node");
  assert.ok(rebuiltBar.childElementCount > 0, "fresh attached bar must be hydrated even with identical liveKey");
  assert.match(rebuiltBar.innerHTML, /gc-live-bar-list/);
  assert.equal(rebuiltBar.classList.contains("hidden"), false, "hydrated busy attached bar must be visible");

  // Direct defense-in-depth: even if liveRenderKeys matches AND bar was somehow emptied, updateLiveAreaForSlot re-hydrates it
  rebuiltBar.innerHTML = "";
  rebuiltBar.classList.add("hidden");
  assert.equal(sb.state.liveRenderKeys.primary, cachedKey);
  sb.updateLiveAreaForSlot("primary", container, { kind: "chat", id: busyChat.id });
  assert.ok(rebuiltBar.childElementCount > 0, "updateLiveAreaForSlot must re-hydrate an empty attached bar on busy chat");
  assert.equal(rebuiltBar.classList.contains("hidden"), false);

  // Direct defense-in-depth: syncAttachedBarVisibility refuses to show an empty (or whitespace-only) bar even on matching busy chat
  rebuiltBar.innerHTML = "   \n  ";
  rebuiltBar.classList.remove("hidden");
  sb.syncAttachedBarVisibility(container, busyChat);
  assert.equal(rebuiltBar.classList.contains("hidden"), true, "syncAttachedBarVisibility must force-hide empty attached bar");
});

test("Normal busy state still shows/hides attached bar properly for single-busy and multi-busy chats", () => {
  const sb = loadComposerAttachedBarHarness();
  const singleBusy = makeBusyChat("chat_single_1", 1);
  sb.state.chats = [singleBusy];

  const container = createPaneContainer({ id: "primaryPane", slotName: "primary" });
  sb.renderCollabChatPane(container, singleBusy, { slotName: "primary" });

  const bar = container.getAttachedBarEl();
  const scroller = container.getScrollerEl();
  assert.ok(bar && bar.childElementCount > 0, "single busy chat hydrates attached bar content");
  assert.match(bar.innerHTML, /正在读取 src\/ui\/app\.js/);

  // Attach live bubble rect and simulate scrolling up (bubble off-screen) vs at bottom
  scroller.scrollHeight = 2000;
  scroller.clientHeight = 400;
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 400, width: 600, height: 400 });

  // Scrolled away from bottom and live bubble out of viewport -> bar visible
  scroller.scrollTop = 100;
  container.setLiveBubbleRect("m_mod", { top: 600, bottom: 720, height: 120 });
  scroller.dispatchEvent("scroll");
  sb.flushRaf();
  assert.equal(bar.classList.contains("hidden"), false, "attached bar must appear when scrolled away from single live bubble");

  // Scrolled back to bottom -> bar hidden
  scroller.scrollTop = 1580;
  scroller.dispatchEvent("scroll");
  sb.flushRaf();
  assert.equal(bar.classList.contains("hidden"), true, "attached bar must hide when timeline is at bottom");

  // Member becomes idle -> bar cleared and hidden
  singleBusy.members[0].runtime.busy = false;
  singleBusy.members[0].runtime.inTurn = false;
  sb.updateLiveAreaForSlot("primary", container, { kind: "chat", id: singleBusy.id });
  assert.equal(bar.innerHTML, "");
  assert.equal(bar.classList.contains("hidden"), true);
});

test("styles.css enforces :empty hide guards and tightens attached-bar sibling radius rules to :not(.hidden):not(:empty)", () => {
  const css = readUi("styles.css");

  assert.match(css, /\.composer-attached-bar:empty\s*\{[^}]*display:\s*none\s*!important/);
  assert.match(css, /\.t3-attach-strip:empty\s*\{[^}]*display:\s*none\s*!important/);
  assert.match(css, /\.perm-dock-host:empty,\s*\.auq-dock-host:empty\s*\{[^}]*display:\s*none\s*!important/);

  assert.match(css, /\.composer-attached-bar:not\(\.hidden\):not\(:empty\)\s*~\s*\.composer-box/);
  assert.match(css, /html\.dark\s+\.composer-attached-bar:not\(\.hidden\):not\(:empty\)\s*~\s*\.composer-box/);
  assert.match(css, /\.composer-attached-bar:not\(\.hidden\):not\(:empty\)\s*\+\s*\.gc-reply-bar/);
  assert.match(css, /\.composer-attached-bar:not\(\.hidden\):not\(:empty\)\s*\+\s*\.gc-target-bar/);
  assert.match(css, /html\.dark\s+\.composer-attached-bar:not\(\.hidden\):not\(:empty\)\s*\+\s*\.gc-reply-bar/);
  assert.match(css, /html\.dark\s+\.composer-attached-bar:not\(\.hidden\):not\(:empty\)\s*\+\s*\.gc-target-bar/);

  // No unguarded `.composer-attached-bar:not(.hidden)` sibling selectors left behind
  assert.doesNotMatch(css, /\.composer-attached-bar:not\(\.hidden\)\s*[~+]/);
});
