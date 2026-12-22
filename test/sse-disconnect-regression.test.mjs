import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_BACKPRESSURE_GRACE_MS,
  DEFAULT_MAX_BACKPRESSURE_BYTES,
  DEFAULT_SOFT_BACKPRESSURE_BYTES,
  SseDeltaBus,
} from "../src/transport/sse-delta-bus.mjs";
import { createAdminServer } from "../src/admin-server.mjs";
import {
  applyChatMetaDelta,
  applyMemberProgress,
  applyMessageUpdated,
} from "../src/ui/modules/sse-delta-client.js";
import { installWorkbenchModules } from "../src/ui/modules/bootstrap.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "src", "ui");

function makeTempDir(prefix = "wb-sse-reg-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockSseResponse({ writableLength = 0 } = {}) {
  const emitter = new EventEmitter();
  const chunks = [];
  let bytesWritten = 0;

  const res = Object.assign(emitter, {
    destroyed: false,
    writableEnded: false,
    writableLength,
    write(chunk) {
      const str = String(chunk);
      chunks.push(str);
      bytesWritten += Buffer.byteLength(str, "utf8");
      return true;
    },
    destroy() {
      if (res.destroyed) return;
      res.destroyed = true;
      res.emit("close");
    },
    get bytesWritten() {
      return bytesWritten;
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

function makeFakeSessionFactory() {
  let seq = 0;
  return (opts) => {
    const id = `fake-sse-conv-${++seq}`;
    let alive = true;
    return {
      get alive() {
        return alive;
      },
      conversationId: opts.resumeConversationId || id,
      async sendTurn() {
        return { conversation_id: opts.resumeConversationId || id, response: "ok", workLog: [] };
      },
      async abortTurn() {},
      close() {
        alive = false;
      },
      async closeAndWait() {
        alive = false;
      },
    };
  };
}

function seedLargeTimeline(chat, targetMinBytes = 2.6 * 1024 * 1024) {
  const chunkText = "SSE regression payload line for realistic large chat timeline serialization. ".repeat(14);
  const timeline = [];
  let approxBytes = 0;
  let i = 0;
  while (approxBytes < targetMinBytes) {
    const msg = {
      id: `msg_seed_${++i}`,
      ts: 1700000000000 + i * 1000,
      kind: i % 2 === 0 ? "member" : "owner",
      sender:
        i % 2 === 0
          ? { memberId: "mem_mod", role: "moderator", label: "主管理", roleTag: "主管理" }
          : { memberId: "owner", role: "owner", label: "我", roleTag: "" },
      text: `[#${i}] ${chunkText}`,
      actions: [],
      workLog: [],
    };
    timeline.push(msg);
    approxBytes += Buffer.byteLength(JSON.stringify(msg), "utf8");
  }
  chat.timeline = timeline;
  chat.updatedAt = Date.now();
  return Buffer.byteLength(JSON.stringify(chat), "utf8");
}

async function openSseStream(url, signal) {
  const resp = await fetch(url, { signal });
  assert.equal(resp.status, 200);
  const events = [];
  let rawBytes = 0;
  const waiters = [];
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  const notify = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (w.predicate(events)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(events);
      }
    }
  };

  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        rawBytes += value.byteLength;
        buf += decoder.decode(value, { stream: true });
        const blocks = buf.split("\n\n");
        buf = blocks.pop() || "";
        for (const raw of blocks) {
          const block = raw.trim();
          if (!block || block.startsWith(":")) continue;
          let event = "message";
          let dataRaw = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataRaw += line.slice(5).trim();
          }
          let data = null;
          try {
            data = dataRaw ? JSON.parse(dataRaw) : null;
          } catch {
            data = dataRaw;
          }
          events.push({ event, data, rawBytes: Buffer.byteLength(raw, "utf8") });
          notify();
        }
      }
    } catch {
      // Closed
    }
  })();

  const waitFor = (predicate, timeoutMs = 3000) => {
    if (predicate(events)) return Promise.resolve(events);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`SSE timeout (${timeoutMs}ms); got: ${events.map((e) => e.event).join(",")}`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, timer });
    });
  };

  return {
    resp,
    events,
    waitFor,
    pump,
    get rawBytes() {
      return rawBytes;
    },
  };
}

