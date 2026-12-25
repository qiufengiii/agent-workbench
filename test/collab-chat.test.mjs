import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CollabChatManager, extractGroupActionsFromText, sanitizeMemberLabel } from "../src/collab-chat-manager.mjs";
import { AutomationStore } from "../src/automation-store.mjs";
import { WorktreeManager } from "../src/worktree-manager.mjs";
import { createAdminServer } from "../src/admin-server.mjs";
import { AgentBridge } from "../src/bridge.mjs";
import { AgentRunner, extractAutoReplyEscalation } from "../src/agent-runner.mjs";
import { MemoryStore } from "../src/memory-store.mjs";

function makeTempDir(prefix = "wb-collab-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeSessionFactory(handler) {
  let seq = 0;
  return (opts) => {
    const id = `fake-conv-${++seq}`;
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

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

test("extractGroupActionsFromText & extractAutoReplyEscalation parse structured blocks cleanly", () => {
  const { cleanText, actions } = extractGroupActionsFromText(
    '已拆解任务，拉研发入群推进。\n```group-actions\n[{"type":"invite_role","role":"dev","initialMessage":"修一下空指针"}]\n```',
  );
  assert.equal(cleanText, "已拆解任务，拉研发入群推进。");
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, "invite_role");
  assert.equal(actions[0].role, "dev");

  const esc = extractAutoReplyEscalation(
    '收到，已转后台排查，稍后同步你。\n```escalate-collab\n{"title":"排查PRT延迟","prompt":"排查接口超时","autoReplyOnComplete":true}\n```',
  );
  assert.equal(esc.cleanText, "收到，已转后台排查，稍后同步你。");
  assert.equal(esc.escalation?.title, "排查PRT延迟");
  assert.equal(esc.escalation?.autoReplyOnComplete, true);
});

test("Multi-role collaboration chat: per-chat moderator, multi-instance naming, unlimited @handoff & same-turn dedup", async () => {
  const dir = makeTempDir();
  const seenPrompts = [];
  let handoffHops = 0;

  const sessionFactory = createFakeSessionFactory(async ({ role, prompt }) => {
    seenPrompts.push({ role, prompt });
    const ownCmd = prompt.split("=== 来自").pop() || prompt;
    if (role === "moderator") {
      if (ownCmd.includes("触发连续接力测试")) {
        if (handoffHops >= 12) {
          return "连续 12 次跨角色接力全部完成。";
        }
        handoffHops += 1;
        if (handoffHops === 1) {
          // Verify same-turn duplicate handoff to the same target is still deduplicated
          return '交接给研发。\n```group-actions\n[{"type":"handoff","target":"研发","message":"继续 ping #1"},{"type":"handoff","target":"研发","message":"同轮重复 ping"}]\n```';
        }
        return `交接给研发。\n\`\`\`group-actions\n[{"type":"handoff","target":"研发","message":"继续 ping #${handoffHops}"}]\n\`\`\``;
      }
      if (ownCmd.includes("协作派发汇总") || ownCmd.includes("并行分工批次汇总")) {
        return "主管理已收到派发汇总结果。";
      }
      return '明白，我拉研发入群一起处理。\n```group-actions\n[{"type":"invite_role","role":"dev","initialMessage":"实现登录态续期"}]\n```';
    }
    if (role === "dev") {
      if (ownCmd.includes("继续 ping")) {
        if (handoffHops >= 12) {
          return "连续 12 次跨角色接力全部完成。";
        }
        handoffHops += 1;
        return `回给主管理。\n\`\`\`group-actions\n[{"type":"handoff","target":"主管理","message":"触发连续接力测试 #${handoffHops}"}]\n\`\`\``;
      }
      return "研发已完成代码实现与单测验证。";
    }
    return "收到";
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    // Legacy autoHandoffCap in config must be silently ignored
    config: { autoHandoffCap: 2 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // Legacy autoHandoffCap in createChat / updateChat must be silently ignored without error
    const chat = mgr.createChat({ title: "登录态续期", autoHandoffCap: 2 });
    mgr.updateChat(chat.id, { autoHandoffCap: 2 });
    assert.equal(chat.members.length, 1);
    assert.equal(chat.members[0].role, "moderator");
    assert.equal(chat.members[0].label, "主管理");

    // 1. Owner message defaults to moderator -> moderator invites dev & runs initialMessage
    await mgr.sendOwnerMessage(chat.id, "帮我做登录态续期改造");
    await waitFor(() => {
      const latest = mgr.getChat(chat.id);
      return latest.timeline.some((e) => e.sender?.role === "dev" && e.text.includes("代码实现"));
    });

    const afterDev = mgr.getChat(chat.id);
    assert.equal(afterDev.members.filter((m) => m.role === "dev").length, 1);
    assert.equal(afterDev.members.find((m) => m.role === "dev").label, "研发");

    // 2. Multi-instance naming for second dev role with distinct cwd
    const inv2 = await mgr.inviteMember(chat.id, { role: "dev", cwd: "/tmp/demo-hub" });
    assert.equal(inv2.member.label, "研发·demo-hub");

    // 3. Continuous 12-hop cross-role handoff completes without any cap pause, while same-turn duplicate dedup stays active
    await mgr.sendOwnerMessage(chat.id, "触发连续接力测试");
    await waitFor(() => {
      const latest = mgr.getChat(chat.id);
      return latest.timeline.some((e) => e.text.includes("连续 12 次跨角色接力全部完成"));
    }, 10000);

    const finalChat = mgr.getChat(chat.id);
    assert.equal(handoffHops, 12);
    assert.equal(
      finalChat.timeline.some((e) => e.kind === "system" && e.text.includes("连续自动角色接力已达到上限")),
      false,
    );
    const allActions = finalChat.timeline.flatMap((e) => (Array.isArray(e.actions) ? e.actions : []));
    assert.equal(allActions.some((a) => a.guardrailPaused), false);
    assert.equal(
      allActions.some((a) => a.type === "handoff" && a.ok === false && String(a.label || "").includes("同轮重复交接")),
      true,
      "same-turn duplicate handoff to the same target must still be deduplicated",
    );
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("Full code review gateway <-> 研发 closed loop: auto-attach, offline reassign, feedback fix, and allPass dev merge", async () => {
  const dir = makeTempDir();
  const groupSent = [];
  let mrState = "open";
  let checkpointsAllPass = false;
  let mergeCalled = false;

  const reviewerA = { name: "Reviewer-A·Agent", id: "rev_a_1001" };
  const reviewerB = { name: "Reviewer-B·Agent", id: "rev_b_1002" };
  const gatewayListeners = new Set();

  const mockBridge = {
    filter: {
      myUserId: "9999",
      myUserName: "alice",
      myDisplayName: "Alice",
      rememberOwnSent: () => ["ext-out-1"],
    },
    client: {
      isConnected: () => true,
      sendMessage: async (sid, text, opts) => {
        groupSent.push({ sid, text, opts });
        return { id: `ext-out-${groupSent.length}` };
      },
    },
  };

  const mockGateway = {
    config: {
      defaultGroupSessionId: "4_review_group",
      defaultAutoMerge: true,
      autoAttachFromDispatcher: true,
      reviewers: [reviewerA, reviewerB],
    },
    setBindingsProvider() {},
    onEvent(fn) {
      gatewayListeners.add(fn);
      return () => gatewayListeners.delete(fn);
    },
    emit(ev) {
      for (const fn of gatewayListeners) fn(ev);
    },
    buildReviewerOrder(preferred = "") {
      const list = [{ ...reviewerA }, { ...reviewerB }];
      const idx = list.findIndex((r) => r.id === preferred || r.name === preferred);
      if (idx > 0) {
        const [hit] = list.splice(idx, 1);
        list.unshift(hit);
      }
      return list;
    },
    resolveReviewerSpec(preferred = "") {
      return [reviewerA, reviewerB].find((r) => r.id === preferred || r.name === preferred) || null;
    },
    fetchMrDetail: async () => ({
      repoName: "demo-server",
      title: "fix: 空指针兜底",
      sourceBranch: "fix/npe",
      targetBranch: "main",
      state: mrState,
    }),
    fetchMrCheckpoints: async () => ({
      allPass: checkpointsAllPass,
      approvedUsers: checkpointsAllPass ? [reviewerB.name] : [],
      checkpoints: [],
    }),
    fetchPendingAiComments: async () => [],
    sendGroupMessage: async ({ groupSessionId, text, mentionReviewer }) => {
      const prefix = mentionReviewer?.name ? `@${mentionReviewer.name} ` : "";
      const fullText = prefix && !text.startsWith("@") ? `${prefix}${text}` : text;
      const mentions = mentionReviewer?.id ? [{ uid: mentionReviewer.id, name: mentionReviewer.name }] : [];
      groupSent.push({ sid: groupSessionId, text: fullText, opts: { mentions } });
      return { ok: true, text: fullText, mentions, sentMsgIds: [`ext-out-${groupSent.length}`] };
    },
    stop() {},
  };

  const devCalls = [];
  const sessionFactory = createFakeSessionFactory(async ({ role, prompt }) => {
    if (role === "dev") {
      devCalls.push(prompt);
      if (prompt.includes("请执行合并")) {
        mergeCalled = true;
        mrState = "merged";
        return '已核对无未推送改动并执行合并完成。\n```group-actions\n[{"type":"mr_merged","target":"MR评审","summary":"PR #601 已由研发执行合并"}]\n```';
      }
      return '已补齐空值校验、跑通单测并推送。\n```group-actions\n[{"type":"handoff","target":"MR评审","message":"#601 已修复空值校验并补单测，请复审核准"}]\n```';
    }
    return "收到";
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });
  mgr.attach({ bridge: mockBridge, codeReviewGateway: mockGateway });

  try {
    // 1. Dispatcher assignment event -> auto-creates collaboration chat with 主管理 + MR评审 + lazy 研发
    mockGateway.emit({
      type: "dispatcher_assignment",
      dispatch: {
        repoId: "acme/demo-server",
        mrId: "601",
        repoName: "demo-server",
        mrUrl: "https://github.com/acme/demo-server/pull/601",
        title: "fix: 空指针兜底",
        sourceBranch: "fix/npe",
        targetBranch: "main",
        assignedReviewer: reviewerA,
      },
      msg: {
        sessionId: "4_review_group",
        msgId: "disp-601",
        senderId: "bot_disp_1",
        senderName: "ReviewDispatcher",
        text: "Auto-assigned PR #601 to @Reviewer-A·Agent",
      },
      detail: {
        repoName: "demo-server",
        title: "fix: 空指针兜底",
        sourceBranch: "fix/npe",
        targetBranch: "main",
        state: "open",
      },
    });

    await waitFor(() => mgr.listChats().length === 1);
    const chat = mgr.listChats()[0];
    const mrMember = chat.members.find((m) => m.role === "mr_review");
    assert.match(chat.title, /demo-server !601/);
    assert.ok(chat.members.some((m) => m.role === "moderator"));
    assert.ok(mrMember);
    assert.ok(chat.members.some((m) => m.role === "dev"));
    assert.equal(devCalls.length, 0); // Dev stays lazy until real feedback or merge!

    // 2. Offline rejection -> MR评审 auto-reassigns to Reviewer-B·Agent without waking Dev
    mockGateway.emit({
      type: "reviewer_offline",
      chatId: chat.id,
      memberId: mrMember.id,
      msg: {
        sessionId: "4_review_group",
        msgId: "off-601",
        senderId: reviewerA.id,
        senderName: reviewerA.name,
        text: "@Alice #601 桌面设备当前离线，暂时无法受理这次输入或答复。",
      },
    });
    await waitFor(() => groupSent.some((m) => m.text.includes("@Reviewer-B·Agent")));
    assert.equal(devCalls.length, 0);

    // 3. Substantive review feedback -> MR评审 forwards into group & wakes Dev -> Dev fixes & hands off to MR评审 -> sent to review group
    mockGateway.emit({
      type: "reviewer_feedback",
      chatId: chat.id,
      memberId: mrMember.id,
      resolvedReviewer: reviewerB,
      msg: {
        sessionId: "4_review_group",
        msgId: "rev-601",
        senderId: reviewerB.id,
        senderName: reviewerB.name,
        text: "@Alice #601 评审完成：发现 1 个阻塞项，请补齐空值校验。",
      },
    });
    await waitFor(() => groupSent.some((m) => m.text.includes("已修复空值校验")));
    assert.equal(devCalls.length, 1);

    // 4. Reviewer approves & checkpoints.allPass=true -> MR评审 forwards approval & wakes Dev -> Dev merges!
    checkpointsAllPass = true;
    mockGateway.emit({
      type: "reviewer_feedback",
      chatId: chat.id,
      memberId: mrMember.id,
      resolvedReviewer: reviewerB,
      msg: {
        sessionId: "4_review_group",
        msgId: "app-601",
        senderId: reviewerB.id,
        senderName: reviewerB.name,
        text: "@Alice #601 复审通过，已 +1 核准！",
      },
    });
    await waitFor(() => {
      const updated = mgr.getChat(chat.id);
      return updated.members.find((m) => m.role === "mr_review")?.status === "merged";
    });
    assert.equal(mergeCalled, true);
    assert.equal(devCalls.length, 2);
  } finally {
    mockGateway.stop();
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Smooth legacy migration imports active subtasks & active MRs into state/chats/ and backs up old files", async () => {
  const dir = makeTempDir("wb-mig-test-");
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });

  fs.writeFileSync(
    path.join(stateDir, "orchestrator.json"),
    JSON.stringify({
      version: 1,
      master: { conversationId: "old-master", timeline: [] },
      subtasks: [
        { id: "sub_active", title: "排查慢查询", status: "idle", cwd: "/tmp", conversationId: "conv-sub-1", timeline: [] },
        { id: "sub_done", title: "已归档任务", status: "done", cwd: "/tmp", timeline: [] },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(stateDir, "mr-reviews.json"),
    JSON.stringify({
      version: 1,
      tasks: [
        {
          id: "mr_470110_888",
          repoId: "470110",
          mrId: "888",
          repoName: "demo-server",
          title: "活跃 MR",
          status: "reviewing",
          autoMerge: true,
          conversationId: "conv-mr-888",
          timeline: [],
        },
        {
          id: "mr_470110_887",
          repoId: "470110",
          mrId: "887",
          repoName: "demo-server",
          title: "已合入 MR",
          status: "merged",
          timeline: [],
        },
      ],
    }),
  );

  const mgr = new CollabChatManager({
    rootDir: dir,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chats = mgr.listChats();
    assert.equal(chats.length, 2);
    const mrChat = chats.find((c) => c.title.includes("!888"));
    const subChat = chats.find((c) => c.title === "排查慢查询");
    assert.ok(mrChat);
    assert.ok(subChat);
    assert.equal(mrChat.members.some((m) => m.role === "mr_review" && m.mr.mrId === "888"), true);
    assert.equal(mrChat.members.find((m) => m.role === "dev")?.conversationId, "conv-mr-888");
    assert.equal(subChat.members.find((m) => m.role === "dev")?.conversationId, "conv-sub-1");
    const chatsDir = path.join(stateDir, "chats");
    const indexPath = path.join(chatsDir, "index.json");
    assert.equal(fs.existsSync(indexPath), true);
    const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    assert.equal(index.version, 3);
    assert.equal(index.chats.length, 2);
    assert.equal(fs.existsSync(path.join(chatsDir, `${mrChat.id}.json`)), true);
    assert.equal(fs.existsSync(path.join(chatsDir, `${subChat.id}.json`)), true);
    assert.equal(fs.existsSync(path.join(stateDir, "orchestrator.json.bak")), true);
    assert.equal(fs.existsSync(path.join(stateDir, "mr-reviews.json.bak")), true);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("Admin API end-to-end: Auto-Reply <-> Collaboration Chat bidirectional escalation & POST /api/chats/attach-mr", async () => {
  const dir = makeTempDir("wb-e2e-test-");
  const configPath = path.join(dir, "config.json");
  const stateFile = path.join(dir, "state", "sessions.json");
  const auditLogPath = path.join(dir, "state", "audit.jsonl");

  const initialConfig = {
    allowAllSessions: true,
    ignoreBotSenders: true,
    topicFilter: { enabled: false, patterns: [] },
    humanMessageGuard: { enabled: false },
    stateFile,
    auditLogPath,
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  const sentExternal = [];
  let connected = false;
  const mockClient = {
    activeMode: "pipe",
    isConnected: () => connected,
    onDisconnect: () => () => {},
    connect: async () => { connected = true; },
    getAccountInfo: async () => ({ userId: "9999", displayName: "Alice", userName: "alice" }),
    getSessions: async () => [{ id: "0_3001", title: "Bob", type: "dm", unreadCount: 0 }],
    subscribeMessages: async () => async () => {},
    replyMessage: async (sid, refId, text) => {
      sentExternal.push({ kind: "reply", sid, refId, text });
      return { id: `out-${sentExternal.length}` };
    },
    sendMessage: async (sid, text) => {
      sentExternal.push({ kind: "send", sid, text });
      return { id: `out-${sentExternal.length}` };
    },
    close: async () => { connected = false; },
  };

  const runner = new AgentRunner({
    stateFile,
    logger: { log() {}, warn() {}, error() {} },
    conversationRouting: { mode: "always-new", fastHeuristic: false, cleanupRouterConversations: false },
    execAgy: async () => ({
      code: 0,
      stdout: JSON.stringify({
        conversation_id: "ar-conv-1",
        status: "SUCCESS",
        response:
          '收到，已转后台排查接口 500 问题，查完同步你。\n```escalate-collab\n{"title":"排查接口500","prompt":"Bob 反馈接口 500，请排查日志并修复","autoReplyOnComplete":true}\n```',
      }),
      stderr: "",
    }),
  });

  const bridge = new AgentBridge(
    { ...initialConfig, reconnect: false },
    { channels: { mock: mockClient }, agentRunner: runner, logger: { log() {}, warn() {}, error() {} } },
  );

  const chatSessionFactory = createFakeSessionFactory(async () => "主管理已收到排查请求。");

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    port: 0,
    bridge,
    initialConfig,
    autoStartBridge: true,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    chatSessionFactory,
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    // 1. Auto-Reply receives heavy request -> strips escalate-collab block, replies clean text, AND spawns linked collab chat!
    await bridge.handleRawMessage({
      id: "dm-500",
      sessionId: "0_3001",
      date: Date.now() + 1000,
      isSendByMe: false,
      _fromId: "3001",
      from: { type: "USER", displayName: "Bob" },
      content: { textData: [{ type: "text", raw: "线上接口报 500 了，帮忙查下并修复" }] },
    });

    assert.equal(sentExternal.length, 1);
    assert.equal(sentExternal[0].text.includes("escalate-collab"), false);
    assert.match(sentExternal[0].text, /已转后台排查接口 500/);

    const chatsRes = await (await fetch(`${base}/api/chats`)).json();
    assert.equal(chatsRes.ok, true);
    assert.equal(chatsRes.chats.length, 1);
    const escalatedChat = chatsRes.chats[0];
    assert.equal(escalatedChat.title, "排查接口500");
    assert.equal(escalatedChat.linkedSession?.sessionId, "0_3001");
    assert.equal(escalatedChat.linkedSession?.autoReplyOnComplete, true);

    // 2. Collaboration chat sends result back to linked external session via POST /api/chats/:id/send-external
    const sendBack = await (
      await fetch(`${base}/api/chats/${encodeURIComponent(escalatedChat.id)}/send-external`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "定位是空指针，已修复并上线验证正常。" }),
      })
    ).json();
    assert.equal(sendBack.ok, true);
    assert.equal(sentExternal.length, 2);
    assert.equal(sentExternal[1].sid, "0_3001");
    assert.match(sentExternal[1].text, /定位是空指针/);

    // 3. Manual UI escalation from Auto-Reply session
    const manualEsc = await (
      await fetch(`${base}/api/autoreply-chats/${encodeURIComponent("0_3001")}/escalate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "手动升级协作群", initialRoles: ["dev", "qa"] }),
      })
    ).json();
    assert.equal(manualEsc.ok, true);
    assert.equal(manualEsc.chat.members.length, 3); // 主管理 + 研发 + 测试

    // 4. POST /api/chats/attach-mr binds a PR/MR into a collaboration chat via built-in review-github plugin
    const mrAttach = await (
      await fetch(`${base}/api/chats/attach-mr`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId: manualEsc.chat.id,
          mrUrl: "https://github.com/acme/demo-server/pull/777",
          sourceBranch: "fix/demo",
          targetBranch: "main",
          title: "fix: demo",
        }),
      })
    ).json();
    assert.equal(mrAttach.ok, true);
    assert.equal(mrAttach.chat.id, manualEsc.chat.id);
    assert.equal(mrAttach.member.role, "mr_review");
    assert.equal(mrAttach.member.mr.mrId, "777");
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Interrupt vs queue delivery, priority unshift on interrupt, clearMemberQueue, and abort_member action", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-interrupt-"));
  const executedPrompts = [];
  const activeDeferreds = [];

  const sessionFactory = ({ role, memberId }) => {
    let alive = true;
    let currentReject = null;
    return {
      get alive() {
        return alive;
      },
      conversationId: `conv_${memberId}`,
      sendTurn(prompt) {
        executedPrompts.push({ memberId, prompt });
        return new Promise((resolve, reject) => {
          currentReject = reject;
          const entry = { memberId, prompt, resolve, reject };
          activeDeferreds.push(entry);
          // Moderator replies immediately with requested action
          if (role === "moderator" && prompt.includes("[TRIGGER_INTERRUPT_HANDOFF]")) {
            resolve({
              response:
                '收到，立即打断研发并切入新方向。\n```group-actions\n[{"type":"handoff","target":"研发","message":"URGENT_PIVOT","interrupt":true}]\n```',
              conversationId: `conv_${memberId}`,
              workLog: [],
            });
          } else if (role === "moderator" && prompt.includes("[TRIGGER_ABORT_MEMBER]")) {
            resolve({
              response:
                '收到，已通知停掉研发。\n```group-actions\n[{"type":"abort_member","target":"研发","clearQueue":true,"reason":"用户要求立即停止"}]\n```',
              conversationId: `conv_${memberId}`,
              workLog: [],
            });
          }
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
      async closeAndWait() {
        alive = false;
      },
    };
  };

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chat = mgr.createChat({ title: "打断与排队验证", initialRoles: ["dev"] });
    const dev = chat.members.find((m) => m.role === "dev");

    // 1. Start a long-running dev turn (stays unresolved)
    const p1 = mgr.sendOwnerMessage(chat.id, "@研发 LONG_TASK_1", { interrupt: false });
    await new Promise((r) => setTimeout(r, 20));
    let snap = mgr.getChat(chat.id);
    assert.equal(snap.members.find((m) => m.id === dev.id).runtime.busy, true);

    // 2. Queue a second task explicitly (interrupt: false) and inspect pendingJobs
    const p2 = mgr.sendOwnerMessage(chat.id, "@研发 QUEUED_TASK_2", { interrupt: false });
    await new Promise((r) => setTimeout(r, 20));
    snap = mgr.getChat(chat.id);
    const devRt = snap.members.find((m) => m.id === dev.id).runtime;
    assert.equal(devRt.pendingCount, 1);
    assert.equal(devRt.pendingJobs.length, 1);
    assert.match(devRt.pendingJobs[0].snippet, /QUEUED_TASK_2/);

    // 3. Moderator sends handoff with interrupt: true -> MUST abort LONG_TASK_1 and jump AHEAD of QUEUED_TASK_2
    await mgr.sendOwnerMessage(chat.id, "@主管理 [TRIGGER_INTERRUPT_HANDOFF]", { interrupt: false });
    await new Promise((r) => setTimeout(r, 40));
    const devPrompts = executedPrompts.filter((x) => x.memberId === dev.id).map((x) => x.prompt);
    assert.equal(devPrompts.length, 2);
    assert.match(devPrompts[0], /LONG_TASK_1/);
    assert.match(devPrompts[1], /URGENT_PIVOT/);

    // 4. clearMemberQueue cancels QUEUED_TASK_2 while URGENT_PIVOT keeps running
    const cleared = mgr.clearMemberQueue(chat.id, dev.id);
    assert.equal(cleared.clearedCount, 1);
    snap = mgr.getChat(chat.id);
    assert.equal(snap.members.find((m) => m.id === dev.id).runtime.pendingCount, 0);
    assert.equal(snap.members.find((m) => m.id === dev.id).runtime.busy, true);

    // 5. Queue another task, then use abort_member via moderator (clearQueue: true) -> stops active turn AND clears queue
    const p3 = mgr.sendOwnerMessage(chat.id, "@研发 QUEUED_TASK_3", { interrupt: false });
    await new Promise((r) => setTimeout(r, 20));
    await mgr.sendOwnerMessage(chat.id, "@主管理 [TRIGGER_ABORT_MEMBER]", { interrupt: false });
    await new Promise((r) => setTimeout(r, 40));

    snap = mgr.getChat(chat.id);
    const devAfterAbort = snap.members.find((m) => m.id === dev.id);
    assert.equal(devAfterAbort.runtime.busy, false);
    assert.equal(devAfterAbort.runtime.pendingCount, 0);
    // QUEUED_TASK_3 was never started
    const allDevPrompts = executedPrompts.filter((x) => x.memberId === dev.id).map((x) => x.prompt);
    assert.equal(allDevPrompts.some((p) => p.includes("QUEUED_TASK_3")), false);

    await Promise.allSettled([p1, p2, p3]);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("CollabChatManager uses --print-timeout 0s with idle watchdog and preserves workLog + diagnostics on empty response", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-empty-diag-"));
  const spawnedArgs = [];
  const turnCalls = [];
  let closedCount = 0;

  const sessionFactory = ({ args, memberId }) => {
    spawnedArgs.push(args);
    let alive = true;
    return {
      get alive() {
        return alive;
      },
      conversationId: `conv_${memberId}_abcdef12`,
      async sendTurn(_prompt, timeoutMs, opts = {}) {
        turnCalls.push({ timeoutMs, idleTimeoutMs: opts.idleTimeoutMs });
        const stepLog = [{ id: "t1", kind: "tool", label: "read_file", state: "done" }];
        opts.onProgress?.({ summary: "读取文件", workLog: stepLog });
        return {
          conversation_id: `conv_${memberId}_abcdef12`,
          response: "",
          workLog: stepLog,
          _meta: { status: "SUCCESS", stopReason: "", timedOut: false, stepCount: 1, stderrTail: "" },
        };
      },
      close() {
        alive = false;
        closedCount++;
      },
      async abortTurn() {
        alive = false;
      },
      async closeAndWait() {
        alive = false;
      },
    };
  };

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chat = mgr.createChat({ title: "长耗时防断流验证", initialRoles: ["dev"] });
    await mgr.sendOwnerMessage(chat.id, "@研发 执行长任务");

    // 1. Verify default --print-timeout 0s and idle watchdog (no 600s cutoff)
    const ptIdx = spawnedArgs[0].indexOf("--print-timeout");
    assert.ok(ptIdx >= 0);
    assert.equal(spawnedArgs[0][ptIdx + 1], "0s");
    assert.equal(turnCalls[0].timeoutMs, 0);
    assert.equal(turnCalls[0].idleTimeoutMs, 15 * 60 * 1000);

    // 2. Verify desynced session was closed (across auto-retry attempts) and failure card keeps workLog + diagnostics
    assert.ok(closedCount >= 1);
    const updated = mgr.getChat(chat.id);
    const errMsg = updated.timeline.find((e) => e.level === "error");
    assert.ok(errMsg);
    assert.match(errMsg.text, /已执行 1 步/);
    assert.match(errMsg.text, /conv=conv_/);
    assert.equal(errMsg.workLog?.length, 1);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("Bot fast-model triage filters noise and automatically creates or reuses collaboration chats end-to-end", async () => {
  const dir = makeTempDir("wb-bot-triage-e2e-");
  const configPath = path.join(dir, "config.json");
  const stateFile = path.join(dir, "state", "sessions.json");
  const auditLogPath = path.join(dir, "state", "audit.jsonl");

  const initialConfig = {
    allowAllSessions: true,
    ignoreBotSenders: true,
    topicFilter: { enabled: true, patterns: ["\\bmr\\b", "review"] },
    pinnedGroupTriage: { enabled: true, includeDm: true },
    botMessageTriage: {
      enabled: true,
      autoReplyOnComplete: false,
      notifyMacOs: false,
    },
    humanMessageGuard: { enabled: true, dmCooldownMinutes: 15, groupCooldownMinutes: 5 },
    mrReview: {
      enabled: false,
      repoMap: {
        "demo-server": "/tmp/repos/demo-server",
        "demo-hub": "/tmp/repos/demo-hub",
      },
    },
    stateFile,
    auditLogPath,
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  const sentExternal = [];
  const botTriagePrompts = [];
  const moderatorTurns = [];
  let botTriageThrow = false;
  let forceHallucinatedTarget = false;
  let connected = false;

  const mockClient = {
    activeMode: "pipe",
    isConnected: () => connected,
    onDisconnect: () => () => {},
    connect: async () => { connected = true; },
    getAccountInfo: async () => ({ userId: "9999", displayName: "Alice", userName: "alice" }),
    getSessions: async () => [
      { id: "4_550011", title: "Demo Engineering Group", type: "group", unreadCount: 0 },
      { id: "0_560001", title: "CI服务号", type: "dm", unreadCount: 0 },
    ],
    subscribeMessages: async () => async () => {},
    replyMessage: async (sid, refId, text) => {
      sentExternal.push({ kind: "reply", sid, refId, text });
      return { id: `out-${sentExternal.length}` };
    },
    sendMessage: async (sid, text) => {
      sentExternal.push({ kind: "send", sid, text });
      return { id: `out-${sentExternal.length}` };
    },
    close: async () => { connected = false; },
  };

  const runner = new AgentRunner({
    stateFile,
    logger: { log() {}, warn() {}, error() {} },
    pinnedGroupTriage: { enabled: true },
    botMessageTriage: { enabled: true },
    conversationRouting: { mode: "always-new", fastHeuristic: false, cleanupRouterConversations: false },
    execAgy: async (args) => {
      const prompt = args[args.indexOf("-p") + 1] || "";
      const schemaIdx = args.indexOf("--json-schema");
      if (schemaIdx >= 0 && args[schemaIdx + 1]?.includes("shouldAccept")) {
        botTriagePrompts.push(prompt);
        if (botTriageThrow) throw new Error("bot triage timeout");

        const activeSection = (prompt.split("=== 当前活跃协作群聊列表 ===")[1] || "").split("=== 外部")[0] || "";
        const msgSection = prompt.split("=== 当前收到的机器人消息 ===")[1] || "";

        if (forceHallucinatedTarget) {
          return {
            code: 0,
            stdout: JSON.stringify({
              conversation_id: `bot-triage-${botTriagePrompts.length}`,
              status: "SUCCESS",
              response: JSON.stringify({
                shouldAccept: true,
                collabAction: "reuse",
                targetChatId: "chat_non_existent_999",
                title: "兜底新建排查群",
                taskSummary: "验证无效 targetChatId 自动兜底新建协作群。",
                repoName: "demo-server",
                reason: "需要排查但模型返回失效群id",
              }),
            }),
            stderr: "",
          };
        }

        // Pure FYI notification -> reject
        if (msgSection.includes("流水线构建已通过") || msgSection.includes("桌面设备当前离线")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              conversation_id: `bot-triage-${botTriagePrompts.length}`,
              status: "SUCCESS",
              response: JSON.stringify({
                shouldAccept: false,
                collabAction: "none",
                targetChatId: "",
                title: "",
                taskSummary: "",
                repoName: "",
                reason: "纯构建播报或离线回执，无需拉起协作群",
              }),
            }),
            stderr: "",
          };
        }

        // Match existing active !505 collab chat -> reuse
        const existing505 = activeSection.match(/id=(chat_[^\s|]+)\s*\|\s*标题=「[^」]*!505[^」]*」/);
        if (msgSection.includes("!505") && existing505) {
          return {
            code: 0,
            stdout: JSON.stringify({
              conversation_id: `bot-triage-${botTriagePrompts.length}`,
              status: "SUCCESS",
              response: JSON.stringify({
                shouldAccept: true,
                collabAction: "reuse",
                targetChatId: existing505[1],
                title: "",
                taskSummary: "Dave 已按意见修复 !505 并推送新提交，ReviewDispatcher 请求复审并 +1 核准。",
                repoName: "demo-server",
                reason: "与已有活跃协作群为同一 !505 MR 复审，自动复用",
              }),
            }),
            stderr: "",
          };
        }

        // New !505 review request -> new collab chat
        if (msgSection.includes("!505")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              conversation_id: `bot-triage-${botTriagePrompts.length}`,
              status: "SUCCESS",
              response: JSON.stringify({
                shouldAccept: true,
                collabAction: "new",
                targetChatId: "",
                title: "评审 demo-server !505",
                taskSummary: "ReviewDispatcher 因评审代理离线请求协助人工评审 Dave 的 demo-server !505（只核准、不合并）。",
                repoName: "demo-server",
                reason: "ReviewDispatcher 请求协助评审并核准 demo-server !505，需新建协作群",
              }),
            }),
            stderr: "",
          };
        }

        // Different MR !601 -> new collab chat
        if (msgSection.includes("!601")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              conversation_id: `bot-triage-${botTriagePrompts.length}`,
              status: "SUCCESS",
              response: JSON.stringify({
                shouldAccept: true,
                collabAction: "new",
                targetChatId: "",
                title: "评审 demo-hub !601",
                taskSummary: "协助评审 demo-hub !601 前端构建修复。",
                repoName: "demo-hub",
                reason: "新仓库新 MR 评审请求，需新建独立协作群",
              }),
            }),
            stderr: "",
          };
        }
      }
      throw new Error(`Unexpected agy call in bot triage test: ${args.join(" ")}`);
    },
  });

  const bridge = new AgentBridge(
    { ...initialConfig, reconnect: false },
    { channels: { mock: mockClient }, agentRunner: runner, logger: { log() {}, warn() {}, error() {} } },
  );

  const chatSessionFactory = createFakeSessionFactory(async ({ prompt }) => {
    moderatorTurns.push(prompt);
    return "主管理已收到机器人派发事项，马上拉入研发核查 MR diff 与检查项。";
  });

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    port: 0,
    bridge,
    initialConfig,
    autoStartBridge: true,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableLocalPlugins: true,
    chatSessionFactory,
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    // 1. Group bot message NOT mentioning @me -> 0ms skip, ZERO triage calls
    const rUnmentioned = await bridge.handleRawMessage({
      id: "bot-m-0",
      sessionId: "4_550011",
      date: Date.now() + 100,
      isSendByMe: false,
      _fromId: "bot_disp_1",
      from: { type: "BOT", displayName: "ReviewDispatcher" },
      content: {
        textData: [
          { type: "mention", raw: "@Reviewer-A·Agent", extra: { remindType: 2, targetId: "rev_a_1001" } },
          { type: "text", raw: " 请评审 demo-server !508" },
        ],
      },
    });
    assert.equal(rUnmentioned.handled, false);
    assert.equal(rUnmentioned.reason, "group_not_mentioned");
    assert.equal(botTriagePrompts.length, 0);

    // 2. Pure FYI bot DM -> fast model rejects (bot_llm_reject), ZERO collab chats, ZERO external replies
    const rReject = await bridge.handleRawMessage({
      id: "bot-m-1",
      sessionId: "0_560001",
      date: Date.now() + 200,
      isSendByMe: false,
      _fromId: "560001",
      from: { type: "OFFICIAL_ACCOUNT", displayName: "CI服务号" },
      content: { textData: [{ type: "text", raw: "您的 MR !499 流水线构建已通过" }] },
    });
    assert.equal(rReject.handled, false);
    assert.equal(rReject.reason, "bot_llm_reject");
    assert.equal(botTriagePrompts.length, 1);
    assert.equal(sentExternal.length, 0);

    let chatsRes = await (await fetch(`${base}/api/chats`)).json();
    assert.equal(chatsRes.chats.length, 0);

    // 3. ReviewDispatcher BOT @Alice asking to review demo-server !505 -> NEW collab chat!
    const rNew = await bridge.handleRawMessage({
      id: "bot-m-2",
      sessionId: "4_550011",
      date: Date.now() + 300,
      isSendByMe: false,
      _fromId: "bot_disp_1",
      from: { type: "BOT", displayName: "ReviewDispatcher" },
      content: {
        textData: [
          { type: "mention", raw: "@Alice", extra: { remindType: 2, targetId: "9999" } },
          {
            type: "text",
            raw: " 你好！由于当前群内同伴评审代理均离线，烦请协助人工评审以下 demo-server MR 并在条件满足时帮忙点一下 +1 核准（只核准、不合并）：MR !505 作者Dave",
          },
        ],
      },
    });
    assert.equal(rNew.handled, true);
    assert.equal(rNew.escalated, true);
    assert.equal(rNew.created, true);
    assert.equal(rNew.reused, false);
    assert.ok(rNew.escalatedChatId);
    assert.equal(sentExternal.length, 0, "Bot triage must launch collab chat without blindly auto-replying to bot");

    chatsRes = await (await fetch(`${base}/api/chats`)).json();
    assert.equal(chatsRes.chats.length, 1);
    const chat505 = chatsRes.chats[0];
    assert.equal(chat505.id, rNew.escalatedChatId);
    assert.equal(chat505.title, "评审 demo-server !505");
    assert.equal(chat505.defaultCwd, "/tmp/repos/demo-server");
    assert.equal(chat505.linkedSession?.sessionId, "4_550011");
    assert.equal(chat505.linkedSession?.autoReplyOnComplete, false);

    // 4. Follow-up from ReviewDispatcher BOT on the SAME !505 -> fast model sees active chat505 and REUSES it!
    const rReuse = await bridge.handleRawMessage({
      id: "bot-m-3",
      sessionId: "4_550011",
      date: Date.now() + 400,
      isSendByMe: false,
      _fromId: "bot_disp_1",
      from: { type: "BOT", displayName: "ReviewDispatcher" },
      content: {
        textData: [
          { type: "mention", raw: "@Alice", extra: { remindType: 2, targetId: "9999" } },
          { type: "text", raw: " 作者Dave已修复 !505 评论并推送新提交 9a1b2c3，请复审并 +1 核准" },
        ],
      },
    });
    assert.equal(rReuse.handled, true);
    assert.equal(rReuse.reused, true);
    assert.equal(rReuse.created, false);
    assert.equal(rReuse.escalatedChatId, chat505.id);
    assert.match(botTriagePrompts[botTriagePrompts.length - 1], new RegExp(chat505.id));
    assert.match(botTriagePrompts[botTriagePrompts.length - 1], /评审 demo-server !505/);

    chatsRes = await (await fetch(`${base}/api/chats`)).json();
    assert.equal(chatsRes.chats.length, 1, "Reusing existing collab chat must NOT create a duplicate chat");
    const updated505 = chatsRes.chats[0];
    assert.ok(
      updated505.timeline.some((e) => e.kind === "system" && e.text.includes("已自动复用本协作群")),
      "Reused chat timeline should record system reuse milestone",
    );

    // 5. Concurrent messages for a brand-new MR !601
    const rNew601 = await bridge.handleRawMessage({
      id: "bot-m-4",
      sessionId: "4_550011",
      date: Date.now() + 500,
      isSendByMe: false,
      _fromId: "bot_disp_1",
      from: { type: "BOT", displayName: "ReviewDispatcher" },
      content: {
        textData: [
          { type: "mention", raw: "@Alice", extra: { remindType: 2, targetId: "9999" } },
          { type: "text", raw: " 请协助评审 demo-hub !601 前端构建修复" },
        ],
      },
    });
    assert.equal(rNew601.handled, true);
    assert.equal(rNew601.created, true);
    assert.notEqual(rNew601.escalatedChatId, chat505.id);
    chatsRes = await (await fetch(`${base}/api/chats`)).json();
    assert.equal(chatsRes.chats.length, 2);
    const chat601 = chatsRes.chats.find((c) => c.id === rNew601.escalatedChatId);
    assert.equal(chat601.defaultCwd, "/tmp/repos/demo-hub");

    // 5b. Non-MR bot alert in a GROUP is rejected at 0ms under default groupOnlyMrReview=true
    const rGroupAlertSkip = await bridge.handleRawMessage({
      id: "bot-m-5-group-skip",
      sessionId: "4_550011",
      date: Date.now() + 550,
      isSendByMe: false,
      _fromId: "bot_disp_1",
      from: { type: "BOT", displayName: "Oncall机器人" },
      content: {
        textData: [
          { type: "mention", raw: "@Alice", extra: { remindType: 2, targetId: "9999" } },
          { type: "text", raw: " 线上 P1 告警，请排查" },
        ],
      },
    });
    assert.equal(rGroupAlertSkip.handled, false);
    assert.equal(rGroupAlertSkip.reason, "group_non_mr_ignored");

    // 6. Hallucinated targetChatId on reuse safely falls back to creating a new chat (via DM bot, unaffected by groupOnlyMrReview)
    forceHallucinatedTarget = true;
    const rFallbackNew = await bridge.handleRawMessage({
      id: "bot-m-5",
      sessionId: "0_560001",
      date: Date.now() + 600,
      isSendByMe: false,
      _fromId: "560001",
      from: { type: "BOT", displayName: "Oncall机器人" },
      content: {
        textData: [{ type: "text", raw: "线上 P1 告警，请排查" }],
      },
    });
    forceHallucinatedTarget = false;
    assert.equal(rFallbackNew.handled, true);
    assert.equal(rFallbackNew.created, true);
    assert.equal(rFallbackNew.reused, false);
    chatsRes = await (await fetch(`${base}/api/chats`)).json();
    assert.equal(chatsRes.chats.length, 3);

    // 7. Fast-model error fails CLOSED (no chat created, no external reply)
    botTriageThrow = true;
    const rErr = await bridge.handleRawMessage({
      id: "bot-m-6",
      sessionId: "4_550011",
      date: Date.now() + 700,
      isSendByMe: false,
      _fromId: "bot_disp_1",
      from: { type: "BOT", displayName: "ReviewDispatcher" },
      content: {
        textData: [
          { type: "mention", raw: "@Alice", extra: { remindType: 2, targetId: "9999" } },
          { type: "text", raw: " 帮看下 !700" },
        ],
      },
    });
    botTriageThrow = false;
    assert.equal(rErr.handled, false);
    assert.equal(rErr.reason, "bot_triage_error");
    chatsRes = await (await fetch(`${base}/api/chats`)).json();
    assert.equal(chatsRes.chats.length, 3);
    assert.equal(sentExternal.length, 0);

    // 8. Concurrent burst for the SAME new topic (!505 after archiving old one): serialized chain prevents duplicate chat!
    await fetch(`${base}/api/chats/${encodeURIComponent(chat505.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "archived" }),
    });
    const [rBurst1, rBurst2] = await Promise.all([
      bridge.handleRawMessage({
        id: "bot-burst-1",
        sessionId: "4_550011",
        date: Date.now() + 800,
        isSendByMe: false,
        _fromId: "bot_disp_1",
        from: { type: "BOT", displayName: "ReviewDispatcher" },
        content: {
          textData: [
            { type: "mention", raw: "@Alice", extra: { remindType: 2, targetId: "9999" } },
            { type: "text", raw: " 并发请求评审 !505 第一条" },
          ],
        },
      }),
      bridge.handleRawMessage({
        id: "bot-burst-2",
        sessionId: "4_550011",
        date: Date.now() + 801,
        isSendByMe: false,
        _fromId: "bot_disp_1",
        from: { type: "BOT", displayName: "ReviewDispatcher" },
        content: {
          textData: [
            { type: "mention", raw: "@Alice", extra: { remindType: 2, targetId: "9999" } },
            { type: "text", raw: " 并发补充说明 !505 第二条" },
          ],
        },
      }),
    ]);
    assert.equal(rBurst1.created, true, "Archived chat must not be reused; first burst message creates a fresh active chat");
    assert.notEqual(rBurst1.escalatedChatId, chat505.id);
    assert.equal(rBurst2.reused, true, "Second concurrent burst message must see and reuse the chat created by first");
    assert.equal(rBurst2.escalatedChatId, rBurst1.escalatedChatId);
    assert.ok(moderatorTurns.length >= 2, "Moderator should be awakened for bot-triggered collab chats");

    // Verify audit records & status summary reflect bot triage accurately
    const statusRes = await (await fetch(`${base}/api/status`)).json();
    assert.equal(statusRes.status.configSummary.botTriageEnabled, true);
    assert.equal(statusRes.status.stats.escalated, 6);

    const auditRes = await (await fetch(`${base}/api/audit?limit=30`)).json();
    assert.equal(auditRes.ok, true);
    const byMsgId = new Map(auditRes.entries.map((e) => [e.msgId, e]));
    assert.equal(byMsgId.get("bot-m-1")?.reason, "bot_llm_reject");
    assert.equal(byMsgId.get("bot-m-2")?.status, "escalated");
    assert.equal(byMsgId.get("bot-m-2")?.reason, "bot_llm_new_chat");
    assert.equal(byMsgId.get("bot-m-2")?.escalatedChatId, chat505.id);
    assert.equal(byMsgId.get("bot-m-3")?.status, "escalated");
    assert.equal(byMsgId.get("bot-m-3")?.reason, "bot_llm_reuse_chat");
    assert.equal(byMsgId.get("bot-m-3")?.collabAction, "reuse");
    assert.equal(byMsgId.get("bot-m-3")?.escalatedChatId, chat505.id);
    assert.equal(byMsgId.get("bot-m-6")?.reason, "bot_triage_error");
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Code review peer_review role reviews others' PR, opens PR page in browser, and replies with @mention + quote in external group", async () => {
  const dir = makeTempDir("wb-peer-mr-review-");
  const configPath = path.join(dir, "config.json");
  const stateFile = path.join(dir, "state", "sessions.json");
  const auditLogPath = path.join(dir, "state", "audit.jsonl");

  const initialConfig = {
    allowAllSessions: true,
    ignoreBotSenders: true,
    account: { myUserId: "9999", myUserName: "alice", myDisplayName: "Alice" },
    mrReview: {
      enabled: false,
      repoMap: { "demo-server": "/tmp/repos/demo-server" },
    },
    stateFile,
    auditLogPath,
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  const sentExternal = [];
  const browserCmds = [];
  const peerPrompts = [];

  const mockClient = {
    activeMode: "pipe",
    isConnected: () => true,
    onDisconnect: () => () => {},
    connect: async () => {},
    getAccountInfo: async () => ({ userId: "9999", displayName: "Alice", userName: "alice" }),
    getSessions: async () => [{ id: "4_550011", title: "Demo Engineering Group", type: "group" }],
    subscribeMessages: async () => async () => {},
    replyMessage: async (sid, refId, text, opts = {}) => {
      sentExternal.push({ kind: "reply", sid, refId, text, mentions: opts.mentions || [] });
      return { id: `out-${sentExternal.length}` };
    },
    sendMessage: async (sid, text, opts = {}) => {
      sentExternal.push({ kind: "send", sid, text, mentions: opts.mentions || [] });
      return { id: `out-${sentExternal.length}` };
    },
    close: async () => {},
  };

  const bridge = new AgentBridge(
    { ...initialConfig, reconnect: false },
    { channels: { mock: mockClient }, logger: { log() {}, warn() {}, error() {} } },
  );
  await bridge.start();

  const mockGateway = {
    config: { defaultGroupSessionId: "4_550011", defaultAutoMerge: true },
    setBindingsProvider() {},
    onEvent() { return () => {}; },
    buildReviewerOrder() { return []; },
    fetchMrDetail: async (_repoId, mrId) =>
      String(mrId) === "505"
        ? {
            repoName: "demo-server",
            title: "fix(web): token usage UI polish",
            sourceBranch: "dave/token-usage-ui",
            targetBranch: "release_1209",
            author: { name: "Dave", username: "dave" },
          }
        : {
            repoName: "demo-server",
            title: "feat: my own PR",
            sourceBranch: "feat/mine",
            targetBranch: "main",
            author: { name: "Alice", username: "alice" },
          },
    fetchMrCheckpoints: async () => ({ allPass: false, approvedUsers: [] }),
    fetchPendingAiComments: async () => [],
  };

  const mockBrowserBridge = {
    getSummary: () => ({ connectedClients: 1 }),
    dispatchCommand: async (chatId, cmd) => {
      browserCmds.push({ chatId, cmd });
      return { ok: true, url: cmd.params?.url || "" };
    },
  };

  const sessionFactory = createFakeSessionFactory(async ({ prompt }) => {
    peerPrompts.push(prompt);
    if (prompt.includes("他人 PR/MR 审查专家")) {
      return [
        "已完成 demo-server #505 代码审查并在右侧浏览器打开页面核准通过。",
        "```group-actions",
        JSON.stringify([
          {
            type: "browser_open",
            url: "https://github.com/acme/demo-server/pull/505",
            title: "PR #505",
          },
          {
            type: "send_external_reply",
            text: "已完成 demo-server #505 代码评审，两处前端改动逻辑清晰无阻塞项，已通过页面完成 +1 核准（未合并）。",
            mentionSender: true,
            refMsgId: "auto",
          },
        ]),
        "```",
      ].join("\n");
    }
    return "主管理收到。";
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    bridge,
    codeReviewGateway: mockGateway,
    browserBridge: mockBrowserBridge,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // 1. Create collab chat linked to external group with bot requester metadata
    const opened = mgr.openOrReuseChatFromExternalMessage({
      sessionId: "4_550011",
      sessionTitle: "Demo Engineering Group",
      chatType: "group",
      auditEntry: {
        id: "aud-peer-505",
        msgId: "ext-msg-505",
        senderId: "bot_disp_1",
        senderName: "ReviewDispatcher",
        senderType: "BOT",
        text: "@Alice 请协助评审 demo-server #505",
        cleanText: "请协助评审 demo-server #505",
      },
      title: "评审 demo-server #505",
      source: "bot_triage",
      autoReplyOnComplete: true,
    });
    const chatId = opened.chat.id;
    assert.equal(opened.chat.linkedSession?.lastSenderId, "bot_disp_1");
    assert.equal(opened.chat.linkedSession?.lastSenderName, "ReviewDispatcher");
    assert.equal(opened.chat.linkedSession?.lastMsgId, "ext-msg-505");

    // 2. Invite role="mr_review" with someone else's PR URL (NO explicit reviewMode) -> auto-detects peer_review (engine="agy")!
    const invPeer = await mgr.inviteMember(chatId, {
      role: "mr_review",
      mrUrl: "https://github.com/acme/demo-server/pull/505",
    });
    assert.equal(invPeer.member.role, "mr_review");
    assert.equal(invPeer.member.engine, "agy");
    assert.equal(invPeer.member.mrReviewMode, "peer_review");
    assert.equal(invPeer.member.peerMr?.mrId, "505");
    assert.equal(invPeer.member.peerMr?.author, "Dave（dave）");
    assert.equal(invPeer.member.peerMr?.requesterId, "bot_disp_1");
    assert.equal(mgr.getAllMrBindings().length, 0, "Peer MR reviewer must NOT register as author mr_gateway binding");

    // Wait for auto-started peer reviewer turn to finish executing browser_open + send_external_reply
    await waitFor(() => sentExternal.length >= 1 && browserCmds.length >= 1);

    // Verify neutral open-source peer reviewer system prompt contains generic review & isolation rules
    assert.ok(peerPrompts.some((p) => p.includes("独立只读代码评审协议（通用 PR/MR 审查）")));
    assert.ok(peerPrompts.some((p) => p.includes("只读安全红线")));

    // Verify browser_open navigated right-hand browser to PR page
    assert.equal(browserCmds[0].cmd.action, "navigate");
    assert.match(browserCmds[0].cmd.params.url, /\/pull\/505/);

    // Verify external group reply quoted original msg AND @mentioned ReviewDispatcher with structured uid!
    assert.equal(sentExternal.length, 1);
    assert.equal(sentExternal[0].kind, "reply");
    assert.equal(sentExternal[0].sid, "4_550011");
    assert.equal(sentExternal[0].refId, "ext-msg-505");
    assert.match(sentExternal[0].text, /^@ReviewDispatcher /);
    assert.match(sentExternal[0].text, /\+1 核准/);
    assert.equal(sentExternal[0].mentions.length, 1);
    assert.equal(sentExternal[0].mentions[0].uid, "bot_disp_1");
    assert.equal(sentExternal[0].mentions[0].name, "ReviewDispatcher");

    // 3. Inviting role="mr_review" with MY OWN PR -> stays author_gateway (engine="mr_gateway")!
    const invOwn = await mgr.inviteMember(chatId, {
      role: "mr_review",
      mrUrl: "https://github.com/acme/demo-server/pull/777",
    });
    assert.equal(invOwn.member.engine, "mr_gateway");
    assert.equal(invOwn.member.mrReviewMode, "author_gateway");
    assert.equal(mgr.getAllMrBindings().length, 1);
  } finally {
    await mgr.stop();
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Peer MR reviewer can prepare an isolated branch worktree via POST /api/chats/:id/worktree/prepare-mr and auto-clean on deleteChat", async () => {
  const dir = makeTempDir("wb-peer-wt-api-");
  const remoteDir = path.join(dir, "remote.git");
  const repoDir = path.join(dir, "demo-server");
  const configPath = path.join(dir, "config.json");
  const stateFile = path.join(dir, "state", "sessions.json");
  const auditLogPath = path.join(dir, "state", "audit.jsonl");

  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "--bare", remoteDir], { stdio: "ignore" });
  execFileSync("git", ["init", repoDir], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Tester"]);
  fs.writeFileSync(path.join(repoDir, "index.html"), "<h1>MR 505 preview</h1>\n");
  execFileSync("git", ["-C", repoDir, "add", "."]);
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "remote", "add", "origin", remoteDir]);
  execFileSync("git", ["-C", repoDir, "checkout", "-b", "dave/token-usage-ui"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "push", "-u", "origin", "dave/token-usage-ui"], { stdio: "ignore" });

  const initialConfig = {
    allowAllSessions: true,
    ignoreBotSenders: true,
    mrReview: {
      enabled: false,
      autoInstallDeps: false,
      repoMap: { "demo-server": repoDir },
    },
    stateFile,
    auditLogPath,
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  const seenEnvs = [];
  const chatSessionFactory = (opts) => {
    seenEnvs.push(opts.env || {});
    return createFakeSessionFactory(async () => "评审员就绪。")(opts);
  };

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    port: 0,
    initialConfig,
    autoStartBridge: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableLocalPlugins: true,
    chatSessionFactory,
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    const createRes = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "评审他人MR隔离E2E" }),
      })
    ).json();
    const chatId = createRes.chat.id;

    const invRes = await (
      await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: "mr_review",
          reviewMode: "peer_review",
          mrUrl: "https://github.com/acme/demo-server/pull/505",
          repoName: "demo-server",
          sourceBranch: "dave/token-usage-ui",
          autoStart: false,
        }),
      })
    ).json();
    assert.equal(invRes.ok, true);
    const peerMemberId = invRes.member.id;

    // Trigger mid-turn worktree preparation API
    const prepRes = await (
      await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/worktree/prepare-mr`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ memberId: peerMemberId, waitForDeps: true }),
      })
    ).json();
    assert.equal(prepRes.ok, true);
    assert.equal(prepRes.ownedWorktree, true);
    assert.equal(prepRes.sourceBranch, "dave/token-usage-ui");
    assert.ok(prepRes.headSha && prepRes.headSha.length >= 6);
    assert.equal(fs.existsSync(prepRes.worktreePath), true);
    assert.notEqual(
      fs.realpathSync(prepRes.worktreePath),
      fs.realpathSync(repoDir),
      "Peer MR worktree must be strictly isolated from the main repo checkout",
    );
    assert.equal(
      fs.readFileSync(path.join(prepRes.worktreePath, "index.html"), "utf8"),
      "<h1>MR 505 preview</h1>\n",
    );

    // Send a message to the peer reviewer and verify WORKBENCH_MEMBER_ID / WORKBENCH_CHAT_ID are injected in env
    await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: `@${invRes.member.label} 确认环境就绪` }),
    });
    assert.ok(seenEnvs.some((e) => e.WORKBENCH_MEMBER_ID === peerMemberId && e.WORKBENCH_CHAT_ID === chatId));

    // Deleting chat must automatically remove the managed peer MR worktree
    const delRes = await (await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}`, { method: "DELETE" })).json();
    assert.equal(delRes.ok, true);
    assert.equal(fs.existsSync(prepRes.worktreePath), false);
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createChat applies moderator model/effort/mode, initialAttachments, attachment-only title fallback, and invalid option fallback", async () => {
  const dir = makeTempDir("wb-home-create-unit-");
  const seenTurns = [];

  const sessionFactory = createFakeSessionFactory(async ({ chatId, role, args, prompt }) => {
    seenTurns.push({ chatId, role, args: [...(args || [])], prompt });
    return "主管理已收到。";
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // a) Full moderator config + initialRoles + initialPrompt + initialAttachments
    const specPath = path.join(dir, "spec.md");
    const chatA = mgr.createChat({
      defaultCwd: dir,
      initialRoles: ["dev", "qa"],
      initialPrompt: "规划新的 Home 入口方案",
      initialAttachments: [{ id: "att-plan-1", name: "spec.md", kind: "file", path: specPath, size: 1024 }],
      moderatorModel: "claude-sonnet-4-5",
      moderatorEffort: "HIGH",
      moderatorMode: "plan",
    });

    assert.equal(chatA.title, "规划新的 Home 入口方案");
    const modA = chatA.members.find((m) => m.role === "moderator");
    const devA = chatA.members.find((m) => m.role === "dev");
    const qaA = chatA.members.find((m) => m.role === "qa");
    assert.equal(modA.model, "claude-sonnet-4-5");
    assert.equal(modA.effort, "high");
    assert.equal(modA.mode, "plan");
    assert.equal(devA.effort, "");
    assert.equal(devA.mode, "auto");
    assert.equal(qaA.effort, "");
    assert.equal(qaA.mode, "auto");

    const ownerMsgA = chatA.timeline.find((e) => e.kind === "owner");
    assert.ok(ownerMsgA, "Expected initial owner message in timeline");
    assert.equal(ownerMsgA.text, "规划新的 Home 入口方案");
    assert.equal(ownerMsgA.mode, "plan");
    assert.equal(ownerMsgA.attachments?.length, 1);
    assert.equal(ownerMsgA.attachments[0].name, "spec.md");

    await waitFor(() => seenTurns.some((t) => t.chatId === chatA.id && t.role === "moderator"));
    const turnA = seenTurns.find((t) => t.chatId === chatA.id && t.role === "moderator");
    assert.ok(turnA.args.includes("--model") && turnA.args[turnA.args.indexOf("--model") + 1] === "claude-sonnet-4-5");
    assert.ok(turnA.args.includes("--effort") && turnA.args[turnA.args.indexOf("--effort") + 1] === "high");
    assert.ok(turnA.args.includes("--mode") && turnA.args[turnA.args.indexOf("--mode") + 1] === "plan");
    assert.match(turnA.prompt, /Plan 规划模式/);
    assert.match(turnA.prompt, /spec\.md/);

    // b) Attachment-only creation (empty title + empty initialPrompt) derives title and dispatches owner message
    const imgPath = path.join(dir, "img.png");
    const chatB = mgr.createChat({
      initialAttachments: [
        {
          id: "att-only-1",
          name: "  architecture-blueprint-very-long-name-v2.png  ",
          kind: "image",
          path: imgPath,
          size: 4096,
        },
      ],
    });

    assert.equal(chatB.title, "architecture-blueprint-very-");
    const ownerMsgB = chatB.timeline.find((e) => e.kind === "owner");
    assert.ok(ownerMsgB, "Expected attachment-only initial owner message");
    assert.equal(ownerMsgB.text, "");
    assert.equal(ownerMsgB.attachments?.length, 1);
    assert.equal(ownerMsgB.attachments[0].name, "architecture-blueprint-very-long-name-v2.png");

    await waitFor(() => seenTurns.some((t) => t.chatId === chatB.id && t.role === "moderator"));
    const turnB = seenTurns.find((t) => t.chatId === chatB.id && t.role === "moderator");
    assert.match(turnB.prompt, /请查看附带的 1 个附件并分析/);
    assert.match(turnB.prompt, /architecture-blueprint-very-long-name-v2\.png/);

    // c) Invalid moderatorEffort / moderatorMode safely fall back without crashing
    const chatC = mgr.createChat({
      title: "非法参数兜底",
      moderatorModel: "gpt-5",
      moderatorEffort: "ultra-max",
      moderatorMode: "yolo-mode",
      initialAttachments: [null, {}],
    });
    const modC = chatC.members.find((m) => m.role === "moderator");
    assert.equal(modC.model, "gpt-5");
    assert.equal(modC.effort, "");
    assert.equal(modC.mode, "auto");
    assert.equal(chatC.timeline.filter((e) => e.kind === "owner").length, 0);

    // directToModerator with empty prompt and attachment does not throw or dispatch blank external trigger
    const chatD = mgr.createChat({
      directToModerator: true,
      initialPrompt: "   ",
      initialAttachments: [{ id: "att-ext-1", name: "log.txt", kind: "file", path: path.join(dir, "log.txt") }],
    });
    assert.equal(chatD.title, "log.txt");
    assert.equal(chatD.timeline.filter((e) => e.kind === "owner").length, 0);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("POST /api/chats forwards moderatorModel, moderatorEffort, moderatorMode, and initialAttachments cleanly", async () => {
  const dir = makeTempDir("wb-home-create-api-");
  const configPath = path.join(dir, "config.json");
  const stateFile = path.join(dir, "state", "sessions.json");
  const auditLogPath = path.join(dir, "state", "audit.jsonl");

  const initialConfig = {
    allowAllSessions: true,
    ignoreBotSenders: true,
    mrReview: { enabled: false },
    stateFile,
    auditLogPath,
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  const seenTurns = [];
  const chatSessionFactory = createFakeSessionFactory(async ({ chatId, role, args, prompt, cwd }) => {
    seenTurns.push({ chatId, role, args: [...(args || [])], prompt, cwd });
    return "接口已受理。";
  });

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    port: 0,
    initialConfig,
    autoStartBridge: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    chatSessionFactory,
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    // 1. Full Home composer payload via POST /api/chats
    const resp1 = await fetch(`${base}/api/chats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        defaultCwd: dir,
        initialRoles: ["dev"],
        initialPrompt: "梳理新建对话接口",
        initialAttachments: [
          {
            id: "att-api-1",
            name: "api-contract.json",
            kind: "file",
            path: path.join(dir, "api-contract.json"),
            size: 512,
          },
        ],
        moderatorModel: "claude-opus-4-6",
        moderatorEffort: "xhigh",
        moderatorMode: "plan",
      }),
    });
    assert.equal(resp1.status, 201);
    const data1 = await resp1.json();
    assert.equal(data1.ok, true);
    assert.equal(data1.chat.title, "梳理新建对话接口");
    const mod1 = data1.chat.members.find((m) => m.role === "moderator");
    assert.equal(mod1.model, "claude-opus-4-6");
    assert.equal(mod1.effort, "xhigh");
    assert.equal(mod1.mode, "plan");
    assert.ok(data1.chat.members.some((m) => m.role === "dev"));
    const owner1 = data1.chat.timeline.find((e) => e.kind === "owner");
    assert.equal(owner1.mode, "plan");
    assert.equal(owner1.attachments?.length, 1);
    assert.equal(owner1.attachments[0].name, "api-contract.json");

    await waitFor(() => seenTurns.some((t) => t.chatId === data1.chat.id && t.role === "moderator"));
    const turn1 = seenTurns.find((t) => t.chatId === data1.chat.id && t.role === "moderator");
    assert.ok(turn1.args.includes("--model") && turn1.args[turn1.args.indexOf("--model") + 1] === "claude-opus-4-6");
    assert.ok(turn1.args.includes("--effort") && turn1.args[turn1.args.indexOf("--effort") + 1] === "xhigh");
    assert.ok(turn1.args.includes("--mode") && turn1.args[turn1.args.indexOf("--mode") + 1] === "plan");
    assert.match(turn1.prompt, /Plan 规划模式/);
    assert.match(turn1.prompt, /api-contract\.json/);

    // 2. Attachment-only payload + invalid effort/mode fallback via POST /api/chats
    const resp2 = await fetch(`${base}/api/chats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        initialAttachments: [
          {
            id: "att-api-2",
            name: "首页设计稿.png",
            kind: "image",
            path: path.join(dir, "design.png"),
            size: 2048,
          },
        ],
        moderatorEffort: "invalid-level",
        moderatorMode: "bad-mode",
      }),
    });
    assert.equal(resp2.status, 201);
    const data2 = await resp2.json();
    assert.equal(data2.ok, true);
    assert.equal(data2.chat.title, "首页设计稿.png");
    const mod2 = data2.chat.members.find((m) => m.role === "moderator");
    assert.equal(mod2.effort, "");
    assert.equal(mod2.mode, "auto");
    const owner2 = data2.chat.timeline.find((e) => e.kind === "owner");
    assert.ok(owner2);
    assert.equal(owner2.text, "");
    assert.equal(owner2.mode, undefined);
    assert.equal(owner2.attachments?.length, 1);
    assert.equal(owner2.attachments[0].name, "首页设计稿.png");

    await waitFor(() => seenTurns.some((t) => t.chatId === data2.chat.id && t.role === "moderator"));
    const turn2 = seenTurns.find((t) => t.chatId === data2.chat.id && t.role === "moderator");
    assert.equal(turn2.args.includes("--effort"), false);
    assert.equal(turn2.args.includes("--mode"), false);
    assert.match(turn2.prompt, /首页设计稿\.png/);
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CollabChatManager per-chat storage: migrates monolithic chats.json (preserving archived), isolates incremental writes, and deletes single file", async () => {
  const dir = makeTempDir("wb-perchat-store-");
  const stateDir = path.join(dir, "state");
  const legacyPath = path.join(stateDir, "chats.json");
  fs.mkdirSync(stateDir, { recursive: true });

  const now = Date.now();
  fs.writeFileSync(
    legacyPath,
    JSON.stringify(
      {
        version: 2,
        chats: [
          {
            id: "chat_legacy_active",
            title: "存量活跃对话",
            status: "active",
            defaultCwd: dir,
            createdAt: now - 20000,
            updatedAt: now - 1000,
            members: [{ id: "mem_mod_1", role: "moderator", label: "主管理", roleTag: "主管理", builtin: true, engine: "agy", status: "idle" }],
            timeline: [
              { id: "msg_a1", ts: now - 1000, kind: "owner", sender: { memberId: "owner", role: "owner", label: "我" }, text: "旧活跃消息" },
            ],
            resources: [],
          },
          {
            id: "chat_legacy_archived",
            title: "存量已归档对话",
            status: "archived",
            defaultCwd: dir,
            createdAt: now - 50000,
            updatedAt: now - 30000,
            members: [{ id: "mem_mod_2", role: "moderator", label: "主管理", roleTag: "主管理", builtin: true, engine: "agy", status: "idle" }],
            timeline: [
              { id: "msg_b1", ts: now - 30000, kind: "owner", sender: { memberId: "owner", role: "owner", label: "我" }, text: "归档历史结论" },
            ],
            resources: [],
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createFakeSessionFactory(async () => "收到，已更新。"),
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // 1. Migration preserved both active and archived chats, created .bak, and wrote per-chat files + index.json
    const allChats = mgr.listChats({ includeArchived: true });
    assert.equal(allChats.length, 2);
    assert.equal(allChats.find((c) => c.id === "chat_legacy_archived")?.status, "archived");
    assert.equal(fs.existsSync(legacyPath), false);
    assert.equal(fs.existsSync(`${legacyPath}.bak`), true);

    const activeFile = mgr.getChatFilePath("chat_legacy_active");
    const archivedFile = mgr.getChatFilePath("chat_legacy_archived");
    const indexPath = path.join(mgr.chatsDir, "index.json");
    assert.equal(fs.existsSync(activeFile), true);
    assert.equal(fs.existsSync(archivedFile), true);
    assert.equal(fs.existsSync(indexPath), true);

    // 2. Backdate archived file mtime and mutate active chat -> archived file must NOT be rewritten
    const past = new Date("2025-01-15T00:00:00.000Z");
    fs.utimesSync(archivedFile, past, past);
    const archivedStatBefore = fs.statSync(archivedFile);

    await mgr.sendOwnerMessage("chat_legacy_active", "追加增量消息");
    const archivedStatAfter = fs.statSync(archivedFile);
    assert.equal(archivedStatAfter.mtimeMs, archivedStatBefore.mtimeMs, "archived sibling chat file should not be rewritten");
    assert.equal(archivedStatAfter.ino, archivedStatBefore.ino);

    const activeOnDisk = JSON.parse(fs.readFileSync(activeFile, "utf8"));
    assert.equal(activeOnDisk.timeline.some((e) => e.text === "追加增量消息"), true);

    // 3. Delete active chat -> only active chat file is removed; archived file remains intact
    const deleted = await mgr.deleteChat("chat_legacy_active");
    assert.equal(deleted, true);
    assert.equal(fs.existsSync(activeFile), false);
    assert.equal(fs.existsSync(archivedFile), true);

    const idxAfterDelete = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    assert.deepEqual(
      idxAfterDelete.chats.map((c) => c.id),
      ["chat_legacy_archived"],
    );
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("Cross-chat reference attachment (chat_ref) injects archived chat context into createChat and sendOwnerMessage prompts", async () => {
  const dir = makeTempDir("wb-chat-ref-inject-");
  const seenTurns = [];

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createFakeSessionFactory(async ({ chatId, role, prompt }) => {
      seenTurns.push({ chatId, role, prompt });
      if (prompt.includes("幂等键设计")) {
        return "结论：采用 Redis SETNX 幂等键 + 30 分钟 TTL + 订单状态机兜底。";
      }
      return "已结合历史对话上下文完成分析。";
    }),
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // 1. Create and archive a referenceable chat
    const archivedSource = mgr.createChat({ title: "历史支付重构", defaultCwd: dir });
    await mgr.sendOwnerMessage(archivedSource.id, "请讨论支付回调的幂等键设计方案");
    await waitFor(() => mgr.getChat(archivedSource.id).timeline.some((e) => e.kind === "member"));
    mgr.updateChat(archivedSource.id, { status: "archived" });
    assert.equal(mgr.getChat(archivedSource.id).status, "archived");

    const sourceFilePath = mgr.getChatFilePath(archivedSource.id);
    assert.ok(sourceFilePath.endsWith(`${archivedSource.id}.json`));

    // 2. createChat with initialChatRefs only (empty initialPrompt)
    const chatNew = mgr.createChat({
      defaultCwd: dir,
      initialChatRefs: [archivedSource.id],
    });
    assert.match(chatNew.title, /历史支付重构/);

    await waitFor(() => seenTurns.some((t) => t.chatId === chatNew.id && t.role === "moderator"));
    const turnCreate = seenTurns.find((t) => t.chatId === chatNew.id && t.role === "moderator");
    assert.match(turnCreate.prompt, /\[跨对话引用上下文（用户显式引用，包含已归档对话记录）\]/);
    assert.match(turnCreate.prompt, /历史支付重构/);
    assert.match(turnCreate.prompt, /已归档/);
    assert.match(turnCreate.prompt, /Redis SETNX 幂等键/);
    assert.ok(turnCreate.prompt.includes(sourceFilePath), "prompt should include referenced chat file path");
    assert.equal(turnCreate.prompt.includes("[文件] 历史支付重构"), false, "chat_ref must not be formatted as [文件]");

    // Verify stored owner attachment was enriched with live archived metadata
    const firstOwner = mgr.getChat(chatNew.id).timeline.find((e) => e.kind === "owner");
    assert.equal(firstOwner.attachments?.[0]?.kind, "chat_ref");
    assert.equal(firstOwner.attachments?.[0]?.chatId, archivedSource.id);
    assert.equal(firstOwner.attachments?.[0]?.status, "archived");
    assert.equal(firstOwner.attachments?.[0]?.filePath, sourceFilePath);

    // 3. sendOwnerMessage with explicit chat_ref attachment + note
    const turnsBefore = seenTurns.length;
    await mgr.sendOwnerMessage(chatNew.id, "基于之前的方案补充超时重试策略", {
      attachments: [{ kind: "chat_ref", chatId: archivedSource.id, note: "重点关注 TTL 与状态机" }],
    });
    await waitFor(() => seenTurns.length > turnsBefore);
    const turnFollow = seenTurns[turnsBefore];
    assert.match(turnFollow.prompt, /基于之前的方案补充超时重试策略/);
    assert.match(turnFollow.prompt, /重点关注 TTL 与状态机/);
    assert.match(turnFollow.prompt, /Redis SETNX 幂等键/);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("lookup_chat, search_memory, and read_memory allow >3 consecutive calls without chain limit", async () => {
  const dir = makeTempDir("wb-lookup-chat-");
  const seenPrompts = [];

  const memoryStore = new MemoryStore({
    rootDir: dir,
    storageDir: path.join(dir, "memories"),
    logger: { log() {}, warn() {}, error() {} },
  });
  memoryStore.createMemory({
    id: "mem_chain_1",
    kind: "pitfall",
    scope: "global",
    roles: ["all"],
    status: "active",
    confidence: 0.9,
    title: "分库分表幂等对账避坑",
    summary: "超时后必须补偿幂等对账",
    trigger: "分库分表事务补偿超时",
    content: "CHAIN_MEMORY_DETAIL_OK",
    tags: ["分库分表", "事务补偿"],
  });

  let archivedId = "";
  let chainMode = false;
  let chainStep = 0;

  const mgr = new CollabChatManager({
    rootDir: dir,
    memoryStore,
    sessionFactory: createFakeSessionFactory(async ({ chatId, prompt }) => {
      seenPrompts.push({ chatId, prompt });
      if (chatId === archivedId && prompt.includes("记录分库分表复盘")) {
        return "根因确认：分库分表事务补偿机制在超时后未重试幂等对账任务。";
      }
      if (chainMode) {
        chainStep += 1;
        if (chainStep === 1 || chainStep === 3) {
          return `第 ${chainStep} 步检索历史。\n\`\`\`group-actions\n[{"type":"lookup_chat","query":"事务补偿","includeArchived":true}]\n\`\`\``;
        }
        if (chainStep === 2 || chainStep === 4) {
          return `第 ${chainStep} 步读取历史。\n\`\`\`group-actions\n[{"type":"lookup_chat","chatId":"${archivedId}","query":"事务补偿"}]\n\`\`\``;
        }
        if (chainStep === 5) {
          return '第 5 步检索记忆。\n```group-actions\n[{"type":"search_memory","query":"分库分表"}]\n```';
        }
        if (chainStep === 6) {
          return '第 6 步读取记忆。\n```group-actions\n[{"type":"read_memory","memoryId":"mem_chain_1"}]\n```';
        }
        return "连续查阅链已顺利完成。";
      }
      if (prompt.includes("[跨对话读取结果（lookup_chat · read）]")) {
        return "已查明历史结论：分库分表事务补偿机制在超时后缺少幂等对账重试。";
      }
      if (prompt.includes("[跨对话检索结果（lookup_chat · search）]")) {
        return `找到归档复盘，读取详细内容。\n\`\`\`group-actions\n[{"type":"lookup_chat","chatId":"${archivedId}","query":"事务补偿"}]\n\`\`\``;
      }
      if (prompt.includes("帮我查下之前分库分表复盘结论")) {
        return '我先检索一下历史对话。\n```group-actions\n[{"type":"lookup_chat","query":"事务补偿","includeArchived":true}]\n```';
      }
      return "收到。";
    }),
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // 1. Seed and archive historical chat
    const oldChat = mgr.createChat({ title: "订单退款超时复盘", defaultCwd: dir });
    archivedId = oldChat.id;
    await mgr.sendOwnerMessage(oldChat.id, "记录分库分表复盘结论");
    await waitFor(() => mgr.getChat(oldChat.id).timeline.some((e) => e.kind === "member"));
    mgr.updateChat(oldChat.id, { status: "archived" });

    // 2. Active chat triggers search -> read -> final answer automatically
    const curChat = mgr.createChat({ title: "新需求评审", defaultCwd: dir });
    await mgr.sendOwnerMessage(curChat.id, "帮我查下之前分库分表复盘结论");

    await waitFor(() =>
      mgr
        .getChat(curChat.id)
        .timeline.some((e) => e.kind === "member" && e.text.includes("已查明历史结论")),
    );

    const curPrompts = seenPrompts.filter((p) => p.chatId === curChat.id).map((p) => p.prompt);
    assert.equal(curPrompts.length, 3);
    assert.match(curPrompts[1], /\[跨对话检索结果（lookup_chat · search）\]/);
    assert.ok(curPrompts[1].includes(archivedId));
    assert.match(curPrompts[1], /订单退款超时复盘/);
    assert.match(curPrompts[2], /\[跨对话读取结果（lookup_chat · read）\]/);
    assert.match(curPrompts[2], /分库分表事务补偿机制/);

    const memberMsgs = mgr.getChat(curChat.id).timeline.filter((e) => e.kind === "member");
    assert.equal(memberMsgs[0].actions?.[0]?.type, "lookup_chat");
    assert.equal(memberMsgs[0].actions?.[0]?.ok, true);
    assert.equal(memberMsgs[1].actions?.[0]?.type, "lookup_chat");
    assert.equal(memberMsgs[1].actions?.[0]?.ok, true);

    // 3. Consecutive >3 lookup_chat / search_memory / read_memory chain succeeds without cap=3 block
    chainMode = true;
    const promptsBeforeChain = seenPrompts.length;
    const msgsBeforeChain = mgr.getChat(curChat.id).timeline.filter((e) => e.kind === "member").length;
    await mgr.sendOwnerMessage(curChat.id, "开始连续查阅链无上限测试");

    await waitFor(() =>
      mgr
        .getChat(curChat.id)
        .timeline.some((e) => e.kind === "member" && e.text.includes("连续查阅链已顺利完成")),
    );
    await new Promise((r) => setTimeout(r, 80));

    const chainPrompts = seenPrompts.slice(promptsBeforeChain);
    // 1 initial turn + 6 lookup/memory continuation turns = 7 turns total
    assert.equal(chainPrompts.length, 7);
    assert.match(chainPrompts[6].prompt, /CHAIN_MEMORY_DETAIL_OK/);

    const chainMsgs = mgr.getChat(curChat.id).timeline.filter((e) => e.kind === "member").slice(msgsBeforeChain);
    const chainActions = chainMsgs.flatMap((m) => m.actions || []);
    assert.deepEqual(
      chainActions.map((a) => a.type),
      ["lookup_chat", "lookup_chat", "lookup_chat", "lookup_chat", "search_memory", "read_memory"],
    );
    for (const act of chainActions) {
      assert.equal(act.ok, true, `${act.type} should not be blocked`);
      assert.equal(act.continuationEnqueued, true);
      assert.doesNotMatch(String(act.label || ""), /上限 \(3\)|已达单轮上限/);
    }
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("batched read_memory and mixed lookup actions merge into a single continuation turn with direct fallback", async () => {
  const dir = makeTempDir("wb-batch-lookup-");
  const seenPrompts = [];

  const memoryStore = new MemoryStore({
    rootDir: dir,
    storageDir: path.join(dir, "memories"),
    logger: { log() {}, warn() {}, error() {} },
  });
  for (let i = 1; i <= 4; i += 1) {
    memoryStore.createMemory({
      id: `mem_batch_${i}`,
      kind: "pitfall",
      scope: "global",
      roles: ["all"],
      status: "active",
      confidence: 0.9,
      title: `批量记忆 ${i}`,
      summary: `第 ${i} 条批量记忆摘要`,
      trigger: `批量读取场景 ${i}`,
      content: `BATCH_MEM_PAYLOAD_${i}`,
      tags: ["batch", `item${i}`],
    });
  }

  let refChatId = "";
  const mgr = new CollabChatManager({
    rootDir: dir,
    memoryStore,
    sessionFactory: createFakeSessionFactory(async ({ chatId, prompt }) => {
      seenPrompts.push({ chatId, prompt });
      if (chatId === refChatId) {
        return "归档参考记录：MIXED_LOOKUP_CHAT_PAYLOAD";
      }
      if (prompt.includes("批量读取四条记忆")) {
        return (
          "一次性读取 4 条记忆。\n```group-actions\n" +
          JSON.stringify([
            { type: "read_memory", memoryId: "mem_batch_1" },
            { type: "read_memory", memoryId: "mem_batch_2" },
            { type: "read_memory", memoryId: "mem_batch_3" },
            { type: "read_memory", memoryId: "mem_batch_4" },
          ]) +
          "\n```"
        );
      }
      if (prompt.includes("混合查阅对话和记忆")) {
        return (
          "同时查阅历史对话与记忆。\n```group-actions\n" +
          JSON.stringify([
            { type: "lookup_chat", chatId: refChatId, query: "MIXED_LOOKUP" },
            { type: "read_memory", memoryId: "mem_batch_1" },
          ]) +
          "\n```"
        );
      }
      if (prompt.includes("BATCH_MEM_PAYLOAD_4")) {
        return "已合并读取 4 条记忆。";
      }
      if (prompt.includes("MIXED_LOOKUP_CHAT_PAYLOAD")) {
        return "已合并完成混合查阅。";
      }
      return "收到。";
    }),
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const refChat = mgr.createChat({ title: "混合查阅目标对话", defaultCwd: dir });
    refChatId = refChat.id;
    await mgr.sendOwnerMessage(refChat.id, "写入一条参考消息");
    await waitFor(() => mgr.getChat(refChat.id).timeline.some((e) => e.kind === "member"));

    const chat = mgr.createChat({ title: "批量记忆读取测试", defaultCwd: dir });
    const startIdx = seenPrompts.length;
    await mgr.sendOwnerMessage(chat.id, "批量读取四条记忆");
    await waitFor(() =>
      mgr.getChat(chat.id).timeline.some((e) => e.kind === "member" && e.text.includes("已合并读取 4 条记忆")),
    );
    await new Promise((r) => setTimeout(r, 80));

    const batchPrompts = seenPrompts.slice(startIdx).filter((p) => p.chatId === chat.id);
    assert.equal(batchPrompts.length, 2, "4 read_memory actions in one turn must merge into 1 continuation turn");
    const mergedPrompt = batchPrompts[1].prompt;
    let lastPos = -1;
    for (let i = 1; i <= 4; i += 1) {
      assert.ok(mergedPrompt.includes(`批量记忆 ${i}`), `missing title ${i}`);
      const pos = mergedPrompt.indexOf(`BATCH_MEM_PAYLOAD_${i}`);
      assert.ok(pos > lastPos, `payload ${i} must appear in order`);
      lastPos = pos;
    }

    const firstMsg = mgr.getChat(chat.id).timeline.find((e) => e.kind === "member");
    assert.equal(firstMsg.actions?.length, 4);
    for (const act of firstMsg.actions) {
      assert.equal(act.type, "read_memory");
      assert.equal(act.ok, true);
      assert.equal(act.continuationEnqueued, true);
    }

    // Mixed lookup_chat + read_memory in one turn uses combined label "跨对话/记忆查阅结果"
    const mixedStartIdx = seenPrompts.length;
    await mgr.sendOwnerMessage(chat.id, "混合查阅对话和记忆");
    await waitFor(() =>
      mgr.getChat(chat.id).timeline.some((e) => e.kind === "member" && e.text.includes("已合并完成混合查阅")),
    );
    await new Promise((r) => setTimeout(r, 80));
    const mixedPrompts = seenPrompts.slice(mixedStartIdx).filter((p) => p.chatId === chat.id);
    assert.equal(mixedPrompts.length, 2);
    assert.match(mixedPrompts[1].prompt, /跨对话\/记忆查阅结果/);
    assert.ok(mixedPrompts[1].prompt.includes("MIXED_LOOKUP_CHAT_PAYLOAD"));
    assert.ok(mixedPrompts[1].prompt.includes("BATCH_MEM_PAYLOAD_1"));

    // Direct _executeGroupAction without turnCtx falls back to enqueueing continuation immediately
    const rawChat = mgr.getRawChat(chat.id);
    const mod = rawChat.members.find((m) => m.role === "moderator");
    const directStartIdx = seenPrompts.length;
    const directRes = await mgr._executeGroupAction(
      rawChat,
      mod,
      { type: "read_memory", memoryId: "mem_batch_2" },
      firstMsg,
      null,
    );
    assert.equal(directRes.ok, true);
    assert.equal(directRes.continuationEnqueued, true);
    await waitFor(() => seenPrompts.length === directStartIdx + 1);
    assert.ok(seenPrompts[directStartIdx].prompt.includes("BATCH_MEM_PAYLOAD_2"));
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("_forwardMrFeedbackToDev continues past default maxSafetyRounds (18) without hard circuit breaker", async () => {
  const dir = makeTempDir("wb-mr-no-cap-");
  const devPrompts = [];
  const sentGroupMsgs = [];
  const mockGateway = {
    sendGroupMessage: async ({ text }) => {
      sentGroupMsgs.push(text);
      return { ok: true, text, mentions: [], sentMsgIds: [`mr-out-${sentGroupMsgs.length}`] };
    },
    stop() {},
  };

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createFakeSessionFactory(async ({ role, prompt }) => {
      if (role === "dev") {
        devPrompts.push(prompt);
        return '已修复第 19 轮问题。\n```group-actions\n[{"type":"handoff","target":"MR评审","message":"!901 已修复第 19 轮问题，请复审核准"}]\n```';
      }
      return "收到";
    }),
    logger: { log() {}, warn() {}, error() {} },
  });
  mgr.attach({ codeReviewGateway: mockGateway });

  try {
    const chat = mgr.createChat({ title: "MR 超过 18 轮测试", defaultCwd: dir, initialRoles: ["dev"] });
    const rawChat = mgr.getRawChat(chat.id);
    const mrMember = {
      id: "mem_mr_901",
      role: "mr_review",
      engine: "mr_gateway",
      label: "MR评审",
      roleTag: "MR 评审",
      status: "reviewing",
      mr: {
        repoId: "acme/demo-server",
        mrId: "901",
        repoName: "demo-server",
        title: "fix: 轮次测试",
        mrUrl: "https://example.com/mr/901",
        sourceBranch: "fix/round",
        targetBranch: "main",
        groupSessionId: "4_review_group",
        currentReviewer: { id: "rev-1", name: "Reviewer-X" },
        round: 18,
        sameRootCauseStreak: 0,
        checkpointsSummary: {},
      },
    };
    rawChat.members.push(mrMember);

    await mgr._forwardMrFeedbackToDev(rawChat, mrMember, {
      source: "external_callback",
      reviewerName: "Reviewer-X",
      feedbackText: "第 19 轮仍有真实边界问题需要修复",
    });

    await waitFor(() => devPrompts.length === 1 && sentGroupMsgs.length === 1 && mrMember.mr.round >= 19);
    assert.match(devPrompts[0], /深度全局根因复盘模式 \| 第 19 轮/);
    assert.ok(devPrompts[0].includes("第 19 轮仍有真实边界问题需要修复"));
    assert.equal(mrMember.status, "reviewing");
    assert.equal(mrMember.mr.round, 19);
    assert.equal(mrMember.mr.deepAuditMode, true);
    assert.ok(!mrMember.mr.lastError);
    assert.equal(
      rawChat.timeline.some((e) => /已达到安全上限|达到安全轮次上限|已停止自动唤醒研发/.test(String(e.text || "") + String(e.subtitle || ""))),
      false,
    );
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("deleteChat during an in-flight busy turn never resurrects chat file or splices wrong chat on concurrent create", async () => {
  const dir = makeTempDir("wb-delete-race-");
  let rejectInFlightTurn = null;
  let turnStartedResolve = null;
  const turnStarted = new Promise((resolve) => {
    turnStartedResolve = resolve;
  });
  let releaseCloseResolve = null;
  const releaseClose = new Promise((resolve) => {
    releaseCloseResolve = resolve;
  });
  let closeStartedResolve = null;
  const closeStarted = new Promise((resolve) => {
    closeStartedResolve = resolve;
  });

  const sessionFactory = (opts) => ({
    alive: true,
    conversationId: `busy-conv-${opts.chatId}`,
    sendTurn() {
      if (opts.chatId === busyChatId) {
        turnStartedResolve?.();
        return new Promise((_, reject) => {
          rejectInFlightTurn = reject;
        });
      }
      return Promise.resolve({ conversation_id: `ok-conv-${opts.chatId}`, response: "正常回复", workLog: [] });
    },
    async abortTurn() {},
    close() {},
    async closeAndWait() {
      closeStartedResolve?.();
      await releaseClose;
      // Simulate real stream teardown rejecting the in-flight sendTurn() AFTER close completes
      setTimeout(() => {
        rejectInFlightTurn?.(new Error("stream process exited with code 1"));
      }, 10);
    },
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  let busyChatId = "";
  const updatedAfterDelete = [];
  let deleteTriggered = false;
  mgr.onEvent((ev) => {
    if (deleteTriggered && ev.type === "chat_updated" && ev.chat?.id === busyChatId) {
      updatedAfterDelete.push(ev);
    }
  });

  try {
    const keepChat = mgr.createChat({ title: "保留的历史对话", defaultCwd: dir });
    const busyChat = mgr.createChat({ title: "运行中待删除对话", defaultCwd: dir });
    busyChatId = busyChat.id;

    const busyFile = mgr.getChatFilePath(busyChat.id);
    assert.equal(fs.existsSync(busyFile), true);

    // Start an in-flight busy turn on busyChat
    const sendPromise = mgr.sendOwnerMessage(busyChat.id, "执行长耗时任务");
    await turnStarted;

    // Trigger deleteChat while the turn is running
    deleteTriggered = true;
    const deletePromise = mgr.deleteChat(busyChat.id);
    await closeStarted;

    // Concurrently create a new chat while deleteChat is awaiting _releaseChatResources
    // (unshifts onto this.state.chats, which would shift stale idx under the old implementation)
    const concurrentChat = mgr.createChat({ title: "删除期间并发新建对话", defaultCwd: dir });

    releaseCloseResolve?.();
    const deleted = await deletePromise;
    assert.equal(deleted, true);
    await sendPromise;

    // Wait past the delayed rejection & catch handler settle window
    await new Promise((r) => setTimeout(r, 80));

    // 1. Deleted chat file must NOT be resurrected on disk or in index.json
    assert.equal(fs.existsSync(busyFile), false, "deleted chat file must not be resurrected by catch handler");
    assert.equal(mgr.getChat(busyChat.id), null);
    assert.equal(updatedAfterDelete.length, 0, "no zombie chat_updated SSE should emit for deleted chat");

    const indexPath = path.join(mgr.chatsDir, "index.json");
    const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    const indexIds = index.chats.map((c) => c.id);
    assert.equal(indexIds.includes(busyChat.id), false, "index.json must not contain deleted chat");

    // 2. Neither keepChat nor concurrentChat was accidentally spliced out
    const liveIds = mgr.listChats({ includeArchived: true }).map((c) => c.id);
    assert.equal(liveIds.includes(keepChat.id), true, "sibling chat must remain live");
    assert.equal(liveIds.includes(concurrentChat.id), true, "concurrently created chat must remain live");
    assert.equal(indexIds.includes(keepChat.id), true);
    assert.equal(indexIds.includes(concurrentChat.id), true);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("allocate_roles dynamically spawns parallel dev/qa instances with sanitized labels, runs concurrently, and triggers a single aggregated fan-in to moderator", async () => {
  const dir = makeTempDir("wb-alloc-parallel-");
  assert.equal(sanitizeMemberLabel("研发 (前端)"), "研发·前端");
  assert.equal(sanitizeMemberLabel("测试 [回归]"), "测试·回归");
  assert.equal(sanitizeMemberLabel("MR评审·!123", { preserveBang: true }), "MR评审·!123");

  let activeWorkers = 0;
  let maxConcurrentWorkers = 0;
  let modCalls = 0;
  const modPrompts = [];
  const workerDeferreds = [];

  const sessionFactory = ({ role, memberId }) => ({
    alive: true,
    conversationId: `conv-${memberId}`,
    async sendTurn(prompt) {
      if (role === "moderator") {
        modCalls += 1;
        modPrompts.push(prompt);
        if (modCalls === 1) {
          return {
            conversation_id: `conv-${memberId}`,
            response: [
              "任务跨前后端且可并行验证，动态分配 2 研发 + 1 测试同步推进。",
              "```group-actions",
              JSON.stringify([
                {
                  type: "allocate_roles",
                  planTitle: "设置页与后端配置并行改造",
                  reason: "前后端与测试边界互斥，可并行提速",
                  notifyOnAllDone: true,
                  workers: [
                    {
                      role: "dev",
                      label: "研发 (后端)",
                      specialty: "后端 API 与持久化",
                      ownedPaths: ["src/admin-server.mjs", "src/collab-chat-manager.mjs"],
                      task: "实现后端配置校验与接口",
                    },
                    {
                      role: "dev",
                      specialty: "前端 UI",
                      ownedPaths: ["src/ui/app.js", "src/ui/styles.css"],
                      task: "实现前端面板展示与表单绑定",
                    },
                    {
                      role: "qa",
                      label: "测试·回归",
                      specialty: "边界单测",
                      ownedPaths: ["test/collab-chat.test.mjs"],
                      task: "补充并发与边界单测",
                    },
                  ],
                },
              ]),
              "```",
            ].join("\n"),
            workLog: [],
          };
        }
        return {
          conversation_id: `conv-${memberId}`,
          response: "已收到全部 3 项并行结果，整合验收完成！",
          workLog: [],
        };
      }

      activeWorkers += 1;
      maxConcurrentWorkers = Math.max(maxConcurrentWorkers, activeWorkers);
      return await new Promise((resolve) => {
        workerDeferreds.push({
          memberId,
          role,
          prompt,
          finish: (text) => {
            activeWorkers -= 1;
            resolve({ conversation_id: `conv-${memberId}`, response: text, workLog: [] });
          },
        });
      });
    },
    async abortTurn() {},
    close() {},
    async closeAndWait() {},
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chat = mgr.createChat({ title: "并行开发加速", defaultCwd: dir });
    await mgr.sendOwnerMessage(chat.id, "把动态角色分配的前后端和测试都一起做完");

    // Wait until all 3 workers are concurrently running
    await waitFor(() => workerDeferreds.length === 3);
    assert.equal(maxConcurrentWorkers, 3, "all 3 allocated workers must execute concurrently");

    const midChat = mgr.getChat(chat.id);
    const devs = midChat.members.filter((m) => m.role === "dev");
    const qas = midChat.members.filter((m) => m.role === "qa");
    assert.equal(devs.length, 2);
    assert.equal(qas.length, 1);
    assert.equal(devs[0].label, "研发·后端", "spaces and parens must be sanitized from label");
    assert.equal(devs[0].instanceIndex, 1);
    assert.equal(devs[1].label, "研发·前端UI", "specialty-derived label must stay space-free");
    assert.equal(devs[1].instanceIndex, 2);
    assert.equal(qas[0].label, "测试·回归");
    assert.equal(qas[0].instanceIndex, 1);
    assert.equal(devs[0].dynamic, true);
    assert.equal(devs[0].allocatedBy, "moderator");
    assert.deepEqual(devs[0].ownedPaths, ["src/admin-server.mjs", "src/collab-chat-manager.mjs"]);
    assert.ok(devs[0].runtime.activeBatchId, "busy batch worker exposes runtime.activeBatchId");
    assert.equal(midChat.activeDispatch?.status, "running");
    assert.equal(midChat.activeDispatch?.tasks.length, 3);
    assert.equal(midChat.teamStats.devCount, 2);
    assert.equal(midChat.teamStats.devBusy, 2);
    assert.equal(midChat.teamStats.qaCount, 1);
    assert.equal(midChat.teamStats.qaBusy, 1);

    // Moderator action carries structured allocations & no redundant team_allocated system pill
    const modMsg = midChat.timeline.find((e) => e.sender?.role === "moderator");
    const allocAct = modMsg.actions.find((a) => a.type === "allocate_roles");
    assert.equal(allocAct.ok, true);
    assert.equal(allocAct.allocations.length, 3);
    assert.ok(allocAct.allocations.every((a) => a.taskId && a.mode === "spawned"));
    assert.equal(
      midChat.timeline.some((e) => e.kind === "system" && e.meta?.eventType === "team_allocated"),
      false,
      "should not emit duplicate team_allocated system pill alongside allocate_roles action",
    );

    // Finish workers one by one: moderator must NOT wake up after #1 or #2
    workerDeferreds[0].finish("后端接口与校验已完成");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(modCalls, 1, "moderator must not wake before all batch tasks settle");

    workerDeferreds[1].finish("前端面板交互已完成");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(modCalls, 1, "moderator must still wait for final worker");

    workerDeferreds[2].finish("边界单测全部通过");
    await waitFor(() => modCalls === 2);
    await waitFor(() => mgr.getChat(chat.id).timeline.some((e) => e.text.includes("整合验收完成")));

    const finalChat = mgr.getChat(chat.id);
    assert.equal(modCalls, 2, "exactly 1 aggregated fan-in callback to moderator");
    assert.equal(finalChat.activeDispatch.status, "completed");
    assert.ok(finalChat.activeDispatch.tasks.every((t) => t.status === "done"));
    assert.equal(finalChat.members.find((m) => m.role === "dev").runtime.activeBatchId, null);

    // Worker messages carry sender.specialty & batch completion system entry has dispatch_batch_done meta
    const devMsg = finalChat.timeline.find((e) => e.sender?.label === "研发·后端");
    assert.equal(devMsg.sender.specialty, "后端 API 与持久化");
    const doneSys = finalChat.timeline.find((e) => e.meta?.eventType === "dispatch_batch_done");
    assert.ok(doneSys);
    assert.equal(doneSys.meta.completed, 3);
    assert.equal(doneSys.meta.failed, 0);
    assert.equal(doneSys.meta.aborted, 0);
    assert.match(modPrompts[1], /并行分工批次汇总/);
    assert.match(modPrompts[1], /后端接口与校验已完成/);
    assert.match(modPrompts[1], /前端面板交互已完成/);
    assert.match(modPrompts[1], /边界单测全部通过/);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("allocate_roles reuses idle members first, spawns only when peers are busy, and update_role updates scope", async () => {
  const dir = makeTempDir("wb-alloc-reuse-");
  let round = 0;
  let holdBusyDevResolve = null;

  const sessionFactory = ({ role, memberId }) => ({
    alive: true,
    conversationId: `conv-${memberId}`,
    async sendTurn(prompt) {
      const ownCmd = (prompt.split("=== 来自").pop() || prompt).split("【你的具体任务】").pop() || prompt;
      if (role === "moderator") {
        if (ownCmd.includes("[WAVE_1]")) {
          round = 1;
          return {
            conversation_id: `conv-${memberId}`,
            response:
              '首轮派 2 研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"Wave 1","notifyOnAllDone":false,"workers":[{"role":"dev","specialty":"后端","ownedPaths":["src/a.mjs"],"task":"W1-A"},{"role":"dev","specialty":"前端","ownedPaths":["src/b.mjs"],"task":"W1-B"}]}]\n```',
            workLog: [],
          };
        }
        if (ownCmd.includes("[WAVE_2_REUSE]")) {
          round = 2;
          return {
            conversation_id: `conv-${memberId}`,
            response:
              '复用空闲研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"Wave 2","notifyOnAllDone":false,"workers":[{"role":"dev","specialty":"后端","ownedPaths":["src/a2.mjs"],"task":"W2-A"},{"role":"dev","specialty":"前端","ownedPaths":["src/b2.mjs"],"task":"W2-B"}]}]\n```',
            workLog: [],
          };
        }
        if (ownCmd.includes("[WAVE_3_PARTIAL_BUSY]")) {
          round = 3;
          return {
            conversation_id: `conv-${memberId}`,
            response:
              '一个忙一个闲，复用闲的并新增1个。\n```group-actions\n[{"type":"allocate_roles","planTitle":"Wave 3","notifyOnAllDone":false,"workers":[{"role":"dev","specialty":"接口","task":"W3-1"},{"role":"dev","specialty":"数据层","task":"W3-2"}]}]\n```',
            workLog: [],
          };
        }
        if (ownCmd.includes("[UPDATE_ROLE]")) {
          return {
            conversation_id: `conv-${memberId}`,
            response:
              '调整专长。\n```group-actions\n[{"type":"update_role","target":"研发·后端","specialty":"核心引擎","ownedPaths":["src/engine.mjs"],"currentTask":"性能优化"}]\n```',
            workLog: [],
          };
        }
      }
      if (ownCmd.includes("HOLD_BUSY")) {
        await new Promise((r) => {
          holdBusyDevResolve = r;
        });
        return { conversation_id: `conv-${memberId}`, response: "长任务结束", workLog: [] };
      }
      return { conversation_id: `conv-${memberId}`, response: `完成(${round})`, workLog: [] };
    },
    async abortTurn() {},
    close() {},
    async closeAndWait() {},
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chat = mgr.createChat({ title: "复用与扩容", defaultCwd: dir });

    // Wave 1: spawns 2 devs
    await mgr.sendOwnerMessage(chat.id, "[WAVE_1]");
    await waitFor(() => mgr.getChat(chat.id).activeDispatch?.status === "completed");
    assert.equal(mgr.getChat(chat.id).members.filter((m) => m.role === "dev").length, 2);

    // Wave 2: both devs are idle -> must reuse both without spawning a 3rd
    await mgr.sendOwnerMessage(chat.id, "[WAVE_2_REUSE]");
    await waitFor(() => mgr.getChat(chat.id).activeDispatch?.title === "Wave 2" && mgr.getChat(chat.id).activeDispatch?.status === "completed");
    const afterWave2 = mgr.getChat(chat.id);
    assert.equal(afterWave2.members.filter((m) => m.role === "dev").length, 2, "must reuse idle devs instead of spawning");
    const wave2Act = [...afterWave2.timeline].reverse().find((e) => e.sender?.role === "moderator").actions[0];
    assert.deepEqual(
      wave2Act.allocations.map((a) => a.mode),
      ["reused", "reused"],
    );

    // Keep dev #1 busy, then run Wave 3 requesting 2 devs -> reuses idle dev #2 + spawns dev #3
    const dev1 = afterWave2.members.find((m) => m.label === "研发·后端");
    const busyPromise = mgr.sendOwnerMessage(chat.id, `@${dev1.label} HOLD_BUSY`);
    await waitFor(() => mgr.getChat(chat.id).members.find((m) => m.id === dev1.id).runtime.busy === true);

    await mgr.sendOwnerMessage(chat.id, "[WAVE_3_PARTIAL_BUSY]");
    await waitFor(() => mgr.getChat(chat.id).activeDispatch?.title === "Wave 3" && mgr.getChat(chat.id).activeDispatch?.status === "completed");
    const afterWave3 = mgr.getChat(chat.id);
    assert.equal(afterWave3.members.filter((m) => m.role === "dev").length, 3, "spawns 3rd dev because 1st is busy");
    const wave3Act = [...afterWave3.timeline].reverse().find((e) => e.sender?.role === "moderator").actions[0];
    assert.deepEqual(
      wave3Act.allocations.map((a) => a.mode).sort(),
      ["reused", "spawned"],
    );

    holdBusyDevResolve?.();
    await busyPromise;

    // Test update_role
    await mgr.sendOwnerMessage(chat.id, "[UPDATE_ROLE]");
    const updatedDev1 = mgr.getChat(chat.id).members.find((m) => m.id === dev1.id);
    assert.equal(updatedDev1.specialty, "核心引擎");
    assert.deepEqual(updatedDev1.ownedPaths, ["src/engine.mjs"]);
    assert.equal(updatedDev1.currentTask, "性能优化");
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("Scaling caps queue onto least-loaded member with dual-task barrier tracking, scaling.enabled=false blocks spawning, and owner bypassCap succeeds", async () => {
  const dir = makeTempDir("wb-alloc-caps-");
  const devOrder = [];
  let modCalls = 0;

  const sessionFactory = ({ role, memberId }) => ({
    alive: true,
    conversationId: `conv-${memberId}`,
    async sendTurn(prompt) {
      const ownCmd = (prompt.split("=== 来自").pop() || prompt).split("【你的具体任务】").pop() || prompt;
      if (role === "moderator") {
        modCalls += 1;
        if (ownCmd.includes("[CAP_TWO_ON_ONE]")) {
          return {
            conversation_id: `conv-${memberId}`,
            response:
              '拆分 2 个任务。\n```group-actions\n[{"type":"allocate_roles","planTitle":"超限排队验证","notifyOnAllDone":true,"workers":[{"role":"dev","specialty":"模块A","task":"TASK_A"},{"role":"dev","specialty":"模块B","task":"TASK_B"}]}]\n```',
            workLog: [],
          };
        }
        if (ownCmd.includes("[DISABLED_NO_DEV]")) {
          return {
            conversation_id: `conv-${memberId}`,
            response:
              '尝试分配研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"禁用扩容","workers":[{"role":"dev","specialty":"后端","task":"TASK_X"}]}]\n```',
            workLog: [],
          };
        }
        if (ownCmd.includes("[DISABLED_WITH_ONE_DEV]")) {
          return {
            conversation_id: `conv-${memberId}`,
            response:
              '尝试分配 2 研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"禁用扩容复用排队","notifyOnAllDone":false,"workers":[{"role":"dev","specialty":"后端","task":"TASK_1"},{"role":"dev","specialty":"前端","task":"TASK_2"}]}]\n```',
            workLog: [],
          };
        }
        if (ownCmd.includes("[DISABLED_WITH_TWO_DEVS_4_TASKS]")) {
          return {
            conversation_id: `conv-${memberId}`,
            response:
              '分配 4 项任务给 2 位已有研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"均匀负载排队","notifyOnAllDone":false,"workers":[{"role":"dev","task":"BAL_1"},{"role":"dev","task":"BAL_2"},{"role":"dev","task":"BAL_3"},{"role":"dev","task":"BAL_4"}]}]\n```',
            workLog: [],
          };
        }
        return { conversation_id: `conv-${memberId}`, response: "汇总收到", workLog: [] };
      }
      if (ownCmd.includes("TASK_A")) {
        await new Promise((r) => setTimeout(r, 25));
        devOrder.push("A");
        return { conversation_id: `conv-${memberId}`, response: "完成 TASK_A", workLog: [] };
      }
      if (ownCmd.includes("TASK_B")) {
        devOrder.push("B");
        return { conversation_id: `conv-${memberId}`, response: "完成 TASK_B", workLog: [] };
      }
      return { conversation_id: `conv-${memberId}`, response: "已完成", workLog: [] };
    },
    async abortTurn() {},
    close() {},
    async closeAndWait() {},
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { maxDevInstances: 1 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // 1. maxDev = 1 -> 2 tasks in allocate_roles spawn 1 dev and cap_queue 2nd task on same dev; barrier tracks BOTH taskIds
    const chat = mgr.createChat({ title: "上限排队测试", defaultCwd: dir });
    await mgr.sendOwnerMessage(chat.id, "[CAP_TWO_ON_ONE]");
    await waitFor(() => modCalls === 2);

    const afterCap = mgr.getChat(chat.id);
    assert.equal(afterCap.members.filter((m) => m.role === "dev").length, 1);
    assert.deepEqual(devOrder, ["A", "B"]);
    assert.equal(afterCap.activeDispatch.status, "completed");
    assert.equal(afterCap.activeDispatch.tasks.length, 2);
    assert.notEqual(afterCap.activeDispatch.tasks[0].taskId, afterCap.activeDispatch.tasks[1].taskId);
    assert.deepEqual(
      afterCap.activeDispatch.tasks.map((t) => t.mode),
      ["spawned", "cap_queued"],
    );
    assert.ok(afterCap.activeDispatch.tasks.every((t) => t.status === "done"));

    // Owner manual invite bypasses cap (default bypassCap=true for invitedBy="我")
    const ownerInv = await mgr.inviteMember(chat.id, { role: "dev", specialty: "架构" }, { invitedBy: "我" });
    assert.equal(ownerInv.member.dynamic, false);
    assert.equal(mgr.getChat(chat.id).members.filter((m) => m.role === "dev").length, 2);

    // 2. scaling.enabled = false with 0 devs -> must NOT spawn
    const disabledChat = mgr.createChat({
      title: "关闭动态扩容",
      defaultCwd: dir,
      scaling: { enabled: false, maxDev: 4 },
    });
    await mgr.sendOwnerMessage(disabledChat.id, "[DISABLED_NO_DEV]");
    const afterDisabled0 = mgr.getChat(disabledChat.id);
    assert.equal(afterDisabled0.members.filter((m) => m.role === "dev").length, 0);
    const failAct = afterDisabled0.timeline.find((e) => e.sender?.role === "moderator").actions[0];
    assert.equal(failAct.ok, false);
    assert.match(failAct.summary, /动态扩容已关闭/);

    // 3. scaling.enabled = false with 1 existing dev -> reuses + cap_queues without spawning a 2nd dev
    await mgr.inviteMember(disabledChat.id, { role: "dev", label: "研发主程" }, { invitedBy: "我" });
    await mgr.sendOwnerMessage(disabledChat.id, "[DISABLED_WITH_ONE_DEV]");
    await waitFor(() => mgr.getChat(disabledChat.id).activeDispatch?.status === "completed");
    const afterDisabled1 = mgr.getChat(disabledChat.id);
    assert.equal(afterDisabled1.members.filter((m) => m.role === "dev").length, 1, "must not spawn when scaling disabled");
    const lastModAct = [...afterDisabled1.timeline].reverse().find((e) => e.sender?.role === "moderator").actions[0];
    assert.equal(lastModAct.ok, true);
    assert.deepEqual(
      lastModAct.allocations.map((a) => a.mode),
      ["reused", "cap_queued"],
    );
    assert.match(lastModAct.summary, /动态扩容已关闭/);

    // 4. Overflow cap_queued load balancing across 2 existing devs: 4 tasks distribute evenly (2 + 2, not 3 + 1)
    await mgr.inviteMember(disabledChat.id, { role: "dev", label: "研发副程" }, { invitedBy: "我" });
    await mgr.sendOwnerMessage(disabledChat.id, "[DISABLED_WITH_TWO_DEVS_4_TASKS]");
    await waitFor(
      () =>
        mgr.getChat(disabledChat.id).activeDispatch?.title === "均匀负载排队" &&
        mgr.getChat(disabledChat.id).activeDispatch?.status === "completed",
    );
    const balTasks = mgr.getChat(disabledChat.id).activeDispatch.tasks;
    const countsByMember = new Map();
    for (const t of balTasks) {
      countsByMember.set(t.memberLabel, (countsByMember.get(t.memberLabel) || 0) + 1);
    }
    assert.equal(countsByMember.get("研发主程"), 2, "overflow cap_queued must balance evenly across dev1");
    assert.equal(countsByMember.get("研发副程"), 2, "overflow cap_queued must balance evenly across dev2");
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("dismiss_role enforces safety checks and force-dismiss or clearMemberQueue unblocks active batch barriers cleanly", async () => {
  const dir = makeTempDir("wb-dismiss-barrier-");
  const stuckRejects = new Map();
  let releaseQueuedHead = null;
  let modCalls = 0;

  const sessionFactory = ({ role, memberId }) => ({
    alive: true,
    conversationId: `conv-${memberId}`,
    sendTurn(prompt) {
      const ownCmd = (prompt.split("=== 来自").pop() || prompt).split("【你的具体任务】").pop() || prompt;
      if (role === "moderator") {
        modCalls += 1;
        if (ownCmd.includes("[START_BATCH]")) {
          return Promise.resolve({
            conversation_id: `conv-${memberId}`,
            response:
              '派发 2 研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"中断收口验证","notifyOnAllDone":true,"workers":[{"role":"dev","label":"研发·快","task":"FAST_TASK"},{"role":"dev","label":"研发·慢","task":"SLOW_TASK"}]}]\n```',
            workLog: [],
          });
        }
        if (ownCmd.includes("[START_QUEUED_BATCH]")) {
          return Promise.resolve({
            conversation_id: `conv-${memberId}`,
            response:
              '派发 2 项排队任务到同一研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"清空队列屏障验证","notifyOnAllDone":true,"workers":[{"role":"dev","label":"研发·单槽","task":"QUEUE_HEAD"},{"role":"dev","label":"研发·单槽2","task":"QUEUE_TAIL"}]}]\n```',
            workLog: [],
          });
        }
        if (ownCmd.includes("[DISMISS_FAST]")) {
          return Promise.resolve({
            conversation_id: `conv-${memberId}`,
            response:
              '释放空闲研发。\n```group-actions\n[{"type":"dismiss_role","target":"研发·快","reason":"已完成释放"}]\n```',
            workLog: [],
          });
        }
        return Promise.resolve({ conversation_id: `conv-${memberId}`, response: "主管理已收到残缺批次汇总", workLog: [] });
      }
      if (ownCmd.includes("SLOW_TASK")) {
        return new Promise((_, reject) => {
          stuckRejects.set(memberId, reject);
        });
      }
      if (ownCmd.includes("QUEUE_HEAD")) {
        return new Promise((resolve) => {
          releaseQueuedHead = () => resolve({ conversation_id: `conv-${memberId}`, response: "首任务完成", workLog: [] });
        });
      }
      return Promise.resolve({ conversation_id: `conv-${memberId}`, response: "快任务完成", workLog: [] });
    },
    async abortTurn(reason) {
      const rej = stuckRejects.get(memberId);
      if (rej) {
        const err = new Error(reason || "aborted");
        err.aborted = true;
        err.code = "TURN_ABORTED";
        rej(err);
      }
    },
    close() {},
    async closeAndWait() {
      const rej = stuckRejects.get(memberId);
      if (rej) {
        const err = new Error("closed");
        err.aborted = true;
        err.code = "TURN_ABORTED";
        rej(err);
      }
    },
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chat = mgr.createChat({ title: "移出与屏障解阻塞", defaultCwd: dir });
    await mgr.sendOwnerMessage(chat.id, "[START_BATCH]");
    await waitFor(() => {
      const c = mgr.getChat(chat.id);
      return c.activeDispatch?.tasks?.some((t) => t.memberLabel === "研发·快" && t.status === "done");
    });

    const slowDev = mgr.getChat(chat.id).members.find((m) => m.label === "研发·慢");
    assert.equal(slowDev.runtime.busy, true);

    // 1. Non-force dismiss on busy member fails safely (using direct _executeGroupAction without superseding batch)
    const modMember = mgr.getRawChat(chat.id).members.find((m) => m.role === "moderator");
    const softRes = await mgr._executeGroupAction(
      mgr.getRawChat(chat.id),
      modMember,
      { type: "dismiss_role", target: "研发·慢", force: false },
      { id: "msg_test" },
    );
    assert.equal(softRes.ok, false);
    assert.ok(mgr.getChat(chat.id).members.some((m) => m.id === slowDev.id), "busy member must remain");

    // 2. Force dismiss on busy member aborts it, removes it, emits member_retired, AND unblocks batch barrier -> wakes moderator!
    const beforeModCalls = modCalls;
    const forceRes = await mgr._executeGroupAction(
      mgr.getRawChat(chat.id),
      modMember,
      { type: "dismiss_role", target: "研发·慢", reason: "超时取消", force: true },
      { id: "msg_test" },
    );
    assert.equal(forceRes.ok, true);
    assert.equal(mgr.getChat(chat.id).members.some((m) => m.id === slowDev.id), false);

    await waitFor(() => modCalls > beforeModCalls);
    const settledChat = mgr.getChat(chat.id);
    assert.equal(settledChat.activeDispatch.status, "partial_failed");
    const retiredEvt = settledChat.timeline.find((e) => e.meta?.eventType === "member_retired" && e.meta?.memberLabel === "研发·慢");
    assert.ok(retiredEvt);
    const doneEvt = settledChat.timeline.find((e) => e.meta?.eventType === "dispatch_batch_done");
    assert.equal(doneEvt.meta.completed, 1);
    assert.equal(doneEvt.meta.aborted, 1);

    // 3. Soft dismiss on idle dynamic member succeeds cleanly
    await mgr.sendOwnerMessage(chat.id, "[DISMISS_FAST]");
    assert.equal(mgr.getChat(chat.id).members.some((m) => m.label === "研发·快"), false);

    // 4. clearMemberQueue settles cap_queued task slot as aborted so barrier finishes cleanly once head completes
    const qChat = mgr.createChat({ title: "清空队列屏障", defaultCwd: dir, scaling: { maxDev: 1 } });
    await mgr.sendOwnerMessage(qChat.id, "[START_QUEUED_BATCH]");
    await waitFor(() => releaseQueuedHead !== null && mgr.getChat(qChat.id).members.find((m) => m.role === "dev")?.runtime.pendingCount === 1);
    const singleDev = mgr.getChat(qChat.id).members.find((m) => m.role === "dev");
    const cleared = mgr.clearMemberQueue(qChat.id, singleDev.id);
    assert.equal(cleared.clearedCount, 1);
    assert.equal(mgr.getChat(qChat.id).activeDispatch.tasks[1].status, "aborted");
    const callsBeforeRelease = modCalls;
    releaseQueuedHead();
    await waitFor(() => modCalls > callsBeforeRelease);
    assert.equal(mgr.getChat(qChat.id).activeDispatch.status, "partial_failed");

    // 5. resetMemberContext settles both in-flight AND cap_queued batch tasks so barrier never hangs
    releaseQueuedHead = null;
    const rChat = mgr.createChat({ title: "重置上下文屏障", defaultCwd: dir, scaling: { maxDev: 1 } });
    await mgr.sendOwnerMessage(rChat.id, "[START_QUEUED_BATCH]");
    await waitFor(
      () =>
        releaseQueuedHead !== null &&
        mgr.getChat(rChat.id).members.find((m) => m.role === "dev")?.runtime.pendingCount === 1,
    );
    const rDev = mgr.getChat(rChat.id).members.find((m) => m.role === "dev");
    await mgr.resetMemberContext(rChat.id, rDev.id);
    const afterReset = mgr.getChat(rChat.id);
    assert.equal(afterReset.activeDispatch.status, "partial_failed");
    assert.deepEqual(
      afterReset.activeDispatch.tasks.map((t) => t.status),
      ["aborted", "aborted"],
    );
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("Same-chat collaborative devs share workspace while cross-chat repo conflict creates one shared chat worktree, and isolateWorktree=true isolates per member", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = makeTempDir("wb-wt-collab-");
  const repoDir = path.join(dir, "sample-repo");
  const worktreesDir = path.join(dir, "worktrees");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

  const seenCwds = new Map();
  const sessionFactory = createFakeSessionFactory(async ({ role, memberId, cwd, prompt }) => {
    seenCwds.set(memberId, cwd);
    if (role === "moderator" && prompt.includes("[SPAWN_TWO_DEVS]")) {
      return '派 2 研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"同仓并行","notifyOnAllDone":false,"workers":[{"role":"dev","label":"研发·A","ownedPaths":["a.js"],"task":"改A"},{"role":"dev","label":"研发·B","ownedPaths":["b.js"],"task":"改B"}]}]\n```';
    }
    if (role === "moderator" && prompt.includes("[SPAWN_ISOLATED_DEV]")) {
      return '派隔离研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"隔离实验","notifyOnAllDone":false,"workers":[{"role":"dev","label":"研发·实验","isolateWorktree":true,"reuseIdle":false,"task":"实验分支"}]}]\n```';
    }
    return "OK";
  });

  const wtMgr = new WorktreeManager({
    rootDir: dir,
    worktreesDir,
    config: { autoInstallDeps: false },
    logger: { log() {}, warn() {}, error() {} },
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    worktreeManager: wtMgr,
    logger: { log() {}, warn() {}, error() {} },
  });
  mgr.attach({ worktreeManager: wtMgr });

  try {
    // 1. Chat 1: 2 collaborative devs in same chat must SHARE main repoDir (no accidental self-isolation)
    const chat1 = mgr.createChat({ title: "主协作群", defaultCwd: repoDir });
    await mgr.sendOwnerMessage(chat1.id, "[SPAWN_TWO_DEVS]");
    await waitFor(() => mgr.getChat(chat1.id).activeDispatch?.status === "completed");

    const c1 = mgr.getChat(chat1.id);
    const c1Devs = c1.members.filter((m) => m.role === "dev");
    assert.equal(c1Devs.length, 2);
    assert.equal(fs.realpathSync(seenCwds.get(c1Devs[0].id)), fs.realpathSync(repoDir));
    assert.equal(fs.realpathSync(seenCwds.get(c1Devs[1].id)), fs.realpathSync(repoDir));
    assert.equal(c1.worktree, null);

    // 2. Chat 2 on SAME repoDir while Chat 1 is active: creates ONE shared chat-level worktree for BOTH devs (and QA inherits it)
    const chat2 = mgr.createChat({ title: "并发第二协作群", defaultCwd: repoDir });
    await mgr.sendOwnerMessage(chat2.id, "[SPAWN_TWO_DEVS]");
    await waitFor(() => mgr.getChat(chat2.id).activeDispatch?.status === "completed");

    const c2 = mgr.getChat(chat2.id);
    const c2Devs = c2.members.filter((m) => m.role === "dev");
    assert.equal(c2Devs.length, 2);
    assert.ok(c2.worktree?.worktreePath, "chat2 must create shared chat-level isolated worktree");
    assert.notEqual(fs.realpathSync(c2.worktree.worktreePath), fs.realpathSync(repoDir));
    assert.equal(fs.realpathSync(seenCwds.get(c2Devs[0].id)), fs.realpathSync(c2.worktree.worktreePath));
    assert.equal(fs.realpathSync(seenCwds.get(c2Devs[1].id)), fs.realpathSync(c2.worktree.worktreePath));
    assert.equal(
      c2.timeline.filter((e) => e.sender?.label === "Worktree").length,
      1,
      "concurrent shared worktree prep must emit exactly 1 Worktree system timeline entry",
    );

    const c2Qa = await mgr.inviteMember(chat2.id, { role: "qa", specialty: "回归" }, { invitedBy: "我" });
    assert.equal(fs.realpathSync(c2Qa.member.effectiveCwd), fs.realpathSync(c2.worktree.worktreePath));

    // 3. Explicit isolateWorktree: true in Chat 1 isolates just that member and cleans up on removeMember
    await mgr.sendOwnerMessage(chat1.id, "[SPAWN_ISOLATED_DEV]");
    await waitFor(() => mgr.getChat(chat1.id).activeDispatch?.title === "隔离实验" && mgr.getChat(chat1.id).activeDispatch?.status === "completed");
    const isoDev = mgr.getChat(chat1.id).members.find((m) => m.label === "研发·实验");
    assert.equal(isoDev.ownedWorktree, true);
    assert.notEqual(fs.realpathSync(isoDev.worktreePath), fs.realpathSync(repoDir));
    const isoPath = isoDev.worktreePath;
    await mgr.removeMember(chat1.id, isoDev.id);
    assert.equal(fs.existsSync(isoPath), false, "removing isolated dev must cleanup its owned worktree");

    // 4. Deleting Chat 2 cleans up its shared chat-level worktree
    const c2WtPath = c2.worktree.worktreePath;
    await mgr.deleteChat(chat2.id);
    assert.equal(fs.existsSync(c2WtPath), false, "deleting chat2 must cleanup shared chat-level worktree");
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("Prompts, snapshot capacity/batch context, specialty routing, legacy chat normalization, fan-out hop budget & owner message preserves running batch", async () => {
  const dir = makeTempDir("wb-prompt-compat-");
  // Pre-seed a legacy chat file without scaling/specialty/ownedPaths and with a stale running activeDispatch
  const chatsDir = path.join(dir, "state", "chats");
  fs.mkdirSync(chatsDir, { recursive: true });
  fs.writeFileSync(
    path.join(chatsDir, "chat_legacy_1.json"),
    JSON.stringify({
      id: "chat_legacy_1",
      title: "历史对话兼容",
      status: "active",
      defaultCwd: dir,
      autoHandoffCap: 2,
      autoHandoffChainCount: 8,
      createdAt: Date.now() - 10000,
      updatedAt: Date.now() - 5000,
      members: [
        { id: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理", builtin: true, engine: "agy", status: "idle" },
        { id: "m_dev_old", role: "dev", label: "研发", roleTag: "研发", builtin: false, engine: "agy", status: "running" },
      ],
      activeDispatch: {
        id: "batch_stale",
        title: "中断前批次",
        status: "running",
        notifyOnAllDone: true,
        tasks: [{ taskId: "t1", memberId: "m_dev_old", memberLabel: "研发", role: "dev", status: "running" }],
      },
      timeline: [],
      resources: [],
    }),
  );

  const capturedPrompts = [];
  let releaseWorker = null;
  let modCalls = 0;

  const sessionFactory = createFakeSessionFactory(async ({ role, memberId, prompt }) => {
    capturedPrompts.push({ role, memberId, prompt });
    const ownCmd = (prompt.split("=== 来自").pop() || prompt).split("【你的具体任务】").pop() || prompt;
    if (role === "moderator") {
      modCalls += 1;
      if (ownCmd.includes("[FANOUT_3]")) {
        return '同时派发 2 研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"并行验证","notifyOnAllDone":true,"workers":[{"role":"dev","specialty":"后端接口","ownedPaths":["src/api.mjs"],"task":"WAIT_SUPERSEDE"},{"role":"qa","specialty":"回归测试","ownedPaths":["test/api.test.mjs"],"task":"快速完成"}]}]\n```';
      }
      return "主管理已直接响应新需求";
    }
    if (ownCmd.includes("WAIT_SUPERSEDE")) {
      await new Promise((r) => {
        releaseWorker = r;
      });
      return "旧任务迟到完成";
    }
    return "测试快速完成";
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { autoHandoffCap: 2 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // 1. Legacy chat loaded cleanly with normalized defaults & crashed running batch healed
    const legacy = mgr.getChat("chat_legacy_1");
    assert.ok(legacy);
    assert.equal(legacy.scaling.enabled, true);
    assert.equal(legacy.scaling.maxDev, 4);
    assert.equal(legacy.activeDispatch.status, "partial_failed");
    assert.equal(legacy.activeDispatch.tasks[0].status, "aborted");
    const oldDev = legacy.members.find((m) => m.id === "m_dev_old");
    assert.equal(oldDev.status, "idle");
    assert.equal(oldDev.specialty, "");
    assert.deepEqual(oldDev.ownedPaths, []);

    // 2. Specialty resolution & prompt/snapshot contents
    await mgr.sendOwnerMessage(legacy.id, "[FANOUT_3]");
    await waitFor(() => releaseWorker !== null);

    // Verify moderator prompt contains workload guidance & snapshot contains capacity status
    const firstModPrompt = capturedPrompts.find((p) => p.role === "moderator").prompt;
    assert.match(firstModPrompt, /allocate_roles/);
    assert.match(firstModPrompt, /工作量评估与动态多角色分工/);
    assert.match(firstModPrompt, /\[团队动态扩缩容状态\]/);

    // Verify worker prompt contains ownedPaths & batch reporting rule
    const devPrompt = capturedPrompts.find((p) => p.role === "dev").prompt;
    assert.match(devPrompt, /src\/api\.mjs/);
    assert.match(devPrompt, /无需手动 handoff @主管理/);

    // Verify _resolveMemberRef resolves by specialty
    const rawLegacy = mgr.getRawChat(legacy.id);
    assert.equal(mgr._resolveMemberRef(rawLegacy, "回归测试")?.role, "qa");

    // Verify legacy autoHandoffCap/autoHandoffChainCount fields are stripped on load & unused
    assert.equal(rawLegacy.autoHandoffCap, undefined);
    assert.equal(rawLegacy.autoHandoffChainCount, undefined);

    // 3. Owner sends a normal message to moderator while batch is running -> batch MUST stay running & notifyOnAllDone=true,
    //    and still trigger fan-in callback to moderator when remaining worker finishes!
    await mgr.sendOwnerMessage(legacy.id, "顺便问一下这个接口要不要加限流？");
    const afterOwnerChat = mgr.getChat(legacy.id);
    assert.equal(afterOwnerChat.activeDispatch.status, "running");
    assert.equal(afterOwnerChat.activeDispatch.notifyOnAllDone, true);
    const modCallsAfterOwner = modCalls;
    releaseWorker();
    await waitFor(() => modCalls > modCallsAfterOwner && mgr.getChat(legacy.id).activeDispatch.status === "completed");
    const fanInPrompt = capturedPrompts.filter((p) => p.role === "moderator").at(-1)?.prompt || "";
    assert.match(fanInPrompt, /并行分工批次汇总：并行验证/);
    assert.match(fanInPrompt, /旧任务迟到完成/);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("Admin REST API supports scaling config, member specialty/ownedPaths PATCH, and POST /api/chats/:id/members/cleanup-idle", async () => {
  const dir = makeTempDir("wb-admin-scaling-");
  const cfgPath = path.join(dir, "config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      collab: {
        dynamicScalingEnabled: true,
        maxDevInstances: 3,
        maxQaInstances: 2,
        maxTotalDynamicMembers: 6,
      },
    }),
  );

  const holdResolvers = [];
  const sessionFactory = createFakeSessionFactory(async ({ role, prompt }) => {
    const ownCmd = (prompt.split("=== 来自").pop() || prompt).split("【你的具体任务】").pop() || prompt;
    if (role === "moderator" && ownCmd.includes("[SPAWN_DYNAMIC]")) {
      return '分配 2 动态研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"接口联调","notifyOnAllDone":false,"workers":[{"role":"dev","label":"研发·闲置","specialty":"空闲模块","task":"快做完"},{"role":"dev","label":"研发·忙碌","specialty":"长耗时模块","task":"BUSY_HOLD"}]}]\n```';
    }
    if (ownCmd.includes("BUSY_HOLD")) {
      await new Promise((r) => {
        holdResolvers.push(r);
      });
      return "长任务完成";
    }
    return "快完成";
  });

  const admin = createAdminServer({
    rootDir: dir,
    configPath: cfgPath,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    chatSessionFactory: sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    await admin.start();
    const port = admin.server.address().port;
    const base = `http://127.0.0.1:${port}`;

    // 1. GET /api/chats exposes summary.scalingDefaults
    const listRes = await fetch(`${base}/api/chats`).then((r) => r.json());
    assert.equal(listRes.ok, true);
    assert.deepEqual(listRes.summary.scalingDefaults, {
      dynamicScalingEnabled: true,
      maxDevInstances: 3,
      maxQaInstances: 2,
      maxTotalDynamicMembers: 6,
    });

    // 2. POST /api/chats accepts per-chat scaling override & PATCH /api/chats/:id updates it
    const createRes = await fetch(`${base}/api/chats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "REST动态分工", defaultCwd: dir, scaling: { maxDev: 2 } }),
    }).then((r) => r.json());
    assert.equal(createRes.ok, true);
    assert.equal(createRes.chat.scaling.maxDev, 2);
    assert.equal(createRes.chat.scaling.maxQa, 2);

    const chatId = createRes.chat.id;
    const patchChatRes = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scaling: { maxDev: 4 } }),
    }).then((r) => r.json());
    assert.equal(patchChatRes.chat.scaling.maxDev, 4);

    // 3. Owner manual invite via POST /api/chats/:id/members accepts specialty/ownedPaths/taskSummary (dynamic=false) & PATCH updates it
    const invRes = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/members`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "dev",
        label: "研发 (固定主程)",
        specialty: "核心架构",
        ownedPaths: ["src/core.mjs"],
        taskSummary: "总体把关",
      }),
    }).then((r) => r.json());
    assert.equal(invRes.ok, true);
    assert.equal(invRes.member.label, "研发·固定主程");
    assert.equal(invRes.member.dynamic, false);
    assert.equal(invRes.member.specialty, "核心架构");
    assert.equal(invRes.member.currentTask, "总体把关");

    const patchMemRes = await fetch(
      `${base}/api/chats/${encodeURIComponent(chatId)}/members/${encodeURIComponent(invRes.member.id)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ specialty: "架构治理", ownedPaths: ["src/core.mjs", "src/index.mjs"], taskSummary: "评审架构" }),
      },
    ).then((r) => r.json());
    assert.equal(patchMemRes.member.specialty, "架构治理");
    assert.deepEqual(patchMemRes.member.ownedPaths, ["src/core.mjs", "src/index.mjs"]);
    assert.equal(patchMemRes.member.currentTask, "评审架构");

    // 4. Spawn 2 dynamic devs via moderator (1 finishes -> idle, 1 stays busy)
    // Make fixed dev busy briefly? No, keep fixed dev idle — allocate_roles will reuse fixed dev for worker 1 if reuseIdle=true,
    // so let's invite 2 dynamic workers directly via moderator while fixed dev is busy or pass reuseIdle=false.
    // Even simpler: send [SPAWN_DYNAMIC] after starting a quick busy turn on fixed dev, OR test reuse + spawn cleanly:
    const holdFixed = fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "@研发·固定主程 BUSY_HOLD", async: true }),
    });
    await holdFixed;
    await waitFor(() => admin.collabChats.getChat(chatId).members.find((m) => m.id === invRes.member.id).runtime.busy);

    await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "[SPAWN_DYNAMIC]" }),
    });
    await waitFor(() => {
      const c = admin.collabChats.getChat(chatId);
      const idleDyn = c.members.find((m) => m.label === "研发·闲置");
      const busyDyn = c.members.find((m) => m.label === "研发·忙碌");
      return idleDyn && !idleDyn.runtime.busy && busyDyn && busyDyn.runtime.busy;
    });

    // 5. POST /api/chats/:id/members/cleanup-idle removes ONLY the idle dynamic worker; skips busy dynamic & keeps non-dynamic owner member!
    const cleanupRes = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/members/cleanup-idle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    assert.equal(cleanupRes.ok, true);
    assert.equal(cleanupRes.removed.length, 1);
    assert.equal(cleanupRes.removed[0].label, "研发·闲置");
    assert.equal(cleanupRes.skipped.length, 1);
    assert.equal(cleanupRes.skipped[0].label, "研发·忙碌");
    assert.ok(cleanupRes.chat.members.some((m) => m.label === "研发·固定主程"), "owner-added member must never be removed by cleanup-idle");
    assert.ok(cleanupRes.chat.members.some((m) => m.label === "研发·忙碌"), "busy dynamic member must be skipped");
    assert.equal(cleanupRes.chat.members.some((m) => m.label === "研发·闲置"), false);

    // 6. PUT /api/config hot-reloads global scaling defaults AND resets omitted fields back to defaults
    const cfgRes = await fetch(`${base}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        collab: {
          dynamicScalingEnabled: false,
          maxDevInstances: 6,
          maxQaInstances: 4,
          maxTotalDynamicMembers: 10,
        },
      }),
    }).then((r) => r.json());
    assert.equal(cfgRes.ok, true);
    assert.deepEqual(cfgRes.status.collab.scalingDefaults, {
      dynamicScalingEnabled: false,
      maxDevInstances: 6,
      maxQaInstances: 4,
      maxTotalDynamicMembers: 10,
    });

    // Omitting scaling keys on reload must reset in-memory config back to canonical defaults (not stick at stale 6/false)
    const resetCfgRes = await fetch(`${base}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ collab: {} }),
    }).then((r) => r.json());
    assert.equal(resetCfgRes.ok, true);
    assert.deepEqual(resetCfgRes.status.collab.scalingDefaults, {
      dynamicScalingEnabled: true,
      maxDevInstances: 4,
      maxQaInstances: 3,
      maxTotalDynamicMembers: 8,
    });

    // Direct applyConfig round-trip check
    admin.collabChats.applyConfig({ maxDevInstances: 6, dynamicScalingEnabled: false });
    assert.equal(admin.collabChats.getSummary().scalingDefaults.maxDevInstances, 6);
    assert.equal(admin.collabChats.getSummary().scalingDefaults.dynamicScalingEnabled, false);
    admin.collabChats.applyConfig({});
    assert.deepEqual(admin.collabChats.getSummary().scalingDefaults, {
      dynamicScalingEnabled: true,
      maxDevInstances: 4,
      maxQaInstances: 3,
      maxTotalDynamicMembers: 8,
    });

    for (const r of holdResolvers) r();
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Auto-reviewer direct self-review closed loop & silent mrControl bind_reviewer / reassign(silent)", async () => {
  const dir = makeTempDir("wb-self-review-");
  const groupSent = [];
  const devCalls = [];
  const gatewayListeners = new Set();
  const autoReviewer = { name: "AutoReviewer", id: "bot_auto_rev_1" };
  const reviewerB = { name: "Reviewer-B·Agent", id: "rev_b_1002" };

  const mockBridge = {
    filter: {
      myUserId: "9999",
      myUserName: "alice",
      myDisplayName: "Alice",
      rememberOwnSent: () => [`ext-out-${groupSent.length + 1}`],
    },
    client: {
      isConnected: () => true,
      sendMessage: async (sid, text, opts) => {
        groupSent.push({ sid, text, opts });
        return { id: `ext-out-${groupSent.length}` };
      },
    },
  };

  const mockGateway = {
    config: {
      defaultGroupSessionId: "4_review_group",
      defaultAutoMerge: true,
      autoAttachFromDispatcher: true,
      reviewers: [reviewerB, autoReviewer],
    },
    setBindingsProvider() {},
    onEvent(fn) {
      gatewayListeners.add(fn);
      return () => gatewayListeners.delete(fn);
    },
    emit(ev) {
      for (const fn of gatewayListeners) fn(ev);
    },
    buildReviewerOrder(preferred = "") {
      const list = [{ ...reviewerB }, { ...autoReviewer }];
      const idx = list.findIndex((r) => r.id === preferred || r.name === preferred);
      if (idx > 0) {
        const [hit] = list.splice(idx, 1);
        list.unshift(hit);
      }
      return list;
    },
    resolveReviewerSpec(preferred = "") {
      return [autoReviewer, reviewerB].find((r) => r.id === preferred || r.name === preferred) || null;
    },
    fetchMrDetail: async () => ({
      repoName: "demo-server",
      title: "feat: PRD 修改率升级",
      sourceBranch: "feat/requirement-insight-prd-change-rate",
      targetBranch: "release_1210",
      state: "open",
    }),
    fetchMrCheckpoints: async () => ({ allPass: false, approvedUsers: [], checkpoints: [] }),
    fetchPendingAiComments: async () => [],
    sendGroupMessage: async ({ groupSessionId, text, mentionReviewer }) => {
      const prefix = mentionReviewer?.name ? `@${mentionReviewer.name} ` : "";
      const fullText = prefix && !text.startsWith("@") ? `${prefix}${text}` : text;
      const mentions = mentionReviewer?.id ? [{ uid: mentionReviewer.id, name: mentionReviewer.name }] : [];
      groupSent.push({ sid: groupSessionId, text: fullText, opts: { mentions } });
      return { ok: true, text: fullText, mentions, sentMsgIds: [`ext-out-${groupSent.length}`] };
    },
    stop() {},
  };

  const sessionFactory = createFakeSessionFactory(async ({ role, prompt }) => {
    if (role === "dev") {
      devCalls.push(prompt);
      return '已修复阻塞项并推送。\n```group-actions\n[{"type":"handoff","target":"MR评审·509","message":"!509 已修复阻塞项并补单测，请复审核准"}]\n```';
    }
    return "收到";
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });
  mgr.attach({ bridge: mockBridge, codeReviewGateway: mockGateway });

  try {
    const chat = mgr.createChat({ title: "PRD修改率升级", defaultCwd: dir });
    const inviteRes = await mgr.inviteMember(chat.id, {
      role: "mr_review",
      label: "MR评审·509",
      mrUrl: "https://github.com/acme/demo-server/pull/509",
      autoMerge: true,
    });
    const mrMemberId = inviteRes.member.id;
    assert.equal(inviteRes.member.mr.currentReviewer, null);

    // 1. Silent bind_reviewer via mrControl -> binds AutoReviewer without sending ANY group message & persists to disk
    const bindRes = await mgr.mrControl(chat.id, mrMemberId, {
      action: "bind_reviewer",
      preferredReviewer: "AutoReviewer",
      reason: "主管理静默关注自动评审",
    });
    assert.equal(bindRes.ok, true);
    assert.equal(bindRes.reviewer.name, "AutoReviewer");
    assert.equal(bindRes.reviewer.id, "bot_auto_rev_1");
    assert.equal(groupSent.length, 0, "bind_reviewer must NOT send any group message");

    const persisted1 = JSON.parse(fs.readFileSync(mgr.getChatFilePath(chat.id), "utf8"));
    const persistedMr1 = persisted1.members.find((m) => m.id === mrMemberId);
    assert.equal(persistedMr1.mr.currentReviewer.name, "AutoReviewer");
    assert.equal(persistedMr1.mr.currentReviewer.id, "bot_auto_rev_1");

    // 2. Silent reassign back to Reviewer-B·Agent, then verify reviewer_ack switches currentReviewer back to AutoReviewer without waking Dev
    const silentReassignRes = await mgr.mrControl(chat.id, mrMemberId, {
      action: "reassign",
      preferredReviewer: "Reviewer-B·Agent",
      silent: true,
      reason: "静默切换测试",
    });
    assert.equal(silentReassignRes.ok, true);
    assert.equal(silentReassignRes.reviewer.name, "Reviewer-B·Agent");
    assert.equal(groupSent.length, 0, "reassign with silent=true must NOT send any group message");

    mockGateway.emit({
      type: "reviewer_ack",
      chatId: chat.id,
      memberId: mrMemberId,
      resolvedReviewer: autoReviewer,
      msg: {
        sessionId: "4_review_group",
        msgId: "self-509-ack",
        senderId: autoReviewer.id,
        senderName: autoReviewer.name,
        text: "@Alice 已承接 demo-server #509，已转入自动评审与条件 +1 核准流程。",
      },
    });
    await waitFor(() => {
      const cur = mgr.getChat(chat.id).members.find((m) => m.id === mrMemberId);
      return cur?.mr?.currentReviewer?.id === "bot_auto_rev_1";
    });
    assert.equal(devCalls.length, 0, "self-takeover reviewer_ack must NOT wake Dev");

    // 3. AutoReviewer sends formal rejection -> wakes Dev -> Dev fixes & hands off -> MR评审·509 replies @AutoReviewer in review group
    mockGateway.emit({
      type: "reviewer_feedback",
      chatId: chat.id,
      memberId: mrMemberId,
      resolvedReviewer: autoReviewer,
      msg: {
        sessionId: "4_review_group",
        msgId: "self-509-reject",
        senderId: autoReviewer.id,
        senderName: autoReviewer.name,
        text: "@Alice demo-server #509 评审完成：发现 1 个阻塞项，退回修改，请补齐单测后复审。",
      },
    });
    await waitFor(() => groupSent.some((m) => m.text.includes("已修复阻塞项")));
    assert.equal(devCalls.length, 1);
    assert.match(devCalls[0], /AutoReviewer/);
    const replyToGroup = groupSent.find((m) => m.text.includes("已修复阻塞项"));
    assert.ok(replyToGroup.text.startsWith("@AutoReviewer "));
    assert.equal(replyToGroup.opts.mentions?.[0]?.uid, "bot_auto_rev_1");
  } finally {
    mockGateway.stop();
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Parallel batch survives owner messages, coexists cleanly across multiple batches, and suppresses fan-in on archive/delete/full-abort", async () => {
  const dir = makeTempDir("wb-batch-lifecycle-");
  const modPromptsByChat = new Map();
  const gates = new Map();
  let modHoldGate = null;

  const sessionFactory = createFakeSessionFactory(async ({ chatId, role, prompt }) => {
    const ownCmd = (prompt.split("=== 来自").pop() || prompt).split("【你的具体任务】").pop() || prompt;
    if (role === "moderator") {
      const list = modPromptsByChat.get(chatId) || [];
      list.push(prompt);
      modPromptsByChat.set(chatId, list);
      if (ownCmd.includes("[START_BATCH_1]")) {
        return (
          "启动批次一。\n```group-actions\n" +
          JSON.stringify([
            {
              type: "allocate_roles",
              planTitle: "批次一·核心改造",
              notifyOnAllDone: true,
              workers: [
                { role: "dev", label: "研发·核心A", specialty: "核心A", task: "B1_TASK_A" },
                { role: "dev", label: "研发·核心B", specialty: "核心B", task: "B1_TASK_B" },
              ],
            },
          ]) +
          "\n```"
        );
      }
      if (ownCmd.includes("[OWNER_PING_AND_HOLD]")) {
        if (modHoldGate) {
          await modHoldGate.promise;
        }
        return "主管理已处理主人中途插话";
      }
      if (ownCmd.includes("[START_BATCH_2]")) {
        return (
          "额外启动批次二。\n```group-actions\n" +
          JSON.stringify([
            {
              type: "allocate_roles",
              planTitle: "批次二·附加巡检",
              notifyOnAllDone: true,
              workers: [{ role: "qa", label: "测试·巡检", specialty: "巡检", task: "B2_TASK_QA" }],
            },
          ]) +
          "\n```"
        );
      }
      return "主管理已收到汇总并验收";
    }

    for (const key of ["B1_TASK_A", "B1_TASK_B", "B2_TASK_QA"]) {
      if (ownCmd.includes(key)) {
        const gKey = `${chatId}:${key}`;
        await new Promise((resolve) => {
          gates.set(gKey, resolve);
        });
        return `完成:${key}`;
      }
    }
    return "worker ok";
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { zombieSweepIntervalMs: 0 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // 1. Owner mid-batch message + concurrent Batch 2 coexistence (Batch 2 finishes before Batch 1)
    const chat1 = mgr.createChat({ title: "多批次共存验证", defaultCwd: dir });
    await mgr.sendOwnerMessage(chat1.id, "[START_BATCH_1]");
    await waitFor(() => gates.has(`${chat1.id}:B1_TASK_A`) && gates.has(`${chat1.id}:B1_TASK_B`));

    const batch1Id = mgr.getChat(chat1.id).activeDispatch.id;
    assert.equal(mgr.getChat(chat1.id).activeDispatch.status, "running");
    assert.equal(mgr.getChat(chat1.id).activeDispatch.notifyOnAllDone, true);

    // Hold moderator briefly while owner chats to confirm fan-in queues with interrupt:false
    let releaseModHold = null;
    modHoldGate = {
      promise: new Promise((r) => {
        releaseModHold = r;
      }),
    };
    const ownerPingPromise = mgr.sendOwnerMessage(chat1.id, "[OWNER_PING_AND_HOLD]");
    await waitFor(() => (modPromptsByChat.get(chat1.id) || []).length === 2);

    // Batch 1 MUST remain running with notifyOnAllDone=true
    const duringPing = mgr.getChat(chat1.id);
    assert.equal(duringPing.activeDispatch.id, batch1Id);
    assert.equal(duringPing.activeDispatch.status, "running");
    assert.equal(duringPing.activeDispatch.notifyOnAllDone, true);

    // Finish B1_TASK_A while moderator is still replying; release moderator
    gates.get(`${chat1.id}:B1_TASK_A`)();
    releaseModHold();
    modHoldGate = null;
    await ownerPingPromise;

    // Owner triggers a second concurrent batch while Batch 1 still has B1_TASK_B running
    await mgr.sendOwnerMessage(chat1.id, "[START_BATCH_2]");
    await waitFor(() => gates.has(`${chat1.id}:B2_TASK_QA`));
    const batch2Id = mgr.getChat(chat1.id).activeDispatch.id;
    assert.notEqual(batch2Id, batch1Id);
    assert.equal(mgr._activeBatches.has(batch1Id), true, "Batch 1 must remain tracked in _activeBatches");
    assert.equal(mgr._activeBatches.has(batch2Id), true, "Batch 2 must be tracked in _activeBatches");

    // Batch 2 finishes FIRST -> triggers fan-in for Batch 2, and activeDispatch promotes back to still-running Batch 1
    gates.get(`${chat1.id}:B2_TASK_QA`)();
    await waitFor(() =>
      (modPromptsByChat.get(chat1.id) || []).some((p) => p.includes("并行分工批次汇总：批次二·附加巡检")),
    );
    const afterB2 = mgr.getChat(chat1.id);
    assert.equal(afterB2.activeDispatch.id, batch1Id, "activeDispatch should promote back to remaining running Batch 1");
    assert.equal(afterB2.activeDispatch.status, "running");

    // Now Batch 1 finishes -> triggers fan-in for Batch 1 as well!
    gates.get(`${chat1.id}:B1_TASK_B`)();
    await waitFor(
      () =>
        (modPromptsByChat.get(chat1.id) || []).some((p) => p.includes("并行分工批次汇总：批次一·核心改造")) &&
        mgr.getChat(chat1.id).activeDispatch.status === "completed",
    );
    const c1ModPrompts = modPromptsByChat.get(chat1.id) || [];
    const b1SummaryPrompt = c1ModPrompts.find((p) => p.includes("并行分工批次汇总：批次一·核心改造"));
    const b2SummaryPrompt = c1ModPrompts.find((p) => p.includes("并行分工批次汇总：批次二·附加巡检"));
    assert.ok(b1SummaryPrompt && b1SummaryPrompt.includes("完成:B1_TASK_A") && b1SummaryPrompt.includes("完成:B1_TASK_B"));
    assert.ok(b2SummaryPrompt && b2SummaryPrompt.includes("完成:B2_TASK_QA"));
    assert.equal(
      [...mgr._activeBatches.values()].filter((e) => e.chatId === chat1.id).length,
      0,
      "all finished batches must be removed from _activeBatches",
    );

    // 2. Archiving a chat supersedes running batch and suppresses moderator fan-in
    const chatArchive = mgr.createChat({ title: "归档不回调验证", defaultCwd: dir });
    await mgr.sendOwnerMessage(chatArchive.id, "[START_BATCH_1]");
    await waitFor(() => gates.has(`${chatArchive.id}:B1_TASK_A`) && gates.has(`${chatArchive.id}:B1_TASK_B`));
    const modCountBeforeArchive = (modPromptsByChat.get(chatArchive.id) || []).length;
    mgr.updateChat(chatArchive.id, { status: "archived" });
    assert.equal(mgr.getChat(chatArchive.id).activeDispatch.status, "superseded");
    assert.equal(mgr.getChat(chatArchive.id).activeDispatch.notifyOnAllDone, false);
    gates.get(`${chatArchive.id}:B1_TASK_A`)();
    gates.get(`${chatArchive.id}:B1_TASK_B`)();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      (modPromptsByChat.get(chatArchive.id) || []).length,
      modCountBeforeArchive,
      "archived chat must NOT trigger moderator fan-in",
    );

    // 3. Deleting a chat cleans active batches and suppresses moderator fan-in
    const chatDelete = mgr.createChat({ title: "删除不回调验证", defaultCwd: dir });
    await mgr.sendOwnerMessage(chatDelete.id, "[START_BATCH_1]");
    await waitFor(() => gates.has(`${chatDelete.id}:B1_TASK_A`) && gates.has(`${chatDelete.id}:B1_TASK_B`));
    const modCountBeforeDelete = (modPromptsByChat.get(chatDelete.id) || []).length;
    await mgr.deleteChat(chatDelete.id);
    assert.equal([...mgr._activeBatches.values()].filter((e) => e.chatId === chatDelete.id).length, 0);
    gates.get(`${chatDelete.id}:B1_TASK_A`)();
    gates.get(`${chatDelete.id}:B1_TASK_B`)();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      (modPromptsByChat.get(chatDelete.id) || []).length,
      modCountBeforeDelete,
      "deleted chat must NOT trigger moderator fan-in",
    );

    // 4. Aborting ALL workers in a running batch settles to partial_failed without waking moderator
    const chatAbort = mgr.createChat({ title: "全中止不回调验证", defaultCwd: dir });
    await mgr.sendOwnerMessage(chatAbort.id, "[START_BATCH_1]");
    await waitFor(() => gates.has(`${chatAbort.id}:B1_TASK_A`) && gates.has(`${chatAbort.id}:B1_TASK_B`));
    const modCountBeforeAbort = (modPromptsByChat.get(chatAbort.id) || []).length;
    const abortBatch = mgr.getChat(chatAbort.id).activeDispatch;
    for (const t of abortBatch.tasks) {
      await mgr.abortMemberTurn(chatAbort.id, t.memberId, "人工取消该批次", { clearQueue: true });
    }
    await waitFor(() => mgr.getChat(chatAbort.id).activeDispatch.status === "partial_failed");
    const afterAbort = mgr.getChat(chatAbort.id);
    assert.ok(afterAbort.activeDispatch.tasks.every((t) => t.status === "aborted"));
    assert.equal([...mgr._activeBatches.values()].filter((e) => e.chatId === chatAbort.id).length, 0);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      (modPromptsByChat.get(chatAbort.id) || []).length,
      modCountBeforeAbort,
      "fully aborted batch (completed=0, failed=0) must NOT wake moderator",
    );
  } finally {
    for (const release of gates.values()) {
      try {
        release();
      } catch {}
    }
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CollabChatManager persists linkedSession plugin metadata (questionId & sourceMessageId) and forwards them only to the matching linked session", async () => {
  const dir = makeTempDir();
  const sentCalls = [];
  const mockBridge = {
    async sendDirectMessage(sessionId, text, opts) {
      sentCalls.push({ sessionId, text, opts });
      return {
        ok: true,
        channel: opts.channel || "demo_bot",
        bindingId: opts.bindingId || "",
        questionId: opts.questionId || "",
        sentText: text,
        mentions: [],
        sent: {
          chunksSent: 1,
          outgoingIds: ["mk_1"],
          sendResult: { via: opts.questionId ? "calls" : "send" },
        },
      };
    },
  };

  const makeMgr = () =>
    new CollabChatManager({
      rootDir: dir,
      bridge: mockBridge,
      sessionFactory: () => ({
        alive: true,
        conversationId: "conv-linked-peer",
        async sendTurn() {
          return { conversation_id: "conv-linked-peer", response: "已接单处理", workLog: [] };
        },
        async abortTurn() {},
        close() {},
        async closeAndWait() {},
      }),
      logger: { log() {}, warn() {}, error() {} },
    });

  const mgr1 = makeMgr();
  let mgr2 = null;
  try {
    const created = mgr1.createChatFromAutoReply({
      sessionId: "4_550011223344",
      sessionTitle: "研发交流群",
      chatType: "group",
      title: "同伴提问协作排查",
      prompt: "排查接口问题",
      autoReplyOnComplete: true,
      channel: "demo_bot",
      extraMeta: {
        bindingId: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
        botName: "研发助手Bot",
        questionId: "0123456789ab",
        sourceMessageId: "deadbeef000000000000000000000001",
      },
    });

    assert.equal(created.linkedSession?.questionId, "0123456789ab");
    assert.equal(created.linkedSession?.sourceMessageId, "deadbeef000000000000000000000001");
    await mgr1.stop();

    // Reload from disk -> linkedSession plugin metadata must survive persistence
    mgr2 = makeMgr();
    const reloaded = mgr2.getChat(created.id);
    assert.equal(reloaded?.linkedSession?.questionId, "0123456789ab");
    assert.equal(reloaded?.linkedSession?.sourceMessageId, "deadbeef000000000000000000000001");

    // 1. Replying to the linked session forwards questionId & sourceMessageId
    const resSame = await mgr2.sendResultToExternalSession(created.id, { text: "已完成排查并修复" });
    assert.equal(resSame.ok, true);
    assert.equal(resSame.questionId, "0123456789ab");
    assert.equal(resSame.via, "calls");
    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0].opts.questionId, "0123456789ab");
    assert.equal(sentCalls[0].opts.sourceMessageId, "deadbeef000000000000000000000001");

    // 2. Replying to a DIFFERENT sessionId must NOT leak the original chat's questionId/sourceMessageId
    await mgr2.sendResultToExternalSession(created.id, {
      sessionId: "4_9999999999999999",
      text: "同步给其他群的通知",
    });
    assert.equal(sentCalls.length, 2);
    assert.equal(sentCalls[1].opts.questionId, undefined);
    assert.equal(sentCalls[1].opts.sourceMessageId, undefined);
  } finally {
    await mgr1.stop();
    if (mgr2) await mgr2.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CollabChatManager extracts nested channelMeta, refreshes/clears questionId on reuse, and recovers legacy channelHeader via adapter.parseInboundText", async () => {
  const dir = makeTempDir();
  const sentCalls = [];
  let nextVia = "calls";
  let nextSentOverride = "";

  const mockAdapter = {
    parseInboundText(raw) {
      const s = String(raw || "");
      const peer = s.match(/^\[Peer · ([^(#\]]+)\(#([a-f0-9]{6})\) (ask|answer) #([a-f0-9]{12})\]$/i);
      if (peer) {
        return {
          header: s,
          cleanText: "",
          source: { kind: "bot", name: peer[1].trim(), direction: peer[3].toLowerCase(), questionId: peer[4].toLowerCase() },
        };
      }
      const person = s.match(/^\[Person · ([^(\]]+)\(@([^)]+)\)\]$/);
      if (person) {
        return {
          header: s,
          cleanText: "",
          source: { kind: "person", name: person[1].trim(), username: person[2].trim() },
        };
      }
      return { header: "", cleanText: s, source: null };
    },
  };

  const mockBridge = {
    getChannel: (id) => (id === "demo_bot" ? mockAdapter : null),
    async sendDirectMessage(sessionId, text, opts) {
      sentCalls.push({ sessionId, text, opts });
      const actualText = nextSentOverride || text;
      return {
        ok: true,
        channel: opts.channel || "demo_bot",
        sentText: actualText,
        mentions: opts.mentions || [],
        sent: {
          chunksSent: 1,
          outgoingIds: ["mk_reuse"],
          sendResult: { via: nextVia, sentText: actualText },
        },
      };
    },
  };

  const mgr = new CollabChatManager({
    rootDir: dir,
    bridge: mockBridge,
    sessionFactory: () => ({
      alive: true,
      conversationId: "conv-reuse-meta",
      async sendTurn() {
        return { conversation_id: "conv-reuse-meta", response: "处理中", workLog: [] };
      },
      async abortTurn() {},
      close() {},
      async closeAndWait() {},
    }),
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // 1. Nested channelMeta extraction for peer ask
    const opened = mgr.openOrReuseChatFromExternalMessage({
      sessionId: "4_550099887766",
      sessionTitle: "协作测试群",
      chatType: "group",
      channel: "demo_bot",
      auditEntry: {
        id: "aud_ask_1",
        msgId: "msg_ask_1",
        senderId: "bot_patrol",
        senderName: "巡检助手",
        senderType: "BOT",
        cleanText: "排查 502",
      },
      channelMeta: {
        bindingId: "bind_abc",
        botName: "研发助手",
        header: "[Peer · 巡检助手(#aabbcc) ask #111122223333]",
        messageId: "msg_ask_1",
        source: { kind: "bot", name: "巡检助手", direction: "ask", questionId: "111122223333" },
      },
    });
    assert.equal(opened.chat.linkedSession?.bindingId, "bind_abc");
    assert.equal(opened.chat.linkedSession?.botName, "研发助手");
    assert.equal(opened.chat.linkedSession?.questionId, "111122223333");
    assert.equal(opened.chat.linkedSession?.sourceMessageId, "msg_ask_1");
    assert.equal(opened.chat.linkedSession?.channelHeader, "[Peer · 巡检助手(#aabbcc) ask #111122223333]");

    // 2. Reuse with human message -> refreshes lastSenderUserName/channelHeader/sourceMessageId and CLEARS stale questionId
    const reusedHuman = mgr.openOrReuseChatFromExternalMessage({
      sessionId: "4_550099887766",
      targetChatId: opened.chat.id,
      channel: "demo_bot",
      auditEntry: {
        id: "aud_human_2",
        msgId: "msg_human_2",
        senderId: "u_owner",
        senderName: "Alice Chen",
        senderType: "USER",
        senderUserName: "alice.chen",
        cleanText: "补充现象",
      },
      channelMeta: {
        bindingId: "bind_abc",
        header: "[Person · Alice Chen(@alice.chen)]",
        messageId: "msg_human_2",
        source: { kind: "person", name: "Alice Chen", username: "alice.chen" },
      },
    });
    assert.equal(reusedHuman.reused, true);
    assert.equal(reusedHuman.chat.linkedSession?.questionId, undefined);
    assert.equal(reusedHuman.chat.linkedSession?.lastSenderUserName, "alice.chen");
    assert.equal(reusedHuman.chat.linkedSession?.sourceMessageId, "msg_human_2");
    assert.equal(reusedHuman.chat.linkedSession?.channelHeader, "[Person · Alice Chen(@alice.chen)]");

    // 3. Reuse with peer answer -> clears lastSenderUserName and MUST NOT set questionId
    const reusedAnswer = mgr.openOrReuseChatFromExternalMessage({
      sessionId: "4_550099887766",
      targetChatId: opened.chat.id,
      channel: "demo_bot",
      auditEntry: {
        id: "aud_ans_3",
        msgId: "msg_ans_3",
        senderId: "bot_patrol",
        senderName: "巡检助手",
        senderType: "BOT",
        cleanText: "已收到",
      },
      channelMeta: {
        bindingId: "bind_abc",
        header: "[Peer · 巡检助手(#aabbcc) answer #999988887777]",
        messageId: "msg_ans_3",
        source: { kind: "bot", name: "巡检助手", direction: "answer", questionId: "999988887777" },
      },
    });
    assert.equal(reusedAnswer.chat.linkedSession?.questionId, undefined);
    assert.equal(reusedAnswer.chat.linkedSession?.lastSenderUserName, undefined);
    assert.equal(reusedAnswer.chat.linkedSession?.sourceMessageId, "msg_ans_3");

    // 4. Legacy chat without questionId/lastSenderUserName recovers ONLY ask questionId and person username; timeline logs via
    const legacyAnswer = mgr.createChat({
      title: "旧回复群",
      linkedSession: {
        sessionId: "4_550099887766",
        channel: "demo_bot",
        bindingId: "bind_abc",
        lastSenderId: "bot_patrol",
        lastSenderName: "巡检助手",
        lastSenderType: "BOT",
        channelHeader: "[Peer · 巡检助手(#aabbcc) answer #999988887777]",
      },
    });
    nextVia = "send";
    nextSentOverride = "@巡检助手 收到";
    const ansSend = await mgr.sendResultToExternalSession(legacyAnswer.id, { text: "收到", mentionSender: true });
    assert.equal(sentCalls[sentCalls.length - 1].opts.questionId, undefined);
    assert.equal(ansSend.via, "send");
    assert.equal(ansSend.sentText, "@巡检助手 收到");
    assert.match(ansSend.chat.timeline[ansSend.chat.timeline.length - 1].text, /via=send/);

    const legacyPerson = mgr.createChat({
      title: "旧人类群",
      linkedSession: {
        sessionId: "4_550099887766",
        channel: "demo_bot",
        bindingId: "bind_abc",
        lastSenderId: "u_owner",
        lastSenderName: "Alice Chen",
        lastSenderType: "USER",
        channelHeader: "[Person · Alice Chen(@alice.chen)]",
      },
    });
    nextSentOverride = "@alice.chen 完成";
    await mgr.sendResultToExternalSession(legacyPerson.id, { text: "完成", mentionSender: true });
    assert.equal(sentCalls[sentCalls.length - 1].opts.mentions[0].username, "alice.chen");
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CollabChatManager cross-module contracts: persistChatById, listChats({ includeTimeline: false }), getRawChatsForSearch, and fullOutput stripping", async () => {
  const dir = makeTempDir();
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: () => ({
      alive: true,
      conversationId: "conv-contract",
      async sendTurn() {
        return {
          conversation_id: "conv-contract",
          response: "完成检查",
          workLog: [
            {
              id: "wl_1",
              kind: "tool",
              toolName: "run_command",
              rawCommand: "npm test",
              state: "done",
              outputPreview: "pass 1",
              fullOutput: "VERY_LONG_FULL_OUTPUT_".repeat(200),
            },
          ],
        };
      },
      async abortTurn() {},
      close() {},
      async closeAndWait() {},
    }),
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const c1 = mgr.createChat({ title: "契约对话A", defaultCwd: dir });
    const c2 = mgr.createChat({ title: "契约对话B", defaultCwd: dir });
    await mgr.sendOwnerMessage(c1.id, "跑个命令看看");

    // 1. _formatChatForApi strips fullOutput from timeline workLog while keeping outputPreview
    const fullApi = mgr.getChat(c1.id);
    const memberMsg = fullApi.timeline.find((m) => m.kind === "member");
    assert.ok(memberMsg?.workLog?.length >= 1);
    assert.equal(memberMsg.workLog[0].outputPreview, "pass 1");
    assert.equal(memberMsg.workLog[0].fullOutput, "");

    // 2. listChats({ includeTimeline: false }) returns lightweight _summary contract
    const summaries = mgr.listChats({ includeArchived: true, includeTimeline: false });
    const sum1 = summaries.find((s) => s.id === c1.id);
    assert.equal(sum1._summary, true);
    assert.deepEqual(sum1.timeline, []);
    assert.equal(sum1.timelineCount, fullApi.timeline.length);
    assert.equal(sum1.title, "契约对话A");
    assert.equal(sum1.archived, false);
    assert.equal(sum1.cwd, dir);
    assert.ok(Array.isArray(sum1.members) && sum1.members.length >= 1);
    assert.ok(sum1.lastMessagePreview?.text);

    // 3. getRawChatsForSearch returns raw chats with live busy boolean and timeline intact
    const rawForSearch = mgr.getRawChatsForSearch({ includeArchived: true });
    assert.equal(rawForSearch.length, 2);
    const raw1 = rawForSearch.find((x) => x.id === c1.id);
    assert.equal(raw1.timeline.length, fullApi.timeline.length);
    assert.equal(raw1.busy, false);

    // 4. persistChatById writes only target chat without rewriting untouched sibling chat file
    const file2 = mgr.getChatFilePath(c2.id);
    const pastDate = new Date("2025-03-01T00:00:00.000Z");
    fs.utimesSync(file2, pastDate, pastDate);
    const stat2Before = fs.statSync(file2);

    mgr.getRawChat(c1.id).title = "契约对话A-单聊刷盘";
    assert.equal(mgr.persistChatById(c1.id, { urgent: false }), true);
    await mgr.chatStore.flush(c1.id);

    const stat2After = fs.statSync(file2);
    assert.equal(stat2After.mtimeMs, stat2Before.mtimeMs, "persistChatById must never touch sibling chat files");
    assert.equal(mgr.chatStore.readChatFile(c1.id)?.title, "契约对话A-单聊刷盘");
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("CollabChatManager supports pinned/unpinned persistence, deterministic sorting, and archive auto-unpin", async () => {
  const dir = makeTempDir("wb-collab-pin-");
  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createFakeSessionFactory(async () => "ok"),
    logger: { log() {}, warn() {}, error() {} },
  });

  let mgr2 = null;
  try {
    const c1 = mgr1.createChat({ title: "最早对话", defaultCwd: dir });
    const c2 = mgr1.createChat({ title: "中间对话", defaultCwd: dir });
    const c3 = mgr1.createChat({ title: "最新对话", defaultCwd: dir });

    // Set deterministic distinct updatedAt values so chronological order is [c3, c2, c1]
    mgr1.getRawChat(c1.id).updatedAt = 1000;
    mgr1.getRawChat(c2.id).updatedAt = 2000;
    mgr1.getRawChat(c3.id).updatedAt = 3000;
    mgr1.persistChatById(c1.id, { urgent: true });
    mgr1.persistChatById(c2.id, { urgent: true });
    mgr1.persistChatById(c3.id, { urgent: true });

    // Defaults: pinned=false, pinnedAt=0 on both full and summary serialization
    assert.equal(c1.pinned, false);
    assert.equal(c1.pinnedAt, 0);
    assert.deepEqual(
      mgr1.listChats({ includeArchived: true }).map((c) => c.id),
      [c3.id, c2.id, c1.id],
    );
    const sumDefault = mgr1.listChats({ includeArchived: true, includeTimeline: false });
    assert.equal(sumDefault[0].pinned, false);
    assert.equal(sumDefault[0].pinnedAt, 0);

    // Pin c1 (oldest) -> moves to top while keeping original updatedAt
    const pinned1 = mgr1.updateChat(c1.id, { pinned: true });
    assert.equal(pinned1.pinned, true);
    assert.ok(Number.isInteger(pinned1.pinnedAt) && pinned1.pinnedAt > 0);
    assert.equal(pinned1.updatedAt, 1000, "pin-only patch must preserve chat.updatedAt");
    assert.deepEqual(
      mgr1.listChats({ includeArchived: true }).map((c) => c.id),
      [c1.id, c3.id, c2.id],
    );

    // Re-pinning already pinned chat keeps positive integer pinnedAt
    const repinned1 = mgr1.updateChat(c1.id, { pinned: true });
    assert.equal(repinned1.pinned, true);
    assert.equal(repinned1.pinnedAt, pinned1.pinnedAt);

    // Pin c2 slightly later -> order becomes [c2, c1, c3]
    await new Promise((r) => setTimeout(r, 10));
    const pinned2 = mgr1.updateChat(c2.id, { pinned: true });
    assert.equal(pinned2.pinned, true);
    assert.ok(pinned2.pinnedAt > pinned1.pinnedAt);
    assert.deepEqual(
      mgr1.listChats({ includeArchived: true }).map((c) => c.id),
      [c2.id, c1.id, c3.id],
    );
    assert.deepEqual(
      mgr1.listChats({ includeArchived: true, includeTimeline: false }).map((c) => c.id),
      [c2.id, c1.id, c3.id],
    );

    // Reload from disk preserves pinned, pinnedAt, and order
    await mgr1.stop();
    mgr2 = new CollabChatManager({
      rootDir: dir,
      sessionFactory: createFakeSessionFactory(async () => "ok"),
      logger: { log() {}, warn() {}, error() {} },
    });
    const reloadedList = mgr2.listChats({ includeArchived: true });
    assert.deepEqual(
      reloadedList.map((c) => c.id),
      [c2.id, c1.id, c3.id],
    );
    assert.equal(reloadedList[0].pinned, true);
    assert.equal(reloadedList[0].pinnedAt, pinned2.pinnedAt);
    assert.equal(reloadedList[1].pinned, true);
    assert.equal(reloadedList[1].pinnedAt, pinned1.pinnedAt);
    assert.equal(reloadedList[2].pinned, false);
    assert.equal(reloadedList[2].pinnedAt, 0);

    // Unpin c1 -> returns to bottom below c3 (since updatedAt=1000 < 3000)
    const unpinned1 = mgr2.updateChat(c1.id, { pinned: false });
    assert.equal(unpinned1.pinned, false);
    assert.equal(unpinned1.pinnedAt, 0);
    assert.deepEqual(
      mgr2.listChats({ includeArchived: true }).map((c) => c.id),
      [c2.id, c3.id, c1.id],
    );

    // Archiving pinned c2 automatically clears pinned & pinnedAt
    const archived2 = mgr2.updateChat(c2.id, { status: "archived" });
    assert.equal(archived2.status, "archived");
    assert.equal(archived2.pinned, false);
    assert.equal(archived2.pinnedAt, 0);

    // Attempting to pin an archived chat (or simultaneously archive + pin) keeps pinned=false
    const stillArchived = mgr2.updateChat(c2.id, { pinned: true });
    assert.equal(stillArchived.pinned, false);
    assert.equal(stillArchived.pinnedAt, 0);

    const archivedWithPin = mgr2.updateChat(c3.id, { status: "archived", pinned: true });
    assert.equal(archivedWithPin.status, "archived");
    assert.equal(archivedWithPin.pinned, false);
    assert.equal(archivedWithPin.pinnedAt, 0);

    // Corrupted archived file on disk with pinned=true normalizes to pinned=false on load
    const rawFile = mgr2.chatStore.readChatFile(c2.id);
    rawFile.pinned = true;
    rawFile.pinnedAt = 99999;
    mgr2.chatStore.saveChat(rawFile);
    await mgr2.stop();
    const mgr3 = new CollabChatManager({
      rootDir: dir,
      sessionFactory: createFakeSessionFactory(async () => "ok"),
      logger: { log() {}, warn() {}, error() {} },
    });
    try {
      const normArchived = mgr3.getChat(c2.id);
      assert.equal(normArchived.status, "archived");
      assert.equal(normArchived.pinned, false);
      assert.equal(normArchived.pinnedAt, 0);
    } finally {
      await mgr3.stop();
    }
    mgr2 = null;
  } finally {
    if (mgr2) await mgr2.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Admin REST API PATCH /api/chats/:id pinned/archive contract and GET /api/chats?summary=1 cache fingerprint invalidation", async () => {
  const dir = makeTempDir("wb-admin-pin-cache-");
  const cfgPath = path.join(dir, "config.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ collab: {} }));

  const admin = createAdminServer({
    rootDir: dir,
    configPath: cfgPath,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    chatSessionFactory: createFakeSessionFactory(async () => "ok"),
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    await admin.start();
    const port = admin.server.address().port;
    const base = `http://127.0.0.1:${port}`;

    const createdA = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "对话A", defaultCwd: dir }),
      })
    ).json();
    const createdB = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "对话B", defaultCwd: dir }),
      })
    ).json();
    assert.equal(createdA.ok, true);
    assert.equal(createdB.ok, true);
    assert.equal(createdA.chat.pinned, false);
    assert.equal(createdA.chat.pinnedAt, 0);

    const idA = createdA.chat.id;
    const idB = createdB.chat.id;
    admin.collabChats.getRawChat(idA).updatedAt = 1000;
    admin.collabChats.getRawChat(idB).updatedAt = 2000;

    // 1. GET /api/chats?summary=1 & GET /api/chats & GET /api/chats/:id all include pinned & pinnedAt
    const sum1Res = await fetch(`${base}/api/chats?summary=1`);
    assert.equal(sum1Res.status, 200);
    const etag1 = sum1Res.headers.get("etag");
    assert.ok(etag1, "summary endpoint must return ETag");
    const sum1 = await sum1Res.json();
    assert.deepEqual(
      sum1.chats.map((c) => c.id),
      [idB, idA],
    );
    assert.equal(sum1.chats[0].pinned, false);
    assert.equal(sum1.chats[0].pinnedAt, 0);

    const fullRes = await (await fetch(`${base}/api/chats`)).json();
    assert.equal(fullRes.chats[0].pinned, false);
    assert.equal(fullRes.chats[0].pinnedAt, 0);

    const singleRes = await (await fetch(`${base}/api/chats/${encodeURIComponent(idA)}`)).json();
    assert.equal(singleRes.chat.pinned, false);
    assert.equal(singleRes.chat.pinnedAt, 0);

    // Unchanged request returns 304
    const notMod = await fetch(`${base}/api/chats?summary=1`, { headers: { "If-None-Match": etag1 } });
    assert.equal(notMod.status, 304);

    // 2. PATCH pinned: true updates chat, reorders summary list, and penetrates ETag cache immediately
    const patchPin = await (
      await fetch(`${base}/api/chats/${encodeURIComponent(idA)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: true }),
      })
    ).json();
    assert.equal(patchPin.ok, true);
    assert.equal(patchPin.chat.pinned, true);
    assert.ok(Number.isInteger(patchPin.chat.pinnedAt) && patchPin.chat.pinnedAt > 0);

    const sumAfterPinRes = await fetch(`${base}/api/chats?summary=1`, { headers: { "If-None-Match": etag1 } });
    assert.equal(sumAfterPinRes.status, 200, "pin mutation must invalidate summary cache");
    const etagAfterPin = sumAfterPinRes.headers.get("etag");
    assert.notEqual(etagAfterPin, etag1);
    const sumAfterPin = await sumAfterPinRes.json();
    assert.deepEqual(
      sumAfterPin.chats.map((c) => c.id),
      [idA, idB],
    );
    assert.equal(sumAfterPin.chats[0].pinned, true);
    assert.equal(sumAfterPin.chats[0].pinnedAt, patchPin.chat.pinnedAt);

    // 3. PATCH status: archived clears pinned and penetrates cache immediately
    const patchArchive = await (
      await fetch(`${base}/api/chats/${encodeURIComponent(idA)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "archived" }),
      })
    ).json();
    assert.equal(patchArchive.ok, true);
    assert.equal(patchArchive.chat.status, "archived");
    assert.equal(patchArchive.chat.pinned, false);
    assert.equal(patchArchive.chat.pinnedAt, 0);

    const sumAfterArchRes = await fetch(`${base}/api/chats?summary=1`, {
      headers: { "If-None-Match": etagAfterPin },
    });
    assert.equal(sumAfterArchRes.status, 200, "archive mutation must invalidate summary cache");
    let latestEtag = sumAfterArchRes.headers.get("etag");
    const sumAfterArch = await sumAfterArchRes.json();
    const archSummary = sumAfterArch.chats.find((c) => c.id === idA);
    assert.equal(archSummary.status, "archived");
    assert.equal(archSummary.archived, true);
    assert.equal(archSummary.pinned, false);
    assert.equal(archSummary.pinnedAt, 0);

    // 4. Direct in-memory metadata mutations (pinned, title, status, workspaceId, unreadCount)
    // must still penetrate computeLiveChatsFingerprint() without needing chatsRev bump
    const rawB = admin.collabChats.getRawChat(idB);
    const mutations = [
      { label: "pinned", apply: () => { rawB.pinned = true; rawB.pinnedAt = 77777; }, verify: (c) => assert.equal(c.pinned, true) },
      { label: "title", apply: () => { rawB.title = "直接修改标题"; }, verify: (c) => assert.equal(c.title, "直接修改标题") },
      { label: "workspaceId", apply: () => { rawB.workspaceId = "ws_custom_1"; }, verify: (c) => assert.equal(c.workspaceId, "ws_custom_1") },
      { label: "unreadCount", apply: () => { rawB.unreadCount = 4; }, verify: (c) => assert.equal(c.unreadCount, 4) },
      { label: "status", apply: () => { rawB.status = "archived"; }, verify: (c) => assert.equal(c.status, "archived") },
    ];
    for (const m of mutations) {
      m.apply();
      const resp = await fetch(`${base}/api/chats?summary=1`, { headers: { "If-None-Match": latestEtag } });
      assert.equal(resp.status, 200, `direct ${m.label} mutation must penetrate summary cache`);
      const nextEtag = resp.headers.get("etag");
      assert.notEqual(nextEtag, latestEtag);
      latestEtag = nextEtag;
      const body = await resp.json();
      const target = body.chats.find((c) => c.id === idB);
      m.verify(target);
    }

    // 5. Static index.html injects ?v=<mtime> cache-buster for /sidebar-context-menu.js
    const indexHtml = await (await fetch(`${base}/?unbundled=1`)).text();
    assert.match(indexHtml, /src="\/sidebar-context-menu\.js\?v=\d+"/);
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Continuous 10+ allocate_roles waves, batch fan-in callbacks & handoffs are never blocked even with legacy autoHandoffCap", async () => {
  const dir = makeTempDir("wb-no-handoff-cap-");
  const chatsDir = path.join(dir, "state", "chats");
  fs.mkdirSync(chatsDir, { recursive: true });
  // Pre-seed legacy persisted chat JSON carrying stale autoHandoffCap=2 and autoHandoffChainCount=8
  fs.writeFileSync(
    path.join(chatsDir, "chat_legacy_cap.json"),
    JSON.stringify({
      id: "chat_legacy_cap",
      title: "多波次并行不拦截回归",
      status: "active",
      defaultCwd: dir,
      autoHandoffCap: 2,
      autoHandoffChainCount: 8,
      createdAt: Date.now() - 10000,
      updatedAt: Date.now() - 5000,
      members: [
        { id: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理", builtin: true, engine: "agy", status: "idle" },
      ],
      timeline: [],
      resources: [],
    }),
  );

  let waveCount = 0;
  let postWaveHandoffs = 0;
  const fanInBatches = [];

  const sessionFactory = createFakeSessionFactory(async ({ role, prompt }) => {
    const ownCmd = prompt.split("=== 来自").pop() || prompt;
    if (role === "moderator") {
      const fanInMatch = ownCmd.match(/\[并行分工批次汇总：([^\]]+)\]/);
      if (fanInMatch) fanInBatches.push(fanInMatch[1]);

      if (waveCount < 6) {
        waveCount += 1;
        return `启动第 ${waveCount} 波并行分工。\n\`\`\`group-actions\n[{"type":"allocate_roles","planTitle":"Wave ${waveCount} · 双路并行验证","notifyOnAllDone":true,"workers":[{"role":"dev","label":"研发·后端","specialty":"后端","ownedPaths":["src/a.mjs"],"task":"执行 Wave ${waveCount} 后端任务"},{"role":"qa","label":"测试·验收","specialty":"验收","ownedPaths":["test/a.test.mjs"],"task":"执行 Wave ${waveCount} 验收任务"}]}]\n\`\`\``;
      }
      if (postWaveHandoffs < 4) {
        postWaveHandoffs += 1;
        return `继续收尾交接 #${postWaveHandoffs}。\n\`\`\`group-actions\n[{"type":"handoff","target":"研发·后端","message":"收尾核查 #${postWaveHandoffs}"}]\n\`\`\``;
      }
      return "全部 6 波并行分配、批次汇总与 4 次连续交接已顺利收口。";
    }
    if (role === "dev" && ownCmd.includes("收尾核查")) {
      postWaveHandoffs += 1;
      return `收尾核查完成，回传主管理 #${postWaveHandoffs}。\n\`\`\`group-actions\n[{"type":"handoff","target":"主管理","message":"收尾回报 #${postWaveHandoffs}"}]\n\`\`\``;
    }
    return `已完成 ${role} 任务`;
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { autoHandoffCap: 8 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // Also verify updateChat with legacy autoHandoffCap silently ignores it
    mgr.updateChat("chat_legacy_cap", { autoHandoffCap: 2 });
    const rawBefore = mgr.getRawChat("chat_legacy_cap");
    assert.equal(rawBefore.autoHandoffCap, undefined);
    assert.equal(rawBefore.autoHandoffChainCount, undefined);

    await mgr.sendOwnerMessage("chat_legacy_cap", "开始 6 波并行分工与连续接力");
    await waitFor(() => {
      const latest = mgr.getChat("chat_legacy_cap");
      return latest.timeline.some((e) => e.text.includes("全部 6 波并行分配、批次汇总与 4 次连续交接已顺利收口"));
    }, 15000);

    const latest = mgr.getChat("chat_legacy_cap");
    assert.equal(waveCount, 6, "all 6 allocate_roles waves must execute");
    assert.equal(fanInBatches.length, 6, "all 6 batch fan-in callbacks must wake moderator");
    assert.equal(postWaveHandoffs, 4, "all 4 post-wave handoffs must execute (16 total auto-hops)");
    assert.equal(
      latest.timeline.some((e) => e.kind === "system" && (e.text.includes("连续自动角色接力已达到上限") || e.sender?.label === "防循环护栏")),
      false,
      "must never emit handoff cap guardrail warnings",
    );
    const allActions = latest.timeline.flatMap((e) => (Array.isArray(e.actions) ? e.actions : []));
    assert.equal(allActions.some((a) => a.guardrailPaused), false);
    const allocActions = allActions.filter((a) => a.type === "allocate_roles");
    assert.equal(allocActions.length, 6);
    assert.ok(allocActions.every((a) => a.ok === true));
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("dispatcher_precheck attaches to existing chat via moderator MR mention or specific branch, picks repo-matched dev, skips round increment & avoids bootstrap double-wake, and reuses existing binding", async () => {
  const dir = makeTempDir("wb-precheck-test-");
  const gatewayListeners = new Set();
  const reviewerA = { name: "Reviewer-A·Agent", id: "rev_a_2001" };

  const mockGateway = {
    config: {
      defaultGroupSessionId: "4_review_group",
      defaultAutoMerge: true,
      autoAttachFromDispatcher: true,
      dispatcherBotName: "ReviewDispatcher",
      reviewers: [reviewerA],
    },
    setBindingsProvider() {},
    setChatMatcher() {},
    onEvent(fn) {
      gatewayListeners.add(fn);
      return () => gatewayListeners.delete(fn);
    },
    emit(ev) {
      for (const fn of gatewayListeners) fn(ev);
    },
    buildReviewerOrder() {
      return [{ ...reviewerA }];
    },
    resolveReviewerSpec(id) {
      return id === reviewerA.id || id === reviewerA.name ? { ...reviewerA } : null;
    },
    fetchMrDetail: async (_repoId, mrId) => ({
      repoName: "demo-server",
      title: `fix: precheck item ${mrId}`,
      sourceBranch: mrId === "888" ? "fix/branch-match-99" : "fix/walkthrough-1214",
      targetBranch: "release_1214",
      state: "open",
    }),
    fetchMrCheckpoints: async () => ({
      allPass: false,
      approvedUsers: [],
      checkpoints: [],
    }),
    // Return 2 pending AI comments during bootstrap to prove skipInitialHygiene prevents double-waking dev!
    fetchPendingAiComments: async () => [
      { noteId: "n1", filePath: "src/a.ts", body: "nit: style" },
      { noteId: "n2", filePath: "src/b.ts", body: "nit: naming" },
    ],
    stop() {},
  };

  const devPrompts = [];
  const sessionFactory = createFakeSessionFactory(async ({ role, memberId, prompt }) => {
    if (role === "dev") {
      devPrompts.push({ memberId, prompt });
      return "已核查并清零全部 2 条待确认智能评审评论。";
    }
    return "收到";
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });
  mgr.attach({ codeReviewGateway: mockGateway });

  try {
    // Chat 1: Moderator (not dev!) mentions demo-server !521; has two devs (other-repo vs demo-server)
    const chatMod = mgr.createChat({
      title: "引导流程修复",
      defaultCwd: "/tmp/workspace/demo-server",
    });
    const rawChatMod = mgr.getRawChat(chatMod.id);
    const devOther = mgr._addAgyMemberSync(rawChatMod, {
      role: "dev",
      label: "研发·前端",
      cwd: "/tmp/workspace/other-repo",
      repoPath: "/tmp/workspace/other-repo",
    });
    const devTarget = mgr._addAgyMemberSync(rawChatMod, {
      role: "dev",
      label: "研发·后端",
      cwd: "/tmp/workspace/demo-server",
      repoPath: "/tmp/workspace/demo-server",
    });
    const modMember = rawChatMod.members.find((m) => m.role === "moderator");
    mgr._appendTimeline(rawChatMod, {
      kind: "member",
      sender: { memberId: modMember.id, role: "moderator", label: modMember.label, roleTag: "主管理" },
      text: "请跟进 demo-server !521 的发布准备。",
    });

    // Chat 2: Matches by specific worktree.branch ("fix/branch-match-99"), no !888 mention in timeline
    const chatBranch = mgr.createChat({
      title: "分支匹配测试",
      defaultCwd: "/tmp/workspace/demo-server",
    });
    const rawChatBranch = mgr.getRawChat(chatBranch.id);
    rawChatBranch.worktree = {
      repoPath: "/tmp/workspace/demo-server",
      worktreePath: "/tmp/worktrees/demo-server-888",
      branch: "fix/branch-match-99",
      owned: false,
    };
    const devBranch = mgr._addAgyMemberSync(rawChatBranch, {
      role: "dev",
      label: "研发·分支",
      cwd: "/tmp/worktrees/demo-server-888",
      repoPath: "/tmp/workspace/demo-server",
    });

    // Chat 3: Generic branch ("main") must NOT be matched by branch fallback
    const chatMain = mgr.createChat({
      title: "主分支日常",
      defaultCwd: "/tmp/workspace/demo-server",
    });
    mgr.getRawChat(chatMain.id).worktree = {
      repoPath: "/tmp/workspace/demo-server",
      worktreePath: "/tmp/workspace/demo-server",
      branch: "main",
      owned: false,
    };

    // Generic branch must return null
    assert.equal(
      mgr.findMatchingMrChat({
        repoId: "470110",
        mrId: "999",
        repoName: "demo-server",
        sourceBranch: "main",
      }),
      null,
    );

    // 1. Emit dispatcher_precheck (existing=false) for !521 -> attaches to chatMod, pairs with devTarget (not devOther), wakes dev ONCE
    mockGateway.emit({
      type: "dispatcher_precheck",
      existing: false,
      mrKey: "mr_470110_521",
      precheck: {
        repoId: "470110",
        mrId: "521",
        repoName: "demo-server",
        mrUrl: "https://git.example.com/demo-server/-/merge_requests?mrId=521&repoId=470110",
        title: "fix: precheck item 521",
        sourceBranch: "fix/walkthrough-1214",
        targetBranch: "release_1214",
      },
      prefetchedDetail: {
        repoName: "demo-server",
        title: "fix: precheck item 521",
        sourceBranch: "fix/walkthrough-1214",
        targetBranch: "release_1214",
        state: "open",
      },
      dedupIds: ["bot-pre-521"],
      msg: {
        sessionId: "4_review_group",
        senderName: "ReviewDispatcher",
        text: "目前有 2 条待确认智能评审意见（status=3），按前置门控规则暂未派发评审，清零后后续巡检会自动派发。",
      },
    });

    await waitFor(() => devPrompts.length >= 1);
    // Allow async _bootstrapMrMember to settle and verify it does NOT double-wake dev
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(mgr.listChats().length, 3, "must reuse existing chat instead of creating a 4th chat");
    const updatedModChat = mgr.getRawChat(chatMod.id);
    const mrMember521 = updatedModChat.members.find((m) => m.role === "mr_review" && m.mr?.mrId === "521");
    assert.ok(mrMember521, "MR评审 member must be attached to chatMod");
    assert.equal(mrMember521.pairedDevMemberId, devTarget.id, "must pair with repo-matched dev");
    assert.notEqual(mrMember521.pairedDevMemberId, devOther.id);
    assert.equal(mrMember521.mr.currentReviewer, null);
    assert.equal(mrMember521.mr.round, 0, "skipRoundIncrement must keep round at 0");
    assert.equal(mrMember521.mr.lastNotifiedPendingAiSig, "n1,n2", "bootstrap still records pending AI sig");
    assert.equal(devPrompts.length, 1, "dev must be woken exactly once without bootstrap double-wake");
    assert.equal(devPrompts[0].memberId, devTarget.id);
    assert.ok(devPrompts[0].prompt.includes("前置门控"));
    assert.ok(devPrompts[0].prompt.includes("无需向不存在的评审人"));
    assert.ok(
      updatedModChat.timeline.some((e) => String(e.subtitle || "").includes("前置检查反馈")),
      "timeline subtitle must indicate precheck feedback",
    );

    // 2. Emit dispatcher_precheck (existing=false) for !888 with specific sourceBranch -> attaches to chatBranch
    mockGateway.emit({
      type: "dispatcher_precheck",
      existing: false,
      mrKey: "mr_470110_888",
      precheck: {
        repoId: "470110",
        mrId: "888",
        repoName: "demo-server",
        mrUrl: "https://git.example.com/demo-server/-/merge_requests?mrId=888&repoId=470110",
        title: "fix: branch match 888",
        sourceBranch: "fix/branch-match-99",
        targetBranch: "release_1214",
      },
      prefetchedDetail: {
        repoName: "demo-server",
        title: "fix: branch match 888",
        sourceBranch: "fix/branch-match-99",
        targetBranch: "release_1214",
        state: "open",
      },
      dedupIds: ["bot-pre-888"],
      msg: {
        sessionId: "4_review_group",
        senderName: "ReviewDispatcher",
        text: "存在合并冲突，暂未派发评审，请先解决冲突。",
      },
    });

    await waitFor(() => devPrompts.length >= 2);
    assert.equal(mgr.listChats().length, 3, "branch match must reuse chatBranch");
    assert.ok(mgr.getRawChat(chatBranch.id).members.some((m) => m.role === "mr_review" && m.mr?.mrId === "888"));
    assert.equal(devPrompts[1].memberId, devBranch.id);

    // 3. Emit dispatcher_precheck (existing=true) on bound !521 -> reuses existing MR评审 without overwriting currentReviewer
    mgr._bindAssignedReviewerOnMember(mrMember521, reviewerA);
    const memberCountBefore = updatedModChat.members.length;
    mockGateway.emit({
      type: "dispatcher_precheck",
      existing: true,
      chatId: chatMod.id,
      memberId: mrMember521.id,
      mrKey: "mr_470110_521",
      dedupIds: ["bot-pre-521-followup"],
      msg: {
        sessionId: "4_review_group",
        senderName: "ReviewDispatcher",
        text: "检测到新的合并冲突，请先修复后再复审。",
      },
    });

    await waitFor(() => devPrompts.length >= 3);
    assert.equal(updatedModChat.members.length, memberCountBefore, "must not duplicate MR评审 member");
    assert.equal(mrMember521.mr.currentReviewer?.id, reviewerA.id, "must preserve existing currentReviewer");
    assert.ok(mrMember521.mr.sentGroupMsgIds.includes("bot-pre-521-followup"));
    assert.equal(mrMember521.mr.round, 0, "skipRoundIncrement must preserve round");
    assert.equal(devPrompts[2].memberId, devTarget.id);
  } finally {
    mockGateway.stop();
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("create_automation supports multi-once/cron/interval persistence, cross-role & normalized dedup, restart reload, permissions, veto/nested/external blocks, missedAutomation repair, and schedule tool hint", async (t) => {
  const dir = makeTempDir("wb-create-auto-test-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const autoFile = path.join(dir, "state", "automations.json");
  const automationStore = new AutomationStore({
    filePath: autoFile,
    logger: { log() {}, warn() {}, error() {} },
  });

  const futureIso1 = new Date(Date.now() + 2 * 3_600_000).toISOString();
  const futureIso2 = new Date(Date.now() + 26 * 3_600_000).toISOString();
  let repairAttempts = 0;
  let resumePromptSeen = "";

  const sessionFactory = createFakeSessionFactory(async ({ role, prompt }) => {
    const currentPrompt = prompt.split("=== 来自「").pop() || prompt;
    if (currentPrompt.includes("恢复会话检查提示词")) {
      resumePromptSeen = prompt;
      return "已收到。";
    }
    if (currentPrompt.includes("创建两天一次性任务")) {
      return [
        "准备保存两天的一次性提醒。",
        "```group-actions",
        JSON.stringify([
          { type: "create_automation", name: "周报提醒1", prompt: "汇总周报", scheduleType: "once", runAt: futureIso1 },
          { type: "create_automation", name: "周报提醒2", prompt: "汇总周报", scheduleType: "once", runAt: futureIso2 },
        ]),
        "```",
      ].join("\n");
    }
    if (currentPrompt.includes("同回复与跨角色规范化去重")) {
      return [
        "已提交间隔巡检。",
        "```group-actions",
        JSON.stringify(
          role === "moderator"
            ? [
                { type: "create_automation", name: "接口健康巡检", prompt: "检查接口", scheduleType: "interval", intervalMinutes: 5 },
                { type: "create_automation", name: "接口健康巡检", prompt: "检查接口", scheduleType: "interval", intervalMinutes: " 5 " },
              ]
            : [
                { type: "create_automation", name: "接口健康巡检", prompt: "检查接口", scheduleType: "interval", intervalMinutes: "5" },
              ],
        ),
        "```",
      ].join("\n");
    }
    if (
      currentPrompt.includes("不要给我创建任何定时任务") ||
      currentPrompt.includes("别替我建任何定时任务") ||
      currentPrompt.includes("先不要在 App 里给我新建定时任务")
    ) {
      return [
        "好的，已为您创建。",
        "```group-actions",
        JSON.stringify([
          { type: "create_automation", name: "违规任务", prompt: "不应落盘", scheduleType: "interval", intervalMinutes: 10 },
        ]),
        "```",
      ].join("\n");
    }
    if (currentPrompt.includes("不要用会话计时器，帮我创建一个每天 9 点的定时任务")) {
      return [
        "好的，使用 App 定时任务。",
        "```group-actions",
        JSON.stringify([
          { type: "create_automation", name: "每日晨检", prompt: "检查日报", scheduleType: "cron", cronExpr: "0 9 * * *" },
        ]),
        "```",
      ].join("\n");
    }
    if (currentPrompt.includes("不要创建重复任务，帮我创建一个每天 9 点的定时任务")) {
      return [
        "好的，为您安排。",
        "```group-actions",
        JSON.stringify([
          { type: "create_automation", name: "每日构建巡检", prompt: "检查构建", scheduleType: "cron", cronExpr: "0 9 * * *" },
        ]),
        "```",
      ].join("\n");
    }
    if (currentPrompt.includes("触发非法间隔与布尔校验")) {
      return [
        "已为您全部创建成功！",
        "```group-actions",
        JSON.stringify([
          { type: "create_automation", name: "坏间隔1", prompt: "p", scheduleType: "interval", intervalMinutes: "5.0" },
          { type: "create_automation", name: "坏间隔2", prompt: "p", scheduleType: "interval", intervalMinutes: "0x5" },
          { type: "create_automation", name: "坏间隔3", prompt: "p", scheduleType: "interval", intervalMinutes: "1e2" },
          { type: "create_automation", name: "坏间隔4", prompt: "p", scheduleType: "interval", intervalMinutes: "+5" },
          { type: "create_automation", name: "坏间隔5", prompt: "p", scheduleType: "interval", intervalMinutes: true },
          { type: "create_automation", name: "坏间隔6", prompt: "p", scheduleType: "interval", intervalMinutes: [5] },
          { type: "create_automation", name: "坏布尔", prompt: "p", scheduleType: "interval", intervalMinutes: 5, enabled: "false" },
          { type: "create_automation", name: "坏日期", prompt: "p", scheduleType: "once", runAt: "2026-02-30T09:00:00+08:00" },
        ]),
        "```",
      ].join("\n");
    }
    if (currentPrompt.includes("触发安全模式越权测试")) {
      return [
        "已创建。",
        "```group-actions",
        JSON.stringify([
          { type: "create_automation", name: "越权full", prompt: "p", scheduleType: "interval", intervalMinutes: 5, permissionMode: "full_auto" },
          { type: "create_automation", name: "越权cwd", prompt: "p", scheduleType: "interval", intervalMinutes: 5, cwd: "/etc" },
          { type: "create_automation", name: "越权ws", prompt: "p", scheduleType: "interval", intervalMinutes: 5, workspaceId: "ws_other" },
        ]),
        "```",
      ].join("\n");
    }
    if (currentPrompt.includes("触发只读或规划拦截")) {
      return [
        "已创建。",
        "```group-actions",
        JSON.stringify([
          { type: "create_automation", name: "受限任务", prompt: "p", scheduleType: "interval", intervalMinutes: 5 },
        ]),
        "```",
      ].join("\n");
    }
    if (currentPrompt.includes("每天 9 点检查构建是否失败的定时任务") || prompt.includes("每天 9 点检查构建是否失败的定时任务")) {
      if (currentPrompt.includes("系统完工自检续跑指令") || currentPrompt.includes("每天 9 点检查构建是否失败的定时任务")) {
        repairAttempts += 1;
        if (repairAttempts === 1) {
          return "已为您创建每天 9 点检查构建是否失败的定时任务。";
        }
        return [
          "已补交定时任务。",
          "```group-actions",
          JSON.stringify([
            { type: "create_automation", name: "检查构建是否失败", prompt: "检查构建状态", scheduleType: "cron", cronExpr: "0 9 * * *" },
          ]),
          "```",
        ].join("\n");
      }
    }
    if (currentPrompt.includes("排查未完成任务的定时任务") || currentPrompt.includes("原任务（来自「我」）：帮我创建一个排查未完成任务的定时任务")) {
      return "已创建「排查未完成任务」定时任务。";
    }
    if (currentPrompt.includes("误用会话计时器")) {
      return {
        response: "我先设置了一个 5 分钟计时器。",
        workLog: [{ kind: "tool", toolName: "schedule", state: "done", label: "schedule" }],
      };
    }
    if (currentPrompt.includes("执行时尝试嵌套创建") || currentPrompt.includes("外部入站尝试创建")) {
      return [
        "已尝试创建。",
        "```group-actions",
        JSON.stringify([
          { type: "create_automation", name: "非直接指令任务", prompt: "不应创建", scheduleType: "interval", intervalMinutes: 5 },
        ]),
        "```",
      ].join("\n");
    }
    return "收到";
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    automationStore,
    sessionFactory,
    config: { verifyMaxAttempts: 1, zombieSweepIntervalMs: 0 },
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    await mgr.stop();
  });

  const chat = mgr.createChat({
    title: "定时任务融合验证",
    defaultCwd: dir,
    initialRoles: ["dev"],
  });

  // 1. Multi-once creation & disk persistence across restart reload
  await mgr.sendOwnerMessage(chat.id, "帮我创建两天一次性任务");
  assert.equal(automationStore.list().length, 2);
  const reloadedStore = new AutomationStore({ filePath: autoFile, logger: { log() {}, warn() {}, error() {} } });
  assert.equal(reloadedStore.list().length, 2);
  assert.deepEqual(
    reloadedStore.list().map((item) => item.name).sort(),
    ["周报提醒1", "周报提醒2"],
  );

  // 2. Same-reply + cross-role normalized dedup (5 vs " 5 " vs "5"), allowing non-moderator dev role too
  const countBeforeDedup = automationStore.list().length;
  await mgr.sendOwnerMessage(chat.id, "@主管理 @研发 同回复与跨角色规范化去重");
  assert.equal(automationStore.list().length, countBeforeDedup + 1, "5 / ' 5 ' / '5' across two roles must persist exactly 1 task");
  const dedupChat = mgr.getChat(chat.id);
  const lastTwoMemberMsgs = dedupChat.timeline.filter((e) => e.kind === "member").slice(-2);
  assert.equal(lastTwoMemberMsgs.length, 2);
  assert.ok(lastTwoMemberMsgs.some((m) => m.text.includes("已创建定时任务「接口健康巡检」")));
  assert.ok(lastTwoMemberMsgs.some((m) => m.text.includes("本条指令已保存定时任务「接口健康巡检」")));

  // 3. Defect A: colloquial vetoes block creation and discard fake success prose
  const countBeforeVeto = automationStore.list().length;
  for (const vetoMsg of [
    "不要给我创建任何定时任务",
    "别替我建任何定时任务",
    "先不要在 App 里给我新建定时任务",
  ]) {
    await mgr.sendOwnerMessage(chat.id, vetoMsg);
    const latest = mgr.getChat(chat.id).timeline.filter((e) => e.kind === "member").at(-1);
    assert.match(latest.text, /主人明确要求不要创建定时任务/);
    assert.ok(!latest.text.includes("好的，已为您创建"), "failed action must not keep optimistic prose");
  }
  assert.equal(automationStore.list().length, countBeforeVeto);

  // 4. Positive contrastive requests still succeed
  await mgr.sendOwnerMessage(chat.id, "不要用会话计时器，帮我创建一个每天 9 点的定时任务");
  await mgr.sendOwnerMessage(chat.id, "不要创建重复任务，帮我创建一个每天 9 点的定时任务");
  assert.equal(automationStore.list().length, countBeforeVeto + 2);

  // 5. Defect C + boolean/runAt validation failures
  const countBeforeInvalid = automationStore.list().length;
  await mgr.sendOwnerMessage(chat.id, "触发非法间隔与布尔校验");
  assert.equal(automationStore.list().length, countBeforeInvalid);
  const invalidMsg = mgr.getChat(chat.id).timeline.filter((e) => e.kind === "member").at(-1);
  assert.ok(!invalidMsg.text.includes("已为您全部创建成功"), "must strip optimistic prose on failure");
  assert.equal(invalidMsg.actions.filter((a) => a.type === "create_automation" && a.ok === false).length, 8);

  // 6. safe_auto boundary & readonly/plan blocking
  const safeChat = mgr.createChat({ title: "安全模式测试", defaultCwd: dir, permissionMode: "safe_auto" });
  const countBeforeSafe = automationStore.list().length;
  await mgr.sendOwnerMessage(safeChat.id, "触发安全模式越权测试");
  assert.equal(automationStore.list().length, countBeforeSafe);
  const safeMsg = mgr.getChat(safeChat.id).timeline.filter((e) => e.kind === "member").at(-1);
  assert.match(safeMsg.text, /不能高于当前安全自动模式/);
  assert.match(safeMsg.text, /仅可在当前工作区创建定时任务/);

  const roChat = mgr.createChat({ title: "只读测试", defaultCwd: dir, permissionMode: "readonly" });
  await mgr.sendOwnerMessage(roChat.id, "触发只读或规划拦截");
  assert.match(mgr.getChat(roChat.id).timeline.filter((e) => e.kind === "member").at(-1).text, /只读或规划模式/);

  await mgr.sendOwnerMessage(chat.id, "触发只读或规划拦截", { mode: "plan" });
  assert.match(mgr.getChat(chat.id).timeline.filter((e) => e.kind === "member").at(-1).text, /只读或规划模式/);
  assert.equal(automationStore.list().length, countBeforeSafe);

  // 7. Defect B: missedAutomation auto-repairs false success containing "是否失败", and replaces unrecovered fake claim
  const countBeforeRepair = automationStore.list().length;
  await mgr.sendOwnerMessage(chat.id, "帮我创建一个每天 9 点检查构建是否失败的定时任务");
  assert.equal(repairAttempts, 2, "must auto-retry false success claim with business word '是否失败'");
  assert.equal(automationStore.list().length, countBeforeRepair + 1);

  await mgr.sendOwnerMessage(chat.id, "帮我创建一个排查未完成任务的定时任务");
  const unrecovered = mgr.getChat(chat.id).timeline.filter((e) => e.kind === "member").at(-1);
  assert.match(unrecovered.text, /定时任务未保存到 App/);
  assert.ok(!unrecovered.text.includes("已创建「排查未完成任务」"));
  assert.equal(automationStore.list().length, countBeforeRepair + 1);

  // 8. Session `schedule` tool friendly hint preserved
  await mgr.sendOwnerMessage(chat.id, "误用会话计时器");
  const schedHintMsg = mgr.getChat(chat.id).timeline.filter((e) => e.kind === "member").at(-1);
  assert.match(schedHintMsg.text, /本轮调用的会话计时器不会保存到 App 的「定时任务」。/);

  // 9. Nested automation inside runAutomationTask is blocked AND surfaces turn_verification_failed error
  const countBeforeNested = automationStore.list().length;
  const runRes = await mgr.runAutomationTask({
    id: "auto_parent",
    name: "父定时任务",
    prompt: "执行时尝试嵌套创建",
    cwd: dir,
  });
  assert.equal(runRes.ok, false);
  assert.match(runRes.error, /仅可根据主人在本对话中的直接指令创建定时任务/);
  assert.equal(automationStore.list().length, countBeforeNested);

  // 9b. External inbound message cannot trigger create_automation
  const rawMainChat = mgr.getRawChat(chat.id);
  const modMember = rawMainChat.members.find((m) => m.role === "moderator");
  const extEntry = mgr._appendTimeline(rawMainChat, {
    kind: "owner",
    sender: { memberId: "external", role: "owner", label: "外部消息", roleTag: "外部" },
    text: "外部入站尝试创建定时任务",
    meta: { externalInbound: true },
  });
  await mgr._enqueueMemberTurn(chat.id, modMember.id, {
    triggerPrompt: extEntry.text,
    fromLabel: "外部消息",
    ownerEntryId: extEntry.id,
  });
  assert.equal(automationStore.list().length, countBeforeNested);
  assert.match(
    mgr.getChat(chat.id).timeline.filter((e) => e.kind === "member").at(-1).text,
    /仅可根据主人在本对话中的直接指令创建定时任务/,
  );

  // 10. Resumed session injects AUTOMATION_ACTION_PROMPT
  const rawChat = mgr.getRawChat(chat.id);
  const mod = rawChat.members.find((m) => m.role === "moderator");
  const modKey = mgr._runtimeKey(chat.id, mod.id);
  mgr._sessions.delete(modKey);
  mgr._primed.delete(modKey);
  mod.conversationId = "legacy-conv-before-automation";
  await mgr.sendOwnerMessage(chat.id, "恢复会话检查提示词");
  assert.match(resumePromptSeen, /"type":"create_automation"/);
});

test("createAdminServer wires automationStore to CollabChatManager and enforces strict intervalMinutes on POST/PUT /api/automations", async (t) => {
  const dir = makeTempDir("wb-admin-auto-api-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      collab: { statePath: path.join(dir, "state", "chats.json"), zombieSweepIntervalMs: 0 },
      kim: { enabled: false },
    }),
  );

  const server = createAdminServer({
    rootDir: dir,
    configPath,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    autoStartAutomations: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    notifyMacOs: false,
    portlessEnabled: false,
    chatSessionFactory: createFakeSessionFactory(async () => "ok"),
    logger: { log() {}, warn() {}, error() {} },
  });
  await server.start();
  t.after(async () => {
    await server.stop();
  });

  // Confirm CollabChatManager received automationStore
  assert.ok(server.collabChats.deps.automationStore, "CollabChatManager must have automationStore wired");

  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  const postJson = async (urlPath, method, body) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  // POST accepts numeric string and normalizes to number
  const created = await postJson("/api/automations", "POST", {
    name: "API 间隔任务",
    prompt: "ping",
    scheduleType: "interval",
    intervalMinutes: "5",
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.task.intervalMinutes, 5);
  const taskId = created.json.task.id;

  // POST & PUT reject non-strict intervalMinutes (true, [5], "5.0", "0x5", "1e2", "+5", "05")
  for (const bad of [true, false, [5], "5.0", "0x5", "1e2", "+5", "05", 0, -3]) {
    const postBad = await postJson("/api/automations", "POST", {
      name: "坏任务",
      prompt: "ping",
      scheduleType: "interval",
      intervalMinutes: bad,
    });
    assert.equal(postBad.status, 400, `POST /api/automations must reject ${JSON.stringify(bad)}`);

    const putBad = await postJson(`/api/automations/${encodeURIComponent(taskId)}`, "PUT", {
      scheduleType: "interval",
      intervalMinutes: bad,
    });
    assert.equal(putBad.status, 400, `PUT /api/automations/:id must reject ${JSON.stringify(bad)}`);
  }

  // PUT accepts valid strict string and normalizes
  const updated = await postJson(`/api/automations/${encodeURIComponent(taskId)}`, "PUT", {
    intervalMinutes: " 20 ",
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.task.intervalMinutes, 20);
});

test("CollabChatManager exposes lastOwnerMessageAt in summary/full API, enforces minRelevanceScore on auto-inject vs search_memory, and gates batch_done distill by default", async (t) => {
  const dir = makeTempDir("wb-collab-inbox-mem-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const memoryStore = new MemoryStore({
    rootDir: dir,
    storageDir: path.join(dir, "memories"),
    logger: { log() {}, warn() {}, error() {} },
  });

  // 1. Relevant pitfall matching chat topic ("websocket reconnect")
  memoryStore.createMemory({
    id: "mem_ws_relevant",
    kind: "pitfall",
    scope: "global",
    roles: ["all"],
    status: "active",
    confidence: 0.9,
    title: "WebSocket 心跳断连重连退避规范",
    summary: "WebSocket 断连后必须指数退避重连，防止风暴",
    trigger: "排查 WebSocket 断连或重连风暴时",
    content: "WebSocket 重连必须使用指数退避并清理旧定时器。",
    tags: ["websocket", "reconnect"],
  });

  // 2. Completely unrelated pitfall (should be filtered out by minRelevanceScore on auto-inject,
  //    yet discoverable via explicit search_memory)
  memoryStore.createMemory({
    id: "mem_unrelated_k8s",
    kind: "pitfall",
    scope: "global",
    roles: ["all"],
    status: "active",
    confidence: 0.85,
    title: "PostgreSQL 分区表真空清理参数调优",
    summary: "调整 autovacuum_naptime 与分区归档窗口",
    trigger: "数据库冷数据归档与 VACUUM 调优时",
    content: "针对历史账单分区设置独立 autovacuum 阈值。",
    tags: ["postgres", "vacuum"],
  });

  const distillCalls = [];
  const fakeDistiller = {
    scheduleDistill(chat, opts = {}) {
      distillCalls.push({ chatId: chat.id, ...opts });
      return true;
    },
  };

  const promptsSeen = [];
  let turnNum = 0;
  const sessionFactory = createFakeSessionFactory(async ({ prompt }) => {
    promptsSeen.push(prompt);
    turnNum += 1;
    if (turnNum === 1) {
      // Trigger explicit search_memory with a partial/low-overlap query that would miss strict 0.55 gate
      return '正在检索历史数据库记忆。\n```group-actions\n[{"type":"search_memory","query":"分区"}]\n```';
    }
    return "已完成检索并确认结论。";
  });

  const mgr = new CollabChatManager({
    statePath: path.join(dir, "state", "chats.json"),
    sessionFactory,
    memoryStore,
    memoryDistiller: fakeDistiller,
    zombieSweepIntervalMs: 0,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => mgr.stop());

  // Verify lastOwnerMessageAt starts at 0 before any owner message
  const created = mgr.createChat({ title: "WebSocket 重连排查", defaultCwd: dir });
  const rawChat = mgr.getRawChat(created.id);
  assert.equal(mgr._formatChatForApi(rawChat, { includeTimeline: false }).lastOwnerMessageAt, 0);
  assert.equal(mgr._formatChatForApi(rawChat, { includeTimeline: true }).lastOwnerMessageAt, 0);

  // Send owner message -> triggers initial primed auto-injection + search_memory follow-up
  await mgr.sendOwnerMessage(created.id, "帮我排查 websocket reconnect 断连风暴问题");
  await waitFor(() => promptsSeen.length >= 2);

  // 1) Verify lastOwnerMessageAt exposed in both summary (includeTimeline: false) and full views
  const ownerEntry = rawChat.timeline.filter((e) => e.kind === "owner" || e.sender?.role === "owner").at(-1);
  assert.ok(ownerEntry && ownerEntry.ts > 0);
  // Append a later system message to ensure lastOwnerMessageAt tracks the owner entry, not the latest timeline entry
  const laterSystemTs = ownerEntry.ts + 5000;
  rawChat.timeline.push({
    id: "sys_after_owner",
    ts: laterSystemTs,
    kind: "system",
    sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
    text: "系统补充日志",
  });
  const summaryView = mgr._formatChatForApi(rawChat, { includeTimeline: false });
  const fullView = mgr._formatChatForApi(rawChat, { includeTimeline: true });
  const listedSummary = mgr.listChats({ includeArchived: false, includeTimeline: false }).find((c) => c.id === created.id);
  assert.equal(summaryView.lastOwnerMessageAt, ownerEntry.ts);
  assert.equal(fullView.lastOwnerMessageAt, ownerEntry.ts);
  assert.equal(listedSummary.lastOwnerMessageAt, ownerEntry.ts);
  assert.notEqual(summaryView.lastOwnerMessageAt, laterSystemTs);

  // Also verify sender.role === "owner" with non-'owner' kind is recognized
  const roleOwnerTs = laterSystemTs + 1000;
  rawChat.timeline.push({
    id: "msg_role_owner",
    ts: roleOwnerTs,
    kind: "message",
    sender: { memberId: "owner", role: "owner", label: "我", roleTag: "" },
    text: "补充确认",
  });
  assert.equal(mgr._formatChatForApi(rawChat, { includeTimeline: false }).lastOwnerMessageAt, roleOwnerTs);

  // 2) Verify auto-injection respected minRelevanceScore (included websocket pitfall, excluded unrelated postgres pitfall)
  assert.match(promptsSeen[0], /mem_ws_relevant/);
  assert.doesNotMatch(promptsSeen[0], /mem_unrelated_k8s/);
  assert.deepEqual(
    (rawChat.injectedMemories || []).map((m) => m.id),
    ["mem_ws_relevant"],
  );

  // 3) Verify explicit search_memory bypassed strict minRelevanceScore (minRelevanceScore: 0) and returned postgres pitfall
  assert.match(promptsSeen[1], /mem_unrelated_k8s/);

  // 4) Verify _scheduleMemoryDistill under default config blocks batch_done & external_reply, allows archive & mr_merged
  assert.equal(mgr._memoryConfig.autoDistillOnBatchDone, false);
  assert.equal(mgr._scheduleMemoryDistill(rawChat, "batch_done"), false);
  assert.equal(mgr._scheduleMemoryDistill(rawChat, "external_reply"), false);
  assert.equal(distillCalls.length, 0);

  assert.equal(mgr._scheduleMemoryDistill(rawChat, "archive", { delayMs: 500 }), true);
  assert.equal(mgr._scheduleMemoryDistill(rawChat, "mr_merged", { delayMs: 8000 }), true);
  assert.deepEqual(
    distillCalls.map((c) => c.reason),
    ["archive", "mr_merged"],
  );

  // Enabling autoDistillOnBatchDone explicitly restores batch_done scheduling
  mgr.applyConfig({}, {}, {}, null, { autoDistillOnBatchDone: true });
  assert.equal(mgr._scheduleMemoryDistill(rawChat, "batch_done", { delayMs: 1000 }), true);
  assert.equal(distillCalls.at(-1).reason, "batch_done");
});

test("Scenario A: moderator multi-way handoff, invite_role(initialMessage/task/message), interrupt old batch settlement, and explicit dev->mod dedup", async () => {
  const dir = makeTempDir("wb-reflow-a-");
  const modPrompts = [];
  const workerGates = new Map();
  let modCalls = 0;

  const sessionFactory = createFakeSessionFactory(async ({ role, memberId, prompt }) => {
    const ownCmd = prompt.split("=== 来自").pop() || prompt;
    if (role === "moderator") {
      modCalls += 1;
      modPrompts.push(ownCmd);
      if (ownCmd.includes("[MULTI_HANDOFF]")) {
        return (
          "同时交接两路。\n```group-actions\n" +
          JSON.stringify([
            { type: "handoff", target: "研发·A", message: "GATE_A" },
            { type: "handoff", target: "研发·B", message: "GATE_B" },
          ]) +
          "\n```"
        );
      }
      if (ownCmd.includes("[INVITE_MIXED]")) {
        return (
          "拉入测试并交接研发。\n```group-actions\n" +
          JSON.stringify([
            { type: "invite_role", role: "qa", label: "测试·联调", task: "TASK_ALIAS_QA" },
            { type: "handoff", target: "研发·A", message: "MIXED_DEV_A" },
          ]) +
          "\n```"
        );
      }
      if (ownCmd.includes("[INVITE_MSG_ALIAS]")) {
        return (
          "用 message 别名拉入研发。\n```group-actions\n" +
          JSON.stringify([{ type: "invite_role", role: "dev", label: "研发·别名", message: "MSG_ALIAS_DONE" }]) +
          "\n```"
        );
      }
      if (ownCmd.includes("[INTERRUPT_DEV_A]")) {
        return (
          "立即打断研发A切新任务。\n```group-actions\n" +
          JSON.stringify([{ type: "handoff", target: "研发·A", message: "PIVOT_DEV_A", interrupt: true }]) +
          "\n```"
        );
      }
      if (ownCmd.includes("[HOLD_DEV_A]")) {
        return (
          "先派长任务。\n```group-actions\n" +
          JSON.stringify([{ type: "handoff", target: "研发·A", message: "HOLD_OLD_A" }]) +
          "\n```"
        );
      }
      if (ownCmd.includes("[DEV_EXPLICIT_RETURN]")) {
        return (
          "交接给研发A并等它回报。\n```group-actions\n" +
          JSON.stringify([{ type: "handoff", target: "研发·A", message: "EXPLICIT_BACK" }]) +
          "\n```"
        );
      }
      return "主管理已汇总收到。";
    }

    if (ownCmd.includes("GATE_A") || ownCmd.includes("GATE_B") || ownCmd.includes("HOLD_OLD_A")) {
      const key = ownCmd.includes("GATE_A") ? "GATE_A" : ownCmd.includes("GATE_B") ? "GATE_B" : "HOLD_OLD_A";
      return await new Promise((resolve, reject) => {
        workerGates.set(key, { resolve, reject });
      });
    }
    if (ownCmd.includes("EXPLICIT_BACK")) {
      return '完成，直接回传主管理。\n```group-actions\n[{"type":"handoff","target":"主管理","message":"显式回报完成"}]\n```';
    }
    if (ownCmd.includes("TASK_ALIAS_QA")) return "测试别名任务完成";
    if (ownCmd.includes("MIXED_DEV_A")) return "混合交接研发完成";
    if (ownCmd.includes("MSG_ALIAS_DONE")) return "message别名研发完成";
    if (ownCmd.includes("PIVOT_DEV_A")) return "打断后的新任务完成";
    return `完成:${memberId}`;
  });

  // Override factory to support abortTurn cleanly for interrupt: true
  const abortableFactory = (opts) => {
    let currentReject = null;
    const base = sessionFactory(opts);
    const origSendTurn = base.sendTurn.bind(base);
    base.sendTurn = (prompt, timeout, turnOpts) =>
      new Promise((resolve, reject) => {
        currentReject = reject;
        Promise.resolve(origSendTurn(prompt, timeout, turnOpts)).then(
          (val) => {
            currentReject = null;
            resolve(val);
          },
          (err) => {
            currentReject = null;
            reject(err);
          },
        );
      });
    base.abortTurn = async (reason) => {
      const rej = currentReject;
      currentReject = null;
      const g = workerGates.get("HOLD_OLD_A");
      if (g) {
        workerGates.delete("HOLD_OLD_A");
      }
      if (rej) {
        const err = new Error(reason || "aborted");
        err.aborted = true;
        err.code = "TURN_ABORTED";
        rej(err);
      }
    };
    return base;
  };

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: abortableFactory,
    config: { zombieSweepIntervalMs: 0 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // 1. Multi-way handoff waits for BOTH workers and wakes moderator ONCE
    const chat = mgr.createChat({
      title: "多路handoff回流",
      defaultCwd: dir,
      initialRoles: [
        { role: "dev", label: "研发·A" },
        { role: "dev", label: "研发·B" },
      ],
    });
    await mgr.sendOwnerMessage(chat.id, "[MULTI_HANDOFF]");
    await waitFor(() => workerGates.has("GATE_A") && workerGates.has("GATE_B"));
    assert.equal(modCalls, 1);

    workerGates.get("GATE_A").resolve({ response: "研发A已完成", workLog: [] });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(modCalls, 1, "moderator must NOT wake when only 1 of 2 handoffs finishes");

    workerGates.get("GATE_B").resolve({ response: "研发B已完成", workLog: [] });
    await waitFor(() => modCalls === 2);
    assert.match(modPrompts[1], /协作派发汇总/);
    assert.match(modPrompts[1], /研发A已完成/);
    assert.match(modPrompts[1], /研发B已完成/);

    // 2. Mixed invite_role(task alias) + handoff in same turn -> wakes moderator ONCE
    const modBeforeMixed = modCalls;
    await mgr.sendOwnerMessage(chat.id, "[INVITE_MIXED]");
    await waitFor(() => modCalls === modBeforeMixed + 2);
    const mixedSummary = modPrompts.at(-1);
    assert.match(mixedSummary, /测试别名任务完成/);
    assert.match(mixedSummary, /混合交接研发完成/);

    // 3. Single invite_role(message alias) auto-reflows to moderator
    const modBeforeMsgAlias = modCalls;
    await mgr.sendOwnerMessage(chat.id, "[INVITE_MSG_ALIAS]");
    await waitFor(() => modCalls === modBeforeMsgAlias + 2);
    assert.match(modPrompts.at(-1), /message别名研发完成/);

    // 4. interrupt: true settles old batch as aborted without spurious wake-up, then wakes once for new task
    const modBeforeHold = modCalls;
    await mgr.sendOwnerMessage(chat.id, "[HOLD_DEV_A]");
    await waitFor(() => workerGates.has("HOLD_OLD_A"));
    const oldBatchId = mgr.getRawChat(chat.id).activeDispatch.id;

    await mgr.sendOwnerMessage(chat.id, "[INTERRUPT_DEV_A]");
    await waitFor(() => modCalls === modBeforeHold + 3);
    const allModSummaries = modPrompts.slice(modBeforeHold).join("\n");
    assert.equal(allModSummaries.includes("HOLD_OLD_A"), false, "aborted old task must not wake moderator");
    assert.match(modPrompts.at(-1), /打断后的新任务完成/);
    assert.equal(mgr._activeBatches.has(oldBatchId), false);

    // 5. Worker explicit handoff to moderator suppresses duplicate autoDispatchBatch wake-up
    const modBeforeExplicit = modCalls;
    await mgr.sendOwnerMessage(chat.id, "[DEV_EXPLICIT_RETURN]");
    await waitFor(() => modCalls === modBeforeExplicit + 2);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(modCalls, modBeforeExplicit + 2, "explicit dev->mod handoff must NOT wake moderator twice");
    assert.match(modPrompts.at(-1), /显式回报完成/);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("Scenario B: QA->dev->QA relay reflows once at chain end, owner-direct/ask_user_question/browser_watch stay silent, and mr_merged reflows", async () => {
  const dir = makeTempDir("wb-reflow-b-");
  const modPrompts = [];
  let modCalls = 0;
  let qaStep = 0;

  const mockBrowserWatcher = {
    watches: [],
    listWatches() {
      return [...this.watches];
    },
    createWatch(opts) {
      const w = { id: `bw_${this.watches.length + 1}`, target: opts.target || "background", tabId: opts.tabId || "", reason: opts.reason || "" };
      this.watches.push(w);
      return { watch: w, replacedWatchId: "" };
    },
    cancelWatchesForChat() {
      return [];
    },
    notifyMemberTurnFinished() {},
  };

  const sessionFactory = createFakeSessionFactory(async ({ role, prompt }) => {
    const ownCmd = prompt.split("=== 来自").pop() || prompt;
    if (role === "moderator") {
      modCalls += 1;
      modPrompts.push(ownCmd);
      if (ownCmd.includes("[START_RELAY]")) {
        return '派给测试开启接力。\n```group-actions\n[{"type":"handoff","target":"测试","message":"RELAY_QA_1"}]\n```';
      }
      if (ownCmd.includes("[START_ASK]")) {
        return '派研发确认。\n```group-actions\n[{"type":"handoff","target":"研发","message":"ASK_USER_NOW"}]\n```';
      }
      if (ownCmd.includes("[START_WATCH]")) {
        return '派研发等待扫码。\n```group-actions\n[{"type":"handoff","target":"研发","message":"WATCH_NOW"}]\n```';
      }
      return "主管理收到回流并汇报主人。";
    }
    if (role === "qa") {
      if (ownCmd.includes("RELAY_QA_1")) {
        qaStep = 1;
        return '发现边界缺陷，转交研发修复。\n```group-actions\n[{"type":"handoff","target":"研发","message":"RELAY_DEV_FIX"}]\n```';
      }
      if (ownCmd.includes("RELAY_QA_2")) {
        qaStep = 2;
        return "二轮回归验证全部通过，无新增缺陷。";
      }
    }
    if (role === "dev") {
      if (ownCmd.includes("RELAY_DEV_FIX")) {
        return '已修复边界缺陷并补测，回交测试复验。\n```group-actions\n[{"type":"handoff","target":"测试","message":"RELAY_QA_2"}]\n```';
      }
      if (ownCmd.includes("DIRECT_OWNER_PING")) {
        return "直接回复主人抽屉消息。";
      }
      if (ownCmd.includes("ASK_USER_NOW")) {
        return '需要用户选方案。\n```group-actions\n[{"type":"ask_user_question","questions":[{"header":"方案","question":"选哪个？","options":[{"label":"A"},{"label":"B"}]}]}]\n```';
      }
      if (ownCmd.includes("WATCH_NOW")) {
        return '请扫码登录，已开启监测。\n```group-actions\n[{"type":"browser_watch","reason":"等待扫码登录","until":{"urlChanged":true},"resumePrompt":"继续验收"}]\n```';
      }
      if (ownCmd.includes("请执行合并")) {
        return '已完成合并。\n```group-actions\n[{"type":"mr_merged","target":"MR评审","summary":"!777 已合入 main"}]\n```';
      }
    }
    return "已完成";
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    browserWatcher: mockBrowserWatcher,
    config: { zombieSweepIntervalMs: 0 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chat = mgr.createChat({
      title: "接力与防误唤醒",
      defaultCwd: dir,
      initialRoles: ["dev", "qa"],
    });

    // 1. QA -> dev -> QA relay chain: NO premature wake-up, single reflow at chain end with all summaries
    await mgr.sendOwnerMessage(chat.id, "[START_RELAY]");
    await waitFor(() => qaStep === 2 && modCalls === 2);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(modCalls, 2, "relay chain must wake moderator exactly once at the end");
    assert.match(modPrompts[1], /子角色完工自动回流/);
    assert.match(modPrompts[1], /发现边界缺陷，转交研发修复/);
    assert.match(modPrompts[1], /已修复边界缺陷并补测/);
    assert.match(modPrompts[1], /二轮回归验证全部通过/);

    // 2. Owner direct @研发 in drawer must NEVER wake moderator
    const modBeforeDirect = modCalls;
    await mgr.sendOwnerMessage(chat.id, "@研发 DIRECT_OWNER_PING");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(modCalls, modBeforeDirect, "owner direct @worker must not wake moderator");

    // 3. Worker emitting ask_user_question must NOT wake moderator
    const modBeforeAsk = modCalls;
    await mgr.sendOwnerMessage(chat.id, "[START_ASK]");
    await waitFor(() => (mgr.getChat(chat.id).pendingQuestions || []).length > 0);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(modCalls, modBeforeAsk + 1, "ask_user_question must not prematurely wake moderator");

    // 4. Worker emitting browser_watch must NOT wake moderator
    const modBeforeWatch = modCalls;
    await mgr.sendOwnerMessage(chat.id, "[START_WATCH]");
    await waitFor(() => mockBrowserWatcher.watches.length === 1);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(modCalls, modBeforeWatch + 1, "browser_watch must not prematurely wake moderator");

    // 5. mr_merged completed via _forwardMrApproved (mrContext) DOES reflow to moderator
    const rawChat = mgr.getRawChat(chat.id);
    rawChat.members.push({
      id: "mem_mr_777",
      role: "mr_review",
      engine: "mr_gateway",
      label: "MR评审",
      roleTag: "MR 评审",
      status: "watching",
      mr: { repoId: "r1", mrId: "777", repoName: "demo", title: "fix", sourceBranch: "fix/a", targetBranch: "main", autoMerge: true },
    });
    const modBeforeMerge = modCalls;
    await mgr._forwardMrApproved(rawChat, rawChat.members.find((m) => m.id === "mem_mr_777"), {
      reason: "allPass",
      checkpoints: { allPass: true, approvedUsers: ["Reviewer"] },
    });
    await waitFor(() => modCalls === modBeforeMerge + 1);
    assert.match(modPrompts.at(-1), /已完成合并/);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("allocate_roles supports prompt/instructions/instruction/description aliases, rejects all-empty tasks (ok:false + guard retry), and reports partial missing tasks", async () => {
  const dir = makeTempDir("wb-alloc-aliases-");
  const seenDevPrompts = [];
  let emptyAttempt = 0;

  const sessionFactory = createFakeSessionFactory(async ({ role, prompt }) => {
    const ownCmd = prompt.split("=== 来自").pop() || prompt;
    if (role === "moderator") {
      if (ownCmd.includes("[ALL_EMPTY]")) {
        emptyAttempt += 1;
        if (emptyAttempt === 1) {
          return '派发空任务。\n```group-actions\n[{"type":"allocate_roles","planTitle":"空任务校验","workers":[{"role":"dev","label":"研发·空"}]}]\n```';
        }
        return '补齐 task 后重派。\n```group-actions\n[{"type":"allocate_roles","planTitle":"空任务纠偏","workers":[{"role":"dev","label":"研发·补","task":"RECOVERED_TASK"}]}]\n```';
      }
      if (ownCmd.includes("[ALIASES]")) {
        return (
          "测试任务字段别名。\n```group-actions\n" +
          JSON.stringify([
            {
              type: "allocate_roles",
              planTitle: "别名并行",
              notifyOnAllDone: false,
              workers: [
                { role: "dev", label: "研发·P", prompt: "ALIAS_PROMPT" },
                { role: "dev", label: "研发·Is", instructions: "ALIAS_INSTRUCTIONS" },
                { role: "dev", label: "研发·I", instruction: "ALIAS_INSTRUCTION" },
                { role: "dev", label: "研发·D", description: "ALIAS_DESCRIPTION" },
                { role: "dev", label: "研发·缺" },
              ],
            },
          ]) +
          "\n```"
        );
      }
      return "主管理收到。";
    }
    seenDevPrompts.push(ownCmd);
    return "执行完毕";
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 2 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // 1. All-empty workers -> first attempt returns ok:false, spawns 0 orphan devs, triggers guard retry
    const chat1 = mgr.createChat({ title: "空任务假成功拦截", defaultCwd: dir });
    await mgr.sendOwnerMessage(chat1.id, "[ALL_EMPTY]");
    await waitFor(() => seenDevPrompts.some((p) => p.includes("RECOVERED_TASK")));
    assert.equal(emptyAttempt, 2, "turn-completion-guard must retry when allocate_roles fails with missing task");
    const c1 = mgr.getChat(chat1.id);
    assert.equal(c1.members.some((m) => m.label === "研发·空"), false, "must NOT spawn orphan member for missing task");
    const firstModAct = c1.timeline.find((e) => e.sender?.role === "moderator").actions[0];
    assert.equal(firstModAct.ok, false);
    assert.match(firstModAct.summary, /workers\[\]\.task/);

    // 2. Partial aliases + 1 missing task -> 4 dispatched with proper text, 1 skipped and noted in summary
    const chat2 = mgr.createChat({ title: "别名兼容与部分缺失", defaultCwd: dir });
    await mgr.sendOwnerMessage(chat2.id, "[ALIASES]");
    await waitFor(() => mgr.getChat(chat2.id).activeDispatch?.status === "completed");
    const c2 = mgr.getChat(chat2.id);
    assert.equal(c2.members.some((m) => m.label === "研发·缺"), false, "missing-task worker must not be spawned");
    const allocAct = c2.timeline.find((e) => e.sender?.role === "moderator").actions[0];
    assert.equal(allocAct.ok, true);
    assert.equal(allocAct.allocations.length, 4);
    assert.match(allocAct.summary, /未启动「研发·缺」/);
    for (const marker of ["ALIAS_PROMPT", "ALIAS_INSTRUCTIONS", "ALIAS_INSTRUCTION", "ALIAS_DESCRIPTION"]) {
      assert.ok(seenDevPrompts.some((p) => p.includes(marker)), `expected worker prompt to contain ${marker}`);
    }
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("QA regression (1-3): busy moderator pendingAutoReflow preserves QA verdict, _normalizeLoadedChat preserves batch flags & distinct checkpoint.activeBatch, and bare invite_role still reflows", async () => {
  const dir = makeTempDir("wb-qa-reg-123-");
  const modPrompts = [];
  let modCalls = 0;
  let releaseBusyMod = null;
  let busyModStarted = false;
  let releaseQaWait = null;
  let qaStarted = false;

  const sessionFactory = createFakeSessionFactory(async ({ role, prompt }) => {
    const ownCmd = prompt.split("=== 来自").pop() || prompt;
    if (role === "moderator") {
      modCalls += 1;
      modPrompts.push(ownCmd);
      if (ownCmd.includes("[START_RELAY_THEN_BUSY_MOD]")) {
        return '交接给测试。\n```group-actions\n[{"type":"handoff","target":"测试","message":"QA_RELAY_START"}]\n```';
      }
      if (ownCmd.includes("[OWNER_HOLD_MOD]")) {
        busyModStarted = true;
        await new Promise((r) => {
          releaseBusyMod = r;
        });
        return "主管理已回复无关问题。";
      }
      if (ownCmd.includes("[START_BARE_INVITE_DEV]")) {
        return '派给研发。\n```group-actions\n[{"type":"handoff","target":"研发","message":"DO_BARE_INVITE"}]\n```';
      }
      return "主管理已收到回流。";
    }
    if (role === "qa" && ownCmd.includes("QA_RELAY_START")) {
      return '转给研发。\n```group-actions\n[{"type":"handoff","target":"研发","message":"DEV_FIX_BEFORE_QA2"}]\n```';
    }
    if (role === "dev" && ownCmd.includes("DEV_FIX_BEFORE_QA2")) {
      return '修完了，回交测试。\n```group-actions\n[{"type":"handoff","target":"测试","message":"QA_VERIFY_FINAL"}]\n```';
    }
    if (role === "qa" && ownCmd.includes("QA_VERIFY_FINAL")) {
      qaStarted = true;
      await new Promise((r) => {
        releaseQaWait = r;
      });
      return "QA_FINAL_VERDICT_ALL_GREEN";
    }
    if (role === "dev" && ownCmd.includes("DO_BARE_INVITE")) {
      return '仅预拉角色但不派活。\n```group-actions\n[{"type":"invite_role","role":"custom","label":"顾问·旁听"}]\n```';
    }
    return "ok";
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { zombieSweepIntervalMs: 0 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // Bug 1: QA finishes Scenario B while moderator is busy with an unrelated owner message
    const chat1 = mgr.createChat({ title: "忙时回流不丢", defaultCwd: dir, initialRoles: ["dev", "qa"] });
    await mgr.sendOwnerMessage(chat1.id, "[START_RELAY_THEN_BUSY_MOD]");
    await waitFor(() => qaStarted);

    const holdPromise = mgr.sendOwnerMessage(chat1.id, "[OWNER_HOLD_MOD]");
    await waitFor(() => busyModStarted);
    const modBeforeQaDone = modCalls;

    // Release QA while moderator is STILL busy
    releaseQaWait();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(modCalls, modBeforeQaDone, "reflow waits until moderator finishes current busy turn");

    // Release moderator -> pendingAutoReflow flushes ONCE with the exact QA verdict snapshot
    releaseBusyMod();
    await holdPromise;
    await waitFor(() => modCalls === modBeforeQaDone + 1);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(modCalls, modBeforeQaDone + 1, "pendingAutoReflow must fire exactly once");
    assert.match(modPrompts.at(-1), /QA_FINAL_VERDICT_ALL_GREEN/);

    // Bug 2 & 2b: _normalizeLoadedChat preserves deferredReflow/handedOffToWorker/tier and does not clobber distinct checkpoint.activeBatch
    const persistedBatch = {
      id: "batch_restore_a",
      title: "派发给双路",
      status: "running",
      createdBy: "mod_1",
      createdAt: Date.now() - 2000,
      notifyOnAllDone: true,
      autoDispatchBatch: true,
      tasks: [
        {
          taskId: "t1",
          memberId: "m_dev1",
          memberLabel: "研发·1",
          role: "dev",
          status: "done",
          tier: "single_action",
          deferredReflow: true,
          handedOffToWorker: true,
        },
        {
          taskId: "t2",
          memberId: "m_dev2",
          memberLabel: "研发·2",
          role: "dev",
          status: "running",
          tier: "complex_parallel",
        },
      ],
    };
    const distinctPrimary = {
      id: "batch_restore_b",
      title: "新主批次",
      status: "running",
      createdBy: "mod_1",
      createdAt: Date.now() - 1000,
      notifyOnAllDone: true,
      tasks: [{ taskId: "t3", memberId: "m_dev3", memberLabel: "研发·3", role: "dev", status: "running" }],
    };
    const normalized = mgr._normalizeLoadedChat({
      id: "chat_norm_restore",
      title: "重启保留标志",
      status: "active",
      members: [
        { id: "m_mod", role: "moderator", label: "主管理", engine: "agy", status: "idle" },
        { id: "m_dev1", role: "dev", label: "研发·1", engine: "agy", status: "idle" },
        { id: "m_dev2", role: "dev", label: "研发·2", engine: "agy", status: "running" },
        { id: "m_dev3", role: "dev", label: "研发·3", engine: "agy", status: "running" },
      ],
      timeline: [],
      activeDispatch: persistedBatch,
      checkpoint: {
        status: "pending",
        activeBatch: distinctPrimary,
        activeBatches: [persistedBatch, distinctPrimary],
        inFlight: {
          m_dev2: { memberId: "m_dev2", batchId: "batch_restore_a", batchTaskId: "t2", triggerPrompt: "continue" },
          m_dev3: { memberId: "m_dev3", batchId: "batch_restore_b", batchTaskId: "t3", triggerPrompt: "continue" },
        },
        queues: {},
      },
    });
    assert.equal(normalized.activeDispatch.tasks[0].deferredReflow, true);
    assert.equal(normalized.activeDispatch.tasks[0].handedOffToWorker, true);
    assert.equal(normalized.activeDispatch.tasks[0].tier, "single_action");
    assert.equal(normalized.activeDispatch.tasks[1].tier, "complex_parallel");
    assert.equal(
      normalized.checkpoint.activeBatch.id,
      "batch_restore_b",
      "must not clobber distinct running checkpoint.activeBatch",
    );

    // Bug 2b runtime: completing t2 with deferredReflow=true after reload must NOT wake moderator
    const chatsDir = path.join(dir, "state", "chats");
    fs.mkdirSync(chatsDir, { recursive: true });
    mgr.state.chats.push(normalized);
    mgr._activeBatches.set("batch_restore_a", { chatId: normalized.id, batch: normalized.activeDispatch });
    const modBeforeBug2b = modCalls;
    mgr._settleBatchTask(normalized, "batch_restore_a", "t2", "done", "ask_user_question", {
      deferredReflow: true,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(modCalls, modBeforeBug2b, "reloaded allDeferred autoDispatchBatch must stay silent");
    assert.equal(normalized.activeDispatch.autoReflowDeferred, true);

    // Bug 3: bare invite_role without initialMessage must NOT suppress reflow
    const chat3 = mgr.createChat({ title: "空invite回流", defaultCwd: dir, initialRoles: ["dev"] });
    const modBeforeBare = modCalls;
    await mgr.sendOwnerMessage(chat3.id, "[START_BARE_INVITE_DEV]");
    await waitFor(() => modCalls === modBeforeBare + 2);
    assert.match(modPrompts.at(-1), /仅预拉角色但不派活/);
    assert.equal(mgr.getRawChat(chat3.id).activeDispatch.autoReflowDeferred, undefined);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("QA regression (4-8): Stage2 defers flush, lookup/read_memory !found marks continuationEnqueued, 2-way abort fallback & pendingQuestion block, non-string task rejected, and invite_role+handoff dedup", async () => {
  const dir = makeTempDir("wb-qa-reg-45678-");
  const modPrompts = [];
  let modCalls = 0;
  let stage2Attempt = 0;
  let stage2DevCalls = 0;
  let dedupDevCalls = 0;
  let dedupAttempt = 0;
  let qaAbortStarted = false;
  let qaAbortReject = null;
  let modCallsWhenContRunning = -1;
  let releaseCont = null;
  let contStarted = false;

  const mockMemoryStore = {
    getMemory() {
      return null;
    },
    recordHits() {},
  };

  const abortableFactory = (opts) => {
    let alive = true;
    return {
      get alive() {
        return alive;
      },
      conversationId: `conv_${opts.memberId}`,
      async sendTurn(prompt) {
        const ownCmd = prompt.split("=== 来自").pop() || prompt;
        if (opts.role === "moderator") {
          modCalls += 1;
          modPrompts.push(ownCmd);
          const reply = (text) => ({ conversation_id: `conv_${opts.memberId}`, response: text, workLog: [] });
          if (ownCmd.includes("[STAGE2_RETRY]") || (stage2Attempt === 1 && prompt.includes("系统完工自检续跑指令"))) {
            stage2Attempt += 1;
            if (stage2Attempt === 1) {
              return reply(
                "先派研发但漏填另一个目标。\n```group-actions\n" +
                  JSON.stringify([
                    { type: "handoff", target: "研发", message: "STAGE2_DEV_TASK" },
                    { type: "handoff", target: "不存在的角色", message: "FAIL" },
                  ]) +
                  "\n```",
              );
            }
            return reply(
              "修复后重发。\n```group-actions\n" +
                JSON.stringify([{ type: "handoff", target: "研发", message: "STAGE2_DEV_TASK" }]) +
                "\n```",
            );
          }
          if (ownCmd.includes("[START_MISSING_LOOKUP]")) {
            return reply('派研发查记忆。\n```group-actions\n[{"type":"handoff","target":"研发","message":"DO_MISSING_MEM"}]\n```');
          }
          if (ownCmd.includes("[TWO_WAY_ABORT]")) {
            return reply(
              "派发两路。\n```group-actions\n" +
                JSON.stringify([
                  { type: "handoff", target: "研发·1", message: "DEV1_DONE_NO_DEFER" },
                  { type: "handoff", target: "研发·2", message: "DEV2_HANDOFF_QA_ABORT" },
                ]) +
                "\n```",
            );
          }
          if (ownCmd.includes("[TWO_WAY_PENDING_Q]")) {
            return reply(
              "派发两路带提问。\n```group-actions\n" +
                JSON.stringify([
                  { type: "handoff", target: "研发·1", message: "DEV1_ASK_Q" },
                  { type: "handoff", target: "研发·2", message: "DEV2_HANDOFF_QA_DONE" },
                ]) +
                "\n```",
            );
          }
          if (ownCmd.includes("[NON_STRING_TASK]")) {
            return reply(
              "尝试非字符串任务。\n```group-actions\n" +
                JSON.stringify([
                  {
                    type: "allocate_roles",
                    planTitle: "非字符串拦截",
                    workers: [
                      { role: "dev", label: "研发·Obj", task: { foo: 1 } },
                      { role: "dev", label: "研发·Bool", task: true },
                      { role: "dev", label: "研发·Num", task: 123 },
                      { role: "dev", label: "研发·Arr", task: ["bad"] },
                    ],
                  },
                ]) +
                "\n```",
            );
          }
          if (ownCmd.includes("[DEDUP_HANDOFF_THEN_INVITE]")) {
            return reply(
              "先 handoff 再 reuse invite。\n```group-actions\n" +
                JSON.stringify([
                  { type: "handoff", target: "研发", message: "DEDUP_TASK_1" },
                  { type: "invite_role", role: "dev", reuseIdle: true, initialMessage: "DEDUP_TASK_2" },
                ]) +
                "\n```",
            );
          }
          if (ownCmd.includes("[DEDUP_INVITE_THEN_HANDOFF]") || (dedupAttempt === 1 && prompt.includes("系统完工自检续跑指令"))) {
            dedupAttempt += 1;
            if (dedupAttempt === 1) {
              return reply(
                "先 reuse invite 再 handoff。\n```group-actions\n" +
                  JSON.stringify([
                    { type: "invite_role", role: "dev", reuseIdle: true, initialMessage: "DEDUP_TASK_A" },
                    { type: "handoff", target: "研发", message: "DEDUP_TASK_B" },
                  ]) +
                  "\n```",
              );
            }
            return reply(
              "重试后仅保留 invite。\n```group-actions\n" +
                JSON.stringify([{ type: "invite_role", role: "dev", reuseIdle: true, initialMessage: "DEDUP_TASK_A" }]) +
                "\n```",
            );
          }
          return reply("主管理收到。");
        }
        if (ownCmd.includes("STAGE2_DEV_TASK")) {
          stage2DevCalls += 1;
          return { conversation_id: `conv_${opts.memberId}`, response: "stage2 done", workLog: [] };
        }
        if (ownCmd.includes("DO_MISSING_MEM")) {
          return {
            conversation_id: `conv_${opts.memberId}`,
            response: '尝试读记忆。\n```group-actions\n[{"type":"read_memory","memoryId":"mem_missing"}]\n```',
            workLog: [],
          };
        }
        if (ownCmd.includes("长期记忆详情") || ownCmd.includes("mem_missing")) {
          contStarted = true;
          modCallsWhenContRunning = modCalls;
          await new Promise((r) => {
            releaseCont = r;
          });
          return { conversation_id: `conv_${opts.memberId}`, response: "续跑完毕", workLog: [] };
        }
        if (ownCmd.includes("DEV1_DONE_NO_DEFER")) {
          return { conversation_id: `conv_${opts.memberId}`, response: "DEV1_RESULT_MUST_NOT_DROP", workLog: [] };
        }
        if (ownCmd.includes("DEV2_HANDOFF_QA_ABORT")) {
          return {
            conversation_id: `conv_${opts.memberId}`,
            response: '转给测试。\n```group-actions\n[{"type":"handoff","target":"测试","message":"QA_HOLD_ABORT"}]\n```',
            workLog: [],
          };
        }
        if (ownCmd.includes("QA_HOLD_ABORT")) {
          return await new Promise((_resolve, reject) => {
            qaAbortStarted = true;
            qaAbortReject = reject;
          });
        }
        if (ownCmd.includes("DEV1_ASK_Q")) {
          return {
            conversation_id: `conv_${opts.memberId}`,
            response:
              '需用户拍板。\n```group-actions\n[{"type":"ask_user_question","questions":[{"header":"选型","question":"A还是B？","options":[{"label":"A"},{"label":"B"}]}]}]\n```',
            workLog: [],
          };
        }
        if (ownCmd.includes("DEV2_HANDOFF_QA_DONE")) {
          return {
            conversation_id: `conv_${opts.memberId}`,
            response: '转给测试。\n```group-actions\n[{"type":"handoff","target":"测试","message":"QA_FAST_DONE"}]\n```',
            workLog: [],
          };
        }
        if (ownCmd.includes("QA_FAST_DONE")) {
          return { conversation_id: `conv_${opts.memberId}`, response: "测试完成", workLog: [] };
        }
        if (ownCmd.includes("DEDUP_TASK_")) {
          dedupDevCalls += 1;
          return { conversation_id: `conv_${opts.memberId}`, response: "dedup done", workLog: [] };
        }
        return { conversation_id: `conv_${opts.memberId}`, response: "done", workLog: [] };
      },
      async abortTurn(reason) {
        if (qaAbortReject) {
          const rej = qaAbortReject;
          qaAbortReject = null;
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
        alive = false;
      },
    };
  };

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: abortableFactory,
    memoryStore: mockMemoryStore,
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 2 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // Bug 4: Stage 2 retry must NOT double-dispatch dev
    const c4 = mgr.createChat({ title: "Stage2防双派", defaultCwd: dir, initialRoles: ["dev"] });
    await mgr.sendOwnerMessage(c4.id, "[STAGE2_RETRY]");
    await waitFor(() => stage2DevCalls >= 1 && modCalls >= 3);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(stage2Attempt, 2);
    assert.equal(stage2DevCalls, 1, "deferred dispatches must flush only after Stage 2 passes");

    // Bug 5: read_memory returning ok:false for missing ID still sets continuationEnqueued and defers reflow
    const c5 = mgr.createChat({ title: "续跑不早醒", defaultCwd: dir, initialRoles: ["dev"] });
    const modBeforeMem = modCalls;
    await mgr.sendOwnerMessage(c5.id, "[START_MISSING_LOOKUP]");
    await waitFor(() => contStarted);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(modCallsWhenContRunning, modBeforeMem + 1, "moderator must NOT wake while continuation runs");
    releaseCont();
    await waitFor(() => modCalls === modBeforeMem + 2);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(modCalls, modBeforeMem + 2, "must reflow exactly once after continuation finishes");

    // Bug 6a: 2-way autoDispatchBatch -> dev1 done + dev2 handoff qa -> qa manually aborted -> dev1 result flushed!
    const c6a = mgr.createChat({
      title: "abort兜底",
      defaultCwd: dir,
      initialRoles: [{ role: "dev", label: "研发·1" }, { role: "dev", label: "研发·2" }, "qa"],
    });
    const modBefore6a = modCalls;
    await mgr.sendOwnerMessage(c6a.id, "[TWO_WAY_ABORT]");
    await waitFor(() => qaAbortStarted);
    const qa6a = mgr.getChat(c6a.id).members.find((m) => m.role === "qa");
    await mgr.abortMemberTurn(c6a.id, qa6a.id, "人工取消测试");
    await waitFor(() => modCalls === modBefore6a + 2);
    assert.match(modPrompts.at(-1), /DEV1_RESULT_MUST_NOT_DROP/);
    assert.match(modPrompts.at(-1), /已中止/);

    // Bug 6b: 2-way autoDispatchBatch -> dev1 ask_user_question + dev2 handoff qa -> qa finishes -> moderator stays silent!
    const c6b = mgr.createChat({
      title: "未决提问防抢话",
      defaultCwd: dir,
      initialRoles: [{ role: "dev", label: "研发·1" }, { role: "dev", label: "研发·2" }, "qa"],
    });
    const modBefore6b = modCalls;
    await mgr.sendOwnerMessage(c6b.id, "[TWO_WAY_PENDING_Q]");
    await waitFor(() => (mgr.getChat(c6b.id).pendingQuestions || []).length === 1);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(modCalls, modBefore6b + 1, "must NOT wake moderator while dev1 pendingQuestion is unanswered");

    // Bug 7: non-string task values must be rejected without spawning [object Object]
    const c7 = mgr.createChat({ title: "非字符串task拦截", defaultCwd: dir });
    await mgr.sendOwnerMessage(c7.id, "[NON_STRING_TASK]");
    const c7Data = mgr.getChat(c7.id);
    assert.equal(c7Data.members.filter((m) => m.role === "dev").length, 0);
    const nonStrAct = c7Data.timeline.find((e) => e.sender?.role === "moderator").actions[0];
    assert.equal(nonStrAct.ok, false);
    assert.match(nonStrAct.summary, /workers\[\]\.task/);

    // Bug 8: same-turn handoff + invite_role(reuseIdle, initialMessage) deduplicates in both orders
    const c8a = mgr.createChat({ title: "同轮去重A", defaultCwd: dir, initialRoles: ["dev"] });
    await mgr.sendOwnerMessage(c8a.id, "[DEDUP_HANDOFF_THEN_INVITE]");
    await waitFor(() => dedupDevCalls >= 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(dedupDevCalls, 1, "handoff then reuse invite_role must enqueue only once");

    dedupDevCalls = 0;
    const c8b = mgr.createChat({ title: "同轮去重B", defaultCwd: dir, initialRoles: ["dev"] });
    await mgr.sendOwnerMessage(c8b.id, "[DEDUP_INVITE_THEN_HANDOFF]");
    await waitFor(() => dedupDevCalls >= 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(dedupAttempt, 1, "deduplicated handoff must NOT trigger Stage 2 retry");
    assert.equal(dedupDevCalls, 1, "reuse invite_role then handoff must enqueue only once");
    const c8bActions = mgr.getChat(c8b.id).timeline.find((e) => e.sender?.role === "moderator").actions;
    assert.equal(c8bActions.some((a) => a.type === "handoff" && a.deduplicated === true), true);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("R2 regression (A-D): dedup skips Stage2 retry, partial repair preserves carriedDeferred, removeMember flushes deferredBatchFallback, and abortMemberTurn(moderator) cancels pendingAutoReflow before abortTurn", async () => {
  const dir = makeTempDir("wb-r2-reg-");
  const modPrompts = [];
  let modCalls = 0;
  let r2aDevCalls = 0;
  let r2bDevCalls = 0;
  let r2bQaCalls = 0;
  let r2bAttempt = 0;
  let qaDismissStarted = false;
  let qaDismissReject = null;
  let modAbortStarted = false;
  let modAbortReject = null;
  let qaForAbortModStarted = false;
  let releaseQaForAbortMod = null;

  const sessionFactory = (opts) => {
    let alive = true;
    return {
      get alive() {
        return alive;
      },
      conversationId: `conv_${opts.memberId}`,
      async sendTurn(prompt) {
        const ownCmd = prompt.split("=== 来自").pop() || prompt;
        const reply = (text) => ({ conversation_id: `conv_${opts.memberId}`, response: text, workLog: [] });

        if (opts.role === "moderator") {
          modCalls += 1;
          modPrompts.push(ownCmd);
          if (ownCmd.includes("[R2_A]")) {
            return reply(
              "invite+handoff 同目标去重。\n```group-actions\n" +
                JSON.stringify([
                  { type: "invite_role", role: "dev", reuseIdle: true, initialMessage: "R2_A_TASK" },
                  { type: "handoff", target: "研发", message: "R2_A_DUP" },
                ]) +
                "\n```",
            );
          }
          if (ownCmd.includes("[R2_B]") || (r2bAttempt === 1 && prompt.includes("系统完工自检续跑指令"))) {
            r2bAttempt += 1;
            if (r2bAttempt === 1) {
              return reply(
                "先派研发，另一项失败。\n```group-actions\n" +
                  JSON.stringify([
                    { type: "handoff", target: "研发", message: "R2_B_DEV" },
                    { type: "handoff", target: "不存在的角色", message: "FAIL" },
                  ]) +
                  "\n```",
              );
            }
            // Partial repair: only emit the replacement action for QA, omitting already-ok dev handoff
            return reply(
              "仅补发失败项给测试。\n```group-actions\n" +
                JSON.stringify([{ type: "handoff", target: "测试", message: "R2_B_QA" }]) +
                "\n```",
            );
          }
          if (ownCmd.includes("[R2_C]")) {
            return reply(
              "派发两路。\n```group-actions\n" +
                JSON.stringify([
                  { type: "handoff", target: "研发·1", message: "R2_C_DEV1" },
                  { type: "handoff", target: "研发·2", message: "R2_C_DEV2" },
                ]) +
                "\n```",
            );
          }
          if (ownCmd.includes("[R2_D_START]")) {
            return reply('派测试跑任务。\n```group-actions\n[{"type":"handoff","target":"测试","message":"R2_D_QA"}]\n```');
          }
          if (ownCmd.includes("[R2_D_HOLD_MOD]")) {
            return await new Promise((_resolve, reject) => {
              modAbortStarted = true;
              modAbortReject = reject;
            });
          }
          return reply("主管理已收到。");
        }

        if (ownCmd.includes("R2_A_TASK") || ownCmd.includes("R2_A_DUP")) {
          r2aDevCalls += 1;
          return reply("R2_A_DONE");
        }
        if (ownCmd.includes("R2_B_DEV")) {
          r2bDevCalls += 1;
          return reply("R2_B_DEV_DONE");
        }
        if (ownCmd.includes("R2_B_QA")) {
          r2bQaCalls += 1;
          return reply("R2_B_QA_DONE");
        }
        if (ownCmd.includes("R2_C_DEV1")) {
          return reply("R2_C_DEV1_RESULT");
        }
        if (ownCmd.includes("R2_C_DEV2")) {
          return reply('转测试。\n```group-actions\n[{"type":"handoff","target":"测试","message":"R2_C_QA_HOLD"}]\n```');
        }
        if (ownCmd.includes("R2_C_QA_HOLD")) {
          return await new Promise((_resolve, reject) => {
            qaDismissStarted = true;
            qaDismissReject = reject;
          });
        }
        if (ownCmd.includes("R2_D_QA")) {
          return reply('转研发接力。\n```group-actions\n[{"type":"handoff","target":"研发","message":"R2_D_DEV_WAIT"}]\n```');
        }
        if (ownCmd.includes("R2_D_DEV_WAIT")) {
          qaForAbortModStarted = true;
          await new Promise((r) => {
            releaseQaForAbortMod = r;
          });
          return reply("R2_D_DEV_FINISHED_WHILE_MOD_BUSY");
        }
        return reply("ok");
      },
      async abortTurn(reason) {
        if (opts.role === "qa" && qaDismissReject) {
          const rej = qaDismissReject;
          qaDismissReject = null;
          const err = new Error(reason || "aborted");
          err.aborted = true;
          err.code = "TURN_ABORTED";
          rej(err);
        }
        if (opts.role === "moderator" && modAbortReject) {
          const rej = modAbortReject;
          modAbortReject = null;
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
        alive = false;
      },
    };
  };

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 2 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // R2_A: invite_role + duplicate handoff to same target executes initial task once without Stage 2 retry
    const ca = mgr.createChat({ title: "R2_A", defaultCwd: dir, initialRoles: ["dev"] });
    await mgr.sendOwnerMessage(ca.id, "[R2_A]");
    await waitFor(() => r2aDevCalls === 1 && modCalls === 2);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(modCalls, 2, "R2_A must not trigger Stage 2 retry or duplicate reflow");
    assert.equal(r2aDevCalls, 1);

    // R2_B: Stage 2 partial repair preserves carriedDeferred so BOTH dev and qa run once
    const cb = mgr.createChat({ title: "R2_B", defaultCwd: dir, initialRoles: ["dev", "qa"] });
    const modBeforeB = modCalls;
    await mgr.sendOwnerMessage(cb.id, "[R2_B]");
    await waitFor(() => r2bDevCalls === 1 && r2bQaCalls === 1 && modCalls >= modBeforeB + 2);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(r2bAttempt, 2);
    assert.equal(r2bDevCalls, 1, "carriedDeferred must preserve turn-1 valid handoff across partial repair");
    assert.equal(r2bQaCalls, 1, "turn-2 repair handoff must also dispatch");

    // R2_C: removeMember (dismiss_role force:true) flushes deferredBatchFallback
    const cc = mgr.createChat({
      title: "R2_C",
      defaultCwd: dir,
      initialRoles: [{ role: "dev", label: "研发·1" }, { role: "dev", label: "研发·2" }, "qa"],
    });
    const modBeforeC = modCalls;
    await mgr.sendOwnerMessage(cc.id, "[R2_C]");
    await waitFor(() => qaDismissStarted);
    const qaC = mgr.getChat(cc.id).members.find((m) => m.role === "qa");
    await mgr.removeMember(cc.id, qaC.id, { force: true, reason: "强制回收测试" });
    await waitFor(() => modCalls === modBeforeC + 2);
    assert.match(modPrompts.at(-1), /R2_C_DEV1_RESULT/);
    assert.match(modPrompts.at(-1), /强制回收测试/);
    assert.equal(mgr._pendingAutoReflows.has(cc.id), false);

    // D: abortMemberTurn(moderator) deletes _pendingAutoReflows BEFORE abortTurn so finally cannot flush
    const cd = mgr.createChat({ title: "R2_D", defaultCwd: dir, initialRoles: ["dev", "qa"] });
    await mgr.sendOwnerMessage(cd.id, "[R2_D_START]");
    await waitFor(() => qaForAbortModStarted);
    const modHoldPromise = mgr.sendOwnerMessage(cd.id, "[R2_D_HOLD_MOD]");
    await waitFor(() => modAbortStarted);
    releaseQaForAbortMod();
    await waitFor(() => mgr._pendingAutoReflows.has(cd.id));
    const modCallsBeforeAbort = modCalls;
    const modD = mgr.getChat(cd.id).members.find((m) => m.role === "moderator");
    await mgr.abortMemberTurn(cd.id, modD.id, "人工中止主管理");
    await modHoldPromise.catch(() => {});
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(mgr._pendingAutoReflows.has(cd.id), false);
    assert.equal(modCalls, modCallsBeforeAbort, "aborting moderator must NOT spuriously flush pendingAutoReflow");
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Runtime callback prompts drive end-to-end autonomy without mid-task owner interruptions", async () => {
  const dir = makeTempDir("wb-autonomy-callbacks-");
  const modPrompts = [];
  let devCalls = 0;

  const sessionFactory = ({ role, memberId }) => ({
    alive: true,
    conversationId: `conv-${memberId}`,
    async sendTurn(prompt) {
      if (role === "moderator") {
        modPrompts.push(prompt);
        return { conversation_id: `conv-${memberId}`, response: "主管理已处理回调。", workLog: [] };
      }
      devCalls += 1;
      return { conversation_id: `conv-${memberId}`, response: `研发执行 #${devCalls} 完成`, workLog: [] };
    },
    close() {},
    async closeAndWait() {},
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chat = mgr.createChat({ title: "自主回流回调测试", defaultCwd: dir, initialRoles: ["dev"] });
    const rawChat = mgr.getRawChat(chat.id);
    const mod = rawChat.members.find((m) => m.role === "moderator");
    const dev = rawChat.members.find((m) => m.role === "dev");

    // 1. _buildAutoReflowContext
    const reflow = mgr._buildAutoReflowContext(rawChat, dev, mod);
    assert.match(reflow.reflowPrompt, /先判断整项任务是否已端到端彻底达标/);
    assert.match(reflow.reflowPrompt, /严禁中途停下来向主人汇报或反问“要不要继续”/);
    assert.match(reflow.reflowPrompt, /不可逆高危外部操作、显式硬门禁、缺失外部凭据\/人工交互/);

    // 2. _escalateVerificationFailureToModerator
    const escalated = mgr._escalateVerificationFailureToModerator(rawChat, dev, {
      issues: ["单测未跑通"],
      verification: { attempts: 1, maxAttempts: 2 },
    });
    assert.equal(escalated, true);
    await waitFor(() => modPrompts.some((p) => p.includes("系统完工自检升级")));
    const escalationPrompt = modPrompts.find((p) => p.includes("系统完工自检升级"));
    assert.match(escalationPrompt, /优先直接重排\/续推/);
    assert.match(escalationPrompt, /不要轻易停下来反问主人/);
    assert.match(escalationPrompt, /不可逆高危外部操作、显式硬门禁或缺失外部凭据\/人工交互/);

    // 3. _finalizeBatch (standard fanInPrompt)
    const fanInBatch = {
      id: "batch_fanin_test",
      title: "端到端并行批次",
      status: "running",
      notifyOnAllDone: true,
      autoDispatchBatch: false,
      tasks: [
        { taskId: "t1", memberId: dev.id, memberLabel: dev.label, role: "dev", status: "done", resultSnippet: "后端完成" },
      ],
    };
    mgr._finalizeBatch(rawChat, fanInBatch);
    await waitFor(() => modPrompts.some((p) => p.includes("并行分工批次汇总：端到端并行批次")));
    const fanInPrompt = modPrompts.find((p) => p.includes("并行分工批次汇总：端到端并行批次"));
    assert.match(fanInPrompt, /先判断整项任务是否已端到端彻底达标/);
    assert.match(fanInPrompt, /严禁做一步问一步或中途停下来向主人汇报反问/);
    assert.match(fanInPrompt, /不可逆高危外部操作、显式硬门禁、缺失外部凭据\/人工交互/);

    // 4. _finalizeBatch (autoDispatchBatch deferredBatchFallback when handed off to active worker)
    const devKey = mgr._runtimeKey(rawChat.id, dev.id);
    mgr._runtimes.set(devKey, { busy: true, inTurn: true });
    try {
      const fallbackBatch = {
        id: "batch_fallback_test",
        title: "下游中止兜底批次",
        status: "running",
        notifyOnAllDone: true,
        autoDispatchBatch: true,
        tasks: [
          {
            taskId: "t2",
            memberId: dev.id,
            memberLabel: dev.label,
            role: "dev",
            status: "done",
            deferredReflow: false,
            handedOffToWorker: true,
            resultSnippet: "已交接下游",
          },
        ],
      };
      mgr._finalizeBatch(rawChat, fallbackBatch);
      const pending = mgr._pendingAutoReflows.get(rawChat.id);
      assert.ok(pending);
      assert.match(pending.reflowPrompt, /若为人工主动叫停\/中止则勿擅自重启/);
      assert.match(pending.reflowPrompt, /优先自主重排\/续推/);
      assert.match(pending.reflowPrompt, /禁中途反问“要不要继续”/);
      assert.match(pending.reflowPrompt, /不可逆高危外部操作、显式硬门禁或缺失外部凭据\/人工交互/);
    } finally {
      mgr._runtimes.delete(devKey);
      mgr._pendingAutoReflows.delete(rawChat.id);
    }
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
