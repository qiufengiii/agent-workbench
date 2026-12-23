import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import { ChatStore } from "../src/chat-store.mjs";
import { createUsageLedger } from "../src/usage/index.mjs";
import { DeliveryJournal } from "../src/runtime/delivery-journal.mjs";

function makeTempDir(prefix = "wb-hud-wiring-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

function createFakeSessionFactory(handler) {
  const sessions = [];
  const factory = (opts) => {
    const sess = {
      opts,
      alive: true,
      conversationId: opts.resumeConversationId || "",
      prompts: [],
      aborted: false,
      abortCount: 0,
      async sendTurn(prompt, _timeout, turnOpts = {}) {
        sess.prompts.push(prompt);
        const res = await handler({ prompt, opts, sess, turnOpts });
        if (res?.conversation_id) {
          sess.conversationId = res.conversation_id;
          turnOpts.onConversationId?.(res.conversation_id);
        }
        return res;
      },
      async abortTurn(reason) {
        sess.aborted = true;
        sess.abortCount += 1;
        sess.lastAbortReason = reason;
        sess.alive = false;
      },
      close() {
        sess.alive = false;
      },
      async closeAndWait() {
        sess.alive = false;
      },
    };
    sessions.push(sess);
    return sess;
  };
  factory.sessions = sessions;
  return factory;
}

test("collab-chat-manager injects composerContexts into prompt while keeping owner timeline clean and records usage/quota/hooks", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const capturedPrompts = [];
  const hookEvents = [];
  const quotaNotified = [];

  const usageLedger = createUsageLedger({ dataDir: tmpDir });
  const deliveryJournal = new DeliveryJournal({ dataDir: tmpDir });
  const standardHooks = {
    emitEvent(eventType, payload) {
      hookEvents.push({ eventType, payload });
    },
  };
  const quotaCollector = {
    notifyTurnCompleted(provider) {
      quotaNotified.push(provider);
    },
  };

  const sessionFactory = createFakeSessionFactory(({ prompt }) => {
    capturedPrompts.push(prompt);
    return {
      conversation_id: "conv-hud-1",
      response: "已完成审查。",
      workLog: [],
      usage: {
        input_tokens: 1200,
        output_tokens: 300,
        cache_read_input_tokens: 800,
        thinking_tokens: 150,
        model: "claude-sonnet-4-5",
      },
      duration_ms: 420,
    };
  });

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0 },
    usageLedger,
    quotaCollector,
    standardHooks,
    deliveryJournal,
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "HUD Wiring Chat", defaultCwd: tmpDir });
  assert.ok(chat.projectId);
  assert.ok(chat.projectLabel);
  assert.ok(hookEvents.some((e) => e.eventType === "session.created" && e.payload.chatId === chat.id));

  const skillPath = path.join(tmpDir, "skills", "audit-skill", "SKILL.md");
  const sendRes = await mgr.sendOwnerMessage(chat.id, "请按规范审计改动", {
    requestId: "req-hud-001",
    delivery: "queue",
    composerContexts: [
      { kind: "skill", name: "audit-skill", path: skillPath, description: "Audit checklist", scope: "project", source: "project-agents" },
      { kind: "diff", label: "Git Diff", summary: "1 file changed", content: "+ const veryLargeDiffBody = 1;", truncated: true },
    ],
  });

  assert.equal(sendRes.delivery, "queue");
  assert.equal(sendRes.receipt.state, "delivered");
  // Timeline retains raw owner text and compact summaries without bloating raw diff content
  assert.equal(sendRes.ownerEntry.text, "请按规范审计改动");
  assert.equal(sendRes.ownerEntry.composerContexts.length, 2);
  assert.equal(sendRes.ownerEntry.composerContexts[0].name, "audit-skill");
  assert.equal("content" in sendRes.ownerEntry.composerContexts[1], false);

  // Agent prompt contains explicit Skill invocation directive + SKILL.md path + diff content
  assert.equal(capturedPrompts.length, 1);
  assert.match(capturedPrompts[0], /指定调用 Skill/);
  assert.match(capturedPrompts[0], /audit-skill/);
  assert.ok(capturedPrompts[0].includes(skillPath));
  assert.match(capturedPrompts[0], /veryLargeDiffBody/);

  // Idempotent duplicate requestId returns duplicate:true without re-running agent or duplicating timeline
  const dupRes = await mgr.sendOwnerMessage(chat.id, "请按规范审计改动", {
    requestId: "req-hud-001",
    delivery: "queue",
    composerContexts: [
      { kind: "skill", name: "audit-skill", path: skillPath, description: "Audit checklist", scope: "project", source: "project-agents" },
      { kind: "diff", label: "Git Diff", summary: "1 file changed", content: "+ const veryLargeDiffBody = 1;", truncated: true },
    ],
  });
  assert.equal(dupRes.duplicate, true);
  assert.equal(capturedPrompts.length, 1);

  // Conflicting payload with same requestId throws 409
  await assert.rejects(
    () => mgr.sendOwnerMessage(chat.id, "完全不同的内容", { requestId: "req-hud-001", delivery: "queue" }),
    (err) => err.statusCode === 409,
  );

  // UsageLedger, QuotaCollector, and StandardHooks recorded the completed turn
  const detail = usageLedger.queryChatDetail(chat.id);
  assert.equal(detail.turns.length, 1);
  assert.equal(detail.turns[0].inputTokens, 1200);
  assert.equal(detail.turns[0].outputTokens, 300);
  assert.equal(detail.turns[0].cacheReadTokens, 800);
  assert.equal(detail.turns[0].reasoningTokens, 150);
  assert.equal(detail.projectId, chat.projectId);
  assert.ok(quotaNotified.length >= 1);

  const eventNames = new Set(hookEvents.map((e) => e.eventType));
  for (const expected of [
    "session.created",
    "session.message.sending",
    "session.message.delivered",
    "session.turn.started",
    "session.turn.completed",
  ]) {
    assert.ok(eventNames.has(expected), `missing hook event ${expected}`);
  }

  // Question opened/closed & context compacted hooks
  const qRes = mgr.createUserQuestion(chat.id, { questions: [{ id: "q1", question: "继续吗?", options: ["继续", "暂停"] }] });
  assert.ok(hookEvents.some((e) => e.eventType === "session.request.opened" && e.payload.questionId === qRes.question.id));
  mgr.dismissUserQuestion(chat.id, qRes.question.id, { reason: "test" });
  assert.ok(hookEvents.some((e) => e.eventType === "session.request.closed" && e.payload.outcome === "dismissed"));

  await mgr.compactMemberContext(chat.id, { mode: "manual" });
  assert.ok(hookEvents.some((e) => e.eventType === "session.context.compacted"));
});

