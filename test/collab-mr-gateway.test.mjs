import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CollabChatManager, parseGenericReviewInput } from "../src/collab-chat-manager.mjs";
import { createAdminServer } from "../src/admin-server.mjs";

function makeTempDir(prefix = "wb-mr-gw-test-") {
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

function createMockMrGateway({
  reviewers = [
    { name: "Reviewer-A·Agent", id: "rev_a_2001", extUserId: "rev_a_2001" },
    { name: "Reviewer-B·Agent", id: "rev_b_2002", extUserId: "rev_b_2002" },
  ],
  dispatcher = { name: "ReviewDispatcher", id: "disp_9001", extUserId: "disp_9001" },
  withDispatcherSpec = true,
} = {}) {
  const listeners = new Set();
  const sentCalls = [];
  const gateway = {
    config: {
      defaultGroupSessionId: "4_review_group",
      defaultAutoMerge: true,
      autoAttachFromDispatcher: true,
      autoRequestInitialReview: false,
      dispatcherBotName: dispatcher?.name || "ReviewDispatcher",
      reviewers: reviewers.map((r) => ({ ...r })),
    },
    sentCalls,
    setBindingsProvider() {},
    setChatMatcher() {},
    onEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(ev) {
      for (const fn of listeners) fn(ev);
    },
    buildReviewerOrder(preferred = "") {
      const list = reviewers.map((r) => ({ ...r }));
      if (!preferred) return list;
      const idx = list.findIndex((r) => r.id === preferred || r.name === preferred);
      if (idx > 0) {
        const [hit] = list.splice(idx, 1);
        list.unshift(hit);
      }
      return list;
    },
    resolveReviewerSpec(pref) {
      const p = String(pref || "").trim();
      if (!p) return null;
      const hit = reviewers.find(
        (r) => r.id === p || r.name === p || r.name.replace(/·Agent$/i, "") === p.replace(/·Agent$/i, ""),
      );
      if (hit) return { ...hit };
      if (dispatcher && (dispatcher.id === p || dispatcher.name === p)) {
        return { ...dispatcher };
      }
      return null;
    },
    fetchMrDetail: async (repoId, mrId) => ({
      repoId: String(repoId),
      mrId: String(mrId),
      repoName: "demo-server",
      title: `fix: mr ${mrId}`,
      sourceBranch: `fix/mr-${mrId}`,
      targetBranch: "main",
      state: "open",
    }),
    fetchMrCheckpoints: async () => ({
      allPass: false,
      approvedUsers: [],
      checkpoints: [],
    }),
    fetchPendingAiComments: async () => [],
    sendGroupMessage: async (payload) => {
      sentCalls.push({
        ...payload,
        mentionReviewer: payload.mentionReviewer ? { ...payload.mentionReviewer } : null,
        mentions: Array.isArray(payload.mentions) ? payload.mentions.map((m) => ({ ...m })) : payload.mentions,
      });
      const prefix = payload.mentionReviewer?.name ? `@${payload.mentionReviewer.name} ` : "";
      const fullText = prefix && !String(payload.text || "").startsWith("@") ? `${prefix}${payload.text}` : String(payload.text || "");
      return {
        ok: true,
        text: fullText,
        ids: [`out-msg-${sentCalls.length}`],
        groupSessionId: payload.groupSessionId || "4_review_group",
      };
    },
    pollBinding: async () => ({ state: "open" }),
    stop() {},
  };
  if (withDispatcherSpec && dispatcher) {
    gateway.getDispatcherReviewerSpec = () => ({ ...dispatcher });
  }
  return gateway;
}

test("parseGenericReviewInput ignores empty or whitespace-only fields instead of short-circuiting plugin/URL parsing", () => {
  const mrUrl = "https://git.example.com/org/demo-server/-/merge_requests?mrId=521&repoId=470110";

  // 1. Generic URL parsing with empty/whitespace repoId/mrId/repoName/repoPath
  const genericRes = parseGenericReviewInput({
    mrUrl,
    repoId: "",
    mrId: "   ",
    repoName: "",
    repoPath: "  ",
  });
  assert.equal(genericRes.repoId, "470110");
  assert.equal(genericRes.mrId, "521");
  assert.equal(genericRes.repoName, "demo-server");
  assert.equal(genericRes.repoPath, "org/demo-server");
  assert.equal(genericRes.rawUrl, mrUrl);

  // 2. Empty mrUrl falls back to url
  const fallbackUrlRes = parseGenericReviewInput({
    mrUrl: "   ",
    url: "https://git.example.com/web/repo/mr/detail?mrId=777&repoId=888",
    repoId: "",
    mrId: "",
  });
  assert.equal(fallbackUrlRes.repoId, "888");
  assert.equal(fallbackUrlRes.mrId, "777");

  // 3. pluginHost.matchCodeReviewUrl path must not be short-circuited by "" fields
  const mockHostMatch = {
    matchCodeReviewUrl(u) {
      return {
        providerId: "custom-cr",
        url: u,
        parsed: {
          repoId: "470110",
          mrId: "521",
          repoName: "demo-server",
          repoPath: "org/demo-server",
          platform: "custom-cr",
        },
      };
    },
  };
  const pluginMatchRes = parseGenericReviewInput(
    { mrUrl, repoId: "", mrId: "  ", repoName: "", repoPath: "" },
    mockHostMatch,
  );
  assert.equal(pluginMatchRes.repoId, "470110");
  assert.equal(pluginMatchRes.mrId, "521");
  assert.equal(pluginMatchRes.repoName, "demo-server");
  assert.equal(pluginMatchRes.repoPath, "org/demo-server");
  assert.equal(pluginMatchRes.platform, "custom-cr");

  // 4. pluginHost.getPrimaryCodeReview().parseInput path receives sanitized input & merges cleanly
  let receivedByPrimary = null;
  const mockHostPrimary = {
    matchCodeReviewUrl: () => null,
    getPrimaryCodeReview: () => ({
      id: "primary-cr",
      parseInput(input) {
        receivedByPrimary = input;
        return {
          repoId: "9001",
          mrId: "333",
          repoName: "app-core",
          repoPath: "team/app-core",
          url: input.url,
        };
      },
    }),
  };
  const primaryRes = parseGenericReviewInput(
    { mrUrl: "https://git.example.com/team/app-core/-/merge_requests?mrId=333&repoId=9001", repoId: "", mrId: " " },
    mockHostPrimary,
  );
  assert.equal("repoId" in receivedByPrimary, false, "empty repoId should be stripped before primary.parseInput");
  assert.equal("mrId" in receivedByPrimary, false, "whitespace mrId should be stripped before primary.parseInput");
  assert.equal(primaryRes.repoId, "9001");
  assert.equal(primaryRes.mrId, "333");
  assert.equal(primaryRes.repoName, "app-core");
  assert.equal(primaryRes.repoPath, "team/app-core");

  // 5. Explicit non-empty overrides still win over URL-parsed values
  const overrideRes = parseGenericReviewInput(
    { mrUrl, repoId: "999999", mrId: "654", repoName: "override-repo" },
    mockHostMatch,
  );
  assert.equal(overrideRes.repoId, "999999");
  assert.equal(overrideRes.mrId, "654");
  assert.equal(overrideRes.repoName, "override-repo");
});

test("invite_role(mr_review, author_gateway) with only mrUrl (omitted or blank repoId/mrId) parses and binds MR gateway member", async () => {
  const dir = makeTempDir();
  const mockGateway = createMockMrGateway();
  const pluginHost = {
    matchCodeReviewUrl(u) {
      const parsed = new URL(u);
      return {
        providerId: "mock-cr",
        url: u,
        parsed: {
          repoId: parsed.searchParams.get("repoId") || "",
          mrId: parsed.searchParams.get("mrId") || "",
          repoName: "demo-server",
          repoPath: "org/demo-server",
          platform: "mock-cr",
        },
      };
    },
    getPrimaryCodeReview: () => null,
    getCollabExtensions: () => [],
  };

  let turnIdx = 0;
  const sessionFactory = createFakeSessionFactory(async ({ role }) => {
    if (role === "moderator") {
      turnIdx += 1;
      if (turnIdx === 1) {
        return [
          "拉入 MR 评审网关跟踪 !521。",
          "```group-actions",
          JSON.stringify([
            {
              type: "invite_role",
              role: "mr_review",
              reviewMode: "author_gateway",
              mrUrl: "https://git.example.com/org/demo-server/-/merge_requests?mrId=521&repoId=470110",
            },
          ]),
          "```",
        ].join("\n");
      }
      return [
        "再拉入 !522（显式传空串 repoId/mrId）。",
        "```group-actions",
        JSON.stringify([
          {
            type: "invite_role",
            role: "mr_review",
            reviewMode: "author_gateway",
            mrUrl: "https://git.example.com/org/demo-server/-/merge_requests?mrId=522&repoId=470110",
            repoId: "",
            mrId: "   ",
            repoName: "",
          },
        ]),
        "```",
      ].join("\n");
    }
    return "收到";
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    pluginHost,
    logger: { log() {}, warn() {}, error() {} },
  });
  mgr.attach({ codeReviewGateway: mockGateway });

  try {
    const chat = mgr.createChat({ title: "URL解析回归" });
    await mgr.sendOwnerMessage(chat.id, "请跟踪这个 MR");
    await waitFor(() =>
      mgr.getRawChat(chat.id).members.some((m) => m.role === "mr_review" && m.engine === "mr_gateway" && m.mr?.mrId === "521"),
    );

    const m521 = mgr.getRawChat(chat.id).members.find((m) => m.mr?.mrId === "521");
    assert.equal(m521.mr.repoId, "470110");
    assert.equal(m521.mr.mrId, "521");
    assert.equal(m521.mr.repoName, "demo-server");

    await mgr.sendOwnerMessage(chat.id, "再跟踪 522");
    await waitFor(() =>
      mgr.getRawChat(chat.id).members.some((m) => m.role === "mr_review" && m.engine === "mr_gateway" && m.mr?.mrId === "522"),
    );
    const m522 = mgr.getRawChat(chat.id).members.find((m) => m.mr?.mrId === "522");
    assert.equal(m522.mr.repoId, "470110");
    assert.equal(m522.mr.mrId, "522");

    // 3. Pure OSS mode (no pluginHost): invite_role via group-actions with only mrUrl (?mrId=...&repoId=...)
    const ossDir = makeTempDir("wb-mr-gw-oss-");
    const ossGateway = createMockMrGateway();
    const ossMgr = new CollabChatManager({
      rootDir: ossDir,
      sessionFactory: createFakeSessionFactory(async ({ role }) => {
        if (role === "moderator") {
          return [
            "纯开源模式拉入 MR 评审网关。",
            "```group-actions",
            JSON.stringify([
              {
                type: "invite_role",
                role: "mr_review",
                reviewMode: "author_gateway",
                mrUrl: "https://git.example.com/org/demo-server/-/merge_requests?mrId=523&repoId=470110",
              },
            ]),
            "```",
          ].join("\n");
        }
        return "收到";
      }),
      logger: { log() {}, warn() {}, error() {} },
    });
    ossMgr.attach({ codeReviewGateway: ossGateway });
    try {
      const ossChat = ossMgr.createChat({ title: "纯开源模式 URL 解析" });
      await ossMgr.sendOwnerMessage(ossChat.id, "跟踪 523");
      await waitFor(() =>
        ossMgr.getRawChat(ossChat.id).members.some((m) => m.role === "mr_review" && m.engine === "mr_gateway" && m.mr?.mrId === "523"),
      );
      const m523 = ossMgr.getRawChat(ossChat.id).members.find((m) => m.mr?.mrId === "523");
      assert.equal(m523.mr.repoId, "470110");
      assert.equal(m523.mr.mrId, "523");
      assert.equal(m523.mr.repoName, "demo-server");
    } finally {
      ossGateway.stop();
      await ossMgr.stop();
      fs.rmSync(ossDir, { recursive: true, force: true });
    }
  } finally {
    mockGateway.stop();
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dispatcher_precheck (new & existing) records and persists lastInboundSender so handoff/@MR评审 replies mention precheck bot, and assignment/bind/reassign clear it", async () => {
  const dir = makeTempDir();
  const reviewerA = { name: "Reviewer-A·Agent", id: "rev_a_2001", extUserId: "rev_a_2001" };
  const reviewerB = { name: "Reviewer-B·Agent", id: "rev_b_2002", extUserId: "rev_b_2002" };
  const dispatcherBot = { name: "PrecheckBot", id: "bot_precheck_9001", extUserId: "bot_precheck_9001" };
  const mockGateway = createMockMrGateway({
    reviewers: [reviewerA, reviewerB],
    dispatcher: dispatcherBot,
  });

  let devReplyCount = 0;
  const sessionFactory = createFakeSessionFactory(async ({ role }) => {
    if (role === "dev") {
      devReplyCount += 1;
      return [
        `第 ${devReplyCount} 次处理完成，通过 MR评审回复外部群。`,
        "```group-actions",
        JSON.stringify([
          {
            type: "handoff",
            target: "MR评审",
            message: `!521 已清零第 ${devReplyCount} 轮检查项，请继续处理`,
          },
        ]),
        "```",
      ].join("\n");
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
    const chat = mgr.createChat({ title: "demo-server !521 前置门控测试" });
    const rawChat = mgr.getRawChat(chat.id);
    mgr._addAgyMemberSync(rawChat, { role: "dev", label: "研发", cwd: "/tmp/workspace/demo-server" });

    // 1. dispatcher_precheck (existing=false) with currentReviewer=null -> records PrecheckBot and dev handoff mentions PrecheckBot
    mockGateway.emit({
      type: "dispatcher_precheck",
      existing: false,
      mrKey: "mr_470110_521",
      precheck: {
        repoId: "470110",
        mrId: "521",
        repoName: "demo-server",
        mrUrl: "https://git.example.com/org/demo-server/-/merge_requests?mrId=521&repoId=470110",
        title: "fix: precheck mention",
        sourceBranch: "fix/mr-521",
        targetBranch: "main",
      },
      replyTarget: { extUserId: "bot_precheck_9001", name: "PrecheckBot" },
      msg: {
        sessionId: "4_review_group",
        senderId: "bot_precheck_9001",
        senderName: "PrecheckBot",
        text: "存在待确认评论（status=3），暂未派发评审。",
      },
      dedupIds: ["pre-1"],
    });

    await waitFor(() => mockGateway.sentCalls.length >= 1);
    const mrMember = mgr.getRawChat(chat.id).members.find((m) => m.role === "mr_review" && m.mr?.mrId === "521");
    assert.ok(mrMember);
    assert.equal(mrMember.mr.currentReviewer, null);
    assert.equal(mrMember.mr.lastInboundSender?.id, "bot_precheck_9001");
    assert.equal(mrMember.mr.lastInboundSender?.extUserId, "bot_precheck_9001");
    assert.equal(mrMember.mr.lastInboundSender?.name, "PrecheckBot");
    assert.equal(mrMember.mr.lastInboundSender?.source, "dispatcher_precheck");
    assert.ok(mrMember.mr.lastInboundSender?.at > 0);
    assert.equal(mockGateway.sentCalls[0].mentionReviewer?.id, "bot_precheck_9001");
    assert.equal(mockGateway.sentCalls[0].mentionReviewer?.extUserId, "bot_precheck_9001");
    assert.equal(mockGateway.sentCalls[0].mentionReviewer?.name, "PrecheckBot");

    // 2. Verify persistence across manager restart (_normalizeLoadedChat preserves lastInboundSender including custom *UserId)
    const mgrReloaded = new CollabChatManager({
      rootDir: dir,
      sessionFactory,
      logger: { log() {}, warn() {}, error() {} },
    });
    try {
      const reloadedMember = mgrReloaded
        .getRawChat(chat.id)
        .members.find((m) => m.role === "mr_review" && m.mr?.mrId === "521");
      assert.equal(reloadedMember?.mr?.lastInboundSender?.id, "bot_precheck_9001");
      assert.equal(reloadedMember?.mr?.lastInboundSender?.extUserId, "bot_precheck_9001");
      assert.equal(reloadedMember?.mr?.lastInboundSender?.name, "PrecheckBot");
      assert.equal(reloadedMember?.mr?.lastInboundSender?.source, "dispatcher_precheck");
    } finally {
      await mgrReloaded.stop();
    }

    // 3. dispatcher_assignment (existing=true) binds Reviewer-A and clears lastInboundSender -> next reply @ Reviewer-A
    mockGateway.emit({
      type: "dispatcher_assignment",
      existing: true,
      chatId: chat.id,
      memberId: mrMember.id,
      mrKey: "mr_470110_521",
      dispatch: { assignedReviewer: reviewerA },
      msg: { sessionId: "4_review_group", text: "已分配 Reviewer-A·Agent 评审" },
      dedupIds: ["assign-1"],
    });

    assert.equal(mrMember.mr.currentReviewer?.id, reviewerA.id);
    assert.equal(mrMember.mr.lastInboundSender, null, "dispatcher_assignment must clear lastInboundSender");

    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "!521 请评审",
      mentionReviewer: true,
    });
    assert.equal(mockGateway.sentCalls.length, 2);
    assert.equal(mockGateway.sentCalls[1].mentionReviewer?.id, reviewerA.id);
    assert.equal(mockGateway.sentCalls[1].mentionReviewer?.name, reviewerA.name);

    // 4. dispatcher_precheck (existing=true) while Reviewer-A is bound -> preserves Reviewer-A, updates lastInboundSender to PrecheckBot (fallback via getDispatcherReviewerSpec when senderId missing), dev reply @ PrecheckBot!
    mockGateway.emit({
      type: "dispatcher_precheck",
      existing: true,
      chatId: chat.id,
      memberId: mrMember.id,
      mrKey: "mr_470110_521",
      msg: {
        sessionId: "4_review_group",
        senderName: "PrecheckBot",
        text: "存在新的合并冲突，请处理。",
      },
      dedupIds: ["pre-2"],
    });

    await waitFor(() => mockGateway.sentCalls.length >= 3);
    assert.equal(mrMember.mr.currentReviewer?.id, reviewerA.id, "existing currentReviewer must not be overwritten");
    assert.equal(mrMember.mr.lastInboundSender?.id, dispatcherBot.id, "missing senderId should fall back to dispatcher spec");
    assert.equal(mockGateway.sentCalls[2].mentionReviewer?.id, dispatcherBot.id);
    assert.equal(mockGateway.sentCalls[2].mentionReviewer?.name, dispatcherBot.name);

    // 5. bind_reviewer clears lastInboundSender -> next reply @ Reviewer-B (not PrecheckBot)
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "bind_reviewer",
      preferredReviewer: reviewerB.id,
      reason: "切换绑定评审人",
    });
    assert.equal(mrMember.mr.currentReviewer?.id, reviewerB.id);
    assert.equal(mrMember.mr.lastInboundSender, null, "bind_reviewer must clear lastInboundSender");

    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "!521 已绑定请你复审",
      mentionReviewer: true,
    });
    assert.equal(mockGateway.sentCalls[3].mentionReviewer?.id, reviewerB.id);

    // 6. reviewer_feedback from another user while Reviewer-B is bound -> reply @ that feedback sender; then round-robin reassign clears lastInboundSender
    mockGateway.emit({
      type: "reviewer_feedback",
      chatId: chat.id,
      memberId: mrMember.id,
      replyTarget: { extUserId: "guest_3003", name: "OtherColleague" },
      msg: {
        sessionId: "4_review_group",
        senderId: "guest_3003",
        senderName: "OtherColleague",
        text: "这里边界条件漏判空了，请补一下",
      },
      dedupIds: ["fb-other-1"],
    });

    await waitFor(() => mockGateway.sentCalls.length >= 5);
    assert.equal(mrMember.mr.currentReviewer?.id, reviewerB.id);
    assert.equal(mrMember.mr.lastInboundSender?.id, "guest_3003");
    assert.equal(mrMember.mr.lastInboundSender?.source, "reviewer_feedback");
    assert.equal(mockGateway.sentCalls[4].mentionReviewer?.id, "guest_3003");
    assert.equal(mockGateway.sentCalls[4].mentionReviewer?.name, "OtherColleague");

    // Round-robin reassign (no preferredReviewer) must also clear lastInboundSender and @ rotated reviewer
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "reassign",
      silent: false,
      reason: "轮换评审人",
    });
    assert.equal(mrMember.mr.lastInboundSender, null, "reassign must clear lastInboundSender");
    assert.equal(mrMember.mr.currentReviewer?.id, reviewerA.id);
    assert.equal(mockGateway.sentCalls[5].mentionReviewer?.id, reviewerA.id);

    // 7. dispatcher_assignment (existing=false) racing against an existing precheck-bound MR clears lastInboundSender and binds assignedReviewer
    mrMember.mr.currentReviewer = null;
    mrMember.mr.lastInboundSender = {
      id: dispatcherBot.id,
      uid: dispatcherBot.id,
      userId: dispatcherBot.id,
      extUserId: dispatcherBot.extUserId,
      name: dispatcherBot.name,
      source: "dispatcher_precheck",
      at: Date.now(),
    };
    mockGateway.emit({
      type: "dispatcher_assignment",
      existing: false,
      mrKey: "mr_470110_521",
      dispatch: {
        repoId: "470110",
        mrId: "521",
        repoName: "demo-server",
        mrUrl: "https://git.example.com/org/demo-server/-/merge_requests?mrId=521&repoId=470110",
        title: "fix: precheck mention",
        sourceBranch: "fix/mr-521",
        targetBranch: "main",
        assignedReviewer: reviewerB,
      },
      msg: { sessionId: "4_review_group", text: "已分配给 Reviewer-B·Agent" },
      dedupIds: ["assign-race-1"],
    });
    await waitFor(() => mrMember.mr.currentReviewer?.id === reviewerB.id);
    assert.equal(mrMember.mr.lastInboundSender, null, "dispatcher_assignment(existing=false) onto existing MR must clear lastInboundSender");
  } finally {
    mockGateway.stop();
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mrControl send_group fallback to getDispatcherReviewerSpec and explicit mentions / mentionTarget / mentionReviewer:false precedence", async () => {
  const dir = makeTempDir();
  const reviewerA = { name: "Reviewer-A·Agent", id: "rev_a_2001", extUserId: "rev_a_2001" };
  const dispatcherBot = { name: "DispatcherBot", id: "disp_9001", extUserId: "disp_9001" };
  const mockGateway = createMockMrGateway({
    reviewers: [reviewerA],
    dispatcher: dispatcherBot,
    withDispatcherSpec: true,
  });

  const sessionFactory = createFakeSessionFactory(async ({ role, prompt }) => {
    if (role === "dev" && prompt.includes("发显式mentions")) {
      return [
        "使用 mr_control 指定 mentions。",
        "```group-actions",
        JSON.stringify([
          {
            type: "mr_control",
            target: "MR评审",
            action: "send_group",
            text: "请两位同学确认一下变更",
            mentions: [{ uid: "u_explicit_1", name: "ExplicitUser" }],
          },
        ]),
        "```",
      ].join("\n");
    }
    if (role === "dev" && prompt.includes("发无mention消息")) {
      return [
        "使用 mr_control 关闭默认 @。",
        "```group-actions",
        JSON.stringify([
          {
            type: "mr_control",
            target: "MR评审",
            action: "send_group",
            text: "同步一下进度，无需 @ 评审人",
            mentionReviewer: false,
          },
        ]),
        "```",
      ].join("\n");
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
    const chat = mgr.createChat({ title: "提及优先级测试" });
    const rawChat = mgr.getRawChat(chat.id);
    const dev = mgr._addAgyMemberSync(rawChat, { role: "dev", label: "研发" });

    const inv = await mgr.inviteMember(chat.id, {
      role: "mr_review",
      reviewMode: "author_gateway",
      mrUrl: "https://git.example.com/org/demo-server/-/merge_requests?mrId=601&repoId=470110",
      requestInitialReview: false,
    });
    const mrMember = mgr.getRawChat(chat.id).members.find((m) => m.id === inv.member.id);
    assert.equal(mrMember.mr.currentReviewer, null);
    assert.equal(mrMember.mr.lastInboundSender, null);

    // 1. Both currentReviewer and lastInboundSender are null -> falls back to getDispatcherReviewerSpec()
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "!601 请求协助分派",
      mentionReviewer: true,
    });
    assert.equal(mockGateway.sentCalls.length, 1);
    assert.equal(mockGateway.sentCalls[0].mentionReviewer?.id, dispatcherBot.id);
    assert.equal(mockGateway.sentCalls[0].mentionReviewer?.name, dispatcherBot.name);
    assert.deepEqual(mockGateway.sentCalls[0].mentions, []);

    // Bind Reviewer-A and set a lastInboundSender so we can verify higher-priority overrides
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "bind_reviewer",
      preferredReviewer: reviewerA.id,
    });
    mrMember.mr.lastInboundSender = {
      id: "sender_last_1",
      uid: "sender_last_1",
      userId: "sender_last_1",
      name: "LastSender",
      source: "reviewer_feedback",
      at: Date.now(),
    };

    // 2. Explicit mentionTarget wins over lastInboundSender and currentReviewer
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "直接找目标同学",
      mentionReviewer: true,
      mentionTarget: { uid: "u_direct_9", name: "DirectTarget" },
    });
    assert.equal(mockGateway.sentCalls[1].mentionReviewer?.id, "u_direct_9");
    assert.equal(mockGateway.sentCalls[1].mentionReviewer?.name, "DirectTarget");

    // 3. Inline @{uid} placeholder does not force default mentionReviewer
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "@{987654321} 请看下这个 MR",
      mentionReviewer: true,
    });
    assert.equal(mockGateway.sentCalls[2].mentionReviewer, null);

    // 4. group-actions mr_control with explicit mentions passes mentions through and does NOT inject default reviewer
    await mgr.sendOwnerMessage(chat.id, `@${dev.label} 发显式mentions`);
    await waitFor(() => mockGateway.sentCalls.length >= 4);
    assert.equal(mockGateway.sentCalls[3].mentionReviewer, null);
    assert.deepEqual(mockGateway.sentCalls[3].mentions, [{ uid: "u_explicit_1", name: "ExplicitUser" }]);

    // 5. group-actions mr_control with mentionReviewer: false does NOT inject default reviewer
    await mgr.sendOwnerMessage(chat.id, `@${dev.label} 发无mention消息`);
    await waitFor(() => mockGateway.sentCalls.length >= 5);
    assert.equal(mockGateway.sentCalls[4].mentionReviewer, null);
    assert.deepEqual(mockGateway.sentCalls[4].mentions, []);
  } finally {
    mockGateway.stop();
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("QA regressions: narrow inline @{uid}/@{all} regex, merge mentionTarget+mentions/placeholder without loss, and ID-bearing candidate priority", async () => {
  const dir = makeTempDir("wb-mr-qa-reg-");
  const reviewerA = { name: "Reviewer-A·Agent", id: "rev_a_2001", extUserId: "rev_a_2001" };
  const dispatcherBot = { name: "DispatcherBot", id: "disp_9001", extUserId: "disp_9001" };
  const mockGateway = createMockMrGateway({
    reviewers: [reviewerA],
    dispatcher: dispatcherBot,
    withDispatcherSpec: true,
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createFakeSessionFactory(async () => "收到"),
    logger: { log() {}, warn() {}, error() {} },
  });
  mgr.attach({ codeReviewGateway: mockGateway });

  try {
    const chat = mgr.createChat({ title: "QA回归测试" });
    const inv = await mgr.inviteMember(chat.id, {
      role: "mr_review",
      reviewMode: "author_gateway",
      mrUrl: "https://git.example.com/org/demo-server/-/merge_requests?mrId=701&repoId=470110",
      preferredReviewer: reviewerA.id,
      requestInitialReview: false,
    });
    const mrMember = mgr.getRawChat(chat.id).members.find((m) => m.id === inv.member.id);

    // 1. Defect 2: non-numeric template variables like @{env_name}, @{uid}, @{var}, @{abc123} must NOT suppress auto-@
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "请核对模板变量 @{env_name}、@{uid}、@{var} 与 @{abc123} 的配置",
      mentionReviewer: true,
    });
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer?.id, reviewerA.id);
    assert.deepEqual(mockGateway.sentCalls.at(-1).mentions, []);

    // Valid @{all} (case-insensitive) suppresses default auto-@
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "@{ALL} 同步下发布进度",
      mentionReviewer: true,
    });
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer, null);
    assert.deepEqual(mockGateway.sentCalls.at(-1).mentions, []);

    // 2. Defect 3: mentionTarget + explicit mentions merges & deduplicates into mentions and clears mentionReviewer
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "两位同学请一起确认",
      mentionReviewer: true,
      mentionTarget: { uid: "1001", name: "TargetA" },
      mentions: [{ uid: "2002", name: "UserB" }],
    });
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer, null);
    assert.deepEqual(
      mockGateway.sentCalls.at(-1).mentions.map((m) => ({ uid: m.uid || m.id, name: m.name })),
      [
        { uid: "1001", name: "TargetA" },
        { uid: "2002", name: "UserB" },
      ],
    );

    // Dedup when mentionTarget UID already exists in mentions
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "去重检查",
      mentionReviewer: true,
      mentionTarget: { uid: "2002", name: "UserB" },
      mentions: [
        { uid: "2002", name: "UserB" },
        { uid: "3003", name: "UserC" },
      ],
    });
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer, null);
    assert.deepEqual(
      mockGateway.sentCalls.at(-1).mentions.map((m) => ({ uid: m.uid || m.id, name: m.name })),
      [
        { uid: "2002", name: "UserB" },
        { uid: "3003", name: "UserC" },
      ],
    );

    // Upgrade name-only entry in mentions when mentionTarget provides UID for same name
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "同名补全UID去重",
      mentionReviewer: true,
      mentionTarget: { uid: "1001", name: "TargetA" },
      mentions: [{ name: "TargetA" }],
    });
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer, null);
    assert.equal(mockGateway.sentCalls.at(-1).mentions.length, 1);
    assert.equal(mockGateway.sentCalls.at(-1).mentions[0].uid, "1001");
    assert.equal(mockGateway.sentCalls.at(-1).mentions[0].name, "TargetA");

    // mentionTarget + valid inline @{2002} merges mentionTarget into mentions and clears mentionReviewer
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "@{2002} 麻烦与目标同学对齐",
      mentionReviewer: true,
      mentionTarget: { uid: "1001", name: "TargetA" },
    });
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer, null);
    assert.deepEqual(
      mockGateway.sentCalls.at(-1).mentions.map((m) => ({ uid: m.uid || m.id, name: m.name })),
      [{ uid: "1001", name: "TargetA" }],
    );

    // mentionTarget alone (with template variable @{env_name}) still uses mentionReviewer single-target channel
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "请确认 @{env_name} 变量值",
      mentionReviewer: true,
      mentionTarget: { uid: "1001", name: "TargetA" },
    });
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer?.id, "1001");
    assert.deepEqual(mockGateway.sentCalls.at(-1).mentions, []);

    // mentionReviewer: false must NOT merge mentionTarget even when mentions is provided
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "关闭自动@",
      mentionReviewer: false,
      mentionTarget: { uid: "1001", name: "TargetA" },
      mentions: [{ uid: "2002", name: "UserB" }],
    });
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer, null);
    assert.deepEqual(mockGateway.sentCalls.at(-1).mentions, [{ uid: "2002", name: "UserB" }]);

    // 3. Defect 4: ID-less lastInboundSender must NOT shadow ID-bearing currentReviewer or dispatcher
    mrMember.mr.lastInboundSender = {
      id: "",
      uid: "",
      userId: "",
      name: "UnknownNameOnlySender",
      source: "reviewer_feedback",
      at: Date.now(),
    };
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "无ID反馈方不能压死有效currentReviewer",
      mentionReviewer: true,
    });
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer?.id, reviewerA.id);
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer?.name, reviewerA.name);

    // When currentReviewer is null and lastInboundSender has no ID, fall back to ID-bearing dispatcher spec
    mrMember.mr.currentReviewer = null;
    await mgr.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: "无ID反馈方且无currentReviewer时回落有效dispatcher",
      mentionReviewer: true,
    });
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer?.id, dispatcherBot.id);
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer?.name, dispatcherBot.name);

    // Only when NO candidate has any ID, degrade to name-only lastInboundSender for plugin-side lookup
    const savedGetDispatcher = mockGateway.getDispatcherReviewerSpec;
    mockGateway.getDispatcherReviewerSpec = () => null;
    try {
      await mgr.mrControl(chat.id, mrMember.id, {
        action: "send_group",
        text: "全部候选均无ID时降级保留name",
        mentionReviewer: true,
      });
      assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer?.id, "");
      assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer?.name, "UnknownNameOnlySender");
    } finally {
      mockGateway.getDispatcherReviewerSpec = savedGetDispatcher;
    }
  } finally {
    mockGateway.stop();
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP route POST /api/chats/:id/members/:mid/mr/:action forwards mentions and mentionTarget to mrControl", async () => {
  const dir = makeTempDir("wb-mr-http-route-");
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({}, null, 2), "utf8");

  const reviewerA = { name: "Reviewer-A·Agent", id: "rev_a_2001", extUserId: "rev_a_2001" };
  const mockGateway = createMockMrGateway({ reviewers: [reviewerA] });
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createFakeSessionFactory(async () => "收到"),
    logger: { log() {}, warn() {}, error() {} },
  });
  mgr.attach({ codeReviewGateway: mockGateway });

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    port: 0,
    collabChats: mgr,
    initialConfig: {},
    autoStartBridge: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
  });
  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    const chat = mgr.createChat({ title: "HTTP路由透传测试" });
    const inv = await mgr.inviteMember(chat.id, {
      role: "mr_review",
      reviewMode: "author_gateway",
      mrUrl: "https://git.example.com/org/demo-server/-/merge_requests?mrId=801&repoId=470110",
      preferredReviewer: reviewerA.id,
      requestInitialReview: false,
    });
    const endpoint = `${base}/api/chats/${encodeURIComponent(chat.id)}/members/${encodeURIComponent(inv.member.id)}/mr/send-group`;

    // 1. Explicit mentions passed via HTTP body
    const res1 = await (
      await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "HTTP透传mentions",
          mentions: [{ uid: "u_http_1", name: "HttpUser1" }],
        }),
      })
    ).json();
    assert.equal(res1.ok, true);
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer, null);
    assert.deepEqual(mockGateway.sentCalls.at(-1).mentions, [{ uid: "u_http_1", name: "HttpUser1" }]);

    // 2. Explicit mentionTarget passed via HTTP body
    const res2 = await (
      await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "HTTP透传mentionTarget",
          mentionTarget: { uid: "u_http_2", name: "HttpTarget2" },
        }),
      })
    ).json();
    assert.equal(res2.ok, true);
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer?.id, "u_http_2");
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer?.name, "HttpTarget2");
    assert.deepEqual(mockGateway.sentCalls.at(-1).mentions, []);

    // 3. Combined mentionTarget + mentions passed via HTTP body -> merged into mentions, mentionReviewer cleared
    const res3 = await (
      await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "HTTP组合透传",
          mentionTarget: { uid: "u_http_2", name: "HttpTarget2" },
          mentions: [{ uid: "u_http_1", name: "HttpUser1" }],
        }),
      })
    ).json();
    assert.equal(res3.ok, true);
    assert.equal(mockGateway.sentCalls.at(-1).mentionReviewer, null);
    assert.deepEqual(
      mockGateway.sentCalls.at(-1).mentions.map((m) => ({ uid: m.uid || m.id, name: m.name })),
      [
        { uid: "u_http_2", name: "HttpTarget2" },
        { uid: "u_http_1", name: "HttpUser1" },
      ],
    );
  } finally {
    await admin.stop();
    mockGateway.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
