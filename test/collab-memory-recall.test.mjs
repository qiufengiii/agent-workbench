import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MemoryStore } from "../src/memory-store.mjs";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";

function makeTempDir(prefix = "wb-collab-memory-recall-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeSessionFactory(handler) {
  let seq = 0;
  return (opts) => {
    const id = `conv-mem-${++seq}`;
    return {
      alive: true,
      conversationId: opts.resumeConversationId || id,
      async sendTurn(prompt) {
        const res = await handler({ ...opts, prompt, conversationId: opts.resumeConversationId || id });
        return typeof res === "string"
          ? { conversation_id: opts.resumeConversationId || id, response: res, workLog: [] }
          : { conversation_id: opts.resumeConversationId || id, workLog: [], ...res };
      },
      async abortTurn() {},
      close() {},
      async closeAndWait() {},
    };
  };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

function createManagerHarness({ rootDir, memoryStore, prompts, metaDeltas, replyFn, statePath }) {
  const mgr = new CollabChatManager({
    rootDir,
    statePath,
    getRawConfig: () => ({
      collab: { moderatorModel: "test-model", roleModel: "test-model", defaultCwd: rootDir },
      memory: {
        enabled: true,
        maxInjectedMemories: 2,
        maxInjectedWorkflowIndex: 8,
        maxInjectedChars: 2400,
        minRelevanceScore: 0.55,
        enableIncrementalRecall: true,
        incrementalMaxMemories: 2,
        incrementalMaxChars: 900,
        incrementalMinRelevanceScore: 0.65,
      },
    }),
    memoryConfig: {
      enabled: true,
      maxInjectedMemories: 2,
      maxInjectedWorkflowIndex: 8,
      maxInjectedChars: 2400,
      minRelevanceScore: 0.55,
      enableIncrementalRecall: true,
      incrementalMaxMemories: 2,
      incrementalMaxChars: 900,
      incrementalMinRelevanceScore: 0.65,
    },
    memoryStore,
    sessionFactory: createFakeSessionFactory(async ({ prompt, conversationId }) => {
      prompts.push(prompt);
      if (replyFn) return replyFn({ prompt, turnIndex: prompts.length, conversationId });
      return `收到（第 ${prompts.length} 轮）`;
    }),
  });
  mgr.onEvent((evt) => {
    if (evt?.type === "chat_meta_delta") metaDeltas.push(evt);
  });
  return mgr;
}

test("CollabChatManager performs cold catalog recall, skips low-info acks, incrementally injects on topic shift, deduplicates across restarts, and resets on /compact", async () => {
  const dir = makeTempDir();
  const statePath = path.join(dir, "state/chats.json");
  const prompts = [];
  const metaDeltas = [];
  const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });

  // High-conf global preference (enters initial turn full card)
  const { memory: pref } = store.createMemory({
    kind: "preference",
    scope: "global",
    title: "汇报结论先行不写冗余废话",
    summary: "所有回复先给结论再展开要点",
    trigger: "日常协作回复时",
    content: "保持简洁直接，不铺陈背景废话。",
    confidence: 0.96,
  });

  // Global workflow NOT lexically matched on turn 1 (3D game modeling), MUST appear in initial catalog ONLY
  const { memory: newChatWf } = store.createMemory({
    kind: "workflow",
    scope: "global",
    title: "通过 POST /api/chats 新建独立协作对话",
    summary: "拆分新主题时调用 Bridge API POST /api/chats 新建独立协作对话",
    trigger: "主人要求新建对话或另开新对话时",
    content: "步骤：1. POST $WORKBENCH_BRIDGE_URL/api/chats 传入 title 与 initialMessage\n2. 返回新对话链接",
    tags: ["协作对话", "新建对话", "api"],
    confidence: 0.92,
  });

  // Near-duplicate sibling workflow (added before turn 4)
  let siblingDupId = "";
  let mgr = createManagerHarness({ rootDir: dir, memoryStore: store, prompts, metaDeltas, statePath });

  try {
    const created = mgr.createChat({ title: "3D 游戏建模材质讨论", defaultCwd: dir });
    const chatId = created.id;
    const mod = created.members.find((m) => m.role === "moderator");

    // Turn 1: unrelated topic (3D modeling) -> gets pref full card + newChatWf catalog line ONLY
    await mgr.sendOwnerMessage(chatId, "帮我讨论 3D 游戏建模材质和法线贴图烘焙技巧");
    await waitFor(() => prompts.length >= 1 && !mgr._runtimes.get(mgr._runtimeKey(chatId, mod.id))?.busy);

    const rawChat1 = mgr._getRawChat(chatId);
    const mod1 = rawChat1.members.find((m) => m.id === mod.id);
    assert.ok(prompts[0].includes(pref.id), "turn 1 should inject high-conf global preference");
    assert.ok(prompts[0].includes("更多可用工作流目录"), "turn 1 should include persistent workflow catalog");
    assert.ok(prompts[0].includes(newChatWf.id), "turn 1 catalog should list newChatWf");
    assert.ok(!prompts[0].includes("步骤：1. POST $WORKBENCH_BRIDGE_URL/api/chats"), "turn 1 must NOT inject full card for unrelated cataloged workflow");
    assert.ok(mod1.injectedMemoryIds.includes(pref.id), "full card ID must be recorded in injectedMemoryIds");
    assert.ok(!mod1.injectedMemoryIds.includes(newChatWf.id), "catalog-only workflow ID MUST NOT be recorded in injectedMemoryIds");
    assert.equal(rawChat1.injectedMemories.find((m) => m.id === pref.id)?.recallMode, "initial");

    // Turn 2: low-info ack "收到" -> zero incremental memory injection
    const deltasBeforeTurn2 = metaDeltas.length;
    await mgr.sendOwnerMessage(chatId, "收到");
    await waitFor(() => prompts.length >= 2 && !mgr._runtimes.get(mgr._runtimeKey(chatId, mod.id))?.busy);
    assert.ok(!prompts[1].includes("本轮动态召回的长期经验记忆"), "low-info ack must NOT trigger incremental recall");
    assert.equal(
      metaDeltas.slice(deltasBeforeTurn2).filter((d) => d.patch?.injectedMemories && Object.keys(d.patch).length === 1).length,
      0,
    );
    assert.equal(mgr._getRawChat(chatId).injectedMemories.length, 1);

    // Turn 3: topic shift to "新建对话，对其他项目做升级" -> incremental full-card injection + meta delta!
    const deltasBeforeTurn3 = metaDeltas.length;
    await mgr.sendOwnerMessage(chatId, "新建对话，对其他项目做升级");
    await waitFor(() => prompts.length >= 3 && !mgr._runtimes.get(mgr._runtimeKey(chatId, mod.id))?.busy);
    const rawChat3 = mgr._getRawChat(chatId);
    const mod3 = rawChat3.members.find((m) => m.id === mod.id);
    assert.ok(prompts[2].includes("本轮动态召回的长期经验记忆（按当前话题增量补注）"));
    assert.ok(prompts[2].includes(newChatWf.id));
    assert.ok(prompts[2].includes("POST $WORKBENCH_BRIDGE_URL/api/chats"));
    assert.ok(mod3.injectedMemoryIds.includes(newChatWf.id));
    assert.equal(rawChat3.injectedMemories.find((m) => m.id === newChatWf.id)?.recallMode, "incremental");
    assert.ok(
      metaDeltas.slice(deltasBeforeTurn3).some((d) => d.patch?.injectedMemories?.some((m) => m.id === newChatWf.id)),
      "incremental injection must emit chat_meta_delta with injectedMemories",
    );

    // Turn 4: repeat "新建对话" + add near-duplicate sibling -> neither original nor sibling may re-inject!
    siblingDupId = store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "通过 Bridge API 自动新建独立协作对话",
      summary: "拆分新主题时调用 POST /api/chats 自动新建独立协作对话",
      trigger: "另开独立新对话时",
      content: "POST $WORKBENCH_BRIDGE_URL/api/chats",
      tags: ["协作对话", "新建对话", "api"],
      confidence: 0.91,
    }).memory.id;

    await mgr.sendOwnerMessage(chatId, "再帮我新建对话拆分另一个任务");
    await waitFor(() => prompts.length >= 4 && !mgr._runtimes.get(mgr._runtimeKey(chatId, mod.id))?.busy);
    assert.ok(!prompts[3].includes("本轮动态召回的长期经验记忆"), "already-injected workflow and its near-duplicate sibling must NOT re-inject");
    assert.ok(!prompts[3].includes(siblingDupId));

    // Persist synchronously & simulate process restart with reloaded CollabChatManager
    mgr._persistChat(rawChat3, { urgent: true });
    mgr.stop?.();

    const promptsAfterRestart = [];
    const metaDeltasAfterRestart = [];
    mgr = createManagerHarness({
      rootDir: dir,
      memoryStore: store,
      prompts: promptsAfterRestart,
      metaDeltas: metaDeltasAfterRestart,
      statePath,
    });
    const reloaded = mgr._getRawChat(chatId);
    const reloadedMod = reloaded.members.find((m) => m.id === mod.id);
    assert.ok(reloadedMod.injectedMemoryIds.includes(newChatWf.id), "injectedMemoryIds must survive restart");

    // Turn 5 (after restart): still primed via resume -> must NOT re-inject newChatWf
    await mgr.sendOwnerMessage(chatId, "继续按新建对话流程处理下一个升级");
    await waitFor(() => promptsAfterRestart.length >= 1 && !mgr._runtimes.get(mgr._runtimeKey(chatId, mod.id))?.busy);
    assert.ok(!promptsAfterRestart[0].includes("本轮动态召回的长期经验记忆"), "restarted member must remember injectedMemoryIds and not re-inject");

    // Reset context -> clears injectedMemoryIds -> next cold turn recalls again
    await mgr.resetMemberContext(chatId, mod.id);
    assert.deepEqual(mgr._getRawChat(chatId).members.find((m) => m.id === mod.id).injectedMemoryIds, []);
    await mgr.sendOwnerMessage(chatId, "新建对话，处理部署脚本升级");
    await waitFor(() => promptsAfterRestart.length >= 2 && !mgr._runtimes.get(mgr._runtimeKey(chatId, mod.id))?.busy);
    assert.ok(promptsAfterRestart[1].includes(newChatWf.id), "cold turn after context reset must recall workflow again");
    assert.ok(mgr._getRawChat(chatId).members.find((m) => m.id === mod.id).injectedMemoryIds.includes(newChatWf.id));
  } finally {
    mgr.stop?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("read_memory prevents re-injection and save_memory auto-merges near-duplicate workflows into existing entry", async () => {
  const dir = makeTempDir();
  const statePath = path.join(dir, "state/chats.json");
  const prompts = [];
  const metaDeltas = [];
  const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });

  const { memory: existingWf } = store.createMemory({
    kind: "workflow",
    scope: "global",
    title: "通过 POST /api/chats 新建独立协作对话",
    summary: "调用 Bridge API POST /api/chats 新建独立协作对话",
    trigger: "需要新建对话时",
    content: "POST $WORKBENCH_BRIDGE_URL/api/chats",
    tags: ["协作对话", "api"],
    confidence: 0.92,
  });

  const { memory: targetReadWf } = store.createMemory({
    kind: "workflow",
    scope: "global",
    title: "执行蓝绿部署并切换流量网关",
    summary: "验证新版本健康后再将网关权重切至蓝绿新实例",
    trigger: "准备执行蓝绿部署切流时",
    content: "1. 部署绿组\n2. 探活通过\n3. 切换网关权重",
    tags: ["蓝绿部署", "网关"],
    confidence: 0.9,
  });

  let turn = 0;
  const mgr = createManagerHarness({
    rootDir: dir,
    memoryStore: store,
    prompts,
    metaDeltas,
    statePath,
    replyFn: ({ prompt }) => {
      turn++;
      if (turn === 1) {
        return [
          "读取蓝绿部署详情并尝试保存一条重复的新建对话工作流。",
          "```group-actions",
          JSON.stringify([
            { type: "read_memory", memoryId: targetReadWf.id },
            {
              type: "save_memory",
              kind: "workflow",
              scope: "global",
              title: "通过 Bridge API 自动新建独立协作对话",
              summary: "调用 POST /api/chats 自动新建独立协作对话",
              trigger: "另开独立新对话拆分主题时",
              content: "补充：返回新对话 chatId 方便后续引用",
              tags: ["协作对话", "api"],
            },
          ]),
          "```",
        ].join("\n");
      }
      if (prompt.includes("长期记忆完整内容")) return "已消化蓝绿部署步骤。";
      return `普通回复（turn ${turn}）`;
    },
  });

  try {
    const created = mgr.createChat({ title: "无关话题初始化", defaultCwd: dir });
    const chatId = created.id;
    const mod = created.members.find((m) => m.role === "moderator");

    // Turn 1 triggers read_memory(targetReadWf) + save_memory(dup of existingWf)
    // Continuation turn runs with skipIncrementalMemoryRecall: true
    await mgr.sendOwnerMessage(chatId, "帮我看看游戏音效合成参数");
    await waitFor(() => turn >= 2 && !mgr._runtimes.get(mgr._runtimeKey(chatId, mod.id))?.busy);

    const modAfter = mgr._getRawChat(chatId).members.find((m) => m.id === mod.id);
    assert.ok(modAfter.injectedMemoryIds.includes(targetReadWf.id), "read_memory must record ID in injectedMemoryIds");
    assert.ok(modAfter.injectedMemoryIds.includes(existingWf.id), "save_memory merged ID must be recorded in injectedMemoryIds");

    // Verify save_memory merged instead of creating a duplicate entry
    assert.equal(store.getIndexEntries().length, 2, "save_memory must merge into existing workflow instead of creating duplicate");
    const updatedWf = store.getMemory(existingWf.id);
    assert.equal(updatedWf.version, 2);
    assert.ok(updatedWf.content.includes("补充：返回新对话 chatId 方便后续引用"));

    // Continuation turn must NOT trigger incremental recall
    assert.ok(!prompts[1].includes("本轮动态召回的长期经验记忆"));

    // Turn 3 mentioning "蓝绿部署" must NOT re-inject targetReadWf because read_memory already recorded it
    const promptsBeforeTurn3 = prompts.length;
    await mgr.sendOwnerMessage(chatId, "准备执行蓝绿部署并切换流量网关");
    await waitFor(() => prompts.length > promptsBeforeTurn3 && !mgr._runtimes.get(mgr._runtimeKey(chatId, mod.id))?.busy);
    assert.ok(!prompts[promptsBeforeTurn3].includes("本轮动态召回的长期经验记忆"));
  } finally {
    mgr.stop?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy chat without member.injectedMemoryIds seeds from chat.injectedMemories and cold failure rolls back", async () => {
  const dir = makeTempDir();
  const stateDir = path.join(dir, "state");
  const statePath = path.join(stateDir, "chats.json");
  fs.mkdirSync(stateDir, { recursive: true });
  const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
  const { memory: seededWf } = store.createMemory({
    kind: "workflow",
    scope: "global",
    title: "通过 POST /api/chats 新建独立协作对话",
    summary: "调用 Bridge API 新建独立协作对话",
    trigger: "需要新建对话时",
    content: "POST $WORKBENCH_BRIDGE_URL/api/chats",
    tags: ["协作对话", "api"],
    confidence: 0.92,
  });

  // Seed legacy monolithic state file lacking member.injectedMemoryIds
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      chats: [
        {
          id: "chat_legacy_1",
          title: "老对话",
          status: "active",
          defaultCwd: dir,
          members: [
            {
              id: "mem_mod_1",
              role: "moderator",
              label: "主管理",
              roleTag: "主管理",
              builtin: true,
              engine: "agy",
              conversationId: "conv_legacy_1",
              status: "idle",
            },
          ],
          timeline: [],
          injectedMemories: [
            {
              id: seededWf.id,
              kind: seededWf.kind,
              scope: seededWf.scope,
              title: seededWf.title,
              summary: seededWf.summary,
              memberLabel: "主管理",
            },
          ],
        },
      ],
    }),
    "utf8",
  );

  const prompts = [];
  const mgr = createManagerHarness({
    rootDir: dir,
    memoryStore: store,
    prompts,
    metaDeltas: [],
    statePath,
  });
  let failMgr = null;
  try {
    await mgr.sendOwnerMessage("chat_legacy_1", "新建对话拆分任务");
    await waitFor(() => prompts.length >= 1 && !mgr._runtimes.get(mgr._runtimeKey("chat_legacy_1", "mem_mod_1"))?.busy);
    assert.ok(!prompts[0].includes("本轮动态召回的长期经验记忆"), "legacy chat seeded from injectedMemories must skip duplicate recall");
    assert.ok(mgr._getRawChat("chat_legacy_1").members[0].injectedMemoryIds.includes(seededWf.id));

    // Cold un-primed failure before conversationId is established must roll back injectedMemoryIds
    failMgr = new CollabChatManager({
      rootDir: dir,
      statePath: path.join(dir, "state-fail/chats.json"),
      memoryStore: store,
      memoryConfig: {
        enabled: true,
        maxInjectedMemories: 2,
        maxInjectedWorkflowIndex: 8,
        maxInjectedChars: 2400,
        minRelevanceScore: 0.55,
      },
      getRawConfig: () => ({ collab: { defaultCwd: dir } }),
      sessionFactory: () => ({
        alive: true,
        conversationId: "",
        async sendTurn() {
          throw new Error("simulated cold start crash");
        },
        async abortTurn() {},
        close() {},
        async closeAndWait() {},
      }),
    });
    const failChat = failMgr.createChat({ title: "新建对话测试", defaultCwd: dir });
    const failMod = failChat.members.find((m) => m.role === "moderator");
    await failMgr.sendOwnerMessage(failChat.id, "新建对话");
    await waitFor(() => !failMgr._runtimes.get(failMgr._runtimeKey(failChat.id, failMod.id))?.busy);
    const modAfterFail = failMgr._getRawChat(failChat.id).members.find((m) => m.id === failMod.id);
    assert.deepEqual(modAfterFail.injectedMemoryIds || [], [], "cold un-primed failure must roll back injectedMemoryIds");
  } finally {
    mgr.stop?.();
    failMgr?.stop?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("warm incremental recall rolls back injectedMemoryIds on pre-first-token failure and re-injects on retry", async () => {
  const dir = makeTempDir();
  const statePath = path.join(dir, "state/chats.json");
  const prompts = [];
  const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });

  const { memory: pref } = store.createMemory({
    kind: "preference",
    scope: "global",
    title: "结论先行简洁回复",
    summary: "回复保持直接清晰",
    trigger: "日常协作时",
    content: "先给结论再列要点",
    confidence: 0.96,
  });
  const { memory: newChatWf } = store.createMemory({
    kind: "workflow",
    scope: "global",
    title: "通过 POST /api/chats 新建独立协作对话",
    summary: "调用 Bridge API POST /api/chats 新建独立协作对话",
    trigger: "主人要求新建对话或另开对话时",
    content: "步骤：POST $WORKBENCH_BRIDGE_URL/api/chats 传入 title 与 initialMessage",
    tags: ["协作对话", "新建对话", "api"],
    confidence: 0.92,
  });

  let callNo = 0;
  let shouldFailPreToken = false;
  const mgr = createManagerHarness({
    rootDir: dir,
    memoryStore: store,
    prompts,
    metaDeltas: [],
    statePath,
    replyFn: async () => {
      callNo++;
      if (shouldFailPreToken) {
        shouldFailPreToken = false;
        const err = new Error("simulated non-retryable network drop before first token");
        err.code = "AUTH_ERROR";
        throw err;
      }
      return `ok-${callNo}`;
    },
  });

  try {
    const created = mgr.createChat({ title: "3D 游戏角色建模", defaultCwd: dir });
    const chatId = created.id;
    const mod = created.members.find((m) => m.role === "moderator");

    // Turn 1: prime session with unrelated topic -> gets pref only (newChatWf is catalog only)
    await mgr.sendOwnerMessage(chatId, "讨论 3D 模型拓扑结构");
    await waitFor(() => prompts.length >= 1 && !mgr._runtimes.get(mgr._runtimeKey(chatId, mod.id))?.busy);
    assert.deepEqual(mgr._getRawChat(chatId).members.find((m) => m.id === mod.id).injectedMemoryIds, [pref.id]);

    // Turn 2: warm incremental recall triggers newChatWf, then fails BEFORE first token
    shouldFailPreToken = true;
    await mgr.sendOwnerMessage(chatId, "新建对话，对其他项目做升级");
    await waitFor(() => prompts.length >= 2 && !mgr._runtimes.get(mgr._runtimeKey(chatId, mod.id))?.busy);
    assert.ok(prompts[1].includes("本轮动态召回的长期经验记忆"), "turn 2 attempted incremental injection");
    assert.ok(prompts[1].includes(newChatWf.id));
    const modAfterWarmFail = mgr._getRawChat(chatId).members.find((m) => m.id === mod.id);
    assert.deepEqual(
      modAfterWarmFail.injectedMemoryIds,
      [pref.id],
      "warm incremental failure before first token must roll back newChatWf from injectedMemoryIds",
    );

    // Turn 3: retry turn -> newChatWf MUST be incrementally re-injected and now retained
    const promptsBeforeRetry = prompts.length;
    await mgr.sendOwnerMessage(chatId, "重试新建对话，对其他项目做升级");
    await waitFor(() => prompts.length > promptsBeforeRetry && !mgr._runtimes.get(mgr._runtimeKey(chatId, mod.id))?.busy);
    assert.ok(prompts[promptsBeforeRetry].includes("本轮动态召回的长期经验记忆"), "retry turn must re-inject rolled-back memory");
    assert.ok(prompts[promptsBeforeRetry].includes(newChatWf.id));
    const modAfterRetry = mgr._getRawChat(chatId).members.find((m) => m.id === mod.id);
    assert.ok(modAfterRetry.injectedMemoryIds.includes(newChatWf.id));
  } finally {
    mgr.stop?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("QA regressions: chat.injectedMemories rollback on legacy/normal warm & persisted-convId cold pre-token fail, and conversation switch never resurrects stale IDs", async () => {
  const dir = makeTempDir();
  const stateDir = path.join(dir, "state");
  const statePath = path.join(stateDir, "chats.json");
  fs.mkdirSync(stateDir, { recursive: true });
  const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });

  const { memory: oldPref } = store.createMemory({
    kind: "preference",
    scope: "global",
    title: "旧会话结论先行",
    summary: "保持直接清晰",
    trigger: "日常协作时",
    content: "结论先行",
    confidence: 0.96,
  });
  const { memory: gWf } = store.createMemory({
    kind: "workflow",
    scope: "global",
    title: "通过 POST /api/chats 新建独立协作对话",
    summary: "调用 Bridge API 新建独立协作对话",
    trigger: "主人要求新建对话或另开对话时",
    content: "POST $WORKBENCH_BRIDGE_URL/api/chats",
    tags: ["协作对话", "新建对话", "api"],
    confidence: 0.92,
  });

  // Seed legacy warm chat (has conversationId, NO member.injectedMemoryIds, only chat.injectedMemories = [oldPref])
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      chats: [
        {
          id: "chat_qa_legacy",
          title: "旧版对话",
          status: "active",
          defaultCwd: dir,
          members: [
            {
              id: "mem_qa_mod",
              role: "moderator",
              label: "主管理",
              roleTag: "主管理",
              builtin: true,
              engine: "agy",
              conversationId: "conv_qa_old",
              status: "idle",
            },
          ],
          timeline: [],
          injectedMemories: [
            { id: oldPref.id, kind: oldPref.kind, scope: oldPref.scope, title: oldPref.title, summary: oldPref.summary, memberLabel: "主管理" },
          ],
        },
      ],
    }),
    "utf8",
  );

  const prompts = [];
  const metaDeltas = [];
  let failAllTurns = true;
  const mgr = createManagerHarness({
    rootDir: dir,
    memoryStore: store,
    prompts,
    metaDeltas,
    statePath,
    replyFn: async () => {
      if (failAllTurns) {
        const err = new Error("pre-token network drop");
        err.code = "AUTH_ERROR";
        throw err;
      }
      return "recovered";
    },
  });

  try {
    // 1. Legacy warm chat pre-first-token failure: BOTH member.injectedMemoryIds & chat.injectedMemories roll back
    //    AND subsequent retry turn re-injects gWf!
    const chat = mgr._getRawChat("chat_qa_legacy");
    const mod = chat.members[0];
    const key = mgr._runtimeKey(chat.id, mod.id);
    mgr._primed.add(key);

    await mgr.sendOwnerMessage(chat.id, "新建对话，对其他项目做升级");
    await waitFor(() => !mgr._runtimes.get(key)?.busy);
    assert.deepEqual(chat.injectedMemories.map((m) => m.id), [oldPref.id], "chat.injectedMemories must roll back failed gWf");
    assert.ok(!mod.injectedMemoryIds?.includes(gWf.id), "failed gWf must not remain in legacy member.injectedMemoryIds");
    assert.ok(metaDeltas.some((d) => Array.isArray(d.patch?.injectedMemories) && Object.keys(d.patch).length === 1 && !d.patch.injectedMemories.some((m) => m.id === gWf.id)), "rollback must emit clean injectedMemories meta delta");

    failAllTurns = false;
    const promptsBeforeLegacyRetry = prompts.length;
    await mgr.sendOwnerMessage(chat.id, "重试新建对话，对其他项目做升级");
    await waitFor(() => prompts.length > promptsBeforeLegacyRetry && !mgr._runtimes.get(key)?.busy);
    assert.ok(prompts[promptsBeforeLegacyRetry].includes(gWf.id), "legacy warm retry turn must re-inject gWf");
    assert.ok(chat.injectedMemories.some((m) => m.id === gWf.id));

    // 2. Cold turn with persisted conversationId and empty _primed failing before first token rolls back both
    mgr._sessions.delete(key);
    mgr._primed.delete(key);
    mod.conversationId = "conv_persisted_cold";
    mod.injectedMemoryIds = [];
    chat.injectedMemories = [];
    failAllTurns = true;
    await mgr.sendOwnerMessage(chat.id, "新建对话，处理冷恢复失败回滚");
    await waitFor(() => !mgr._runtimes.get(key)?.busy);
    assert.deepEqual(mod.injectedMemoryIds, [], "persisted-convId cold pre-token failure must roll back injectedMemoryIds");
    assert.deepEqual(chat.injectedMemories, [], "persisted-convId cold pre-token failure must roll back chat.injectedMemories");

    // 3. External conversationId switch (trackedConvId !== attemptedResumeId) must NOT resurrect old IDs from chat.injectedMemories
    failAllTurns = false;
    mgr._sessions.delete(key);
    mgr._primed.delete(key);
    chat.injectedMemories = [
      { id: gWf.id, kind: gWf.kind, scope: gWf.scope, title: gWf.title, summary: gWf.summary, memberLabel: "主管理" },
    ];
    mgr._injectedCapabilityPackConvIds.set(key, "conv_tracked_a");
    mod.conversationId = "conv_switched_b";
    mod.injectedMemoryIds = [oldPref.id];
    const promptsBeforeSwitch = prompts.length;
    await mgr.sendOwnerMessage(chat.id, "新建对话，切换会话后重新召回");
    await waitFor(() => prompts.length > promptsBeforeSwitch && !mgr._runtimes.get(key)?.busy);
    assert.ok(prompts[promptsBeforeSwitch].includes(gWf.id), "switched conversation must not resurrect stale IDs from chat.injectedMemories");
    assert.ok(mod.injectedMemoryIds.includes(gWf.id));
    assert.ok(!mod.injectedMemoryIds.includes(oldPref.id));
  } finally {
    mgr.stop?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