test("collab-chat-manager differentiates queue vs steer delivery when member is busy", async (t) => {
  const tmpDir = makeTempDir("wb-hud-steer-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const order = [];
  const hookEvents = [];
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = null;
    void resolve;
  });
  void firstStarted;

  let notifyFirstEntered;
  const enteredFirst = new Promise((resolve) => { notifyFirstEntered = resolve; });
  let turnNum = 0;

  const sessionFactory = createFakeSessionFactory(async ({ prompt, sess }) => {
    turnNum += 1;
    const myTurn = turnNum;
    if (myTurn === 1) {
      order.push("start-1");
      notifyFirstEntered();
      await new Promise((resolve, reject) => {
        releaseFirst = resolve;
        const iv = setInterval(() => {
          if (sess.aborted) {
            clearInterval(iv);
            const abortErr = new Error("aborted by steer");
            abortErr.aborted = true;
            abortErr.code = "TURN_ABORTED";
            reject(abortErr);
          }
        }, 10);
      });
      order.push("end-1");
      return { conversation_id: "c1", response: "第一轮完成", workLog: [] };
    }
    const tag = prompt.includes("STEER_MSG") ? "steer" : "queued";
    order.push(`run-${tag}`);
    return { conversation_id: "c1", response: `完成 ${tag}`, workLog: [] };
  });

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0 },
    standardHooks: { emitEvent: (eventType, payload) => hookEvents.push({ eventType, payload }) },
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "Steer Test", defaultCwd: tmpDir });
  const p1 = mgr.sendUserMessage(chat.id, "FIRST_TASK");
  await enteredFirst;

  // Normal queue message does NOT abort the active turn
  const pQueue = mgr.queueUserMessage(chat.id, "QUEUED_MSG");
  assert.equal(sessionFactory.sessions[0].abortCount, 0);

  // Steer message DOES abort the active turn and jumps ahead of QUEUED_MSG
  const pSteer = mgr.steerUserMessage(chat.id, "STEER_MSG");
  await Promise.allSettled([p1, pSteer, pQueue]);
  if (releaseFirst) releaseFirst();

  assert.equal(sessionFactory.sessions[0].abortCount, 1);
  assert.deepEqual(order, ["start-1", "run-steer", "run-queued"]);
  assert.ok(hookEvents.some((e) => e.eventType === "session.turn.interrupted"));
});