test("Backpressure controller: transient >2 MiB burst survives, drains cleanly, sustained stall disconnects, and >16 MiB OOM limit disconnects immediately", () => {
  assert.equal(DEFAULT_SOFT_BACKPRESSURE_BYTES, 2 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_BACKPRESSURE_BYTES, 16 * 1024 * 1024);
  assert.equal(DEFAULT_BACKPRESSURE_GRACE_MS, 10_000);

  let now = 1_000_000;
  const warnings = [];
  const bus = new SseDeltaBus({
    coalesceWindowMs: 0,
    nowFn: () => now,
    logger: {
      warn: (msg) => {
        warnings.push(msg);
        // Simulate admin-server logger broadcasting event: log back through the bus
        bus.writeRawToAll(`event: log\ndata: ${JSON.stringify({ msg })}\n\n`, { droppable: true });
      },
    },
  });

  const burstRes = createMockSseResponse({ writableLength: 3 * 1024 * 1024 });
  const stalledRes = createMockSseResponse({ writableLength: 3 * 1024 * 1024 });
  const oomRes = createMockSseResponse({ writableLength: 17 * 1024 * 1024 });

  bus.registerClient("burst", burstRes, { activeChatIds: ["c1"], supportsDelta: true });
  bus.registerClient("stalled", stalledRes, { activeChatIds: ["c1"], supportsDelta: true });
  bus.registerClient("oom", oomRes, { activeChatIds: ["c1"], supportsDelta: true });

  // 1) Initial frame: oom (>16 MiB) disconnected immediately; burst & stalled (>2 MiB soft, <=16 MiB hard) drop droppable frames and STAY CONNECTED
  bus.writeRawToAll("event: status\ndata: {\"ok\":true}\n\n", { droppable: true });
  bus.emitTurnStream({ chatId: "c1", memberId: "m1", seq: 1, textDelta: "hi" });
  bus.emitMemberProgress({ chatId: "c1", memberId: "m1", busy: true, lastActivity: "step" });

  assert.equal(oomRes.destroyed, true);
  assert.equal(burstRes.destroyed, false);
  assert.equal(stalledRes.destroyed, false);
  assert.equal(burstRes.getEvents().length, 0);
  assert.equal(stalledRes.getEvents().length, 0);

  // Critical non-droppable message STILL passes during grace window
  bus.emitMessageAppended({ chatId: "c1", message: { id: "m_crit", text: "critical" } });
  assert.equal(burstRes.getEvents().length, 1);
  assert.equal(burstRes.getEvents()[0].event, "message_appended");

  // 2) After 5s (<10s grace), burst client drains -> recovers completely
  now += 5_000;
  burstRes.writableLength = 0;
  burstRes.emit("drain");
  const burstCountBeforeRecover = burstRes.getEvents().length;
  bus.writeRawToAll("event: status\ndata: {\"recovered\":true}\n\n", { droppable: true });
  assert.equal(burstRes.destroyed, false);
  assert.equal(burstRes.getEvents().length, burstCountBeforeRecover + 1);
  assert.equal(stalledRes.destroyed, false);

  // 3) After another 5.5s (total 10.5s >= 10s grace without drain), stalledRes disconnects cleanly
  now += 5_500;
  bus.writeRawToAll(": ping\n\n", { droppable: true });
  assert.equal(burstRes.destroyed, false);
  assert.equal(stalledRes.destroyed, true);

  const stats = bus.getStats();
  assert.equal(stats.clientCount, 1);
  assert.equal(stats.backpressureDisconnects, 2);
  assert.equal(stats.backpressureHardDisconnects, 1);
  assert.equal(stats.backpressureSustainedDisconnects, 1);
  assert.equal(stats.backpressureActiveClients, 0);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /reason=hard_backpressure_limit/);
  assert.match(warnings[1], /reason=sustained_backpressure/);

  bus.dispose();
});

