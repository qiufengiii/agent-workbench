import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import {
  CollabChatManager,
  accumulateMemberUsage,
  normalizeCollabAutoCompactConfig,
  normalizeUsageSnapshot,
} from "../src/collab-chat-manager.mjs";
import { extractTurnUsage } from "../src/agy-pool.mjs";
import { createAdminServer } from "../src/admin-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix = "wb-autocompact-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeSessionFactory(handler) {
  const createdSessions = [];
  const factory = (opts) => {
    const sess = {
      opts,
      alive: true,
      closed: false,
      conversationId: opts.resumeConversationId || "",
      prompts: [],
      async sendTurn(prompt, _timeout, turnOpts = {}) {
        sess.prompts.push(prompt);
        const res = await handler(prompt, opts, sess, turnOpts);
        if (res?.conversation_id) {
          sess.conversationId = res.conversation_id;
          turnOpts.onConversationId?.(res.conversation_id);
        }
        return res;
      },
      async abortTurn() {
        sess.alive = false;
        sess.closed = true;
      },
      close() {
        sess.alive = false;
        sess.closed = true;
      },
      async closeAndWait() {
        sess.alive = false;
        sess.closed = true;
      },
    };
    createdSessions.push(sess);
    return sess;
  };
  factory.sessions = createdSessions;
  return factory;
}

test("normalizeCollabAutoCompactConfig enforces defaults and bounds, and config.example.json declares autoCompact", () => {
  assert.deepEqual(normalizeCollabAutoCompactConfig(), {
    enabled: true,
    thresholdPct: 85,
    cooldownMs: 60_000,
  });
  assert.deepEqual(
    normalizeCollabAutoCompactConfig({ enabled: false, thresholdPct: 12, cooldownMs: -100 }),
    { enabled: false, thresholdPct: 50, cooldownMs: 0 },
  );
  assert.deepEqual(
    normalizeCollabAutoCompactConfig({ enabled: true, thresholdPct: 120, cooldownMs: 999_999_999 }),
    { enabled: true, thresholdPct: 98, cooldownMs: 86_400_000 },
  );
  assert.deepEqual(
    normalizeCollabAutoCompactConfig({ thresholdPct: "78", cooldownMs: "15000" }),
    { enabled: true, thresholdPct: 78, cooldownMs: 15_000 },
  );

  const exampleCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config.example.json"), "utf8"));
  assert.deepEqual(exampleCfg?.collab?.autoCompact, {
    enabled: true,
    thresholdPct: 85,
    cooldownMs: 60000,
  });
});

