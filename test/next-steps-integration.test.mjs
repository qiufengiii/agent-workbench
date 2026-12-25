import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CollabChatManager, buildRoleSystemPrompt } from "../src/collab-chat-manager.mjs";
import { createAdminServer } from "../src/admin-server.mjs";
import { inspectTurnCompletion } from "../src/turn-completion-guard.mjs";
import { NEXT_STEPS_ACTION_PROMPT, NEXT_STEPS_GUIDANCE_PROMPT } from "../src/next-steps.mjs";

function makeTempDir(prefix = "next-steps-int-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function createControllableSessionFactory(onTurn) {
  let seq = 0;
  return ({ role, memberId }) => {
    let alive = true;
    let currentReject = null;
    const convId = `conv_${memberId}_${++seq}`;
    return {
      get alive() {
        return alive;
      },
      conversationId: convId,
      sendTurn(prompt) {
        return new Promise((resolve, reject) => {
          currentReject = reject;
          Promise.resolve(
            onTurn({
              role,
              memberId,
              prompt,
              conversationId: convId,
              resolve: (val) => {
                currentReject = null;
                resolve(
                  typeof val === "string"
                    ? { conversation_id: convId, response: val, workLog: [] }
                    : { conversation_id: convId, workLog: [], ...val },
                );
              },
              reject: (err) => {
                currentReject = null;
                reject(err);
              },
            }),
          ).catch((err) => {
            currentReject = null;
            reject(err);
          });
        });
      },
      async abortTurn(reason) {
        alive = false;
        const rej = currentReject;
        currentReject = null;
        if (rej) {
          const err = new Error(reason || "aborted");
          err.aborted = true;
          err.code = "TURN_ABORTED";
          rej(err);
        }
      },
      close() {
        alive = false;
      },
      async closeAndWait() {
        this.close();
      },
    };
  };
}