test("Large >=2.5 MiB chat: markChatRead, action write-back, turn completion, depsWarming, injectedMemories, preview_server, resource_updated, and context_compacted never send full timeline to ?delta=1 clients", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    chatSessionFactory: makeFakeSessionFactory(),
  });
  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });
  const base = `http://${host}:${port}`;

  const created = admin.collabChats.createChat({ title: "大对话SSE回归验证" });
  const chatId = created.id;
  const rawChat = admin.collabChats._getRawChat(chatId);
  const fullBytes = seedLargeTimeline(rawChat, 2.6 * 1024 * 1024);
  assert.ok(fullBytes >= 2.5 * 1024 * 1024, `expected >=2.5 MiB chat, got ${fullBytes}`);
  rawChat.unreadCount = 3;
  admin.collabChats.persistChatById(chatId);

  const ctrlFocused = new AbortController();
  const ctrlOther = new AbortController();
  const ctrlLegacy = new AbortController();
  t.after(() => {
    ctrlFocused.abort();
    ctrlOther.abort();
    ctrlLegacy.abort();
  });

  const deltaFocused = await openSseStream(`${base}/api/events?delta=1&chats=${chatId}`, ctrlFocused.signal);
  const deltaOther = await openSseStream(`${base}/api/events?delta=1&chats=chat_unfocused`, ctrlOther.signal);
  const legacy = await openSseStream(`${base}/api/events`, ctrlLegacy.signal);
  await Promise.all([
    deltaFocused.waitFor((evs) => evs.some((e) => e.event === "sse_hello")),
    deltaOther.waitFor((evs) => evs.some((e) => e.event === "sse_hello")),
    legacy.waitFor((evs) => evs.some((e) => e.event === "status")),
  ]);

  const initialUnreadUpdatedAt = rawChat.updatedAt;

  // Allow the legacy full-chat client (receiving 9x ~2.6 MiB frames) to drain over loopback TCP between bursts
  const tickDrain = () => new Promise((r) => setTimeout(r, 15));

  // 1) markChatRead -> chat_meta_delta({unreadCount:0}) with unchanged updatedAt, NO full chat_updated
  admin.collabChats.markChatRead(chatId);
  await deltaFocused.waitFor((evs) => evs.some((e) => e.event === "chat_meta_delta" && e.data?.patch?.unreadCount === 0));
  const readMeta = deltaFocused.events.find((e) => e.event === "chat_meta_delta" && e.data?.patch?.unreadCount === 0);
  assert.equal(readMeta.data.updatedAt, initialUnreadUpdatedAt);
  assert.equal("timeline" in readMeta.data.patch, false);

  // 2) injectedMemories + depsWarming + action write-back + turn completion (deltaCovered paths)
  const devMember = rawChat.members[0];
  admin.collabChats._emitChatMetaDelta(rawChat, { injectedMemories: [{ id: "mem_1", title: "Rule" }] }, rawChat.updatedAt);
  admin.collabChats._emitChatUpdated(rawChat, { persist: false, deltaCovered: true });
  await tickDrain();
  admin.collabChats._emitMemberProgressDelta(rawChat, devMember, { depsWarming: true, lastActivity: "预装依赖中" });
  admin.collabChats._emitChatUpdated(rawChat, { persist: false, deltaCovered: true });
  await tickDrain();
  const msgEntry = rawChat.timeline[rawChat.timeline.length - 1];
  admin.collabChats._emit("message_updated", {
    chatId,
    messageId: msgEntry.id,
    patch: { actions: [{ type: "handoff", ok: true, label: "已交接" }] },
    updatedAt: rawChat.updatedAt,
  });
  admin.collabChats._emitChatUpdated(rawChat, { persist: false, deltaCovered: true });
  await tickDrain();

  // 3) updateChat (metaOnly default path)
  admin.collabChats.updateChat(chatId, { title: "大对话SSE回归验证-改名" });
  await tickDrain();

  // 4) preview_server & resource_updated callbacks
  admin.resourceManager.onEvent("preview_server", {
    chatId,
    action: "started",
    server: { id: "srv_1", status: "running", url: "https://app.localhost" },
  });
  await tickDrain();
  admin.resourceManager.onEvent("resource_updated", {
    chatId,
    resource: { id: "res_1", kind: "doc", title: "Doc" },
  });
  await tickDrain();

  // 5) context_compacted strips chat.timeline for delta clients while legacy keeps full chat
  const formatted = admin.collabChats.getChat(chatId);
  admin.collabChats._emit("context_compacted", {
    chatId,
    memberId: devMember.id,
    memberLabel: devMember.label,
    mode: "manual",
    summary: "compressed",
    usedFallbackSummary: false,
    chat: formatted,
  });
  await tickDrain();

  // 6) chat_rewound sends full timeline ONLY to focused delta + legacy; unfocused delta gets needsResync: true
  admin.collabChats._emit("chat_rewound", {
    chatId,
    scope: "chat",
    chat: formatted,
  });

  await Promise.all([
    deltaFocused.waitFor(
      (evs) =>
        evs.some((e) => e.event === "message_updated") &&
        evs.some((e) => e.event === "member_progress" && e.data?.lastActivity === "预装依赖中") &&
        evs.some((e) => e.event === "chat_meta_delta" && e.data?.patch?.title === "大对话SSE回归验证-改名") &&
        evs.some((e) => e.event === "chat_meta_delta" && Array.isArray(e.data?.patch?.injectedMemories)) &&
        evs.some((e) => e.event === "preview_server") &&
        evs.some((e) => e.event === "resource_updated") &&
        evs.some((e) => e.event === "context_compacted") &&
        evs.some((e) => e.event === "chat_updated"),
    ),
    deltaOther.waitFor((evs) => evs.some((e) => e.event === "chat_meta_delta" && e.data?.patch?.needsResync === true)),
    legacy.waitFor(
      (evs) =>
        evs.some((e) => e.event === "chat_updated" && e.data?.chat?.id === chatId) &&
        evs.some((e) => e.event === "context_compacted"),
    ),
  ]);

  // Verify deltaFocused ONLY got chat_updated for the single explicit chat_rewound event
  const focusedFullUpdates = deltaFocused.events.filter((e) => e.event === "chat_updated");
  assert.equal(focusedFullUpdates.length, 1, `expected only 1 focused rewind chat_updated, got ${focusedFullUpdates.length}`);

  // Verify deltaFocused context_compacted carries NO chat / NO timeline
  const deltaCompacted = deltaFocused.events.find((e) => e.event === "context_compacted");
  assert.ok(deltaCompacted);
  assert.equal("chat" in deltaCompacted.data, false);
  const legacyCompacted = legacy.events.find((e) => e.event === "context_compacted");
  assert.ok(legacyCompacted?.data?.chat?.timeline?.length > 0);

  // Verify deltaOther (unfocused) received ZERO chat_updated frames and stayed tiny
  assert.equal(deltaOther.events.filter((e) => e.event === "chat_updated").length, 0);
  assert.ok(
    deltaOther.rawBytes < 200_000,
    `unfocused delta client received way too many bytes: ${deltaOther.rawBytes}`,
  );
  // No chat_meta_delta anywhere carried timeline / _summary / timelineCount / checkpointsCount
  for (const ev of [...deltaFocused.events, ...deltaOther.events]) {
    if (ev.event === "chat_meta_delta") {
      assert.equal("timeline" in (ev.data?.patch || {}), false);
      assert.equal("_summary" in (ev.data?.patch || {}), false);
      assert.equal("timelineCount" in (ev.data?.patch || {}), false);
      assert.equal("checkpointsCount" in (ev.data?.patch || {}), false);
    }
  }

  const busStats = admin.sseDeltaBus.getStats();
  assert.equal(busStats.backpressureDisconnects, 0);
});

