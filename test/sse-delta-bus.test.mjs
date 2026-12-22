import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import {
  SseDeltaBus,
  computeWorkLogPatch,
  applyWorkLogPatch,
} from "../src/transport/sse-delta-bus.mjs";

function createMockSseResponse({ writableLength = 0, throwOnWrite = false } = {}) {
  const emitter = new EventEmitter();
  const chunks = [];
  let bytesWritten = 0;

  const res = Object.assign(emitter, {
    destroyed: false,
    writableEnded: false,
    writableLength,
    write(chunk) {
      if (throwOnWrite) {
        throw new Error("EPIPE: broken pipe");
      }
      const str = String(chunk);
      chunks.push(str);
      bytesWritten += Buffer.byteLength(str, "utf8");
      return true;
    },
    destroy() {
      res.destroyed = true;
      res.emit("close");
    },
    get rawChunks() {
      return chunks;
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

function buildLargeChatPayload(chatId, messageCount = 100) {
  const timeline = [];
  for (let i = 0; i < messageCount; i++) {
    timeline.push({
      id: `msg_${i + 1}`,
      chatId,
      fromMemberId: i % 2 === 0 ? "mem_mod" : "mem_dev",
      fromLabel: i % 2 === 0 ? "主管理" : "研发",
      role: i % 2 === 0 ? "moderator" : "dev",
      type: "message",
      content:
        `[Turn ${i + 1}] Detailed engineering discussion & implementation notes for module ${i % 7}. ` +
        `Includes file path references src/transport/module-${i}.mjs, diff summary (+${(i + 1) * 3}/-${i}), ` +
        `verification command output, and architectural rationale covering SSE delta sync and latency reduction.`,
      workLog:
        i % 3 === 0
          ? [
              { id: `w_${i}_1`, kind: "tool", toolName: "read_file", label: "Read file", state: "done", durationMs: 18 },
              { id: `w_${i}_2`, kind: "tool", toolName: "edit_file", label: "Edit module", state: "done", durationMs: 44 },
            ]
          : [],
      createdAt: 1700000000000 + i * 1000,
    });
  }

  return {
    id: chatId,
    title: "架构优化与Token瘦身协作群",
    updatedAt: 1700000500000,
    unreadCount: 0,
    members: [
      {
        id: "mem_mod",
        role: "moderator",
        label: "主管理",
        provider: "agy",
        effectiveModel: "gemini-pro",
        runtime: { busy: false, inTurn: false, liveWorkLog: [], progress: { percent: 100 } },
      },
      {
        id: "mem_dev",
        role: "dev",
        label: "研发·传输与增量同步",
        provider: "agy",
        effectiveModel: "gemini-pro",
        runtime: { busy: true, inTurn: true, liveWorkLog: [], progress: { percent: 60 } },
      },
    ],
    timeline,
    resources: [
      { id: "res_1", kind: "doc", title: "Architecture Plan", summary: "Wave 1/2/3 optimization design" },
    ],
    checkpoints: [
      { id: "cp_1", memberId: "mem_dev", summary: "Pre-turn snapshot", canRewind: true, createdAt: 1700000490000 },
    ],
  };
}

test("100-message chat: SSE delta broadcasting achieves >95% bandwidth compression vs legacy full chat", () => {
  const bus = new SseDeltaBus({ coalesceWindowMs: 32 });
  const deltaClientFocused = createMockSseResponse();
  const deltaClientOtherChat = createMockSseResponse();
  const legacyClient = createMockSseResponse();

  bus.registerClient("delta_focused", deltaClientFocused, {
    activeChatIds: ["chat_100"],
    supportsDelta: true,
  });
  bus.registerClient("delta_other", deltaClientOtherChat, {
    activeChatIds: ["chat_other"],
    supportsDelta: true,
  });
  bus.registerClient("legacy_1", legacyClient, {
    supportsDelta: false,
  });

  const fullChat = buildLargeChatPayload("chat_100", 100);
  const fullChatBytes = bus.setChatFullSizeEstimate("chat_100", fullChat);
  assert.ok(fullChatBytes > 40_000, `expected >40KB full chat payload, got ${fullChatBytes}`);

  // Simulate a complete agent turn:
  // 1) 12 rapid streaming chunks (coalesced into 2 flushed frames)
  for (let i = 1; i <= 6; i++) {
    bus.emitTurnStream({
      chatId: "chat_100",
      memberId: "mem_dev",
      seq: i,
      textDelta: `chunk-${i} `,
      thinkingDelta: i <= 2 ? `plan-${i} ` : "",
      activity: "正在生成代码...",
    });
  }
  bus.flushTurnStream("chat_100", "mem_dev");

  for (let i = 7; i <= 12; i++) {
    bus.emitTurnStream({
      chatId: "chat_100",
      memberId: "mem_dev",
      seq: i,
      textDelta: `chunk-${i} `,
    });
  }
  bus.flushTurnStream("chat_100", "mem_dev");

  // 2) 3 incremental member progress updates using workLog diff
  const workLog1 = [{ id: "wl_1", kind: "tool", label: "read_file", state: "running" }];
  const workLog2 = [
    { id: "wl_1", kind: "tool", label: "read_file", state: "done", durationMs: 22 },
    { id: "wl_2", kind: "tool", label: "write_file", state: "running" },
  ];
  const workLog3 = [
    { id: "wl_1", kind: "tool", label: "read_file", state: "done", durationMs: 22 },
    { id: "wl_2", kind: "tool", label: "write_file", state: "done", durationMs: 35 },
  ];
  bus.emitMemberProgress({ chatId: "chat_100", memberId: "mem_dev", busy: true, status: "running", workLog: workLog1 });
  bus.emitMemberProgress({ chatId: "chat_100", memberId: "mem_dev", busy: true, status: "running", workLog: workLog2 });
  bus.emitMemberProgress({ chatId: "chat_100", memberId: "mem_dev", busy: false, status: "idle", workLog: workLog3 });

  // 3) Final appended message + metadata patch
  const finalMsg = {
    id: "msg_101",
    chatId: "chat_100",
    memberId: "mem_dev",
    fromLabel: "研发·传输与增量同步",
    content: "已完成 SSE Delta Bus 核心模块实现并通过全部单测。",
    createdAt: 1700000510000,
  };
  bus.emitMessageAppended({
    chatId: "chat_100",
    message: finalMsg,
    updatedAt: 1700000510000,
    unreadCount: 1,
    lastMessagePreview: finalMsg.content,
  });
  bus.emitChatMetaDelta({
    chatId: "chat_100",
    patch: { unreadCount: 1, lastMessagePreview: finalMsg.content, busyCount: 0 },
  });

  // Also send one legacy full broadcast for comparison
  bus.emitLegacyFullChat(fullChat);

  const stats = bus.getStats();
  assert.equal(stats.clientCount, 3);
  assert.equal(stats.deltaClientCount, 2);
  assert.equal(stats.legacyClientCount, 1);
  assert.equal(stats.coalescedFrames, 10); // (6 - 1) + (6 - 1)

  // Focused delta client received 2 turn_stream + 3 member_progress + 1 message_appended + 1 chat_meta_delta = 7 events
  assert.equal(deltaClientFocused.getEvents().length, 7);
  // Other-chat delta client ONLY received 1 chat_meta_delta (no turn_stream/member_progress/message_appended)
  assert.equal(deltaClientOtherChat.getEvents().length, 1);
  assert.equal(deltaClientOtherChat.getEvents()[0].event, "chat_meta_delta");
  // Legacy client ONLY received 1 chat_updated
  assert.equal(legacyClient.getEvents().length, 1);
  assert.equal(legacyClient.getEvents()[0].event, "chat_updated");

  // Single-client delta bytes vs equivalent 7 legacy full-chat pushes for 1 client
  const equivalentSingleClientLegacyBytes = fullChatBytes * 7;
  const singleClientSavedPct =
    ((equivalentSingleClientLegacyBytes - deltaClientFocused.bytesWritten) / equivalentSingleClientLegacyBytes) * 100;

  assert.ok(
    singleClientSavedPct > 95,
    `Expected >95% single-client savings, got ${singleClientSavedPct.toFixed(2)}% ` +
      `(delta=${deltaClientFocused.bytesWritten}B vs legacy=${equivalentSingleClientLegacyBytes}B)`,
  );
  assert.ok(
    stats.bandwidthSavedPct > 95,
    `Expected >95% aggregate bus savings, got ${stats.bandwidthSavedPct}% ` +
      `(delta=${stats.deltaBytesSent}B vs legacyEquiv=${stats.legacyEquivalentBytes}B)`,
  );

  bus.dispose();
});

test("turn_stream coalescing preserves exact chunk order, handles reset boundaries, and flushes before message_appended", async () => {
  const bus = new SseDeltaBus({ coalesceWindowMs: 30 });
  const client = createMockSseResponse();
  bus.registerClient("c1", client, { activeChatIds: ["chat_1"], supportsDelta: true });

  // Emit 5 rapid chunks within coalesce window
  bus.emitTurnStream({ chatId: "chat_1", memberId: "m1", seq: 1, textDelta: "Hel", thinkingDelta: "T1:", activity: "Step A" });
  bus.emitTurnStream({ chatId: "chat_1", memberId: "m1", seq: 2, textDelta: "lo ", thinkingDelta: "T2" });
  bus.emitTurnStream({ chatId: "chat_1", memberId: "m1", seq: 3, textDelta: "world", activity: "Step B" });
  // Interleaved second member must not collide
  bus.emitTurnStream({ chatId: "chat_1", memberId: "m2", seq: 1, textDelta: "Peer-1" });
  bus.emitTurnStream({ chatId: "chat_1", memberId: "m2", seq: 2, textDelta: "-Peer-2" });

  // Nothing flushed yet before 30ms window
  assert.equal(client.getEvents().length, 0);

  // Wait for 30ms coalesce window to auto-flush
  await new Promise((r) => setTimeout(r, 55));

  const firstWave = client.getEvents();
  assert.equal(firstWave.length, 2);
  const m1Frame = firstWave.find((e) => e.data.memberId === "m1");
  const m2Frame = firstWave.find((e) => e.data.memberId === "m2");
  assert.equal(m1Frame.event, "turn_stream");
  assert.equal(m1Frame.data.seq, 3);
  assert.equal(m1Frame.data.textDelta, "Hello world");
  assert.equal(m1Frame.data.thinkingDelta, "T1:T2");
  assert.equal(m1Frame.data.activity, "Step B");
  assert.equal(m1Frame.data.coalesced, 3);

  assert.equal(m2Frame.data.seq, 2);
  assert.equal(m2Frame.data.textDelta, "Peer-1-Peer-2");

  // Test reset: true boundary while prior chunks are still buffered
  bus.emitTurnStream({ chatId: "chat_1", memberId: "m1", seq: 4, textDelta: "old-tail" });
  bus.emitTurnStream({ chatId: "chat_1", memberId: "m1", seq: 1, textDelta: "fresh-", reset: true });
  bus.emitTurnStream({ chatId: "chat_1", memberId: "m1", seq: 2, textDelta: "start" });

  // Emitting message_appended for m1 must auto-flush pending turn_stream first!
  bus.emitMessageAppended({
    chatId: "chat_1",
    message: { id: "msg_final", memberId: "m1", content: "fresh-start" },
  });

  const allEvents = client.getEvents();
  assert.equal(allEvents.length, 5);
  assert.equal(allEvents[2].event, "turn_stream");
  assert.equal(allEvents[2].data.textDelta, "old-tail");
  assert.equal(allEvents[2].data.reset, undefined);

  assert.equal(allEvents[3].event, "turn_stream");
  assert.equal(allEvents[3].data.textDelta, "fresh-start");
  assert.equal(allEvents[3].data.reset, true);

  assert.equal(allEvents[4].event, "message_appended");
  assert.equal(allEvents[4].data.message.id, "msg_final");

  bus.dispose();
});

test("setClientFocus routing, wildcard clients, message_updated, and chat_meta_delta timeline stripping", () => {
  const bus = new SseDeltaBus({ coalesceWindowMs: 0 });
  const wildcardClient = createMockSseResponse();
  const focusedClient = createMockSseResponse();
  const legacyClient = createMockSseResponse();

  bus.registerClient("wild", wildcardClient, { supportsDelta: true }); // default activeChatIds=[] -> wildcard
  bus.registerClient("focus", focusedClient, { activeChatIds: ["chat_a"], supportsDelta: true });
  bus.registerClient("legacy", legacyClient, { supportsDelta: false });

  // Emit to chat_b -> wildcard gets it, focusedClient (on chat_a) does NOT
  bus.emitMessageUpdated({ chatId: "chat_b", messageId: "m1", patch: { content: "edited" } });
  assert.equal(wildcardClient.getEvents().length, 1);
  assert.equal(focusedClient.getEvents().length, 0);
  assert.equal(legacyClient.getEvents().length, 0);

  // Switch focus to split-screen [chat_a, chat_b]
  assert.equal(bus.setClientFocus("focus", ["chat_a", "chat_b"]), true);
  assert.equal(bus.setClientFocus("missing_client", ["chat_a"]), false);

  bus.emitMessageUpdated({ chatId: "chat_b", messageId: "m2", patch: { pinned: true } });
  assert.equal(focusedClient.getEvents().length, 1);
  assert.equal(focusedClient.getEvents()[0].event, "message_updated");
  assert.equal(focusedClient.getEvents()[0].data.messageId, "m2");

  // Clear focus to empty [] (e.g. Home screen) -> skips per-chat stream, still receives chat_meta_delta
  bus.setClientFocus("focus", []);
  bus.emitTurnStream({ chatId: "chat_a", memberId: "m1", seq: 1, textDelta: "ignored" });
  assert.equal(focusedClient.getEvents().length, 1);

  // chat_meta_delta reaches ALL delta clients and strips `timeline`
  bus.emitChatMetaDelta({
    chatId: "chat_a",
    patch: { title: "New Title", unreadCount: 3, timeline: [{ id: "should_not_leak" }] },
  });
  const focusEvents = focusedClient.getEvents();
  assert.equal(focusEvents.length, 2);
  assert.equal(focusEvents[1].event, "chat_meta_delta");
  assert.equal(focusEvents[1].data.patch.title, "New Title");
  assert.equal(focusEvents[1].data.patch.unreadCount, 3);
  assert.equal("timeline" in focusEvents[1].data.patch, false);

  // forceAll legacy sync delivers to everyone
  bus.emitLegacyFullChat({ id: "chat_a", timeline: [] }, { forceAll: true });
  assert.equal(legacyClient.getEvents().length, 1);
  assert.equal(focusedClient.getEvents().length, 3);
  assert.equal(focusedClient.getEvents()[2].event, "chat_updated");

  bus.dispose();
});

test("computeWorkLogPatch and applyWorkLogPatch handle noop, incremental update/append, delete-key set, and replace", () => {
  const base = Array.from({ length: 20 }, (_, i) => ({
    id: `w_${i + 1}`,
    kind: "tool",
    toolName: "read_file",
    label: `Step ${i + 1}`,
    state: i < 19 ? "done" : "running",
    durationMs: i < 19 ? 15 : 0,
  }));

  // 1) Identical -> noop
  const noopPatch = computeWorkLogPatch(base, structuredClone(base));
  assert.equal(noopPatch.mode, "noop");
  assert.deepEqual(noopPatch.ops, []);

  // 2) Update last entry + append new entry -> minimal patch
  const next = structuredClone(base);
  next[19].state = "done";
  next[19].durationMs = 88;
  next.push({ id: "w_21", kind: "tool", toolName: "edit_file", label: "Step 21", state: "running" });

  const incPatch = computeWorkLogPatch(base, next);
  assert.equal(incPatch.mode, "patch");
  assert.equal(incPatch.ops.length, 2);
  assert.equal(incPatch.ops[0].op, "update");
  assert.equal(incPatch.ops[0].index, 19);
  assert.deepEqual(incPatch.ops[0].patch, { state: "done", durationMs: 88 });
  assert.equal(incPatch.ops[1].op, "append");
  assert.equal(incPatch.ops[1].index, 20);

  // Round-trip reconstruction matches next identically
  const applied = applyWorkLogPatch(base, incPatch);
  assert.deepEqual(applied, next);

  // Patch serialized bytes are much smaller than full array
  const fullBytes = Buffer.byteLength(JSON.stringify(next), "utf8");
  const patchBytes = Buffer.byteLength(JSON.stringify(incPatch), "utf8");
  assert.ok(patchBytes < fullBytes * 0.25, `Expected patch (${patchBytes}B) < 25% of full (${fullBytes}B)`);

  // 3) Key removed -> uses 'set' op and round-trips cleanly
  const withDeletedKey = structuredClone(next);
  delete withDeletedKey[20].toolName;
  const delPatch = computeWorkLogPatch(next, withDeletedKey);
  assert.equal(delPatch.mode, "patch");
  assert.equal(delPatch.ops[0].op, "set");
  assert.deepEqual(applyWorkLogPatch(next, delPatch), withDeletedKey);

  // 4) WorkLog cleared or IDs replaced -> replace mode
  const clearedPatch = computeWorkLogPatch(next, []);
  assert.equal(clearedPatch.mode, "replace");
  assert.deepEqual(applyWorkLogPatch(next, clearedPatch), []);

  const resetList = [{ id: "new_turn_1", kind: "thinking", state: "running" }];
  const idMismatchPatch = computeWorkLogPatch(base.slice(0, 1), resetList);
  assert.equal(idMismatchPatch.mode, "replace");
  assert.deepEqual(applyWorkLogPatch(base.slice(0, 1), idMismatchPatch), resetList);
});

test("two-tier backpressure protection drops ephemeral frames on soft limit and evicts on hard limit", () => {
  const bus = new SseDeltaBus({
    coalesceWindowMs: 0,
    maxBackpressureBytes: 1000,
    softBackpressureBytes: 500,
  });
  const healthy = createMockSseResponse({ writableLength: 0 });
  const slow = createMockSseResponse({ writableLength: 700 }); // between soft(500) and hard(1000)
  const stalled = createMockSseResponse({ writableLength: 1500 }); // > hard(1000)
  const broken = createMockSseResponse({ throwOnWrite: true });

  bus.registerClient("healthy", healthy, { activeChatIds: ["c1"], supportsDelta: true });
  bus.registerClient("slow", slow, { activeChatIds: ["c1"], supportsDelta: true });
  bus.registerClient("stalled", stalled, { activeChatIds: ["c1"], supportsDelta: true });
  bus.registerClient("broken", broken, { activeChatIds: ["c1"], supportsDelta: true });

  // Ephemeral turn_stream: healthy receives, slow drops (stays connected), stalled evicted, broken evicted
  bus.emitTurnStream({ chatId: "c1", memberId: "m1", seq: 1, textDelta: "abc" });
  assert.equal(healthy.getEvents().length, 1);
  assert.equal(slow.getEvents().length, 0);
  assert.equal(stalled.getEvents().length, 0);
  assert.equal(stalled.destroyed, true);

  let stats = bus.getStats();
  assert.equal(stats.clientCount, 2); // healthy + slow remain
  assert.equal(stats.backpressureDrops, 2); // slow + stalled
  assert.equal(stats.backpressureDisconnects, 1); // stalled
  assert.equal(stats.writeErrors, 1); // broken

  // Critical message_appended: slow client (below hard limit) STILL receives critical message!
  bus.emitMessageAppended({ chatId: "c1", message: { id: "m1", content: "important" } });
  assert.equal(slow.getEvents().length, 1);
  assert.equal(slow.getEvents()[0].event, "message_appended");

  // Auto-cleanup when healthy closes
  healthy.emit("close");
  stats = bus.getStats();
  assert.equal(stats.clientCount, 1);

  bus.dispose();
});

test("Wave 4 P0-1/P1-3/P1-6 regressions: flat chat_meta_delta, member_progress lastActivity/noop strip, and message.sender.memberId auto-flush", () => {
  const bus = new SseDeltaBus({ coalesceWindowMs: 50 });
  const deltaFocused = createMockSseResponse();
  const deltaOther = createMockSseResponse();
  bus.registerClient("c1", deltaFocused, { activeChatIds: ["chat_w4"], supportsDelta: true });
  bus.registerClient("c2", deltaOther, { activeChatIds: ["chat_other"], supportsDelta: true });

  // 1) P0-1: Flat chat_meta_delta payload (no nested `patch`) must NOT be silently dropped and must strip timeline/type
  const flatRes = bus.emitChatMetaDelta({
    type: "chat_meta_delta",
    chatId: "chat_w4",
    updatedAt: 1700001234567,
    unreadCount: 5,
    lastMessagePreview: "平铺元信息同步",
    timeline: [{ id: "must_strip" }],
  });
  assert.equal(flatRes.recipients, 2);
  const metaEvent = deltaOther.getEvents()[0];
  assert.equal(metaEvent.event, "chat_meta_delta");
  assert.equal(metaEvent.data.chatId, "chat_w4");
  assert.equal(metaEvent.data.updatedAt, 1700001234567);
  assert.equal(metaEvent.data.patch.unreadCount, 5);
  assert.equal(metaEvent.data.patch.lastMessagePreview, "平铺元信息同步");
  assert.equal(metaEvent.data.patch.updatedAt, 1700001234567);
  assert.equal("timeline" in metaEvent.data.patch, false);
  assert.equal("type" in metaEvent.data.patch, false);
  assert.equal("chatId" in metaEvent.data.patch, false);

  // Empty or timeline-only flat payload produces no empty frame
  assert.equal(bus.emitChatMetaDelta({ chatId: "chat_w4", timeline: [{ id: "only" }] }).recipients, 0);

  // 2) P1-3: emitMemberProgress forwards lastActivity & activity and drops noop workLogPatch
  bus.emitMemberProgress({
    chatId: "chat_w4",
    memberId: "mem_dev",
    busy: true,
    inTurn: true,
    status: "running",
    lastActivity: "正在读取 src/admin-server.mjs",
    activity: "read_file",
    workLogPatch: { mode: "noop", ops: [] },
  });
  const progEv = deltaFocused.getEvents().find((e) => e.event === "member_progress");
  assert.ok(progEv);
  assert.equal(progEv.data.lastActivity, "正在读取 src/admin-server.mjs");
  assert.equal(progEv.data.activity, "read_file");
  assert.equal(progEv.data.inTurn, true);
  assert.equal("workLogPatch" in progEv.data, false);

  // 3) P1-6: emitMessageAppended directly on bus auto-flushes pending turn_stream via message.sender.memberId
  bus.emitTurnStream({
    chatId: "chat_w4",
    memberId: "mem_sender_nested",
    seq: 1,
    textDelta: "streamed-prefix-",
  });
  bus.emitTurnStream({
    chatId: "chat_w4",
    memberId: "mem_sender_nested",
    seq: 2,
    textDelta: "suffix",
  });
  // Still buffered before 50ms window
  assert.equal(deltaFocused.getEvents().some((e) => e.event === "turn_stream"), false);

  bus.emitMessageAppended({
    chatId: "chat_w4",
    message: {
      id: "msg_nested_sender",
      sender: { memberId: "mem_sender_nested", label: "研发" },
      content: "streamed-prefix-suffix",
    },
  });

  const events = deltaFocused.getEvents();
  const streamIdx = events.findIndex((e) => e.event === "turn_stream" && e.data.memberId === "mem_sender_nested");
  const appendIdx = events.findIndex((e) => e.event === "message_appended" && e.data.message?.id === "msg_nested_sender");
  assert.ok(streamIdx >= 0 && appendIdx > streamIdx, "turn_stream must flush before message_appended for nested sender.memberId");
  assert.equal(events[streamIdx].data.textDelta, "streamed-prefix-suffix");

  bus.dispose();
});

test("turn_stream firstSeq tracking, flushTurnStream(chatId), isClientInterestedInChat, and sendToClient", () => {
  const focusedA = createMockSseResponse();
  const focusedB = createMockSseResponse();
  const slowA = createMockSseResponse({ writableLength: 700 }); // between soft(500) and hard(2000)
  const wildcard = createMockSseResponse();
  const legacy = createMockSseResponse();

  const bpBus = new SseDeltaBus({
    coalesceWindowMs: 60,
    softBackpressureBytes: 500,
    maxBackpressureBytes: 2000,
  });
  bpBus.registerClient("a", focusedA, { activeChatIds: ["chat_a"], supportsDelta: true });
  bpBus.registerClient("b", focusedB, { activeChatIds: ["chat_b"], supportsDelta: true });
  bpBus.registerClient("slow_a", slowA, { activeChatIds: ["chat_a"], supportsDelta: true });
  bpBus.registerClient("wild", wildcard, { supportsDelta: true });
  bpBus.registerClient("legacy", legacy, { supportsDelta: false });

  assert.equal(bpBus.isClientInterestedInChat("a", "chat_a"), true);
  assert.equal(bpBus.isClientInterestedInChat("a", "chat_b"), false);
  assert.equal(bpBus.isClientInterestedInChat("wild", "chat_b"), true);
  assert.equal(bpBus.isClientInterestedInChat("legacy", "chat_a"), false);
  assert.equal(bpBus.isClientInterestedInChat("missing", "chat_a"), false);

  // Single non-coalesced chunk -> firstSeq === seq
  bpBus.emitTurnStream({ chatId: "chat_a", memberId: "mod", seq: 1, textDelta: "```group-actions\n", reset: true });
  bpBus.flushTurnStream("chat_a", "mod");
  const singleEv = focusedA.getEvents()[0];
  assert.equal(singleEv.event, "turn_stream");
  assert.equal(singleEv.data.firstSeq, 1);
  assert.equal(singleEv.data.seq, 1);
  assert.equal(singleEv.data.reset, true);

  // Coalesced chunks across two members in chat_a + one member in chat_b
  bpBus.emitTurnStream({ chatId: "chat_a", memberId: "mod", seq: 2, textDelta: "[{" });
  bpBus.emitTurnStream({ chatId: "chat_a", memberId: "mod", seq: 3, textDelta: "\"type\":" });
  bpBus.emitTurnStream({ chatId: "chat_a", memberId: "mod", seq: 4, textDelta: "\"handoff\"}]" });
  bpBus.emitTurnStream({ chatId: "chat_a", memberId: "dev", seq: 10, textDelta: "dev-chunk" });
  bpBus.emitTurnStream({ chatId: "chat_b", memberId: "mod_b", seq: 1, textDelta: "stay-buffered" });

  // flushTurnStream(chatId) without memberId flushes ALL members in chat_a, leaves chat_b buffered
  const flushRes = bpBus.flushTurnStream("chat_a");
  assert.equal(flushRes.flushedFrames, 2);
  assert.equal(bpBus.getStats().pendingStreamBuffers, 1);

  const aEvents = focusedA.getEvents();
  const coalescedMod = aEvents.find((e) => e.data.memberId === "mod" && e.data.seq === 4);
  assert.ok(coalescedMod);
  assert.equal(coalescedMod.data.firstSeq, 2);
  assert.equal(coalescedMod.data.seq, 4);
  assert.equal(coalescedMod.data.coalesced, 3);
  assert.equal(coalescedMod.data.textDelta, "[{\"type\":\"handoff\"}]");

  const singleDev = aEvents.find((e) => e.data.memberId === "dev");
  assert.ok(singleDev);
  assert.equal(singleDev.data.firstSeq, 10);
  assert.equal(singleDev.data.seq, 10);
  assert.equal(focusedB.getEvents().length, 0);

  // sendToClient targets only the named client and respects droppable backpressure
  const sentSnapshot = bpBus.sendToClient(
    "slow_a",
    "turn_stream",
    { chatId: "chat_a", memberId: "mod", firstSeq: 1, seq: 4, snapshot: true, reset: true },
    { droppable: false },
  );
  assert.equal(sentSnapshot.recipients, 1);
  assert.equal(slowA.getEvents().length, 1);
  assert.equal(slowA.getEvents()[0].data.snapshot, true);
  assert.equal(focusedB.getEvents().length, 0);

  const droppedRes = bpBus.sendToClient(
    "slow_a",
    "turn_stream",
    { chatId: "chat_a", memberId: "mod", firstSeq: 5, seq: 5, textDelta: "drop-me" },
    { droppable: true },
  );
  assert.equal(droppedRes.recipients, 0);
  assert.equal(droppedRes.dropped, 1);
  assert.equal(slowA.getEvents().length, 1);

  const missingRes = bpBus.sendToClient("missing", "turn_stream", { chatId: "chat_a" });
  assert.equal(missingRes.recipients, 0);

  // startedAt propagation on single, coalesced, and reset frames (omitted when 0/unset)
  const ts1 = 1797930001000;
  const ts2 = 1797930009000;
  const beforeNoTs = focusedB.getEvents().length;
  bpBus.emitTurnStream({ chatId: "chat_b", memberId: "m_ts", seq: 1, textDelta: "no-ts" });
  bpBus.flushTurnStream("chat_b");
  const noTsEv = focusedB.getEvents()[beforeNoTs];
  assert.equal("startedAt" in noTsEv.data, false);

  bpBus.emitTurnStream({ chatId: "chat_b", memberId: "m_ts", seq: 2, textDelta: "a-", startedAt: ts1 });
  bpBus.emitTurnStream({ chatId: "chat_b", memberId: "m_ts", seq: 3, textDelta: "b", startedAt: ts1 });
  bpBus.emitTurnStream({ chatId: "chat_b", memberId: "m_ts", seq: 1, textDelta: "fresh", reset: true, startedAt: ts2 });
  bpBus.flushTurnStream("chat_b");
  const bEvents = focusedB.getEvents();
  const coalTsEv = bEvents.find((e) => e.data.seq === 3 && e.data.textDelta === "a-b");
  const resetTsEv = bEvents.find((e) => e.data.reset === true && e.data.textDelta === "fresh");
  assert.ok(coalTsEv && resetTsEv);
  assert.equal(coalTsEv.data.firstSeq, 2);
  assert.equal(coalTsEv.data.startedAt, ts1);
  assert.equal(resetTsEv.data.firstSeq, 1);
  assert.equal(resetTsEv.data.startedAt, ts2);

  bpBus.dispose();
});