test("Auto-compact triggers at threshold, emits compacting lifecycle, resets usage/session, and honors enabled=false", async (t) => {
  const rootDir = makeTempDir("wb-ac-basic-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  let compactCalls = 0;
  const sessionFactory = createFakeSessionFactory(async (prompt) => {
    if (prompt.startsWith("请执行上下文压缩")) {
      compactCalls += 1;
      return {
        conversation_id: "conv_ac_1",
        response: "## 核心目标\n自动压缩验证成功\n## 下一步\n保持会话清爽",
      };
    }
    return {
      conversation_id: "conv_ac_1",
      response: "已完成本轮分析。",
      usage: {
        inputTokens: 880_000,
        outputTokens: 12_000,
        cachedTokens: 200_000,
        contextTokens: 880_000,
        contextWindowMax: 1_000_000,
        contextUsagePct: 88,
        contextUsageReliable: true,
      },
    };
  });

  const mgr = new CollabChatManager({ rootDir, sessionFactory });
  t.after(() => mgr.stop());

  assert.deepEqual(mgr.getAutoCompactConfig(), {
    enabled: true,
    thresholdPct: 85,
    cooldownMs: 60_000,
  });

  const events = [];
  mgr.onEvent((ev) => events.push(ev));

  const chat = mgr.createChat({ title: "自动压缩基础测试", defaultCwd: rootDir });
  const mod = chat.members.find((m) => m.role === "moderator");

  const res = await mgr.sendOwnerMessage(chat.id, "开始分析大代码库");
  assert.equal(compactCalls, 1, "should auto-compact once upon reaching 88% >= 85%");
  assert.equal(sessionFactory.sessions[0].closed, true, "old session should be closed");

  // Verify lifecycle events: started with compacting=true/auto, ended with compacting=false & null usage
  const compactingEv = events.find((e) => e.type === "context_compacting");
  assert.ok(compactingEv, "should emit context_compacting event");
  assert.equal(compactingEv.mode, "auto");
  assert.equal(compactingEv.compacting, true);

  const chatDuringCompact = events.find(
    (e) => e.type === "chat_updated" && e.chat?.usage?.compacting === true && e.chat?.usage?.compactingMode === "auto",
  );
  assert.ok(chatDuringCompact, "chat_updated during auto-compact must expose usage.compacting=true & mode=auto");
  const modDuring = chatDuringCompact.chat.members.find((m) => m.id === mod.id);
  assert.equal(modDuring.runtime.compacting, true);
  assert.equal(modDuring.runtime.compactingMode, "auto");

  const compactedEv = events.find((e) => e.type === "context_compacted");
  assert.ok(compactedEv, "should emit context_compacted event");
  assert.equal(compactedEv.mode, "auto");
  assert.equal(compactedEv.chat.compacting, false);
  assert.equal(compactedEv.chat.usage, null);

  const finalChat = mgr.formatChat(chat.id);
  const modAfter = finalChat.members.find((m) => m.id === mod.id);
  assert.equal(modAfter.conversationId, "");
  assert.equal(modAfter.lastUsage, null);
  assert.equal(modAfter.cumulativeUsage, null);
  assert.equal(modAfter.runtime.compacting, false);
  assert.equal(modAfter.runtime.compactingMode, "");
  assert.equal(finalChat.compacting, false);
  assert.equal(finalChat.usage, null);

  const sysMsg = finalChat.timeline.find((m) => m.meta?.eventType === "context_compacted");
  assert.ok(sysMsg, "timeline must contain context_compacted system message");
  assert.equal(sysMsg.meta.mode, "auto");
  assert.ok(sysMsg.text.includes("自动上下文压缩"));
  assert.ok(sysMsg.text.includes("水位 88% 达到阈值 85%"));
  assert.ok(!sysMsg.text.includes("（/compact）"), "auto-compact message must be distinct from manual /compact");
  assert.equal(res.chat.usage, null, "sendOwnerMessage resolves with post-auto-compact reset chat state");

  // Disabled autoCompact must NOT trigger even when >= threshold
  mgr.applyConfig({ autoCompact: { enabled: false, thresholdPct: 85, cooldownMs: 0 } });
  await mgr.sendOwnerMessage(chat.id, "关闭自动压缩后的新一轮");
  assert.equal(compactCalls, 1, "disabled autoCompact must not trigger");
  const modAfterDisabled = mgr.formatChat(chat.id).members.find((m) => m.id === mod.id);
  assert.equal(modAfterDisabled.lastUsage.contextUsagePct, 88);
});

test("Auto-compact skips when contextUsageReliable=false or contextTokens > 1.5x contextWindowMax", async (t) => {
  const rootDir = makeTempDir("wb-ac-guards-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  let mode = "unreliable";
  let compactCalls = 0;
  const sessionFactory = createFakeSessionFactory(async (prompt) => {
    if (prompt.startsWith("请执行上下文压缩")) {
      compactCalls += 1;
      return { conversation_id: "conv_g", response: "summary" };
    }
    if (mode === "unreliable") {
      return {
        conversation_id: "conv_g1",
        response: "返回了不可信累计水位。",
        usage: {
          inputTokens: 920_000,
          outputTokens: 5_000,
          contextTokens: 920_000,
          contextWindowMax: 1_000_000,
          contextUsagePct: 92,
          contextUsageReliable: false,
        },
      };
    }
    return {
      conversation_id: "conv_g2",
      response: "返回了异常超大上下文值。",
      usage: {
        inputTokens: 4_760_000,
        outputTokens: 10_000,
        contextTokens: 4_760_000,
        contextWindowMax: 1_000_000,
        contextUsagePct: 100,
      },
    };
  });

  const mgr = new CollabChatManager({
    rootDir,
    config: { autoCompact: { enabled: true, thresholdPct: 85, cooldownMs: 0 } },
    sessionFactory,
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "防误触发守卫测试", defaultCwd: rootDir });
  const mod = chat.members.find((m) => m.role === "moderator");

  // Case 1: explicit contextUsageReliable === false
  await mgr.sendOwnerMessage(chat.id, "第一轮不可信 usage");
  assert.equal(compactCalls, 0, "must NOT auto-compact when contextUsageReliable=false");
  const after1 = mgr.formatChat(chat.id);
  const mod1 = after1.members.find((m) => m.id === mod.id);
  assert.equal(mod1.lastUsage.contextUsageReliable, false);
  assert.equal(mod1.cumulativeUsage.contextUsageReliable, false);
  assert.equal(after1.usage.contextUsageReliable, false);
  assert.equal(sessionFactory.sessions[0].closed, false);

  // Case 2: anomalous contextTokens > contextWindowMax * 1.5
  mode = "anomalous";
  await mgr.sendOwnerMessage(chat.id, "第二轮异常超大 contextTokens");
  assert.equal(compactCalls, 0, "must NOT auto-compact when contextTokens > 1.5x contextWindowMax");
  const after2 = mgr.formatChat(chat.id);
  assert.equal(after2.usage.contextUsageReliable, false, "formatChat flags anomalous contextTokens as unreliable");
  assert.equal(
    after2.timeline.some((m) => m.meta?.eventType === "context_compacted"),
    false,
  );
});

test("Cooldown prevents infinite loop even when compact summary model call fails, and re-enables after cooldown", async (t) => {
  const rootDir = makeTempDir("wb-ac-cooldown-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  let fakeNow = 1_700_000_000_000;
  let compactAttempts = 0;
  const sessionFactory = createFakeSessionFactory(async (prompt) => {
    if (prompt.startsWith("请执行上下文压缩")) {
      compactAttempts += 1;
      if (compactAttempts === 1) {
        throw new Error("simulated summary model timeout");
      }
      return { conversation_id: "conv_cd_ok", response: "## 摘要\n第二次自动压缩成功" };
    }
    return {
      conversation_id: "conv_cd",
      response: "高水位输出完成。",
      usage: {
        inputTokens: 900_000,
        outputTokens: 8_000,
        contextTokens: 900_000,
        contextWindowMax: 1_000_000,
        contextUsagePct: 90,
      },
    };
  });

  const mgr = new CollabChatManager({
    rootDir,
    now: () => fakeNow,
    config: { autoCompact: { enabled: true, thresholdPct: 85, cooldownMs: 60_000 } },
    sessionFactory,
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "冷却防死循环测试", defaultCwd: rootDir });

  // Turn 1: reaches 90%, summary model throws -> extractive fallback still completes & records attempt timestamp
  await mgr.sendOwnerMessage(chat.id, "第一轮触发自动压缩（摘要模型报错）");
  assert.equal(compactAttempts, 1);
  const sys1 = mgr.formatChat(chat.id).timeline.find((m) => m.meta?.eventType === "context_compacted");
  assert.ok(sys1);
  assert.equal(sys1.meta.usedFallbackSummary, true);

  // Turn 2 (+15s, inside 60s cooldown): must NOT re-trigger auto-compact
  fakeNow += 15_000;
  await mgr.sendOwnerMessage(chat.id, "冷却期内第二轮");
  assert.equal(compactAttempts, 1, "must suppress repeat auto-compact inside cooldown window");
  assert.equal(mgr.formatChat(chat.id).members[0].lastUsage.contextUsagePct, 90);

  // Turn 3 (+65s total, past 60s cooldown): allowed to auto-compact again
  fakeNow += 50_000;
  await mgr.sendOwnerMessage(chat.id, "冷却期后第三轮");
  assert.equal(compactAttempts, 2, "should auto-compact again once cooldown expires");
  assert.equal(mgr.formatChat(chat.id).members[0].lastUsage, null);
});

test("Auto-compact preserves queued messages without loss and injects compactedSummary on queued next turn", async (t) => {
  const rootDir = makeTempDir("wb-ac-queue-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const turn1Started = createDeferred();
  const releaseTurn1 = createDeferred();
  let normalTurnCount = 0;

  const sessionFactory = createFakeSessionFactory(async (prompt) => {
    if (prompt.startsWith("请执行上下文压缩")) {
      return {
        conversation_id: "conv_q_compact",
        response: "## 交接要点\nQUEUE_HANDOVER_MARKER_XYZ",
      };
    }
    normalTurnCount += 1;
    if (normalTurnCount === 1) {
      turn1Started.resolve();
      await releaseTurn1.promise;
      return {
        conversation_id: "conv_q_1",
        response: "第一条任务处理完毕。",
        usage: {
          inputTokens: 890_000,
          outputTokens: 6_000,
          contextTokens: 890_000,
          contextWindowMax: 1_000_000,
          contextUsagePct: 89,
        },
      };
    }
    return {
      conversation_id: "conv_q_2",
      response: "排队中的第二条任务已顺利执行完毕。",
      usage: {
        inputTokens: 12_000,
        outputTokens: 1_000,
        contextTokens: 12_000,
        contextWindowMax: 1_000_000,
        contextUsagePct: 1.2,
      },
    };
  });

  const mgr = new CollabChatManager({
    rootDir,
    config: { autoCompact: { enabled: true, thresholdPct: 85, cooldownMs: 60_000 } },
    sessionFactory,
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "队列续跑测试", defaultCwd: rootDir });

  // Kick off Turn 1 and wait until it is actively running
  const turn1Promise = mgr.sendOwnerMessage(chat.id, "第一条高水位任务");
  await turn1Started.promise;

  // Enqueue Turn 2 while Turn 1 is still in flight
  const turn2Promise = mgr.sendOwnerMessage(chat.id, "第二条排队后续任务");

  // Release Turn 1 -> triggers auto-compact -> then drains Turn 2 on a fresh session
  releaseTurn1.resolve();
  await Promise.all([turn1Promise, turn2Promise]);

  assert.equal(normalTurnCount, 2, "queued second turn must run after auto-compact");
  assert.equal(sessionFactory.sessions.length, 2, "second turn must spawn a fresh session after auto-compact");
  assert.equal(sessionFactory.sessions[0].closed, true);

  const turn2Prompt = sessionFactory.sessions[1].prompts[0] || "";
  assert.ok(turn2Prompt.includes("上阶段上下文压缩交接摘要"), "fresh session must receive handover summary header");
  assert.ok(turn2Prompt.includes("QUEUE_HANDOVER_MARKER_XYZ"), "fresh session must receive compacted summary body");
  assert.ok(turn2Prompt.includes("第二条排队后续任务"));

  const finalChat = mgr.formatChat(chat.id);
  assert.equal(finalChat.members[0].lastUsage.contextUsagePct, 1.2);
});

test("Manual /compact and auto-compact coalesce without reentrancy, and 0% compacting exposes usage.compacting", async (t) => {
  const rootDir = makeTempDir("wb-ac-mutex-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const autoCompactEntered = createDeferred();
  const releaseAutoCompact = createDeferred();
  const manualZeroEntered = createDeferred();
  const releaseManualZero = createDeferred();
  let compactCallCount = 0;

  const sessionFactory = createFakeSessionFactory(async (prompt) => {
    if (prompt.startsWith("请执行上下文压缩")) {
      compactCallCount += 1;
      if (compactCallCount === 1) {
        autoCompactEntered.resolve();
        await releaseAutoCompact.promise;
        return { conversation_id: "conv_m1", response: "共享的自动压缩摘要" };
      }
      manualZeroEntered.resolve();
      await releaseManualZero.promise;
      return { conversation_id: "conv_m2", response: "零水位手动压缩摘要" };
    }
    return {
      conversation_id: "conv_m1",
      response: "达到高水位。",
      usage: {
        inputTokens: 910_000,
        outputTokens: 5_000,
        contextTokens: 910_000,
        contextWindowMax: 1_000_000,
        contextUsagePct: 91,
      },
    };
  });

  const mgr = new CollabChatManager({
    rootDir,
    config: { autoCompact: { enabled: true, thresholdPct: 85, cooldownMs: 60_000 } },
    sessionFactory,
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "互斥防重入测试", defaultCwd: rootDir });
  const mod = chat.members.find((m) => m.role === "moderator");

  // 1. Trigger turn that starts auto-compact and pauses inside compact summary
  const turnPromise = mgr.sendOwnerMessage(chat.id, "触发自动压缩");
  await autoCompactEntered.promise;

  // Verify mid-flight state
  const midChat = mgr.formatChat(chat.id);
  assert.equal(midChat.compacting, true);
  assert.equal(midChat.compactingMode, "auto");
  assert.equal(midChat.usage.compacting, true);
  assert.equal(midChat.usage.compactingMode, "auto");

  // Concurrently invoke manual compact while auto-compact is running -> must coalesce!
  const manualPromise = mgr.compactMemberContext(chat.id, { memberId: mod.id, mode: "manual" });
  releaseAutoCompact.resolve();

  const [, manualRes] = await Promise.all([turnPromise, manualPromise]);
  assert.equal(compactCallCount, 1, "concurrent manual /compact must coalesce with active auto-compact");
  assert.equal(manualRes.ok, true);
  assert.equal(manualRes.coalesced, true);
  assert.equal(manualRes.mode, "auto");
  assert.ok(manualRes.summary.includes("共享的自动压缩摘要"));

  // 2. Now usage is 0% (null). Trigger manual compact at 0% and verify chat.usage exposes compacting=true with pct=0
  const zeroCompactPromise = mgr.compactMemberContext(chat.id, { memberId: mod.id, mode: "manual" });
  await manualZeroEntered.promise;

  const zeroMidChat = mgr.formatChat(chat.id);
  assert.equal(zeroMidChat.compacting, true);
  assert.equal(zeroMidChat.compactingMode, "manual");
  assert.ok(zeroMidChat.usage, "chat.usage must be non-null while compacting even at 0% usage");
  assert.equal(zeroMidChat.usage.contextUsagePct, 0);
  assert.equal(zeroMidChat.usage.compacting, true);
  assert.equal(zeroMidChat.usage.compactingMode, "manual");

  releaseManualZero.resolve();
  const zeroDone = await zeroCompactPromise;
  assert.equal(zeroDone.ok, true);
  assert.equal(zeroDone.mode, "manual");
  assert.equal(zeroDone.chat.compacting, false);
  assert.equal(zeroDone.chat.usage, null);
});

test("Admin /api/config GET & PUT validate and propagate collab.autoCompact cleanly", async (t) => {
  const rootDir = makeTempDir("wb-ac-admin-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const admin = createAdminServer({
    rootDir,
    port: 0,
    host: "127.0.0.1",
    disableLocalPlugins: true,
    initialConfig: {
      dryRun: true,
      agent: { provider: "agy", model: "claude-sonnet-4-5" },
      collab: {},
    },
  });
  const started = await admin.start();
  t.after(() => admin.stop());

  const base = `http://127.0.0.1:${started.port}`;

  // 1. Default GET /api/config populates safe autoCompact defaults even when config omits it
  const get1 = await (await fetch(`${base}/api/config`)).json();
  assert.equal(get1.ok, true);
  assert.deepEqual(get1.config.collab.autoCompact, {
    enabled: true,
    thresholdPct: 85,
    cooldownMs: 60000,
  });

  // 2. PUT /api/config clamps out-of-range thresholdPct & negative cooldownMs and applies to CollabChatManager
  const putRes = await (
    await fetch(`${base}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        config: {
          ...get1.config,
          collab: {
            ...get1.config.collab,
            autoCompact: {
              enabled: true,
              thresholdPct: 120,
              cooldownMs: -50,
            },
          },
        },
      }),
    })
  ).json();

  assert.equal(putRes.ok, true);
  assert.deepEqual(putRes.config.collab.autoCompact, {
    enabled: true,
    thresholdPct: 98,
    cooldownMs: 0,
  });
  assert.deepEqual(admin.collabChats.getAutoCompactConfig(), {
    enabled: true,
    thresholdPct: 98,
    cooldownMs: 0,
  });

  // 3. Lower bound clamping (thresholdPct < 50 -> 50)
  const putLow = await (
    await fetch(`${base}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        config: {
          ...putRes.config,
          collab: {
            ...putRes.config.collab,
            autoCompact: {
              enabled: false,
              thresholdPct: 10,
              cooldownMs: 30000,
            },
          },
        },
      }),
    })
  ).json();
  assert.equal(putLow.ok, true);
  assert.deepEqual(putLow.config.collab.autoCompact, {
    enabled: false,
    thresholdPct: 50,
    cooldownMs: 30000,
  });
  assert.deepEqual(admin.collabChats.getAutoCompactConfig(), {
    enabled: false,
    thresholdPct: 50,
    cooldownMs: 30000,
  });
});

test("P0-1 & P0-2 cross-module regression: extractTurnUsage -> normalizeUsageSnapshot -> accumulateMemberUsage -> context-meter never backfills unreliable cumulative totals", () => {
  const meterCode = fs.readFileSync(path.join(REPO_ROOT, "src", "ui", "context-meter.js"), "utf8");
  const meterSandbox = { window: {} };
  vm.runInNewContext(meterCode, meterSandbox);
  const meter = meterSandbox.window.WorkbenchContextMeter;

  const samples = [
    {
      label: "4.76M/1M",
      raw: { input_tokens: 4_760_000, output_tokens: 120_000, cached_tokens: 3_500_000, num_turns: 14 },
      model: "gemini-2.5-pro",
      opts: { contextWindowMax: 1_000_000 },
    },
    {
      label: "13.45M/1M",
      raw: { input_tokens: 13_450_000, output_tokens: 310_000, cached_tokens: 10_000_000 },
      model: "gemini-2.5-pro",
      opts: { contextWindowMax: 1_000_000 },
    },
    {
      label: "26.5M/922K",
      raw: { input_tokens: 26_500_000, output_tokens: 450_000, context_window_max: 922_000 },
      model: "gemini-2.5-pro",
      opts: { contextWindowMax: 922_000 },
    },
  ];

  for (const s of samples) {
    const extracted = extractTurnUsage(s.raw, [], s.model, s.opts);
    assert.equal(extracted.contextUsageReliable, false, `${s.label}: extractTurnUsage must mark unreliable`);
    assert.equal(extracted.contextTokens, 0, `${s.label}: extractTurnUsage must leave contextTokens=0`);
    assert.equal(extracted.contextUsagePct, 0, `${s.label}: extractTurnUsage pct must be 0`);

    // P0-1: normalizeUsageSnapshot must NOT backfill contextTokens from inputTokens/totalTokens
    const normalized = normalizeUsageSnapshot(extracted, s.model, s.opts.contextWindowMax);
    assert.equal(normalized.contextUsageReliable, false, `${s.label}: normalizeUsageSnapshot must keep reliable=false`);
    assert.equal(normalized.contextTokens, 0, `${s.label}: normalizeUsageSnapshot must NOT backfill contextTokens`);
    assert.equal(normalized.contextUsagePct, 0, `${s.label}: normalizeUsageSnapshot pct must stay 0`);

    // P0-2: accumulateMemberUsage with prev=null must NOT flip contextUsageReliable to true
    const accFirst = accumulateMemberUsage(null, normalized, s.opts.contextWindowMax);
    assert.equal(accFirst.contextUsageReliable, false, `${s.label}: first-turn accumulateMemberUsage must preserve reliable=false`);
    assert.equal(accFirst.contextTokens, 0);
    assert.equal(accFirst.contextUsagePct, 0);

    // P0-1 UI: WorkbenchContextMeter must render neutral monochrome state without 100% danger bar or auto compact button
    const html = meter.renderHtml(normalized, { chatId: "chat_cross", showCompactButton: "auto" });
    assert.ok(html.includes('data-ctx-level="normal"'), `${s.label}: UI level must stay normal`);
    assert.ok(html.includes('data-ctx-reliable="0"'), `${s.label}: UI must mark data-ctx-reliable="0"`);
    assert.ok(html.includes("width: 0%"), `${s.label}: progress bar width must be 0%`);
    assert.ok(html.includes('<span class="ctx-meter-pct">--</span>'), `${s.label}: pct text must be "--"`);
    assert.ok(html.includes("累计 "), `${s.label}: tokens text must label cumulative total`);
    assert.ok(html.includes("仅累计统计，无单步上下文水位"), `${s.label}: tooltip must explain cumulative-only state`);
    assert.ok(!html.includes("level-danger"), `${s.label}: must not render danger styling`);
    assert.ok(!html.includes("level-warn"), `${s.label}: must not render warn styling`);
    assert.ok(!html.includes('data-ctx-action="compact"'), `${s.label}: must not auto-show compact button`);
  }

  // P0-2 multi-turn: Turn 1 reliable -> Turn 2 cumulative unreliable -> Turn 3 reliable again
  const t1 = accumulateMemberUsage(null, {
    inputTokens: 200_000,
    outputTokens: 5_000,
    totalTokens: 205_000,
    contextTokens: 200_000,
    contextWindowMax: 1_000_000,
    contextUsageReliable: true,
  });
  assert.equal(t1.contextUsageReliable, true);
  assert.equal(t1.contextTokens, 200_000);

  const t2 = accumulateMemberUsage(t1, {
    inputTokens: 4_000_000,
    outputTokens: 50_000,
    totalTokens: 4_050_000,
    contextTokens: 0,
    contextWindowMax: 1_000_000,
    contextUsageReliable: false,
  });
  assert.equal(t2.contextTokens, 200_000, "retains previous known contextTokens reference");
  assert.equal(t2.contextUsageReliable, false, "must NOT pretend stale previous context is fresh-reliable after unreliable turn");

  const t3 = accumulateMemberUsage(t2, {
    inputTokens: 350_000,
    outputTokens: 8_000,
    totalTokens: 358_000,
    contextTokens: 350_000,
    contextWindowMax: 1_000_000,
    contextUsageReliable: true,
  });
  assert.equal(t3.contextTokens, 350_000);
  assert.equal(t3.contextUsageReliable, true);

  // Historical dirty snapshot (>1.5x window without explicit contextUsageReliable)
  const dirtyNorm = normalizeUsageSnapshot(
    { inputTokens: 4_760_000, contextTokens: 4_760_000, contextWindowMax: 1_000_000, contextUsagePct: 100 },
    "gemini-2.5-pro",
    1_000_000,
  );
  assert.equal(dirtyNorm.contextUsageReliable, false);
  const dirtyHtml = meter.renderHtml(dirtyNorm, { chatId: "chat_dirty", showCompactButton: "auto" });
  assert.ok(dirtyHtml.includes('data-ctx-level="normal"'));
  assert.ok(dirtyHtml.includes("width: 0%"));
  assert.ok(!dirtyHtml.includes("4.76M/1M"));
});

test("P1-1 regression: Turn 2 initial zero/no-context onProgress does not flash-clear Turn 1 context watermark", async (t) => {
  const rootDir = makeTempDir("wb-ac-p1-1-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  let turnIdx = 0;
  let usageAfterZeroProgress = null;
  let usageAfterThinkingOnlyProgress = null;
  let usageAfterRealStepProgress = null;

  let mgrRef = null;
  let chatIdRef = "";

  const sessionFactory = createFakeSessionFactory(async (_prompt, _opts, _sess, turnOpts) => {
    turnIdx += 1;
    if (turnIdx === 1) {
      return {
        conversation_id: "conv_p1_1",
        response: "第一轮完成。",
        usage: {
          inputTokens: 300_000,
          outputTokens: 5_000,
          contextTokens: 300_000,
          contextWindowMax: 1_000_000,
          contextUsagePct: 30,
          contextUsageReliable: true,
        },
      };
    }
    // Turn 2: emit zero-token progress first
    turnOpts.onProgress?.({
      summary: "开始思考...",
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        contextTokens: 0,
        contextWindowMax: 1_000_000,
        contextUsagePct: 0,
        contextUsageReliable: false,
      },
    });
    usageAfterZeroProgress = mgrRef.formatChat(chatIdRef).members[0].runtime.usage;

    // Then emit thinking-only progress with contextTokens=0
    turnOpts.onProgress?.({
      summary: "推理中...",
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 400,
        totalTokens: 400,
        contextTokens: 0,
        contextWindowMax: 1_000_000,
        contextUsagePct: 0,
        contextUsageReliable: false,
      },
    });
    usageAfterThinkingOnlyProgress = mgrRef.formatChat(chatIdRef).members[0].runtime.usage;

    // Then emit real single-step progress
    turnOpts.onProgress?.({
      summary: "读取文件中...",
      usage: {
        inputTokens: 420_000,
        outputTokens: 1_000,
        totalTokens: 421_000,
        contextTokens: 421_000,
        contextWindowMax: 1_000_000,
        contextUsagePct: 42.1,
        contextUsageReliable: true,
      },
    });
    usageAfterRealStepProgress = mgrRef.formatChat(chatIdRef).members[0].runtime.usage;

    return {
      conversation_id: "conv_p1_1",
      response: "第二轮完成。",
      usage: {
        inputTokens: 450_000,
        outputTokens: 2_000,
        contextTokens: 452_000,
        contextWindowMax: 1_000_000,
        contextUsagePct: 45.2,
        contextUsageReliable: true,
      },
    };
  });

  const mgr = new CollabChatManager({ rootDir, sessionFactory });
  mgrRef = mgr;
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "onProgress 防闪清测试", defaultCwd: rootDir });
  chatIdRef = chat.id;

  await mgr.sendOwnerMessage(chat.id, "第一轮提问");
  assert.equal(mgr.formatChat(chat.id).members[0].lastUsage.contextTokens, 300_000);

  await mgr.sendOwnerMessage(chat.id, "第二轮追问");
  assert.equal(usageAfterZeroProgress.contextTokens, 300_000, "zero onProgress must preserve Turn 1 contextTokens");
  assert.equal(usageAfterZeroProgress.contextUsagePct, 30, "zero onProgress must preserve Turn 1 contextUsagePct");
  assert.equal(
    usageAfterThinkingOnlyProgress.contextTokens,
    300_000,
    "thinking-only onProgress without contextTokens must preserve Turn 1 watermark",
  );
  assert.equal(usageAfterRealStepProgress.contextTokens, 421_000, "real step progress must update watermark");
  assert.equal(usageAfterRealStepProgress.contextUsagePct, 42.1);
  assert.equal(mgr.formatChat(chat.id).members[0].lastUsage.contextTokens, 452_000);
});