test("status broadcast coalesces rapid non-critical bursts while keeping critical transitions immediate", async (t) => {
  const dataDir = makeTempDir("wb-sse-status-");
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    statusMinIntervalMs: 300,
    chatSessionFactory: makeFakeSessionFactory(),
  });
  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });
  const base = `http://${host}:${port}`;

  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const stream = await openSseStream(`${base}/api/events?delta=1`, ctrl.signal);
  await stream.waitFor((evs) => evs.some((e) => e.event === "status"));

  const beforeCount = stream.events.filter((e) => e.event === "status").length;
  // Fire 15 rapid unread/meta deltas over 300ms
  const chat = admin.collabChats.createChat({ title: "Status Throttle Test" });
  for (let i = 1; i <= 15; i++) {
    const raw = admin.collabChats._getRawChat(chat.id);
    raw.unreadCount = i;
    admin.collabChats._emitChatMetaDelta(raw, { unreadCount: i }, Date.now() + i);
    await new Promise((r) => setTimeout(r, 15));
  }
  await new Promise((r) => setTimeout(r, 450));
  const afterCount = stream.events.filter((e) => e.event === "status").length;
  const emitted = afterCount - beforeCount;
  assert.ok(emitted >= 1 && emitted <= 4, `expected coalesced status count in [1..4], got ${emitted}`);
});

