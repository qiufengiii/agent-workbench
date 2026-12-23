import test from "node:test";
import assert from "node:assert/strict";

import {
  CursorChangeLog,
  DEFAULT_MAX_INLINE_BYTES,
  DeadlineScheduler,
  projectChatListForScope,
} from "../src/transport/sync-protocol.mjs";

test("CursorChangeLog serves deltas, returns 410 on mismatch/expiry, and downgrades >256 KiB payloads", () => {
  let now = 1_000_000;
  const log = new CursorChangeLog({
    maxEntries: 3,
    maxAgeMs: 10_000,
    maxInlineBytes: DEFAULT_MAX_INLINE_BYTES,
    baseVersion: "bv_test_1",
    nowFn: () => now,
  });

  const c0 = log.getCursor();
  assert.equal(c0.baseVersion, "bv_test_1");
  assert.equal(c0.changeSequence, 0);

  log.record({ type: "msg", chatId: "c1", revision: 10, text: "one" });
  log.record({ type: "msg", chatId: "c1", revision: 11, text: "two" });
  const delta = log.readSince(c0);
  assert.equal(delta.resetRequired, false);
  assert.equal(delta.status, 200);
  assert.equal(delta.tooLarge, false);
  assert.equal(delta.changes.length, 2);

  // Up-to-date check
  const upToDate = log.readSince(delta.cursor);
  assert.equal(upToDate.upToDate, true);
  assert.equal(upToDate.changes.length, 0);

  // Restart / baseVersion mismatch -> 410
  const mismatch = log.readSince({ baseVersion: "bv_other", changeSequence: 0 });
  assert.equal(mismatch.resetRequired, true);
  assert.equal(mismatch.status, 410);
  assert.equal(mismatch.reason, "BASE_VERSION_MISMATCH");

  // Exceed maxEntries (3) evicts seq 1 -> cursor 0 expires (410), cursor 1 still valid
  log.record({ type: "msg", chatId: "c1", revision: 12, text: "three" });
  log.record({ type: "msg", chatId: "c1", revision: 13, text: "four" });
  assert.equal(log.readSince({ baseVersion: "bv_test_1", changeSequence: 0 }).status, 410);
  assert.equal(log.readSince({ baseVersion: "bv_test_1", changeSequence: 1 }).changes.length, 3);

  // Exceed maxAgeMs expires remaining entries
  now += 10_000;
  const expired = log.readSince({ baseVersion: "bv_test_1", changeSequence: 2 });
  assert.equal(expired.resetRequired, true);
  assert.equal(expired.status, 410);
  assert.equal(expired.reason, "CURSOR_EXPIRED");

  // Payload > 256 KiB triggers notifyRevisionOnly without inline body
  const beforeLarge = log.getCursor();
  log.record({ type: "bulk", chatId: "c2", revision: 99, blob: "x".repeat(DEFAULT_MAX_INLINE_BYTES + 128) });
  const largeRes = log.readSince(beforeLarge);
  assert.equal(largeRes.resetRequired, false);
  assert.equal(largeRes.tooLarge, true);
  assert.equal(largeRes.notifyRevisionOnly, true);
  assert.equal(largeRes.latestRevision, 99);
  assert.equal(largeRes.changes, undefined);

  // Multiple medium entries whose sum exceeds maxInlineBytes also downgrade
  const beforeSum = log.getCursor();
  const halfPlus = "y".repeat(150 * 1024);
  log.record({ type: "m1", revision: 100, blob: halfPlus });
  log.record({ type: "m2", revision: 101, blob: halfPlus });
  const sumRes = log.readSince(beforeSum);
  assert.equal(sumRes.tooLarge, true);
  assert.equal(sumRes.notifyRevisionOnly, true);
  assert.equal(sumRes.latestRevision, 101);
});

