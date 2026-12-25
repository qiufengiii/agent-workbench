import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { SseDeltaBus } from "../src/transport/sse-delta-bus.mjs";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import {
  applyChatMetaDelta,
  mergeMemberStreamingRuntime,
  mergeMembersPreservingStreaming,
  createFocusReporter,
} from "../src/ui/modules/sse-delta-client.js";
import { installWorkbenchModules } from "../src/ui/modules/bootstrap.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "src", "ui");
const APP_SRC = fs.readFileSync(path.join(UI_DIR, "app.js"), "utf8");

function makeTempDir(prefix = "wb-msg-sync-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockSseResponse() {
  const emitter = new EventEmitter();
  const chunks = [];
  const res = Object.assign(emitter, {
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    destroy() {
      res.destroyed = true;
      res.emit("close");
    },
    getEvents() {
      return chunks
        .join("")
        .split("\n\n")
        .map((block) => block.trim())
        .filter((block) => block && !block.startsWith(":"))
        .map((block) => {
          let event = "message";
          let dataRaw = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataRaw += line.slice(5).trim();
          }
          return { event, data: dataRaw ? JSON.parse(dataRaw) : null };
        });
    },
  });
  return res;
}

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `start marker not found: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end > start, `end marker not found: ${endMarker}`);
  return src.slice(start, end);
}

function createSyncHarness({ apiImpl, paneQuery = () => null } = {}) {
  const navChunk = sliceBetween(
    APP_SRC,
    "function navigateTo(view,",
    "// ==================== Status & Settings Modal ====================",
  );
  const upsertChunk = sliceBetween(APP_SRC, "function upsertChatInState(", "function populateReviewerSelect(");
  const hydrateChunk = sliceBetween(APP_SRC, "const _chatHydratePromises = new Map();", "function patchAutoReplyChatsFromAuditEntry(");
  const loadRefreshChunk = sliceBetween(APP_SRC, "async function loadInitialData()", "function triggerPoolPrewarm(");
  const deltaChunk = sliceBetween(
    APP_SRC,
    "function handleSseMessageAppendedEvent(",
    'if (typeof window !== "undefined" && typeof window.addEventListener',
  );
  const renderSlotChunk = sliceBetween(APP_SRC, "function renderSlot(", "function renderWorkspace(");

  const mockWindow = {
    addEventListener: () => {},
    dispatchEvent: () => true,
    AgentWorkbench: {
      onChatUpdated: () => {},
      reconcileNativeBrowserActivity: () => {},
    },
    WorkbenchAskUserQuestion: { syncHost: () => {} },
    WorkbenchLockedUse: { applySummary: () => {}, syncTopBannerOffsets: () => {} },
  };
  installWorkbenchModules(mockWindow);

  const calls = {
    api: [],
    renderWorkspace: [],
    renderSidebar: 0,
    renderCollabChatPane: [],
    patchSidebar: 0,
  };

  const panes = new Map();
  const makeDefaultPane = (id) => ({
    dataset: {},
    firstElementChild: null,
    _gcRenderMeta: null,
    innerHTML: "",
    querySelector: (sel) => paneQuery(id, sel),
    querySelectorAll: () => [],
  });
  panes.set("primaryPane", makeDefaultPane("primaryPane"));
  panes.set("secondaryPane", makeDefaultPane("secondaryPane"));

  const sandbox = {
    window: mockWindow,
    document: {
      activeElement: null,
      body: {},
      getElementById: (id) => panes.get(id) || null,
    },
    CSS: { escape: (s) => String(s) },
    navigator: { onLine: true },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (cb) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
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
    authRedirecting: false,
    pageUnloading: false,
    sseClientId: "cli_test_1",
    _focusReporter: null,
    _arStructuralKeys: { primary: "", secondary: "" },
    state: {
      chats: [],
      workspaces: [],
      autoReplyChats: [],
      autoReplyHistoryCache: new Map(),
      activeView: { kind: "chat", id: "chat_a" },
      secondaryView: null,
      splitView: false,
      slotKeys: { primary: "", secondary: "" },
      liveRenderKeys: { primary: "", secondary: "" },
      manualInterruptModalChatId: "",
      pendingSearchJump: null,
      groupMembersOpen: false,
    },
    getWorkbenchModules: () => mockWindow.WorkbenchModules,
    closeMobileDrawer: () => {},
    openNewChatHome: () => {},
    openPluginView: () => {},
    viewEquals: (a, b) => a?.kind === b?.kind && a?.id === b?.id,
    isMobileViewport: () => false,
    isMobileTouchDevice: () => false,
    isValidView: (v) => Boolean(v && v.kind && v.id),
    pickDefaultPrimaryView: () => ({ kind: "new", id: "new" }),
    pickFallbackSecondaryView: (active) => {
      const other = sandbox.state.chats.find((c) => c.id !== active?.id);
      return other ? { kind: "chat", id: other.id } : null;
    },
    scheduleInboxChatSeen: () => {},
    showToast: () => {},
    esc: (s) => String(s ?? ""),
    renderMobileNavBtnHtml: () => "",
    renderSidebarExpandBtnHtml: () => "",
    renderStatus: () => {},
    renderSidebar: () => { calls.renderSidebar++; },
    renderWorkspace: (opts = {}) => {
      calls.renderWorkspace.push(opts);
      const p = panes.get("primaryPane");
      if (sandbox.state.activeView?.kind === "chat") {
        sandbox.renderSlot("primary", p, sandbox.state.activeView, opts);
      }
      if (sandbox.state.splitView && sandbox.state.secondaryView?.kind === "chat") {
        sandbox.renderSlot("secondary", panes.get("secondaryPane"), sandbox.state.secondaryView, opts);
      }
    },
    renderCollabChatPane: (container, chat, opts) => {
      calls.renderCollabChatPane.push({ chatId: chat.id, timelineLen: chat.timeline?.length || 0, opts });
      container.firstElementChild = { tag: "div" };
      container._gcRenderMeta = { chatId: chat.id };
    },
    renderNewChatPane: () => {},
    mountPluginViewIntoHost: () => {},
    renderAutoReplyPane: () => {},
    getMergedAutoReplyChats: () => [],
    computeAutoReplyStructuralKey: () => "",
    updateAutoReplyLiveAreaInPlace: () => false,
    saveTimelineScrollState: () => {},
    clearTimelineScrollStabilizer: () => {},
    updateLiveAreaForSlot: () => {},
    syncContextMeterForContainer: () => {},
    syncTopbarMembersPill: () => {},
    syncPermissionDockForContainer: () => {},
    syncChatWorkbenchBadgeInDom: () => {},
    syncBrowserWatchesFromChat: () => {},
    syncBrowserWatchesFromChatList: () => {},
    syncFailedMessageRetryButtons: () => {},
    syncNextStepButtonsInContainer: () => {},
    syncExpandAllButton: () => {},
    syncAttachedBarVisibility: () => {},
    clearFlatStreamBuffer: () => {},
    transferLiveFlatThinkState: () => {},
    markSubRoleUnreadIfHidden: () => {},
    compareCollabChatsDesc: (a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0),
    computeViewRenderKey: (view) => {
      const c = sandbox.state.chats.find((x) => x.id === view?.id);
      return `chat:${view?.id}:${c?.timeline?.length || 0}:${c?.updatedAt || 0}:${c?._summary ? 1 : 0}`;
    },
    patchSingleCollabSidebarRow: () => { calls.patchSidebar++; return true; },
    scheduleUiFlush: () => {},
    loadAuthStatus: () => Promise.resolve(),
    ensureDeferredInitialData: () => Promise.resolve(),
    getVisibleChatPanes: (cid) => {
      const out = [];
      if (sandbox.state.activeView?.kind === "chat" && sandbox.state.activeView.id === cid) {
        out.push({ slotName: "primary", container: panes.get("primaryPane") });
      }
      if (sandbox.state.splitView && sandbox.state.secondaryView?.kind === "chat" && sandbox.state.secondaryView.id === cid) {
        out.push({ slotName: "secondary", container: panes.get("secondaryPane") });
      }
      return out;
    },
    api: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.api.push({ url, method: opts.method || "GET", body });
      if (apiImpl) return apiImpl(url, opts, body);
      return { ok: true };
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(
    `${upsertChunk}\n${hydrateChunk}\n${loadRefreshChunk}\n${deltaChunk}\n${renderSlotChunk}\n${navChunk}\nsseClientId = "cli_test_1";`,
    sandbox,
    { filename: "message-sync-regression.vm.js" },
  );

  return { sandbox, calls, panes, mockWindow };
}

test("Scenario 1: hydrated chat A switched to B -> background new message marks _timelineStale without skeleton -> switch back re-hydrates and shows new message", async () => {
  const serverChatA = {
    id: "chat_a",
    title: "对话 A",
    _summary: false,
    updatedAt: 2000,
    timeline: [
      { id: "m1", kind: "owner", text: "第一条", ts: 1000 },
      { id: "m2", kind: "member", text: "后台新增第二条", ts: 2000 },
    ],
    members: [{ id: "mod_a", role: "moderator", label: "主管理", runtime: { busy: false } }],
  };

  const h = createSyncHarness({
    apiImpl: async (url) => {
      if (url === "/api/chats/chat_a?tail=50&includeWorkLog=0") return { chat: structuredClone(serverChatA) };
      return { ok: true };
    },
  });

  const timelineA = [{ id: "m1", kind: "owner", text: "第一条", ts: 1000 }];
  h.sandbox.state.chats = [
    {
      id: "chat_a",
      title: "对话 A",
      _summary: false,
      updatedAt: 1000,
      unreadCount: 0,
      timeline: timelineA,
      members: [{ id: "mod_a", role: "moderator", label: "主管理", runtime: { busy: false } }],
    },
    {
      id: "chat_b",
      title: "对话 B",
      _summary: false,
      updatedAt: 1500,
      unreadCount: 0,
      timeline: [{ id: "mb1", kind: "owner", text: "B1", ts: 1500 }],
      members: [{ id: "mod_b", role: "moderator", label: "主管理", runtime: { busy: false } }],
    },
  ];

  // Switch from A -> B
  h.sandbox.navigateTo({ kind: "chat", id: "chat_b" });
  assert.equal(h.sandbox.state.activeView.id, "chat_b");

  // Background chat_meta_delta arrives for chat_a carrying unseen lastMessageId m2
  const marked = h.sandbox.handleSseChatMetaDeltaEvent({
    chatId: "chat_a",
    patch: {
      updatedAt: 2000,
      unreadCount: 1,
      lastMessagePreview: { id: "m2", ts: 2000, author: "主管理", text: "后台新增第二条" },
      lastMessageId: "m2",
      lastMessageUpdatedAt: 2000,
    },
  });
  assert.equal(marked, true);

  const localA = h.sandbox.state.chats.find((c) => c.id === "chat_a");
  assert.equal(localA._timelineStale, true);
  assert.equal(localA._summary, false, "must NOT reset to _summary (no skeleton flash)");
  assert.strictEqual(localA.timeline, timelineA, "existing timeline preserved until hydrate resolves");

  // No GET fired while chat A is in background
  assert.equal(h.calls.api.filter((c) => c.url === "/api/chats/chat_a?tail=50&includeWorkLog=0").length, 0);

  // Switch back to chat A -> immediately renders old timeline (no skeleton) AND triggers forced hydrate
  h.sandbox.navigateTo({ kind: "chat", id: "chat_a" });
  assert.equal(
    h.panes.get("primaryPane").innerHTML.includes("data-chat-loading-skeleton"),
    false,
    "must not flash loading skeleton when stale timeline already exists",
  );
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(h.calls.api.filter((c) => c.url === "/api/chats/chat_a?tail=50&includeWorkLog=0").length, 1);
  const refreshedA = h.sandbox.state.chats.find((c) => c.id === "chat_a");
  assert.equal(refreshedA._timelineStale, false);
  assert.equal(refreshedA.timeline.length, 2);
  assert.equal(refreshedA.timeline[1].text, "后台新增第二条");
  assert.ok(h.calls.renderCollabChatPane.some((r) => r.chatId === "chat_a" && r.timelineLen === 2));

  // Verify openInSplitView & toggleSplitView also hydrate stale chats
  h.sandbox.navigateTo({ kind: "chat", id: "chat_b" });
  refreshedA._timelineStale = true;
  refreshedA._timelineDirtyRev = 10;
  h.sandbox.openInSplitView({ kind: "chat", id: "chat_a" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.calls.api.filter((c) => c.url === "/api/chats/chat_a?tail=50&includeWorkLog=0").length, 2);

  h.sandbox.toggleSplitView(false);
  const currentA = h.sandbox.state.chats.find((c) => c.id === "chat_a");
  currentA._timelineStale = true;
  currentA._timelineDirtyRev = 11;
  h.sandbox.toggleSplitView(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.calls.api.filter((c) => c.url === "/api/chats/chat_a?tail=50&includeWorkLog=0").length, 3);
});

test("Scenario 2: background message_updated (same timeline.length and same updatedAt) marks stale, bypasses ensureChatHydrated guard, and re-renders updated message", async () => {
  // Verify SseDeltaBus.emitMessageUpdated({ notifyUnfocused: true }) sends monotonic lightweight meta delta ONLY to unfocused delta clients
  let now = 5000;
  const bus = new SseDeltaBus({ coalesceWindowMs: 0, nowFn: () => now });
  const focused = createMockSseResponse();
  const unfocused = createMockSseResponse();
  bus.registerClient("f", focused, { activeChatIds: ["chat_a"], supportsDelta: true });
  bus.registerClient("u", unfocused, { activeChatIds: ["chat_b"], supportsDelta: true });

  bus.emitMessageUpdated({
    chatId: "chat_a",
    messageId: "m1",
    patch: { actions: [{ type: "handoff", ok: true }] },
    updatedAt: 5000,
    notifyUnfocused: true,
  });
  bus.emitMessageUpdated({
    chatId: "chat_a",
    messageId: "m1",
    patch: { text: "同一毫秒二次更新" },
    updatedAt: 5000,
    notifyUnfocused: true,
  });

  const fEvents = focused.getEvents();
  const uEvents = unfocused.getEvents();
  assert.equal(fEvents.filter((e) => e.event === "message_updated").length, 2);
  assert.equal(fEvents.filter((e) => e.event === "chat_meta_delta").length, 0, "focused client must not get redundant meta delta");
  assert.equal(uEvents.length, 2);
  assert.equal(uEvents[0].event, "chat_meta_delta");
  assert.equal(uEvents[0].data.patch.lastUpdatedMessageId, "m1");
  assert.equal(uEvents[1].data.patch.lastUpdatedMessageId, "m1");
  assert.ok(uEvents[1].data.patch.lastMessageUpdatedAt > uEvents[0].data.patch.lastMessageUpdatedAt, "must be strictly monotonic even within same ms");
  assert.equal("timeline" in uEvents[0].data.patch, false);
  bus.dispose();

  // Verify frontend does NOT discard res.chat even when cur.updatedAt === res.chat.updatedAt && cur.timeline.length === res.chat.timeline.length
  const updatedServerChatA = {
    id: "chat_a",
    title: "对话 A",
    _summary: false,
    updatedAt: 5000, // unchanged chat.updatedAt!
    timeline: [{ id: "m1", kind: "member", text: "更新后相同长度!", actions: [{ type: "handoff", ok: true }], ts: 5000 }],
    members: [{ id: "mod_a", role: "moderator", label: "主管理", runtime: { busy: false } }],
  };
  const h = createSyncHarness({
    apiImpl: async (url) => {
      if (url === "/api/chats/chat_a?tail=50&includeWorkLog=0") return { chat: structuredClone(updatedServerChatA) };
      return { ok: true };
    },
  });
  h.sandbox.state.chats = [
    {
      id: "chat_a",
      title: "对话 A",
      _summary: false,
      updatedAt: 5000, // same or even higher than server!
      timeline: [{ id: "m1", kind: "member", text: "旧文本未更新", actions: [], ts: 5000 }],
      members: [{ id: "mod_a", role: "moderator", label: "主管理", runtime: { busy: false } }],
    },
    {
      id: "chat_b",
      title: "对话 B",
      _summary: false,
      updatedAt: 6000,
      timeline: [{ id: "mb1", kind: "owner", text: "B1", ts: 6000 }],
      members: [{ id: "mod_b", role: "moderator", label: "主管理", runtime: { busy: false } }],
    },
  ];
  h.sandbox.navigateTo({ kind: "chat", id: "chat_b" });

  // Receive lightweight chat_meta_delta from unfocused message_updated
  h.sandbox.handleSseChatMetaDeltaEvent({
    chatId: "chat_a",
    patch: {
      lastUpdatedMessageId: "m1",
      lastMessageUpdatedAt: 5001,
    },
    updatedAt: 5000,
  });
  const localA = h.sandbox.state.chats.find((c) => c.id === "chat_a");
  assert.equal(localA._timelineStale, true);
  assert.equal(localA._summary, false);

  // Also bump local updatedAt above server updatedAt (simulating another chat_meta_delta advancing updatedAt)
  localA.updatedAt = 9999;
  h.sandbox.navigateTo({ kind: "chat", id: "chat_a" });
  await new Promise((r) => setTimeout(r, 25));

  const finalA = h.sandbox.state.chats.find((c) => c.id === "chat_a");
  assert.equal(finalA._timelineStale, false);
  assert.equal(finalA.timeline[0].text, "更新后相同长度!");
  assert.deepEqual(finalA.timeline[0].actions, [{ type: "handoff", ok: true }]);

  // Also verify CollabChatManager._appendTimeline emits lastMessageId and lastMessageUpdatedAt
  const tmpDir = makeTempDir();
  const emitted = [];
  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    logger: { log() {}, warn() {}, error() {} },
    config: { zombieSweepIntervalMs: 0 },
  });
  try {
    mgr.onEvent((ev) => emitted.push(ev));
    const created = mgr.createChat({ title: "Timeline Signal Test", defaultCwd: tmpDir });
    const raw = mgr.getRawChat(created.id);
    const appended = mgr._appendTimeline(raw, { id: undefined, kind: "owner", text: "你好", sender: { role: "owner", label: "我" } });
    assert.ok(appended.id && typeof appended.id === "string", "_appendTimeline must preserve generated id when entry.id is undefined");
    const metaEv = emitted.filter((e) => e.type === "chat_meta_delta" && e.chatId === created.id).at(-1);
    assert.ok(metaEv);
    assert.equal(metaEv.patch.lastMessageId, appended.id);
    assert.equal(metaEv.patch.lastMessageUpdatedAt, appended.ts);
    assert.equal(metaEv.patch.lastMessagePreview.id, appended.id);
  } finally {
    mgr.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Scenario 3: visible chat missing message_appended or message_updated self-heals after 60ms, and cancels timer if event arrives in time", async () => {
  const serverChat = {
    id: "chat_a",
    title: "自愈测试",
    _summary: false,
    updatedAt: 2000,
    timeline: [
      { id: "m1", kind: "owner", text: "1", ts: 1000 },
      { id: "m_missed", kind: "member", text: "漏掉的消息", ts: 2000 },
    ],
    members: [{ id: "mod_a", role: "moderator", label: "主管理", runtime: { busy: false } }],
  };

  const h = createSyncHarness({
    apiImpl: async (url) => {
      if (url === "/api/chats/chat_a?tail=50&includeWorkLog=0") return { chat: structuredClone(serverChat) };
      return { ok: true };
    },
  });
  h.sandbox.state.activeView = { kind: "chat", id: "chat_a" };
  h.sandbox.state.chats = [
    {
      id: "chat_a",
      title: "自愈测试",
      _summary: false,
      updatedAt: 1000,
      timeline: [{ id: "m1", kind: "owner", text: "1", ts: 1000 }],
      members: [{ id: "mod_a", role: "moderator", label: "主管理", runtime: { busy: false } }],
    },
  ];

  // 3a) chat_meta_delta arrives before message_appended, then message_appended arrives within 60ms -> 0 GETs!
  h.sandbox.handleSseChatMetaDeltaEvent({
    chatId: "chat_a",
    patch: { lastMessageId: "m_fast", lastMessagePreview: { id: "m_fast", ts: 1200, text: "快到" } },
  });
  await new Promise((r) => setTimeout(r, 15));
  h.sandbox.handleSseMessageAppendedEvent({
    chatId: "chat_a",
    message: { id: "m_fast", kind: "member", text: "快到", ts: 1200, sender: { role: "moderator", label: "主管理" } },
    updatedAt: 1200,
  });
  await new Promise((r) => setTimeout(r, 85));
  assert.equal(h.calls.api.filter((c) => c.url === "/api/chats/chat_a?tail=50&includeWorkLog=0").length, 0, "timer must cancel when message_appended arrives in time");

  // 3b) message_appended truly missed -> 60ms timer triggers ensureChatHydrated(force: true)
  h.sandbox.handleSseChatMetaDeltaEvent({
    chatId: "chat_a",
    patch: { lastMessageId: "m_missed", lastMessagePreview: { id: "m_missed", ts: 2000, text: "漏掉的消息" } },
  });
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(h.calls.api.filter((c) => c.url === "/api/chats/chat_a?tail=50&includeWorkLog=0").length, 1);
  assert.ok(h.sandbox.state.chats[0].timeline.some((m) => m.id === "m_missed"));

  // 3c) message_updated ALREADY received with matching messageUpdatedAt -> 0 self-heal GETs!
  h.sandbox.handleSseMessageUpdatedEvent({
    chatId: "chat_a",
    messageId: "m_missed",
    messageUpdatedAt: 3001,
    patch: { text: "已收到的更新" },
  });
  h.sandbox.handleSseChatMetaDeltaEvent({
    chatId: "chat_a",
    patch: { lastUpdatedMessageId: "m_missed", lastMessageUpdatedAt: 3001 },
  });
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(h.calls.api.filter((c) => c.url === "/api/chats/chat_a?tail=50&includeWorkLog=0").length, 1, "already-applied message_updated must not trigger self-heal");

  // 3d) Newer message_updated missed on visible chat -> 60ms self-heal GETs!
  serverChat.timeline[1].text = "自愈拉回的新更新";
  h.sandbox.handleSseChatMetaDeltaEvent({
    chatId: "chat_a",
    patch: { lastUpdatedMessageId: "m_missed", lastMessageUpdatedAt: 3002 },
  });
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(h.calls.api.filter((c) => c.url === "/api/chats/chat_a?tail=50&includeWorkLog=0").length, 2);
  assert.equal(h.sandbox.state.chats[0].timeline[1].text, "自愈拉回的新更新");
});

test("Scenario 4: applyChatMetaDelta preserves liveStreamingText, liveThinkingText, liveStreamSeq, and liveWorkLog for active members", () => {
  const liveWl = [{ id: "wl_1", verb: "Read", state: "running" }];
  const chat = {
    id: "chat_stream",
    members: [
      {
        id: "mod_1",
        label: "主管理",
        runtime: {
          busy: true,
          inTurn: true,
          liveStreamSeq: 7,
          liveStreamingText: "正在流式输出的较长内容...",
          liveThinkingText: "正在深度思考...",
          liveWorkLog: liveWl,
        },
      },
      {
        id: "dev_done",
        label: "研发",
        runtime: {
          busy: true,
          inTurn: true,
          liveStreamSeq: 3,
          liveStreamingText: "将结束的旧流",
          liveThinkingText: "旧思考",
          liveWorkLog: [{ id: "w_old" }],
        },
      },
    ],
  };

  // Coarser chat_meta_delta without live fields (and with shorter/older seq on dev_done marked idle)
  const changed = applyChatMetaDelta(chat, {
    members: [
      {
        id: "mod_1",
        label: "主管理（改名）",
        runtime: {
          busy: true,
          inTurn: true,
          liveStreamSeq: 2,
          liveStreamingText: "短",
          liveWorkLog: [],
        },
      },
      {
        id: "dev_done",
        label: "研发",
        runtime: {
          busy: false,
          inTurn: false,
        },
      },
    ],
  });

  assert.equal(changed, true);
  assert.equal(chat.members[0].label, "主管理（改名）");
  assert.equal(chat.members[0].runtime.liveStreamSeq, 7);
  assert.equal(chat.members[0].runtime.liveStreamingText, "正在流式输出的较长内容...");
  assert.equal(chat.members[0].runtime.liveThinkingText, "正在深度思考...");
  assert.strictEqual(chat.members[0].runtime.liveWorkLog, liveWl);

  // Finished member must NOT resurrect old streaming buffers
  assert.equal(chat.members[1].runtime.busy, false);
  assert.equal(chat.members[1].runtime.liveStreamingText, undefined);
  assert.equal(chat.members[1].runtime.liveThinkingText, undefined);

  // Newer longer seq cleanly replaces local buffer
  const nextMerged = mergeMembersPreservingStreaming(chat.members, [
    {
      id: "mod_1",
      label: "主管理（改名）",
      runtime: {
        busy: true,
        inTurn: true,
        liveStreamSeq: 9,
        liveStreamingText: "正在流式输出的较长内容...继续追加",
        liveThinkingText: "正在深度思考...继续",
        liveWorkLog: [...liveWl, { id: "wl_2", verb: "Edit", state: "done" }],
      },
    },
  ]);
  assert.equal(nextMerged[0].runtime.liveStreamSeq, 9);
  assert.equal(nextMerged[0].runtime.liveStreamingText, "正在流式输出的较长内容...继续追加");
  assert.equal(nextMerged[0].runtime.liveWorkLog.length, 2);
  assert.equal(typeof mergeMemberStreamingRuntime, "function");
});

test("Scenario 5: switching chats immediately flushes POST /api/events/focus without 120ms debounce delay", async () => {
  const focusPosts = [];
  const h = createSyncHarness({
    apiImpl: async (url, _opts, body) => {
      if (url === "/api/events/focus") {
        focusPosts.push({ at: Date.now(), body });
      }
      return { ok: true };
    },
  });
  h.sandbox.state.chats = [
    { id: "chat_a", title: "A", _summary: false, timeline: [], members: [] },
    { id: "chat_b", title: "B", _summary: false, timeline: [], members: [] },
    { id: "chat_c", title: "C", _summary: false, timeline: [], members: [] },
  ];

  // Initial focus report on chat_a
  const t0 = Date.now();
  h.sandbox.reportActiveFocusToServer({ immediate: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(focusPosts.length, 1);
  assert.deepEqual(focusPosts[0].body.activeChatIds, ["chat_a"]);

  // Switch via navigateTo -> MUST POST within <40ms (not waiting 120ms!)
  const t1 = Date.now();
  h.sandbox.navigateTo({ kind: "chat", id: "chat_b" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(focusPosts.length, 2);
  assert.deepEqual(focusPosts[1].body.activeChatIds, ["chat_b"]);
  assert.ok(focusPosts[1].at - t1 < 50, `expected immediate focus flush, took ${focusPosts[1].at - t1}ms`);

  // Calling reportActiveFocusToServer() without { immediate: true } when visible set changes also flushes immediately
  h.sandbox.state.activeView = { kind: "chat", id: "chat_c" };
  const t2 = Date.now();
  h.sandbox.reportActiveFocusToServer();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(focusPosts.length, 3);
  assert.deepEqual(focusPosts[2].body.activeChatIds, ["chat_c"]);
  assert.ok(focusPosts[2].at - t2 < 50);

  // Clean up reference check: createFocusReporter itself still debounces by default
  const rawCalls = [];
  const debounced = createFocusReporter({
    debounceMs: 120,
    postFocusFn: async (b) => rawCalls.push(b),
  });
  debounced.report(["x"]);
  assert.equal(rawCalls.length, 0);
  debounced.dispose();
  assert.ok(t0 > 0);
});

test("Scenario 6 & 7 & 8: skeleton guard, in-flight dirtyRev follow-up hydrate, summary sync preservation, and connectSse warn logging", async () => {
  // 6) Skeleton guard: message_appended on _summary chat keeps skeleton and triggers hydrate instead of pushing 1 orphan message
  const h = createSyncHarness({
    paneQuery: (id, sel) => (id === "primaryPane" && sel === '[data-chat-loading-skeleton="1"]' ? {} : null),
    apiImpl: async (url) => {
      if (url === "/api/chats/chat_s?tail=50&includeWorkLog=0") {
        return {
          chat: {
            id: "chat_s",
            title: "骨架屏对话",
            _summary: false,
            updatedAt: 2000,
            timeline: [
              { id: "s1", kind: "owner", text: "历史1", ts: 1000 },
              { id: "s2", kind: "member", text: "新消息2", ts: 2000 },
            ],
            members: [],
          },
        };
      }
      return { ok: true };
    },
  });
  h.sandbox.state.activeView = { kind: "chat", id: "chat_s" };
  h.sandbox.state.chats = [
    { id: "chat_s", title: "骨架屏对话", _summary: true, timeline: [], timelineCount: 1, updatedAt: 1000, members: [] },
  ];

  h.sandbox.handleSseMessageAppendedEvent({
    chatId: "chat_s",
    message: { id: "s2", kind: "member", text: "新消息2", ts: 2000, sender: { role: "moderator", label: "主管理" } },
    updatedAt: 2000,
  });
  const stillSummary = h.sandbox.state.chats[0];
  assert.equal(stillSummary._summary, true);
  assert.equal(stillSummary.timeline.length, 0, "must not overwrite skeleton with 1 orphan message");
  assert.equal(stillSummary.lastMessageId, "s2");
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(h.sandbox.state.chats[0]._summary, false);
  assert.equal(h.sandbox.state.chats[0].timeline.length, 2);

  // 7) In-flight dirtyRev follow-up: message m3 arrives while GET #1 is in flight -> GET #1 misses m3 -> follow-up GET #2 catches up
  let fetchCount = 0;
  let resolveFetch1 = null;
  const h2 = createSyncHarness({
    apiImpl: async (url) => {
      if (url === "/api/chats/chat_f?tail=50&includeWorkLog=0") {
        fetchCount++;
        if (fetchCount === 1) {
          return await new Promise((resolve) => { resolveFetch1 = resolve; });
        }
        return {
          chat: {
            id: "chat_f",
            title: "并发拉取",
            _summary: false,
            updatedAt: 3000,
            timeline: [
              { id: "f1", text: "1", ts: 1000 },
              { id: "f2", text: "2", ts: 2000 },
              { id: "f3", text: "3", ts: 3000 },
            ],
            members: [],
          },
        };
      }
      return { ok: true };
    },
  });
  h2.sandbox.state.chats = [
    { id: "chat_f", title: "并发拉取", _summary: false, _timelineStale: true, updatedAt: 1000, timeline: [{ id: "f1", text: "1", ts: 1000 }], members: [] },
  ];
  const p1 = h2.sandbox.ensureChatHydrated("chat_f", { force: true });
  // While fetch #1 is in flight, m3 arrives via chat_meta_delta
  h2.sandbox.handleSseChatMetaDeltaEvent({
    chatId: "chat_f",
    patch: { lastMessageId: "f3", lastMessagePreview: { id: "f3", ts: 3000, text: "3" } },
  });
  resolveFetch1({
    chat: {
      id: "chat_f",
      title: "并发拉取",
      _summary: false,
      updatedAt: 2000,
      timeline: [
        { id: "f1", text: "1", ts: 1000 },
        { id: "f2", text: "2", ts: 2000 },
      ],
      members: [],
    },
  });
  await p1;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fetchCount, 2, "must trigger 1 follow-up hydrate when fetch #1 missed m3");
  assert.equal(h2.sandbox.state.chats[0]._timelineStale, false);
  assert.equal(h2.sandbox.state.chats[0].timeline.length, 3);

  // 8) Verify connectSse SSE event listeners log errors instead of empty catch {}
  const connectSrc = sliceBetween(APP_SRC, "function connectSse()", 'document.addEventListener("visibilitychange"');
  const listenerSection = connectSrc.slice(connectSrc.indexOf('es.addEventListener("sse_hello"'));
  const strippedOptionalCalls = listenerSection
    .replace(/try\s*\{\s*window\.focus\?\.\(\);\s*\}\s*catch\s*\{\s*\}/g, "")
    .replace(/try\s*\{\s*notif\.close\?\.\(\);\s*\}\s*catch\s*\{\s*\}/g, "");
  assert.equal(/catch\s*\{\s*\}/.test(strippedOptionalCalls), false, "connectSse event listeners must log errors instead of empty catch {}");
  assert.ok(listenerSection.includes('console.warn("[sse] message_appended handler error:"'));
  assert.ok(listenerSection.includes('console.warn("[sse] chat_meta_delta handler error:"'));
});

test("Scenario 9: mergeMemberStreamingRuntime & preserveChatStreamingState fallback recover from _streamGapped, prefix completion, and fuller liveWorkLog", () => {
  const shortLocalWl = [{ id: "wl_1", verb: "Read", state: "done" }];
  const fullerServerWl = [
    { id: "wl_1", verb: "Read", state: "done" },
    { id: "wl_2", verb: "Edit", state: "done" },
    { id: "wl_3", verb: "Test", state: "running" },
  ];

  // 9a) _streamGapped=true must drop ALL gapped local buffers and adopt nextRt unconditionally (clearing _streamGapped=false)
  const gappedPrev = {
    id: "mod_1",
    runtime: {
      busy: true,
      inTurn: true,
      _streamGapped: true,
      liveStreamSeq: 15,
      liveStreamingText: '/src/models/index.js"}]}\n```',
      liveThinkingText: "残缺思考",
      liveWorkLog: fullerServerWl,
    },
  };
  const completeNext = {
    id: "mod_1",
    runtime: {
      busy: true,
      inTurn: true,
      liveStreamSeq: 10,
      liveStreamingText: '完整前缀\n```group-actions\n{"path":"/src/models/index.js"}]}\n```',
      liveThinkingText: "完整思考",
      liveWorkLog: shortLocalWl,
    },
  };
  const mergedGapped = mergeMemberStreamingRuntime(gappedPrev, completeNext);
  assert.equal(mergedGapped.runtime._streamGapped, false);
  assert.equal(mergedGapped.runtime.liveStreamSeq, 10);
  assert.equal(mergedGapped.runtime.liveStreamingText, completeNext.runtime.liveStreamingText);
  assert.equal(mergedGapped.runtime.liveThinkingText, "完整思考");
  assert.deepEqual(mergedGapped.runtime.liveWorkLog, shortLocalWl);

  // Sparse runtime (no liveStreamingText / liveStreamSeq) drops gapped buffers but MUST keep _streamGapped: true until authoritative snapshot arrives
  const sparseNext = { id: "mod_1", runtime: { busy: true, inTurn: true } };
  const mergedSparse = mergeMemberStreamingRuntime(gappedPrev, sparseNext);
  assert.equal(mergedSparse.runtime._streamGapped, true);
  assert.equal(mergedSparse.runtime.liveStreamingText, undefined);
  assert.equal(mergedSparse.runtime.liveThinkingText, undefined);
  assert.equal(mergedSparse.runtime.liveStreamSeq, undefined);
  assert.equal(mergedSparse.runtime.liveWorkLog, undefined);

  // Authoritative snapshot arriving after sparse runtime clears _streamGapped: false and restores complete text
  const recoveredFromSparse = mergeMemberStreamingRuntime(mergedSparse, completeNext);
  assert.equal(recoveredFromSparse.runtime._streamGapped, false);
  assert.equal(recoveredFromSparse.runtime.liveStreamSeq, 10);
  assert.equal(recoveredFromSparse.runtime.liveStreamingText, completeNext.runtime.liveStreamingText);
  assert.equal(recoveredFromSparse.runtime.liveThinkingText, "完整思考");

  // Missing runtime (nextRt === null) while gapped also drops gapped buffers and keeps _streamGapped: true + busy/inTurn
  const mergedNoRt = mergeMemberStreamingRuntime(gappedPrev, { id: "mod_1" });
  assert.equal(mergedNoRt.runtime._streamGapped, true);
  assert.equal(mergedNoRt.runtime.busy, true);
  assert.equal(mergedNoRt.runtime.inTurn, true);
  assert.equal(mergedNoRt.runtime.liveStreamingText, undefined);
  assert.equal(mergedNoRt.runtime.liveThinkingText, undefined);
  assert.equal(mergedNoRt.runtime.liveStreamSeq, undefined);
  assert.equal(mergedNoRt.runtime.liveWorkLog, undefined);

  // 9b) Without _streamGapped: prefix completion (nextText.endsWith(prevText)) must win even when incomingSeqOlder
  const truncatedPrev = {
    id: "mod_1",
    runtime: {
      busy: true,
      inTurn: true,
      liveStreamSeq: 15,
      liveStreamingText: "后半段尾串",
      liveThinkingText: "后半段思考",
      liveWorkLog: shortLocalWl,
    },
  };
  const prefixCompletedNext = {
    id: "mod_1",
    runtime: {
      busy: true,
      inTurn: true,
      liveStreamSeq: 0,
      liveStreamingText: "完整前缀 + 后半段尾串",
      liveThinkingText: "完整思考前缀 + 后半段思考",
      liveWorkLog: fullerServerWl,
    },
  };
  const mergedCompleted = mergeMemberStreamingRuntime(truncatedPrev, prefixCompletedNext);
  assert.equal(mergedCompleted.runtime.liveStreamingText, "完整前缀 + 后半段尾串");
  assert.equal(mergedCompleted.runtime.liveThinkingText, "完整思考前缀 + 后半段思考");
  // 9c) Fuller liveWorkLog wins even when incomingSeqOlder
  assert.deepEqual(mergedCompleted.runtime.liveWorkLog, fullerServerWl);

  // 9d) Verify preserveChatStreamingState fallback in app.js matches mergeMemberStreamingRuntime when WorkbenchModules is absent
  const preserveChunk = sliceBetween(
    APP_SRC,
    "function preserveChatStreamingState(prevChat, nextChat) {",
    "function carryForwardChatSyncState(",
  );
  const fbSandbox = { getWorkbenchModules: () => null, Map, Array, Number, Boolean, String };
  vm.createContext(fbSandbox);
  vm.runInContext(preserveChunk, fbSandbox);

  const nextChatGappedSparse = { members: [structuredClone(sparseNext)] };
  fbSandbox.preserveChatStreamingState({ members: [structuredClone(gappedPrev)] }, nextChatGappedSparse);
  assert.equal(nextChatGappedSparse.members[0].runtime._streamGapped, true);
  assert.equal(nextChatGappedSparse.members[0].runtime.liveStreamingText, undefined);
  assert.equal(nextChatGappedSparse.members[0].runtime.liveStreamSeq, undefined);

  const nextChatRecovered = { members: [structuredClone(completeNext)] };
  fbSandbox.preserveChatStreamingState({ members: nextChatGappedSparse.members }, nextChatRecovered);
  assert.equal(nextChatRecovered.members[0].runtime._streamGapped, false);
  assert.equal(nextChatRecovered.members[0].runtime.liveStreamSeq, 10);
  assert.equal(nextChatRecovered.members[0].runtime.liveStreamingText, completeNext.runtime.liveStreamingText);

  const nextChatNoRt = { members: [{ id: "mod_1" }] };
  fbSandbox.preserveChatStreamingState({ members: [structuredClone(gappedPrev)] }, nextChatNoRt);
  assert.equal(nextChatNoRt.members[0].runtime._streamGapped, true);
  assert.equal(nextChatNoRt.members[0].runtime.busy, true);
  assert.equal(nextChatNoRt.members[0].runtime.liveStreamingText, undefined);
  assert.equal(nextChatNoRt.members[0].runtime.liveStreamSeq, undefined);

  const nextChatGapped = { members: [structuredClone(completeNext)] };
  fbSandbox.preserveChatStreamingState({ members: [structuredClone(gappedPrev)] }, nextChatGapped);
  assert.equal(nextChatGapped.members[0].runtime._streamGapped, false);
  assert.equal(nextChatGapped.members[0].runtime.liveStreamSeq, 10);
  assert.equal(nextChatGapped.members[0].runtime.liveStreamingText, completeNext.runtime.liveStreamingText);
  assert.deepEqual(nextChatGapped.members[0].runtime.liveWorkLog, shortLocalWl);

  const nextChatCompleted = { members: [structuredClone(prefixCompletedNext)] };
  fbSandbox.preserveChatStreamingState({ members: [structuredClone(truncatedPrev)] }, nextChatCompleted);
  assert.equal(nextChatCompleted.members[0].runtime.liveStreamingText, "完整前缀 + 后半段尾串");
  assert.equal(nextChatCompleted.members[0].runtime.liveThinkingText, "完整思考前缀 + 后半段思考");
  assert.deepEqual(nextChatCompleted.members[0].runtime.liveWorkLog, fullerServerWl);
});