test("collab-chat-manager resolves git worktree projectId/projectLabel to owning main repo and persists via ChatStore", async (t) => {
  const tmpDir = makeTempDir("wb-hud-wt-");
  const mainRepo = path.join(tmpDir, "my-main-repo");
  const wtDir = path.join(tmpDir, "my-wt-branch");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.mkdirSync(mainRepo, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: mainRepo, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.name", "Test User");
  git("config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(mainRepo, "README.md"), "hello\n", "utf8");
  git("add", "README.md");
  git("commit", "-m", "init");
  git("worktree", "add", "-b", "feat/hud", wtDir);

  const statePath = path.join(tmpDir, "state", "chats.json");
  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    statePath,
    sessionFactory: createFakeSessionFactory(() => ({ response: "ok", workLog: [] })),
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0 },
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "Worktree Chat", defaultCwd: wtDir });
  assert.equal(chat.projectLabel, "my-main-repo");
  assert.ok(chat.projectId.endsWith("/my-main-repo"));

  // Reload directly through ChatStore to verify index.json and chat file persist projectId & projectLabel
  const store = new ChatStore({ statePath, logger: makeSilentLogger() });
  const loaded = store.loadAll();
  const idxEntry = store.readIndex().chats.find((e) => e.id === chat.id);
  const fullChat = loaded.chats.find((c) => c.id === chat.id);
  assert.equal(idxEntry.projectLabel, "my-main-repo");
  assert.equal(idxEntry.projectId, chat.projectId);
  assert.equal(fullChat.projectLabel, "my-main-repo");
  assert.equal(fullChat.projectId, chat.projectId);
});

test("collab-chat-manager records only single-turn deltas for cumulative usage and marks compacted turns recached", async (t) => {
  const tmpDir = makeTempDir("wb-hud-delta-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const usageLedger = createUsageLedger({ dataDir: tmpDir });
  let turnIdx = 0;
  const responses = [
    {
      conversation_id: "conv-cum-1",
      response: "step turn",
      workLog: [],
      usage: {
        inputTokens: 600_000,
        outputTokens: 40_000,
        cachedTokens: 12_000_000,
        cacheReadTokens: 12_000_000,
        cacheWriteTokens: 0,
        reasoningTokens: 20_000,
        thinkingTokens: 20_000,
        contextTokens: 180_000,
        contextWindowMax: 1_000_000,
        resultIsCumulative: true,
        stepUsage: {
          inputTokens: 12_000,
          outputTokens: 1_500,
          reasoningTokens: 300,
          cacheWriteTokens: 0,
          cacheReadTokens: 160_000,
        },
        model: "gemini-4-pro",
      },
    },
    {
      conversation_id: "conv-cum-1",
      response: "zero-step cumulative delta",
      workLog: [],
      usage: {
        inputTokens: 608_000,
        outputTokens: 41_200,
        cachedTokens: 12_180_000,
        cacheReadTokens: 12_180_000,
        cacheWriteTokens: 0,
        reasoningTokens: 20_400,
        thinkingTokens: 20_400,
        contextTokens: 188_000,
        contextWindowMax: 1_000_000,
        resultIsCumulative: true,
        model: "gemini-4-pro",
      },
    },
  ];
  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory: createFakeSessionFactory(() => responses[turnIdx++]),
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0 },
    usageLedger,
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "Delta Test", defaultCwd: tmpDir });
  await mgr.sendOwnerMessage(chat.id, "turn 1", { delivery: "queue" });
  await mgr.sendOwnerMessage(chat.id, "turn 2", { delivery: "queue" });

  // Direct cold huge cumulative snapshot without stepUsage must be skipped
  const mod = chat.members.find((m) => m.role === "moderator");
  mgr._recordTurnOutcome({
    chat,
    member: { ...mod, conversationId: "conv-cold-new" },
    turnId: "cold-1",
    provider: "agy",
    model: "gemini-4-pro",
    usage: { inputTokens: 800_000, outputTokens: 50_000, cacheReadTokens: 15_000_000, resultIsCumulative: true },
  });
  // Direct compacted turn must be recorded with recached: true
  mgr._recordTurnOutcome({
    chat,
    member: { ...mod, conversationId: "conv-compact-1" },
    turnId: "cmp-1",
    provider: "claude",
    model: "claude-sonnet-4-5",
    compacted: true,
    usage: { inputTokens: 5_000, outputTokens: 500, cacheReadTokens: 10_000, cacheWriteTokens: 0 },
  });

  const detail = usageLedger.queryChatDetail(chat.id);
  assert.equal(detail.turns.length, 3);
  assert.equal(detail.turns[0].inputTokens, 12_000);
  assert.equal(detail.turns[0].cacheReadTokens, 160_000);
  assert.equal(detail.turns[0].recached, false);
  assert.equal(detail.turns[1].inputTokens, 8_000);
  assert.equal(detail.turns[1].outputTokens, 1_200);
  assert.equal(detail.turns[1].reasoningTokens, 400);
  assert.equal(detail.turns[1].cacheReadTokens, 180_000);
  assert.equal(detail.turns[2].turnId, "cmp-1");
  assert.equal(detail.turns[2].compacted, true);
  assert.equal(detail.turns[2].recached, true);
  assert.ok(detail.totals.estimatedCostUsd > 0, "gemini-4-pro fallback pricing produces positive cost");
});