test("Frontend reducers & app.js: chat_meta_delta strips timeline/_summary/timelineCount, handles needsResync, upsertChatInState preserves timeline, and member_progress syncs topbar/retry helpers", () => {
  const timelineRef = [{ id: "m1", kind: "owner", text: "keep me", ts: 100 }];
  const chat = {
    id: "c1",
    title: "Keep Timeline",
    _summary: false,
    timeline: timelineRef,
    timelineCount: 1,
    unreadCount: 2,
    members: [{ id: "dev_1", role: "dev", label: "Dev", runtime: { busy: true, liveWorkLog: [] } }],
  };

  // 1) Reducer strips timeline / _summary / timelineCount / checkpointsCount / needsResync
  const changed = applyChatMetaDelta(chat, {
    unreadCount: 0,
    timeline: [],
    _summary: true,
    timelineCount: 0,
    checkpointsCount: 9,
    needsResync: true,
  });
  assert.equal(changed, true);
  assert.equal(chat.unreadCount, 0);
  assert.strictEqual(chat.timeline, timelineRef);
  assert.equal(chat._summary, false);
  assert.equal(chat.timelineCount, 1);
  assert.equal("checkpointsCount" in chat, false);
  assert.equal("needsResync" in chat, false);

  // 2) message_updated & member_progress mutate in place without touching timeline
  assert.equal(
    applyMessageUpdated(chat, { messageId: "m1", patch: { text: "updated", actions: [{ type: "handoff", ok: true }] } }),
    true,
  );
  assert.equal(chat.timeline[0].text, "updated");
  assert.equal(
    applyMemberProgress(chat, {
      memberId: "dev_1",
      busy: false,
      inTurn: false,
      depsWarming: false,
      verification: { status: "passed" },
    }),
    true,
  );
  assert.equal(chat.members[0].runtime.busy, false);
  assert.deepEqual(chat.members[0].runtime.verification, { status: "passed" });
  assert.strictEqual(chat.timeline, timelineRef);

  // 3) Verify app.js upsertChatInState & handleSseChatMetaDeltaEvent in VM
  const appSrc = fs.readFileSync(path.join(UI_DIR, "app.js"), "utf8");
  const upsertStart = appSrc.indexOf("function upsertChatInState(");
  const upsertEnd = appSrc.indexOf("function populateReviewerSelect(");
  const deltaStart = appSrc.indexOf("function handleSseMemberProgressEvent(");
  const deltaEnd = appSrc.indexOf('if (typeof window !== "undefined" && typeof window.addEventListener', deltaStart);
  assert.ok(upsertStart >= 0 && upsertEnd > upsertStart);
  assert.ok(deltaStart >= 0 && deltaEnd > deltaStart);

  const calls = { hydrate: [], topbar: 0, retry: 0, badge: 0, permDock: 0, askHost: 0 };
  const mockWindow = {
    WorkbenchAskUserQuestion: { syncHost: () => { calls.askHost++; } },
    AgentWorkbench: {},
  };
  installWorkbenchModules(mockWindow);
  const paneEl = { querySelector: () => null };
  const sandbox = {
    window: mockWindow,
    document: { getElementById: () => null },
    state: {
      chats: [chat],
      activeView: { kind: "chat", id: "c1" },
      splitView: false,
      secondaryView: null,
      slotKeys: { primary: "k1" },
      manualInterruptModalChatId: "",
    },
    api: () => Promise.resolve({}),
    showToast: () => {},
    getWorkbenchModules: () => mockWindow.WorkbenchModules,
    getVisibleChatPanes: () => [{ slotName: "primary", container: paneEl }],
    syncBrowserWatchesFromChat: () => {},
    compareCollabChatsDesc: () => 0,
    renderSidebar: () => {},
    renderWorkspace: () => {},
    patchSingleCollabSidebarRow: () => true,
    updateLiveAreaForSlot: () => {},
    syncContextMeterForContainer: () => {},
    syncTopbarMembersPill: () => { calls.topbar++; },
    syncFailedMessageRetryButtons: () => { calls.retry++; },
    syncPermissionDockForContainer: () => { calls.permDock++; },
    syncChatWorkbenchBadgeInDom: () => { calls.badge++; },
    computeViewRenderKey: () => "k1",
    ensureChatHydrated: (cid) => { calls.hydrate.push(cid); },
    scheduleUiFlush: () => {},
    clearFlatStreamBuffer: () => {},
    _chatHydrateErrors: new Map(),
    _pendingLiveFlatThinkOpen: new Set(),
    CSS: { escape: (s) => s },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${appSrc.slice(upsertStart, upsertEnd)}\n${appSrc.slice(deltaStart, deltaEnd)}`, sandbox);

  // upsertChatInState with missing timeline must preserve existing hydrated timeline
  sandbox.upsertChatInState({ id: "c1", title: "MetaOnly", _metaOnly: true });
  assert.strictEqual(sandbox.state.chats[0].timeline, timelineRef);
  assert.equal(sandbox.state.chats[0].title, "MetaOnly");
  assert.equal(sandbox.state.chats[0]._summary, false);

  // handleSseChatMetaDeltaEvent triggers targeted helpers and needsResync hydration when visible
  sandbox.handleSseChatMetaDeltaEvent({
    chatId: "c1",
    patch: {
      resources: [{ id: "r1" }],
      pendingPermissions: [{ id: "p1" }],
      pendingQuestions: [{ id: "q1" }],
      needsResync: true,
    },
  });
  assert.equal(calls.badge, 1);
  assert.equal(calls.permDock, 1);
  assert.equal(calls.askHost, 1);
  assert.deepEqual(calls.hydrate, ["c1"]);
  assert.strictEqual(sandbox.state.chats[0].timeline, timelineRef);

  // When chat is NOT visible, needsResync marks _summary = true for lazy re-hydration on open
  sandbox.getVisibleChatPanes = () => [];
  sandbox.handleSseChatMetaDeltaEvent({
    chatId: "c1",
    patch: { needsResync: true },
  });
  assert.equal(sandbox.state.chats[0]._summary, true);

  // handleSseMemberProgressEvent syncs topbar pill and retry buttons on idle->busy transition
  sandbox.getVisibleChatPanes = () => [{ slotName: "primary", container: paneEl }];
  sandbox.handleSseMemberProgressEvent({ chatId: "c1", memberId: "dev_1", busy: true });
  assert.ok(calls.topbar >= 2);
  assert.equal(calls.retry, 1);

  // Unknown cid with rich metadata upserts safe _summary:true placeholder into state.chats (no timeline leak)
  assert.equal(
    sandbox.handleSseChatMetaDeltaEvent({
      chatId: "c_new_rich",
      patch: { title: "跨端新建群", status: "active", members: [{ id: "m1" }], timeline: [{ id: "bad" }] },
    }),
    true,
  );
  const createdPlaceholder = sandbox.state.chats.find((c) => c.id === "c_new_rich");
  assert.ok(createdPlaceholder);
  assert.equal(createdPlaceholder._summary, true);
  assert.ok(Array.isArray(createdPlaceholder.timeline));
  assert.equal(createdPlaceholder.timeline.length, 0);
  assert.equal(createdPlaceholder.title, "跨端新建群");

  // hasStructuralPatchKey triggers scheduleUiFlush for worktree/checkpoints/injectedMemories/pendingQuestions/teamStats/pinnedAt
  const flushCalls = [];
  sandbox.scheduleUiFlush = (flags) => flushCalls.push(flags);
  let keyCounter = 0;
  sandbox.computeViewRenderKey = () => `key_${++keyCounter}`;
  for (const fieldPatch of [
    { worktree: { worktreePath: "/tmp/wt1" } },
    { checkpoints: [{ id: "cp_1" }] },
    { injectedMemories: [{ id: "mem_1" }] },
    { pendingQuestions: [{ id: "q_1" }] },
    { teamStats: { devCount: 2, devBusy: 1 } },
    { pinnedAt: 123456 },
  ]) {
    flushCalls.length = 0;
    sandbox.state.slotKeys.primary = "key_prev";
    sandbox.handleSseChatMetaDeltaEvent({ chatId: "c1", patch: fieldPatch });
    assert.equal(
      flushCalls.some((f) => f.workspace === true),
      true,
      `expected workspace flush for ${Object.keys(fieldPatch).join(",")}`,
    );
  }

  // Unknown cid with minimal patch triggers debounced /api/chats?summary=1 sync
  const appSyncStart = appSrc.indexOf("let _chatsSummarySyncTimer = null;");
  const appSyncEnd = appSrc.indexOf("function handleSseChatMetaDeltaEvent(", appSyncStart);
  const syncApiCalls = [];
  const syncSandbox = {
    authRedirecting: false,
    pageUnloading: false,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    api: (url) => {
      syncApiCalls.push(url);
      return Promise.resolve({
        chats: [
          { id: "c1", _summary: true, title: "Keep Timeline", updatedAt: 0, timelineCount: 1 },
          { id: "c_new_min", _summary: true, title: "服务端新群", status: "active", timeline: [], timelineCount: 0, updatedAt: 99 },
        ],
      });
    },
    state: {
      chats: [{ id: "c1", _summary: false, title: "Keep Timeline", updatedAt: 0, timeline: timelineRef }],
    },
    compareCollabChatsDesc: () => 0,
    scheduleUiFlush: () => {},
    renderSidebar: () => {},
    getWorkbenchModules: () => mockWindow.WorkbenchModules,
    console,
  };
  vm.createContext(syncSandbox);
  vm.runInContext(
    `${appSrc.slice(appSyncStart, appSyncEnd)}\n${appSrc.slice(appSrc.indexOf("function handleSseChatMetaDeltaEvent("), deltaEnd)}`,
    syncSandbox,
  );
  assert.equal(syncSandbox.handleSseChatMetaDeltaEvent({ chatId: "c_new_min", patch: { unreadCount: 1 } }), false);
  assert.deepEqual(syncApiCalls, ["/api/chats?summary=1"]);

  // Verify connectSse registers chat_created listener
  assert.ok(appSrc.includes('es.addEventListener("chat_created"'), "app.js must listen for chat_created");
});

test("Review Fix 1: emitMemberProgress forwards all 7 runtime fields and terminal progress bypasses soft backpressure", () => {
  const bus = new SseDeltaBus({ coalesceWindowMs: 0 });
  const healthy = createMockSseResponse({ writableLength: 0 });
  const softPressured = createMockSseResponse({ writableLength: 3 * 1024 * 1024 }); // between 2 MiB soft & 16 MiB hard

  bus.registerClient("healthy", healthy, { activeChatIds: ["c1"], supportsDelta: true });
  bus.registerClient("soft", softPressured, { activeChatIds: ["c1"], supportsDelta: true });

  const verification = { status: "passed", attempts: 1, maxAttempts: 2, summary: "ok", issues: [] };
  const pendingJobs = [{ id: "q1", snippet: "next task" }];

  // 1) Non-terminal progress: healthy receives ALL 7 fields; softPressured drops it without disconnecting
  bus.emitMemberProgress({
    chatId: "c1",
    memberId: "m1",
    busy: true,
    inTurn: true,
    startedAt: 1700000001234,
    status: "running",
    currentTask: "修复 SSE 丢字段",
    lastActivity: "editing file",
    depsWarming: true,
    verification,
    activeBatchId: "batch_42",
    pendingCount: 2,
    pendingJobs,
  });

  const healthyRunning = healthy.getEvents();
  assert.equal(healthyRunning.length, 1);
  const p = healthyRunning[0].data;
  assert.equal(p.startedAt, 1700000001234);
  assert.equal(p.currentTask, "修复 SSE 丢字段");
  assert.equal(p.depsWarming, true);
  assert.deepEqual(p.verification, verification);
  assert.equal(p.activeBatchId, "batch_42");
  assert.equal(p.pendingCount, 2);
  assert.deepEqual(p.pendingJobs, pendingJobs);
  assert.equal(softPressured.getEvents().length, 0);
  assert.equal(softPressured.destroyed, false);

  // 2) Terminal progress: MUST NOT be dropped even while in soft backpressure zone
  bus.emitMemberProgress({
    chatId: "c1",
    memberId: "m1",
    busy: false,
    inTurn: false,
    startedAt: 0,
    status: "idle",
    currentTask: "",
    depsWarming: false,
    verification,
    activeBatchId: null,
    pendingCount: 0,
    pendingJobs: [],
    terminal: true,
  });

  const softEvents = softPressured.getEvents();
  assert.equal(softEvents.length, 1);
  assert.equal(softEvents[0].event, "member_progress");
  assert.equal(softEvents[0].data.busy, false);
  assert.equal(softEvents[0].data.inTurn, false);
  assert.equal(softEvents[0].data.startedAt, 0);
  assert.equal(softEvents[0].data.activeBatchId, null);
  assert.equal(softEvents[0].data.pendingCount, 0);
  assert.deepEqual(softEvents[0].data.pendingJobs, []);
  assert.deepEqual(softEvents[0].data.verification, verification);
  assert.equal(softPressured.destroyed, false);

  bus.dispose();
});

test("Review Fix 2: unfocused delta client receives busy:false and busyCount:0 on normal, error, and aborted turn exits", async (t) => {
  const dataDir = makeTempDir("wb-sse-busy-");
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  let mode = "normal";
  let abortRejector = null;
  const sessionFactory = (opts) => {
    const id = `fake-busy-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    let alive = true;
    return {
      get alive() { return alive; },
      conversationId: opts.resumeConversationId || id,
      async sendTurn() {
        if (mode === "error") {
          throw new Error("simulated turn boom");
        }
        if (mode === "abort") {
          return await new Promise((_, reject) => {
            abortRejector = reject;
          });
        }
        await new Promise((r) => setTimeout(r, 15));
        return { conversation_id: opts.resumeConversationId || id, response: "完成", workLog: [] };
      },
      async abortTurn() {
        if (abortRejector) {
          const r = abortRejector;
          abortRejector = null;
          const err = new Error("手动中止");
          err.aborted = true;
          r(err);
        }
      },
      close() { alive = false; },
      async closeAndWait() { alive = false; },
    };
  };

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    chatSessionFactory: sessionFactory,
  });
  const { host, port } = await admin.start();
  t.after(async () => { await admin.stop(); });
  const base = `http://${host}:${port}`;

  const created = admin.collabChats.createChat({ title: "后台忙碌态同步测试" });
  const chatId = created.id;
  const modMember = admin.collabChats._getRawChat(chatId).members[0];

  const ctrlUnfocused = new AbortController();
  t.after(() => ctrlUnfocused.abort());
  const unfocused = await openSseStream(`${base}/api/events?delta=1&chats=other_chat`, ctrlUnfocused.signal);
  await unfocused.waitFor((evs) => evs.some((e) => e.event === "sse_hello"));

  const getBusyTransitions = () =>
    unfocused.events
      .filter((e) => e.event === "chat_meta_delta" && e.data?.chatId === chatId && e.data?.patch?.busy !== undefined)
      .map((e) => ({ busy: e.data.patch.busy, busyCount: e.data.patch.busyCount }));

  // 1) Normal turn completion
  mode = "normal";
  await admin.collabChats.sendOwnerMessage(chatId, "正常任务");
  await unfocused.waitFor(() => {
    const t = getBusyTransitions();
    return t.some((x) => x.busy === true) && t.at(-1)?.busy === false && t.at(-1)?.busyCount === 0;
  });

  // 2) Failed turn completion
  const countBeforeErr = getBusyTransitions().length;
  mode = "error";
  await admin.collabChats.sendOwnerMessage(chatId, "异常任务").catch(() => {});
  await unfocused.waitFor(() => {
    const t = getBusyTransitions().slice(countBeforeErr);
    return t.some((x) => x.busy === true) && t.at(-1)?.busy === false && t.at(-1)?.busyCount === 0;
  });

  // 3) Aborted turn
  const countBeforeAbort = getBusyTransitions().length;
  mode = "abort";
  const abortPromise = admin.collabChats.sendOwnerMessage(chatId, "待中止任务").catch(() => {});
  await unfocused.waitFor(() => getBusyTransitions().slice(countBeforeAbort).some((x) => x.busy === true));
  await admin.collabChats.abortMemberTurn(chatId, modMember.id, "用户取消", { clearQueue: true });
  await abortPromise;
  await unfocused.waitFor(() => {
    const t = getBusyTransitions().slice(countBeforeAbort);
    return t.at(-1)?.busy === false && t.at(-1)?.busyCount === 0;
  });

  assert.equal(unfocused.events.filter((e) => e.event === "chat_updated").length, 0);
});