test("Scenario 10: focus switch hydrates busy non-summary chats without sseClientId, and falls back when /api/events/focus fails or returns updated:false", async () => {
  let focusMode = "updated_false";
  const h = createSyncHarness({
    apiImpl: async (url) => {
      if (url === "/api/events/focus") {
        if (focusMode === "throw") throw new Error("network down");
        if (focusMode === "updated_false") return { ok: true, updated: false };
        return { ok: true, updated: true };
      }
      if (url.startsWith("/api/chats/")) {
        const cid = url.split("?")[0].slice("/api/chats/".length);
        return {
          chat: {
            id: cid,
            title: `Hydrated ${cid}`,
            _summary: false,
            busy: true,
            updatedAt: 2000,
            timeline: [{ id: "m1", text: "ok", ts: 1000 }],
            members: [{ id: "mod", role: "moderator", runtime: { busy: true, inTurn: true, liveStreamSeq: 2, liveStreamingText: "完整流" } }],
          },
        };
      }
      return { ok: true };
    },
  });

  h.sandbox.state.chats = [
    {
      id: "chat_busy_a",
      title: "Busy A",
      _summary: false,
      busy: true,
      updatedAt: 1000,
      timeline: [{ id: "m1", text: "old", ts: 1000 }],
      members: [{ id: "mod_a", role: "moderator", runtime: { busy: true, inTurn: true } }],
    },
    {
      id: "chat_busy_b",
      title: "Busy B",
      _summary: false,
      busy: false,
      updatedAt: 1000,
      timeline: [{ id: "m2", text: "old", ts: 1000 }],
      members: [{ id: "mod_b", role: "moderator", runtime: { busy: false, inTurn: true } }],
    },
  ];

  // 10a) !sseClientId -> navigateTo / openInSplitView / toggleSplitView hydrate busy non-summary chats
  vm.runInContext('sseClientId = ""', h.sandbox);
  h.sandbox.navigateTo({ kind: "chat", id: "chat_busy_a" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.calls.api.filter((c) => c.url === "/api/events/focus").length, 0);
  assert.equal(h.calls.api.filter((c) => c.url === "/api/chats/chat_busy_a?tail=50&includeWorkLog=0").length, 1);

  h.sandbox.openInSplitView({ kind: "chat", id: "chat_busy_b" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.calls.api.filter((c) => c.url === "/api/events/focus").length, 0);
  assert.equal(h.calls.api.filter((c) => c.url === "/api/chats/chat_busy_b?tail=50&includeWorkLog=0").length, 1);

  h.sandbox.toggleSplitView(false);
  h.sandbox.toggleSplitView(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.calls.api.filter((c) => c.url === "/api/events/focus").length, 0);
  assert.equal(h.calls.api.filter((c) => c.url === "/api/chats/chat_busy_b?tail=50&includeWorkLog=0").length, 2);

  // 10b) With sseClientId set, POST /api/events/focus returning { updated: false } triggers hydrate fallback for visible busy chat
  h.sandbox.toggleSplitView(false);
  vm.runInContext('sseClientId = "cli_focus_1"', h.sandbox);
  h.sandbox.getFocusReporter().reset();
  focusMode = "updated_false";
  h.sandbox.navigateTo({ kind: "chat", id: "chat_busy_a" });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(h.calls.api.filter((c) => c.url === "/api/events/focus").length, 1);
  assert.equal(h.calls.api.filter((c) => c.url === "/api/chats/chat_busy_a?tail=50&includeWorkLog=0").length, 2);

  // 10c) POST /api/events/focus throwing triggers hydrate fallback for visible busy chat
  h.sandbox.getFocusReporter().reset();
  focusMode = "throw";
  h.sandbox.navigateTo({ kind: "chat", id: "chat_busy_b" });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(h.calls.api.filter((c) => c.url === "/api/events/focus").length, 2);
  assert.equal(h.calls.api.filter((c) => c.url === "/api/chats/chat_busy_b?tail=50&includeWorkLog=0").length, 3);
});

test("Scenario 11: QA P1 #1 cross-turn startedAt advance wins in merge/preserve, and QA P2 #3 keeps _streamGapped until BOTH liveStreamingText and finite liveStreamSeq exist", () => {
  const turn1 = {
    id: "mod_1",
    role: "moderator",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: 1000,
      liveStreamSeq: 10,
      liveStreamingText: "TURN1",
      liveThinkingText: "TURN1_THINK",
      liveWorkLog: [{ id: "old_wl", verb: "Read", state: "done" }],
      _streamGapped: true,
    },
  };
  const turn2 = {
    id: "mod_1",
    role: "moderator",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: 2000,
      liveStreamSeq: 3,
      liveStreamingText: "TURN2",
      liveThinkingText: "TURN2_THINK",
      liveWorkLog: [{ id: "new_wl", verb: "Edit", state: "running" }],
    },
  };

  // P1 #1 via mergeMemberStreamingRuntime (both when Turn 1 is gapped and when not gapped)
  const mergedNewTurn = mergeMemberStreamingRuntime(turn1, turn2);
  assert.equal(mergedNewTurn.runtime.startedAt, 2000);
  assert.equal(mergedNewTurn.runtime.liveStreamSeq, 3);
  assert.equal(mergedNewTurn.runtime.liveStreamingText, "TURN2");
  assert.equal(mergedNewTurn.runtime.liveThinkingText, "TURN2_THINK");
  assert.equal(mergedNewTurn.runtime._streamGapped, false);
  assert.deepEqual(mergedNewTurn.runtime.liveWorkLog, turn2.runtime.liveWorkLog);

  const turn1Ungapped = { ...turn1, runtime: { ...turn1.runtime, _streamGapped: false } };
  const mergedUngappedNewTurn = mergeMemberStreamingRuntime(turn1Ungapped, turn2);
  assert.equal(mergedUngappedNewTurn.runtime.startedAt, 2000);
  assert.equal(mergedUngappedNewTurn.runtime.liveStreamSeq, 3);
  assert.equal(mergedUngappedNewTurn.runtime.liveStreamingText, "TURN2");
  assert.equal(mergedUngappedNewTurn.runtime._streamGapped, false);

  // New turn with no stream fields yet drops ALL Turn 1 buffers and clears _streamGapped
  const turn2Bare = { id: "mod_1", role: "moderator", runtime: { busy: true, inTurn: true, startedAt: 2000 } };
  const mergedBareNewTurn = mergeMemberStreamingRuntime(turn1Ungapped, turn2Bare);
  assert.equal(mergedBareNewTurn.runtime.startedAt, 2000);
  assert.equal(mergedBareNewTurn.runtime.liveStreamingText, undefined);
  assert.equal(mergedBareNewTurn.runtime.liveStreamSeq, undefined);
  assert.equal(mergedBareNewTurn.runtime.liveWorkLog, undefined);
  assert.equal(mergedBareNewTurn.runtime._streamGapped, false);

  // P2 #3: partial stream fields MUST keep _streamGapped: true (&& instead of ||)
  const gappedSameTurn = {
    id: "mod_1",
    role: "moderator",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: 1000,
      liveStreamSeq: 14,
      liveStreamingText: "GAPPED_TAIL",
      liveThinkingText: "GAPPED_THINK",
      liveWorkLog: [{ id: "g1" }],
      _streamGapped: true,
    },
  };
  const seqOnly = { id: "mod_1", role: "moderator", runtime: { busy: true, inTurn: true, startedAt: 1000, liveStreamSeq: 15 } };
  const textOnly = { id: "mod_1", role: "moderator", runtime: { busy: true, inTurn: true, startedAt: 1000, liveStreamingText: "ONLY_TEXT" } };
  const emptySeq = { id: "mod_1", role: "moderator", runtime: { busy: true, inTurn: true, startedAt: 1000, liveStreamingText: "ONLY_TEXT", liveStreamSeq: "" } };
  const nanSeq = { id: "mod_1", role: "moderator", runtime: { busy: true, inTurn: true, startedAt: 1000, liveStreamingText: "ONLY_TEXT", liveStreamSeq: Number.NaN } };
  const fullSnap = { id: "mod_1", role: "moderator", runtime: { busy: true, inTurn: true, startedAt: 1000, liveStreamingText: "FULL_TEXT", liveStreamSeq: 15 } };

  const mergedSeqOnly = mergeMemberStreamingRuntime(gappedSameTurn, seqOnly);
  assert.equal(mergedSeqOnly.runtime._streamGapped, true);
  assert.equal(mergedSeqOnly.runtime.liveStreamingText, undefined);
  assert.equal(mergedSeqOnly.runtime.liveStreamSeq, 15);

  const mergedTextOnly = mergeMemberStreamingRuntime(gappedSameTurn, textOnly);
  assert.equal(mergedTextOnly.runtime._streamGapped, true);
  assert.equal(mergedTextOnly.runtime.liveStreamSeq, undefined);

  assert.equal(mergeMemberStreamingRuntime(gappedSameTurn, emptySeq).runtime._streamGapped, true);
  assert.equal(mergeMemberStreamingRuntime(gappedSameTurn, nanSeq).runtime._streamGapped, true);

  // Verify subsequent seq:16 incremental delta is STILL blocked by _streamGapped after seqOnly merge!
  const streamChunk = sliceBetween(
    APP_SRC,
    "function handleSseTurnStreamEvent(",
    "function handleSseMemberProgressEvent(",
  );
  const hydrateCalls = [];
  const streamSb = {
    state: { chats: [{ id: "c_gap", members: [mergedSeqOnly] }] },
    ensureChatHydrated: (cid, opts) => hydrateCalls.push({ cid, opts }),
    cancelFlatStreamFlush: () => {},
    scheduleFlatStreamFlush: () => {},
    Number,
    String,
    Boolean,
  };
  vm.createContext(streamSb);
  vm.runInContext(streamChunk, streamSb);
  assert.equal(
    streamSb.handleSseTurnStreamEvent({
      chatId: "c_gap",
      memberId: "mod_1",
      startedAt: 1000,
      firstSeq: 16,
      seq: 16,
      reset: false,
      textDelta: '/src/models/index.js"}]}\n```',
    }),
    false,
  );
  assert.equal(mergedSeqOnly.runtime._streamGapped, true);
  assert.equal(mergedSeqOnly.runtime.liveStreamingText, undefined);
  assert.equal(hydrateCalls.length, 1);

  // Only when BOTH liveStreamingText (string) AND finite liveStreamSeq arrive does _streamGapped clear to false
  const recovered = mergeMemberStreamingRuntime(mergedSeqOnly, fullSnap);
  assert.equal(recovered.runtime._streamGapped, false);
  assert.equal(recovered.runtime.liveStreamingText, "FULL_TEXT");
  assert.equal(recovered.runtime.liveStreamSeq, 15);

  // Verify preserveChatStreamingState fallback mirrors P1 #1 and P2 #3 identically
  const preserveChunk = sliceBetween(
    APP_SRC,
    "function preserveChatStreamingState(prevChat, nextChat) {",
    "function carryForwardChatSyncState(",
  );
  const fbSandbox = { getWorkbenchModules: () => null, Map, Array, Number, Boolean, String };
  vm.createContext(fbSandbox);
  vm.runInContext(preserveChunk, fbSandbox);

  const nextChatTurn2 = { members: [structuredClone(turn2)] };
  fbSandbox.preserveChatStreamingState({ members: [structuredClone(turn1Ungapped)] }, nextChatTurn2);
  assert.equal(nextChatTurn2.members[0].runtime.startedAt, 2000);
  assert.equal(nextChatTurn2.members[0].runtime.liveStreamSeq, 3);
  assert.equal(nextChatTurn2.members[0].runtime.liveStreamingText, "TURN2");
  assert.equal(nextChatTurn2.members[0].runtime._streamGapped, false);

  const nextChatSeqOnly = { members: [structuredClone(seqOnly)] };
  fbSandbox.preserveChatStreamingState({ members: [structuredClone(gappedSameTurn)] }, nextChatSeqOnly);
  assert.equal(nextChatSeqOnly.members[0].runtime._streamGapped, true);
  assert.equal(nextChatSeqOnly.members[0].runtime.liveStreamingText, undefined);

  const nextChatTextOnly = { members: [structuredClone(textOnly)] };
  fbSandbox.preserveChatStreamingState({ members: [structuredClone(gappedSameTurn)] }, nextChatTextOnly);
  assert.equal(nextChatTextOnly.members[0].runtime._streamGapped, true);
  assert.equal(nextChatTextOnly.members[0].runtime.liveStreamSeq, undefined);

  const nextChatFull = { members: [structuredClone(fullSnap)] };
  fbSandbox.preserveChatStreamingState({ members: nextChatSeqOnly.members }, nextChatFull);
  assert.equal(nextChatFull.members[0].runtime._streamGapped, false);
  assert.equal(nextChatFull.members[0].runtime.liveStreamingText, "FULL_TEXT");
  assert.equal(nextChatFull.members[0].runtime.liveStreamSeq, 15);
});