test("projectChatListForScope preserves active chat body in light mode and trims list mode without mutation", () => {
  const chats = [
    {
      id: "chat_active",
      title: "Active",
      status: "active",
      provider: "codex",
      revision: 5,
      usage: { totalTokens: 500, contextTokens: 200, contextWindowMax: 1000, contextUsagePct: 20 },
      members: [{ id: "m1", role: "dev", runtime: { busy: true, liveStreamingText: "stream-a" } }],
      timeline: [{ id: "t1", ts: 1, text: "FULL_ACTIVE_TEXT", sender: { label: "Owner" } }],
      messages: [{ id: "msg1", ts: 1, content: "FULL_ACTIVE_CONTENT" }],
    },
    {
      id: "chat_bg",
      title: "Background",
      status: "active",
      provider: "claude",
      revision: 9,
      usage: { totalTokens: 900, contextTokens: 400, contextWindowMax: 2000, contextUsagePct: 20 },
      members: [{ id: "m2", role: "qa", runtime: { busy: false, liveStreamingText: "stream-b", liveThinkingText: "think-b" } }],
      timeline: [{ id: "t2", ts: 2, text: "LONG_BACKGROUND_BODY_".repeat(50), sender: { label: "QA" } }],
      messages: [{ id: "msg2", ts: 2, content: "SECRET_BG_CONTENT" }],
    },
  ];

  const full = projectChatListForScope(chats, { scope: "full" });
  assert.equal(full[1].timeline[0].text.startsWith("LONG_BACKGROUND_BODY_"), true);

  const light = projectChatListForScope(chats, { scope: "light", activeChatId: "chat_active" });
  assert.equal(light[0].bodyStripped, false);
  assert.equal(light[0].timeline[0].text, "FULL_ACTIVE_TEXT");
  assert.equal(light[0].messages[0].content, "FULL_ACTIVE_CONTENT");
  assert.equal(light[0].members[0].runtime.liveStreamingText, "stream-a");

  assert.equal(light[1].bodyStripped, true);
  assert.equal(light[1].revision, 9);
  assert.equal(light[1].usage.totalTokens, 900);
  assert.equal(light[1].members[0].runtime.busy, false);
  assert.equal("liveStreamingText" in light[1].members[0].runtime, false);
  assert.equal("text" in light[1].timeline[0], false);
  assert.equal(light[1].timeline[0].contentStripped, true);
  assert.equal("content" in light[1].messages[0], false);
  assert.ok(light[1].lastMessagePreview.text.startsWith("LONG_BACKGROUND_BODY_"));

  const list = projectChatListForScope(chats, { scope: "list" });
  assert.equal(list[1].id, "chat_bg");
  assert.equal(list[1].timelineCount, 1);
  assert.equal(list[1].memberCount, 1);
  assert.equal(list[1].usage.totalTokens, 900);
  assert.equal("timeline" in list[1], false);
  assert.equal("messages" in list[1], false);
  assert.equal("members" in list[1], false);

  // Original array must stay unmutated
  assert.equal(chats[1].timeline[0].text.startsWith("LONG_BACKGROUND_BODY_"), true);
});

test("DeadlineScheduler maintains at most one active timer pointing to the earliest deadline", () => {
  let now = 1_000;
  let nextHandle = 1;
  const activeTimers = new Map();
  let setTimerCalls = 0;
  let clearTimerCalls = 0;

  const scheduler = new DeadlineScheduler({
    nowFn: () => now,
    setTimer: (fn, delayMs) => {
      setTimerCalls += 1;
      const handle = nextHandle++;
      activeTimers.set(handle, { fn, wakeAt: now + delayMs, delayMs });
      return handle;
    },
    clearTimer: (handle) => {
      clearTimerCalls += 1;
      activeTimers.delete(handle);
    },
  });

  const fired = [];
  scheduler.schedule("late", 5_000, ({ name }) => fired.push(name));
  assert.equal(activeTimers.size, 1);

  scheduler.schedule("mid", 3_000, ({ name }) => {
    fired.push(name);
    // Reschedule inside callback
    scheduler.schedule("followup", 3_500, ({ name: n2 }) => fired.push(n2));
  });
  assert.equal(activeTimers.size, 1);

  scheduler.schedule("early", 2_000, ({ name }) => fired.push(name));
  assert.equal(activeTimers.size, 1);
  assert.equal(scheduler.getNextDeadline().name, "early");

  // Cancel earliest -> single timer shifts to "mid"
  assert.equal(scheduler.cancel("early"), true);
  assert.equal(activeTimers.size, 1);
  assert.equal(scheduler.getNextDeadline().name, "mid");
  assert.ok(clearTimerCalls >= 2);

  // Trigger "mid"
  let timer = activeTimers.values().next().value;
  now = timer.wakeAt;
  activeTimers.clear();
  timer.fn();
  assert.deepEqual(fired, ["mid"]);
  assert.equal(activeTimers.size, 1);
  assert.equal(scheduler.getNextDeadline().name, "followup");

  // Trigger "followup"
  timer = activeTimers.values().next().value;
  now = timer.wakeAt;
  activeTimers.clear();
  timer.fn();
  assert.deepEqual(fired, ["mid", "followup"]);
  assert.equal(activeTimers.size, 1);
  assert.equal(scheduler.getNextDeadline().name, "late");

  // Trigger "late"
  timer = activeTimers.values().next().value;
  now = timer.wakeAt;
  activeTimers.clear();
  timer.fn();
  assert.deepEqual(fired, ["mid", "followup", "late"]);
  assert.equal(activeTimers.size, 0);
  assert.equal(scheduler.size, 0);
  assert.ok(setTimerCalls >= 5);

  scheduler.dispose();
});