test("Review Fix 3: cross-client createChat and large >=2.5 MiB forkChat emit lightweight chat_created summary to delta clients without MB timeline", async (t) => {
  const dataDir = makeTempDir("wb-sse-create-fork-");
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    chatSessionFactory: makeFakeSessionFactory(),
  });
  const { host, port } = await admin.start();
  t.after(async () => { await admin.stop(); });
  const base = `http://${host}:${port}`;

  const ctrlDelta = new AbortController();
  const ctrlLegacy = new AbortController();
  t.after(() => {
    ctrlDelta.abort();
    ctrlLegacy.abort();
  });
  const delta = await openSseStream(`${base}/api/events?delta=1&chats=unrelated`, ctrlDelta.signal);
  const legacy = await openSseStream(`${base}/api/events`, ctrlLegacy.signal);
  await Promise.all([
    delta.waitFor((evs) => evs.some((e) => e.event === "sse_hello")),
    legacy.waitFor((evs) => evs.some((e) => e.event === "status")),
  ]);

  // 1) Cross-client createChat
  const created = admin.collabChats.createChat({ title: "Kim自动建群" });
  const rawCreated = admin.collabChats._getRawChat(created.id);
  const seededBytes = seedLargeTimeline(rawCreated, 2.6 * 1024 * 1024);
  assert.ok(seededBytes >= 2.5 * 1024 * 1024);
  admin.collabChats.persistChatById(created.id);

  // 2) Fork the >=2.6 MiB chat
  const forkRes = admin.collabChats.forkChat(created.id, { title: "大对话分叉" });
  const forkedId = forkRes.chat.id;

  await Promise.all([
    delta.waitFor(
      (evs) =>
        evs.some((e) => e.event === "chat_created" && e.data?.chat?.id === created.id) &&
        evs.some((e) => e.event === "chat_created" && e.data?.chat?.id === forkedId),
    ),
    legacy.waitFor(
      (evs) =>
        evs.some((e) => e.event === "chat_updated" && e.data?.chat?.id === created.id) &&
        evs.some((e) => e.event === "chat_updated" && e.data?.chat?.id === forkedId),
    ),
  ]);

  const createdEv = delta.events.find((e) => e.event === "chat_created" && e.data?.chat?.id === created.id);
  const forkedEv = delta.events.find((e) => e.event === "chat_created" && e.data?.chat?.id === forkedId);
  assert.equal(createdEv.data.chat._summary, true);
  assert.deepEqual(createdEv.data.chat.timeline, []);
  assert.equal(forkedEv.data.chat._summary, true);
  assert.deepEqual(forkedEv.data.chat.timeline, []);
  assert.ok(forkedEv.data.chat.timelineCount > 100);
  assert.ok(forkedEv.rawBytes < 32 * 1024, `forked chat_created must be tiny, got ${forkedEv.rawBytes}B`);
  assert.equal(delta.events.filter((e) => e.event === "chat_updated").length, 0);
  assert.ok(delta.rawBytes < 100 * 1024, `delta client total bytes must stay tiny, got ${delta.rawBytes}B`);

  // Legacy client still received full forked timeline
  const legacyFork = legacy.events.find((e) => e.event === "chat_updated" && e.data?.chat?.id === forkedId);
  assert.ok(legacyFork.data.chat.timeline.length > 100);
});