test("buildRoleSystemPrompt injects NEXT_STEPS_ACTION_PROMPT and NEXT_STEPS_GUIDANCE_PROMPT across all roles", () => {
  const chat = { id: "chat_prompt_test", title: "测试群", previewDomain: "demo.localhost" };
  const roleCases = [
    { id: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理" },
    { id: "m_dev", role: "dev", label: "研发", roleTag: "研发" },
    { id: "m_qa", role: "qa", label: "测试", roleTag: "测试" },
    { id: "m_peer", role: "mr_review", engine: "agy", label: "代码评审", roleTag: "MR 评审" },
    { id: "m_gw", role: "mr_review", engine: "mr_gateway", label: "MR评审", roleTag: "MR 评审" },
    { id: "m_custom", role: "custom", label: "架构师", roleTag: "架构师" },
  ];

  for (const member of roleCases) {
    const prompt = buildRoleSystemPrompt(chat, member);
    assert.ok(prompt.includes(NEXT_STEPS_ACTION_PROMPT), `Missing action prompt for ${member.role}/${member.engine || ""}`);
    assert.ok(prompt.includes(NEXT_STEPS_GUIDANCE_PROMPT), `Missing guidance prompt for ${member.role}/${member.engine || ""}`);
  }
});

test("CollabChatManager strips suggest_next_steps from msgEntry.actions, persists msgEntry.nextSteps, passes verification, and handles fallback", async () => {
  const dir = makeTempDir("collab-next-steps-");
  const turns = [];
  const sessionFactory = createControllableSessionFactory(({ role, memberId, prompt, resolve }) => {
    turns.push({ role, memberId, prompt, resolve });
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chat = mgr.createChat({ title: "下一步建议集成测试", defaultCwd: dir, initialRoles: ["dev", "qa"] });
    const mod = chat.members.find((m) => m.role === "moderator");
    const dev = chat.members.find((m) => m.role === "dev");

    // 1. Explicit suggest_next_steps combined with register_resource
    const p1 = mgr.sendOwnerMessage(chat.id, "帮我整理当前排查进展");
    await waitFor(() => turns.length === 1);
    turns[0].resolve({
      response: [
        "已完成排查，定位到配置缺失导致启动异常。",
        "",
        "```group-actions",
        JSON.stringify([
          {
            type: "register_resource",
            kind: "doc",
            title: "排查笔记",
            summary: "记录配置缺失根因",
            status: "info",
          },
          {
            type: "suggest_next_steps",
            items: [
              { label: "→ 补齐默认配置 ✓", prompt: "请补齐默认配置并验证启动", target: "@研发" },
              { label: "跑通回归单测", prompt: "执行全部单元测试确认无回归" },
            ],
          },
        ]),
        "```",
      ].join("\n"),
      workLog: [{ kind: "tool", verb: "Read", target: "config.json", state: "done", fullOutput: "secret-full-output" }],
    });
    await p1;

    const afterTurn1 = mgr.getChat(chat.id);
    const modMsg1 = afterTurn1.timeline.find((e) => e.kind === "member" && e.sender?.memberId === mod.id);
    assert.ok(modMsg1);
    assert.equal(modMsg1.text, "已完成排查，定位到配置缺失导致启动异常。");
    assert.equal(modMsg1.text.includes("group-actions"), false);
    assert.equal(modMsg1.text.includes("suggest_next_steps"), false);
    assert.equal(modMsg1.actions.length, 1);
    assert.equal(modMsg1.actions[0].type, "register_resource");
    assert.equal(modMsg1.actions.some((a) => a.type === "suggest_next_steps"), false);
    assert.deepEqual(modMsg1.nextSteps, [
      { id: "ns_1", label: "补齐默认配置", prompt: "请补齐默认配置并验证启动", target: "研发" },
      { id: "ns_2", label: "跑通回归单测", prompt: "执行全部单元测试确认无回归" },
    ]);
    // WorkLog fullOutput stripped for API while nextSteps remains intact
    assert.equal(modMsg1.workLog[0].fullOutput, "");
    const modMemberAfter1 = afterTurn1.members.find((m) => m.id === mod.id);
    assert.equal(modMemberAfter1.runtime.verification.status, "passed");

    // 2. No explicit action, but explicit Markdown "下一步建议" section -> conservative fallback populates nextSteps
    const p2 = mgr.sendOwnerMessage(chat.id, "@研发 给出后续推进建议");
    await waitFor(() => turns.length === 2);
    assert.equal(turns[1].memberId, dev.id);
    turns[1].resolve({
      response: [
        "已完成核心逻辑改造。",
        "",
        "## 下一步建议",
        "- **运行单元测试**：执行 `node --test test/next-steps.test.mjs` 确认全部通过",
        "- **提交评审**：发起 MR 并邀请评审人",
      ].join("\n"),
    });
    await p2;

    const afterTurn2 = mgr.getChat(chat.id);
    const devMsgs = afterTurn2.timeline.filter((e) => e.kind === "member" && e.sender?.memberId === dev.id);
    assert.equal(devMsgs.length, 1);
    assert.deepEqual(devMsgs[0].actions, []);
    assert.deepEqual(devMsgs[0].nextSteps, [
      {
        id: "ns_1",
        label: "运行单元测试",
        prompt: "运行单元测试：执行 node --test test/next-steps.test.mjs 确认全部通过",
      },
      {
        id: "ns_2",
        label: "提交评审",
        prompt: "提交评审：发起 MR 并邀请评审人",
      },
    ]);

    // 3. Ordinary Markdown list without next-steps heading -> must NOT produce nextSteps
    const p3 = mgr.sendOwnerMessage(chat.id, "列出本轮改动文件");
    await waitFor(() => turns.length === 3);
    turns[2].resolve({
      response: ["## 变更文件", "- src/next-steps.mjs", "- test/next-steps.test.mjs"].join("\n"),
    });
    await p3;

    const afterTurn3 = mgr.getChat(chat.id);
    const lastMemberMsg = [...afterTurn3.timeline].reverse().find((e) => e.kind === "member");
    assert.equal(lastMemberMsg.nextSteps, undefined);

    // 4. Defensive _executeGroupAction ignores NEXT_STEPS_ACTION_TYPES cleanly
    const rawChat = mgr.getRawChat(chat.id);
    const defRes = await mgr._executeGroupAction(rawChat, mod, { type: "suggest_next_steps", items: ["测试"] }, modMsg1);
    assert.equal(defRes.ok, true);
    assert.equal(defRes.ignored, true);

    // 5. Persistence across restart
    await mgr.stop();
    const mgr2 = new CollabChatManager({
      rootDir: dir,
      sessionFactory,
      logger: { log() {}, warn() {}, error() {} },
    });
    try {
      const reloaded = mgr2.getChat(chat.id);
      const reloadedMod1 = reloaded.timeline.find((e) => e.id === modMsg1.id);
      assert.deepEqual(reloadedMod1.nextSteps, modMsg1.nextSteps);
      const reloadedDev1 = reloaded.timeline.find((e) => e.id === devMsgs[0].id);
      assert.deepEqual(reloadedDev1.nextSteps, devMsgs[0].nextSteps);
    } finally {
      await mgr2.stop();
    }
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CollabChatManager suppresses markdown fallback on missedAutomation failure placeholder", async () => {
  const dir = makeTempDir("collab-next-steps-fail-");
  const turns = [];
  const sessionFactory = createControllableSessionFactory(({ role, memberId, prompt, resolve }) => {
    turns.push({ role, memberId, prompt, resolve });
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });
  mgr.applyConfig({ verifyMaxAttempts: 0 });

  try {
    const chat = mgr.createChat({ title: "缺失定时任务兜底抑制测试", defaultCwd: dir });
    const p1 = mgr.sendOwnerMessage(chat.id, "帮我创建一个明天上午9点的定时任务，提醒我看日报");
    await waitFor(() => turns.length === 1);
    // Claims automation created without create_automation action, and has a markdown next steps section
    turns[0].resolve({
      response: [
        "已为你创建好明天上午9点看日报的定时任务。",
        "",
        "## 下一步建议",
        "- 查看定时任务列表",
      ].join("\n"),
    });
    await p1;

    const after = mgr.getChat(chat.id);
    const memberMsg = after.timeline.find((e) => e.kind === "member");
    assert.ok(memberMsg);
    assert.match(memberMsg.text, /定时任务未保存到 App/);
    assert.equal(memberMsg.nextSteps, undefined);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectTurnCompletion treats suggest_next_steps as non-executable metadata", () => {
  // Normal prose + suggest_next_steps passes cleanly
  const okRes = inspectTurnCompletion({
    member: { role: "dev", label: "研发" },
    cleanText: "已完成模块开发。",
    parsedActions: [{ type: "suggest_next_steps", items: [{ label: "跑单测", prompt: "运行单测" }] }],
    actionResults: [],
  });
  assert.equal(okRes.ok, true);

  // Empty prose + ONLY suggest_next_steps still flags empty response
  const emptyRes = inspectTurnCompletion({
    member: { role: "dev", label: "研发" },
    cleanText: "",
    rawResponse: '```group-actions\n[{"type":"suggest_next_steps","items":["跑单测"]}]\n```',
    parsedActions: [{ type: "suggest_next_steps", items: ["跑单测"] }],
    actionResults: [],
  });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.retryable, true);
});

test("admin-server serves /next-steps.js, /next-steps.css, index.html tags, and returns msgEntry.nextSteps via /api/chats/:id", async () => {
  const dir = makeTempDir("admin-next-steps-http-");
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ allowAllSessions: true }, null, 2));

  const turns = [];
  const sessionFactory = createControllableSessionFactory(({ role, memberId, prompt, resolve }) => {
    turns.push({ role, memberId, prompt, resolve });
  });

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    chatSessionFactory: sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    await admin.start();
    const port = admin.server.address().port;
    const base = `http://127.0.0.1:${port}`;

    // 1. Static JS asset
    const jsRes = await fetch(`${base}/next-steps.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") || "", /javascript/i);
    const jsBody = await jsRes.text();
    assert.match(jsBody, /WorkbenchNextSteps/);

    // 2. Static CSS asset
    const cssRes = await fetch(`${base}/next-steps.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") || "", /text\/css/i);
    const cssBody = await cssRes.text();
    assert.match(cssBody, /\.gc-next-steps/);

    // 3. Index HTML includes versioned /next-steps.css and /next-steps.js before /app.js
    const htmlRes = await fetch(`${base}/?unbundled=1`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    const cssIdx = html.search(/href="\/next-steps\.css\?v=/);
    const jsIdx = html.search(/src="\/next-steps\.js\?v=/);
    const appIdx = html.search(/src="\/app\.js\?v=/);
    assert.ok(cssIdx > 0, "index.html should include versioned /next-steps.css");
    assert.ok(jsIdx > 0, "index.html should include versioned /next-steps.js");
    assert.ok(appIdx > jsIdx, "/next-steps.js must load before /app.js");

    // 4. End-to-end chat turn via HTTP -> GET /api/chats/:id exposes nextSteps -> click-to-execute POST wakes targeted member
    const createResp = await fetch(`${base}/api/chats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "HTTP 下一步建议测试", defaultCwd: dir, initialRoles: ["dev"] }),
    });
    assert.equal(createResp.status, 201);
    const { chat } = await createResp.json();
    const dev = chat.members.find((m) => m.role === "dev");

    const msg1Resp = await fetch(`${base}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "分析现状", async: true }),
    });
    assert.equal(msg1Resp.status, 202);
    await waitFor(() => turns.length === 1);
    turns[0].resolve({
      response: [
        "已完成现状分析。",
        "```group-actions",
        JSON.stringify([
          {
            type: "suggest_next_steps",
            items: [
              { label: "执行修复", prompt: "请按分析方案修复边界问题", target: dev.label },
            ],
          },
        ]),
        "```",
      ].join("\n"),
    });

    let memberMsgWithSteps = null;
    await waitFor(async () => {
      const data = await fetch(`${base}/api/chats/${encodeURIComponent(chat.id)}`).then((r) => r.json());
      memberMsgWithSteps = (data.chat?.timeline || []).find((m) => m.kind === "member" && Array.isArray(m.nextSteps));
      return Boolean(memberMsgWithSteps);
    });
    assert.deepEqual(memberMsgWithSteps.nextSteps, [
      { id: "ns_1", label: "执行修复", prompt: "请按分析方案修复边界问题", target: dev.label },
    ]);

    // Simulate clicking the next-step button directly: POST /api/chats/:id/messages with mentions + async: true
    const execResp = await fetch(`${base}/api/chats/${encodeURIComponent(chat.id)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: `@${dev.label} 请按分析方案修复边界问题`,
        mentions: [{ memberId: dev.id, label: dev.label, role: dev.role }],
        interrupt: false,
        clearQueue: false,
        async: true,
      }),
    });
    assert.equal(execResp.status, 202);
    await waitFor(() => turns.length === 2);
    assert.equal(turns[1].memberId, dev.id);
    assert.match(turns[1].prompt, /请按分析方案修复边界问题/);
    turns[1].resolve("已按分析方案完成边界修复。");
    await waitFor(async () => {
      const data = await fetch(`${base}/api/chats/${encodeURIComponent(chat.id)}`).then((r) => r.json());
      return data.chat.members.find((m) => m.id === dev.id)?.runtime?.busy === false;
    });
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