test("P1-2 regression: resetMemberContext during in-flight compact aborts stale compact and never writes compactedSummary or context_compacted", async (t) => {
  const rootDir = makeTempDir("wb-ac-p1-2-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const compactEntered = createDeferred();
  const releaseCompact = createDeferred();
  let turnCount = 0;

  const sessionFactory = createFakeSessionFactory(async (prompt) => {
    if (prompt.startsWith("请执行上下文压缩")) {
      compactEntered.resolve();
      await releaseCompact.promise;
      return { conversation_id: "conv_stale", response: "STALE_COMPACT_SUMMARY_SHOULD_NOT_BE_WRITTEN" };
    }
    turnCount += 1;
    return {
      conversation_id: `conv_post_reset_${turnCount}`,
      response: `常规回复 #${turnCount}`,
      usage: {
        inputTokens: 120_000,
        outputTokens: 2_000,
        contextTokens: 120_000,
        contextWindowMax: 1_000_000,
        contextUsagePct: 12,
        contextUsageReliable: true,
      },
    };
  });

  const mgr = new CollabChatManager({ rootDir, sessionFactory });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "压缩中重置竞态测试", defaultCwd: rootDir });
  const mod = chat.members.find((m) => m.role === "moderator");

  // Run Turn 1 so member has active session & usage
  await mgr.sendOwnerMessage(chat.id, "第一轮常规对话");

  // Start manual compact and pause inside model summary
  const compactPromise = mgr.compactMemberContext(chat.id, { memberId: mod.id, mode: "manual" });
  await compactEntered.promise;
  assert.equal(mgr.formatChat(chat.id).compacting, true);

  // While compact is in-flight, user invokes resetMemberContext!
  const resetChat = await mgr.resetMemberContext(chat.id, mod.id);
  assert.equal(resetChat.compacting, false, "resetMemberContext must immediately clear compacting state");
  assert.equal(resetChat.members[0].compactedSummary, "");

  // Even start a brand new post-reset turn BEFORE the old compact resolves
  await mgr.sendOwnerMessage(chat.id, "重置后的全新消息");
  const afterNewTurn = mgr.formatChat(chat.id);
  assert.equal(afterNewTurn.members[0].conversationId, "conv_post_reset_2");
  assert.equal(afterNewTurn.members[0].lastUsage.contextTokens, 120_000);

  // Now release the stale in-flight compact promise
  releaseCompact.resolve();
  const compactRes = await compactPromise;
  assert.equal(compactRes.ok, false);
  assert.equal(compactRes.aborted, true);
  assert.equal(compactRes.reset, true);

  // Verify stale compact did NOT clobber post-reset state or append context_compacted
  const finalChat = mgr.formatChat(chat.id);
  assert.equal(
    finalChat.timeline.some((m) => m.meta?.eventType === "context_compacted"),
    false,
    "stale compact must NEVER append context_compacted after resetMemberContext",
  );
  assert.equal(finalChat.members[0].compactedSummary, "", "stale compact must NOT write compactedSummary");
  assert.equal(
    finalChat.members[0].conversationId,
    "conv_post_reset_2",
    "stale compact must NOT wipe post-reset conversationId",
  );
  assert.equal(
    finalChat.members[0].lastUsage.contextTokens,
    120_000,
    "stale compact must NOT wipe post-reset usage",
  );
});

test("P2 regression: _formatChatForApi prioritizes reliable member over historical dirty member (>1.5x window)", async (t) => {
  const rootDir = makeTempDir("wb-ac-p2-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const sessionFactory = createFakeSessionFactory(async () => ({
    conversation_id: "conv_p2",
    response: "ok",
  }));
  const mgr = new CollabChatManager({ rootDir, sessionFactory });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({
    title: "多成员脏数据兜底测试",
    defaultCwd: rootDir,
    initialRoles: [{ role: "dev", label: "研发" }],
  });

  // Inject historical dirty usage on moderator (>1.5x window, 100%) and clean reliable usage on dev (32%)
  const rawChat = mgr.getRawChat(chat.id);
  const rawMod = rawChat.members.find((m) => m.role === "moderator");
  const rawDev = rawChat.members.find((m) => m.role === "dev");
  rawMod.lastUsage = {
    inputTokens: 4_760_000,
    outputTokens: 50_000,
    totalTokens: 4_810_000,
    contextTokens: 4_760_000,
    contextWindowMax: 1_000_000,
    contextUsagePct: 100,
  };
  rawDev.lastUsage = {
    inputTokens: 320_000,
    outputTokens: 4_000,
    totalTokens: 324_000,
    contextTokens: 320_000,
    contextWindowMax: 1_000_000,
    contextUsagePct: 32,
    contextUsageReliable: true,
  };

  const formatted = mgr.formatChat(chat.id);
  const fmtMod = formatted.members.find((m) => m.role === "moderator");
  assert.equal(fmtMod.runtime.usage.contextUsageReliable, false, "dirty member runtime.usage must be flagged unreliable");
  assert.equal(formatted.usage.contextUsageReliable, true, "chat.usage must prefer reliable member");
  assert.equal(formatted.usage.contextUsagePct, 32, "chat.usage must not be masked by dirty member's 100%");
  assert.equal(formatted.usage.contextTokens, 320_000);
});
