import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeChatRefAttachment,
  buildChatReferenceContext,
  formatChatRefsForPrompt,
  searchReferenceableChats,
  formatChatLookupResultForPrompt,
} from "../src/chat-reference.mjs";

const BASE_TS = 1735689600000; // 2025-01-01 00:00:00 UTC

function makeActiveChat(overrides = {}) {
  return {
    id: "chat_active_1",
    title: "OAuth 刷新竞态排查",
    status: "active",
    createdAt: BASE_TS,
    updatedAt: BASE_TS + 60_000,
    defaultCwd: "/workspace/auth-service",
    previewDomain: "auth-dev.example.com",
    linkedChannel: {
      sessionId: "4_10001",
      sessionTitle: "Auth 研发群",
    },
    members: [
      { id: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理", status: "idle" },
      { id: "m_dev", role: "dev", label: "后端研发", roleTag: "研发", status: "idle" },
      {
        id: "m_mr",
        role: "mr_review",
        engine: "mr_gateway",
        label: "MR !506",
        roleTag: "MR 评审",
        status: "reviewing",
        mr: {
          repoName: "auth-service",
          mrId: 506,
          sourceBranch: "fix/oauth-mutex",
          targetBranch: "main",
        },
      },
      {
        id: "m_peer",
        role: "mr_review",
        engine: "agy",
        label: "评审员",
        roleTag: "他人 MR 评审",
        status: "idle",
        peerMr: {
          repoName: "gateway",
          mrId: 88,
          author: "alice",
          sourceBranch: "feat/retry",
        },
      },
    ],
    resources: [
      {
        id: "res_1",
        kind: "doc",
        title: "OAuth 刷新设计文档",
        path: "/workspace/auth-service/docs/oauth.md",
        url: "",
        summary: "单飞锁刷新策略",
        status: "ready",
        updatedAt: BASE_TS + 10_000,
      },
      {
        id: "res_2",
        kind: "test",
        title: "auth-refresh.test.mjs",
        path: "/workspace/auth-service/test/auth-refresh.test.mjs",
        url: "",
        summary: "12 passed",
        status: "passed",
        updatedAt: BASE_TS + 20_000,
      },
    ],
    timeline: [
      {
        id: "msg_sys_init",
        ts: BASE_TS + 1000,
        kind: "system",
        sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
        text: "已创建协作对话「OAuth 刷新竞态排查」，群内成员：主管理、后端研发",
      },
      {
        id: "msg_owner_1",
        ts: BASE_TS + 2000,
        kind: "owner",
        sender: { memberId: "owner", role: "owner", label: "我", roleTag: "" },
        text: "线上高峰期出现 OAuth token 刷新竞态导致批量 401，请定位根因并给出修复方案。",
      },
      {
        id: "msg_sys_wt",
        ts: BASE_TS + 3000,
        kind: "system",
        sender: { memberId: "system", role: "system", label: "Worktree", roleTag: "" },
        text: "为「后端研发」就绪工作目录：/tmp/wt-auth",
      },
      {
        id: "msg_dev_1",
        ts: BASE_TS + 4000,
        kind: "member",
        sender: { memberId: "m_dev", role: "dev", label: "后端研发", roleTag: "研发" },
        text: "已定位：refreshToken() 没有 single-flight 并发合并，并发请求同时触发 refresh 导致旧 token 失效。建议引入按 userId 分片的 promise 合并锁。",
        attachments: [{ id: "att_1", name: "token-race-trace.log", kind: "file" }],
      },
      {
        id: "msg_mod_1",
        ts: BASE_TS + 5000,
        kind: "member",
        sender: { memberId: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理" },
        text: "方案可行，记得补上 refresh 超时清理锁的边界单测。",
        replyTo: { id: "msg_dev_1", author: "后端研发", snippet: "引入按 userId 分片的 promise 合并锁" },
      },
    ],
    ...overrides,
  };
}

function makeArchivedChat(overrides = {}) {
  return {
    id: "chat_archived_1",
    title: "历史 Redis 缓存雪崩复盘",
    status: "archived",
    createdAt: BASE_TS - 86_400_000,
    updatedAt: BASE_TS - 3_600_000,
    defaultCwd: "/workspace/cache-proxy",
    members: [
      { id: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理", status: "idle" },
      { id: "m_qa", role: "qa", label: "测试工程师", roleTag: "QA", status: "idle" },
    ],
    resources: [],
    timeline: [
      {
        id: "arch_msg_1",
        ts: BASE_TS - 7_200_000,
        kind: "owner",
        sender: { memberId: "owner", role: "owner", label: "我" },
        text: "复盘上周 Redis 热点 key 过期引起的缓存穿透和 DB 抖动问题。",
      },
      {
        id: "arch_msg_2",
        ts: BASE_TS - 3_600_000,
        kind: "member",
        sender: { memberId: "m_qa", role: "qa", label: "测试工程师", roleTag: "QA" },
        text: "结论：对热点 key 加上随机 jitter TTL（±15%）并使用逻辑过期 + 后台异步续期，压测 QPS 稳定在 45k。",
      },
    ],
    ...overrides,
  };
}

// =============================================================================
// 1. normalizeChatRefAttachment
// =============================================================================

test("normalizeChatRefAttachment rejects invalid inputs", () => {
  assert.equal(normalizeChatRefAttachment(null), null);
  assert.equal(normalizeChatRefAttachment(undefined), null);
  assert.equal(normalizeChatRefAttachment("chat_1"), null);
  assert.equal(normalizeChatRefAttachment({}), null);
  assert.equal(normalizeChatRefAttachment({ chatId: "   ", id: "  " }), null);
});

test("normalizeChatRefAttachment normalizes fields, defaults, archived status, and length caps", () => {
  const minimal = normalizeChatRefAttachment({ chatId: "chat_abc" });
  assert.deepEqual(minimal, {
    id: "ref_chat_abc",
    kind: "chat_ref",
    chatId: "chat_abc",
    title: "chat_abc",
    name: "chat_abc",
    status: "active",
    updatedAt: 0,
    messageCount: 0,
    defaultCwd: "",
    previewSnippet: "",
    note: "",
    filePath: "",
  });

  // Fallback to id when chatId is missing, and archived flag support
  const fromRawChat = normalizeChatRefAttachment({
    id: "chat_old_9",
    title: "  旧需求讨论  ",
    status: "archived",
    updatedAt: 1700000000000,
    timeline: [{ id: "1" }, { id: "2" }, { id: "3" }],
    defaultCwd: " /repo/app ",
    previewSnippet: "A".repeat(400),
    note: "B".repeat(700),
    filePath: " /state/chats/chat_old_9.json ",
  });
  assert.equal(fromRawChat.id, "chat_old_9");
  assert.equal(fromRawChat.kind, "chat_ref");
  assert.equal(fromRawChat.chatId, "chat_old_9");
  assert.equal(fromRawChat.title, "旧需求讨论");
  assert.equal(fromRawChat.name, "旧需求讨论");
  assert.equal(fromRawChat.status, "archived");
  assert.equal(fromRawChat.updatedAt, 1700000000000);
  assert.equal(fromRawChat.messageCount, 3);
  assert.equal(fromRawChat.defaultCwd, "/repo/app");
  assert.equal(fromRawChat.previewSnippet.length, 300);
  assert.equal(fromRawChat.note.length, 500);
  assert.equal(fromRawChat.filePath, "/state/chats/chat_old_9.json");

  // Long title/name truncation to 200
  const longTitle = normalizeChatRefAttachment({
    chatId: "chat_long",
    title: "标题".repeat(150),
    name: "名称".repeat(150),
  });
  assert.equal(longTitle.title.length, 200);
  assert.equal(longTitle.name.length, 200);
});

// =============================================================================
// 2. buildChatReferenceContext
// =============================================================================

test("buildChatReferenceContext handles active and archived chats, metadata, resources, and skips noisy system messages", () => {
  const active = makeActiveChat();
  const ctx = buildChatReferenceContext(active, {
    filePath: "/state/chats/chat_active_1.json",
  });

  assert.equal(ctx.meta.id, "chat_active_1");
  assert.equal(ctx.meta.title, "OAuth 刷新竞态排查");
  assert.equal(ctx.meta.status, "active");
  assert.equal(ctx.meta.statusLabel, "活跃");
  assert.equal(ctx.meta.defaultCwd, "/workspace/auth-service");
  assert.equal(ctx.meta.previewDomain, "auth-dev.example.com");
  assert.deepEqual(ctx.meta.linkedChannel, { sessionId: "4_10001", sessionTitle: "Auth 研发群" });
  assert.equal(ctx.meta.members.length, 4);
  assert.match(ctx.meta.members[2].mrSummary, /auth-service !506/);
  assert.match(ctx.meta.members[3].mrSummary, /评审 gateway !88/);

  // Resources sorted newest first
  assert.equal(ctx.resources.length, 2);
  assert.equal(ctx.resources[0].id, "res_2");
  assert.equal(ctx.resources[1].id, "res_1");

  // Noisy system messages skipped (msg_sys_init, msg_sys_wt), only 3 real messages kept
  assert.equal(ctx.totalMessages, 5);
  assert.equal(ctx.messages.length, 3);
  assert.deepEqual(
    ctx.messages.map((m) => m.id),
    ["msg_owner_1", "msg_dev_1", "msg_mod_1"],
  );
  assert.equal(ctx.truncated, false);
  assert.equal(ctx.filePath, "/state/chats/chat_active_1.json");

  // Prompt text contains header, resources, messages, filePath, and API hint
  assert.match(ctx.promptText, /OAuth 刷新竞态排查/);
  assert.match(ctx.promptText, /活跃/);
  assert.match(ctx.promptText, /OAuth 刷新设计文档/);
  assert.match(ctx.promptText, /token-race-trace\.log/);
  assert.match(ctx.promptText, /\/state\/chats\/chat_active_1\.json/);
  assert.match(ctx.promptText, /GET \$WORKBENCH_BRIDGE_URL\/api\/chats\/chat_active_1\/reference-context/);

  // Archived chat
  const archived = makeArchivedChat();
  const archCtx = buildChatReferenceContext(archived);
  assert.equal(archCtx.meta.status, "archived");
  assert.equal(archCtx.meta.statusLabel, "已归档");
  assert.equal(archCtx.messages.length, 2);
  assert.match(archCtx.promptText, /状态: 已归档/);
  assert.match(archCtx.promptText, /jitter TTL/);
});

test("buildChatReferenceContext caps resources at 12 and omits dismissed resources", () => {
  const manyResources = Array.from({ length: 16 }, (_, i) => ({
    id: `r_${i}`,
    kind: i % 2 === 0 ? "doc" : "artifact",
    title: `Resource ${i}`,
    path: `/repo/file-${i}.md`,
    summary: `Summary ${i}`,
    status: "ready",
    updatedAt: BASE_TS + i * 1000,
    dismissed: i === 15, // latest one dismissed
  }));
  const chat = makeActiveChat({ resources: manyResources });
  const ctx = buildChatReferenceContext(chat);

  assert.equal(ctx.resources.length, 12);
  assert.equal(ctx.resources[0].id, "r_14"); // r_15 was dismissed
  assert.ok(!ctx.resources.some((r) => r.id === "r_15"));
  // Verify input array was NOT mutated
  assert.equal(chat.resources[0].id, "r_0");
});

test("buildChatReferenceContext preserves earliest owner message + recent messages chronologically when exceeding maxMessages", () => {
  const timeline = [
    {
      id: "m_0",
      ts: BASE_TS + 1000,
      kind: "owner",
      sender: { memberId: "owner", role: "owner", label: "我" },
      text: "最初的任务目标：重构支付回调幂等校验",
    },
  ];
  for (let i = 1; i <= 25; i++) {
    timeline.push({
      id: `m_${i}`,
      ts: BASE_TS + (i + 1) * 1000,
      kind: i % 5 === 0 ? "owner" : "member",
      sender:
        i % 5 === 0
          ? { memberId: "owner", role: "owner", label: "我" }
          : { memberId: "m_dev", role: "dev", label: "后端研发", roleTag: "研发" },
      text: `第 ${i} 轮讨论内容：普通进度同步`,
    });
  }

  const chat = makeActiveChat({ timeline });
  const ctx = buildChatReferenceContext(chat, { maxMessages: 6 });

  assert.equal(ctx.totalMessages, 26);
  assert.equal(ctx.messages.length, 6);
  assert.equal(ctx.truncated, true);
  // First message is earliest owner intent, rest are most recent 5 in chronological order
  assert.deepEqual(
    ctx.messages.map((m) => m.id),
    ["m_0", "m_21", "m_22", "m_23", "m_24", "m_25"],
  );
  assert.match(ctx.promptText, /最初的任务目标/);
  assert.match(ctx.promptText, /中间省略 \d+ 条消息/);
});

test("buildChatReferenceContext keyword focus selects matched messages + 1 adjacent reply and matches noisy system if queried", () => {
  const timeline = [
    {
      id: "m_0",
      ts: BASE_TS + 1000,
      kind: "owner",
      sender: { memberId: "owner", role: "owner", label: "我" },
      text: "任务起点：排查结算服务偶发超时",
    },
    {
      id: "m_1",
      ts: BASE_TS + 2000,
      kind: "system",
      sender: { memberId: "system", role: "system", label: "Worktree" },
      text: "为「后端研发」就绪工作目录：/tmp/wt-special-canary-99",
    },
  ];
  for (let i = 2; i <= 20; i++) {
    let text = `普通排查日志 #${i}`;
    let kind = "member";
    let sender = { memberId: "m_dev", role: "dev", label: "后端研发", roleTag: "研发" };
    if (i === 7) {
      kind = "owner";
      sender = { memberId: "owner", role: "owner", label: "我" };
      text = "怀疑是 MySQL deadlock（C++ 扩展连接池）导致的事务回滚，麻烦核实";
    } else if (i === 8) {
      text = "确认了！InnoDB 死锁日志显示两条 UPDATE 索引加锁顺序相反，调整为按 order_id 升序加锁后消除。";
    }
    timeline.push({ id: `m_${i}`, ts: BASE_TS + (i + 1) * 1000, kind, sender, text });
  }

  const chat = makeActiveChat({ timeline });

  // Multi-term + regex-special-char safe query ("MySQL C++")
  const ctx = buildChatReferenceContext(chat, { query: "MySQL C++", maxMessages: 6 });
  const ids = ctx.messages.map((m) => m.id);
  // Must include earliest owner (m_0), query match (m_7), adjacent reply (m_8), and recent tail (m_19, m_20)
  assert.ok(ids.includes("m_0"), "should preserve earliest owner");
  assert.ok(ids.includes("m_7"), "should include query match");
  assert.ok(ids.includes("m_8"), "should include 1 adjacent reply");
  assert.ok(ids.includes("m_20"), "should include latest message");
  assert.equal(ctx.messages.find((m) => m.id === "m_7").matchedQuery, true);

  // Verify chronological order (strictly increasing numeric suffix)
  const nums = ids.map((id) => Number(id.split("_")[1]));
  for (let i = 1; i < nums.length; i++) {
    assert.ok(nums[i] > nums[i - 1], `not chronological: ${ids.join(", ")}`);
  }

  // Querying a term inside a noisy system message includes it!
  const sysCtx = buildChatReferenceContext(chat, { query: "wt-special-canary-99", maxMessages: 6 });
  assert.ok(
    sysCtx.messages.some((m) => m.id === "m_1"),
    "noisy system message should be included when query explicitly matches it",
  );
});

test("buildChatReferenceContext enforces maxChars budget and graceful sentence-boundary truncation", () => {
  const longSentence = "这是一段非常详细的架构设计说明，涵盖了鉴权链路、缓存一致性与降级策略。";
  const longBody = longSentence.repeat(40); // ~1400 chars
  const timeline = Array.from({ length: 12 }, (_, i) => ({
    id: `long_${i}`,
    ts: BASE_TS + i * 1000,
    kind: i === 0 ? "owner" : "member",
    sender:
      i === 0
        ? { memberId: "owner", role: "owner", label: "我" }
        : { memberId: "m_dev", role: "dev", label: "后端研发", roleTag: "研发" },
    text: `消息${i}：${longBody}`,
  }));

  const chat = makeActiveChat({ timeline });

  const ctx = buildChatReferenceContext(chat, { maxMessages: 12, maxChars: 1800 });
  assert.equal(ctx.truncated, true);
  assert.ok(ctx.promptText.length <= 1800, `expected <= 1800, got ${ctx.promptText.length}`);
  // Individual messages should be capped and end cleanly on sentence/punctuation + ellipsis where possible
  for (const m of ctx.messages) {
    assert.ok(m.text.length <= 900);
    if (m.truncated) {
      assert.ok(m.text.endsWith("…"));
    }
  }

  // Very tight budget test
  const tight = buildChatReferenceContext(chat, { maxMessages: 12, maxChars: 420 });
  assert.equal(tight.truncated, true);
  assert.ok(tight.promptText.length <= 420, `expected <= 420, got ${tight.promptText.length}`);
});

test("buildChatReferenceContext handles empty, noisy-only, and null chats gracefully", () => {
  const nullCtx = buildChatReferenceContext(null);
  assert.equal(nullCtx.totalMessages, 0);
  assert.deepEqual(nullCtx.messages, []);
  assert.equal(nullCtx.promptText, "");

  const emptyChat = makeActiveChat({ timeline: [], resources: [] });
  const emptyCtx = buildChatReferenceContext(emptyChat);
  assert.equal(emptyCtx.totalMessages, 0);
  assert.deepEqual(emptyCtx.messages, []);
  assert.equal(emptyCtx.truncated, false);
  assert.match(emptyCtx.promptText, /暂无有效对话消息/);

  const noisyOnly = makeActiveChat({
    timeline: [
      { id: "n1", ts: BASE_TS + 1, kind: "system", sender: { label: "系统" }, text: "已创建协作对话「测试」" },
      { id: "n2", ts: BASE_TS + 2, kind: "system", sender: { label: "Worktree" }, text: "为「研发」就绪工作目录" },
      { id: "n3", ts: BASE_TS + 3, kind: "system", sender: { label: "系统" }, text: "研发 本轮已中止：手动中止" },
      { id: "n4", ts: BASE_TS + 4, kind: "system", sender: { label: "系统" }, text: "已清空「研发」的 2 条排队消息" },
      { id: "n5", ts: BASE_TS + 5, kind: "system", sender: { label: "系统" }, text: "状态：排队中..." },
    ],
  });
  const noisyCtx = buildChatReferenceContext(noisyOnly);
  assert.equal(noisyCtx.totalMessages, 5);
  assert.equal(noisyCtx.messages.length, 0);
  assert.equal(noisyCtx.truncated, false);
  assert.match(noisyCtx.promptText, /暂无有效对话消息/);

  // Non-noisy meaningful system message is retained when capacity allows,
  // while owner/member messages are prioritized when timeline exceeds maxMessages
  const withMeaningfulSystem = makeActiveChat({
    timeline: [
      { id: "s_init", ts: BASE_TS + 1000, kind: "system", sender: { label: "系统" }, text: "已创建协作对话「测试」" },
      { id: "o_1", ts: BASE_TS + 2000, kind: "owner", sender: { label: "我" }, text: "请推进 MR !506 合并" },
      { id: "s_merged", ts: BASE_TS + 3000, kind: "system", sender: { label: "MR !506" }, text: "MR !506 已核准并成功合入 main 分支" },
      { id: "m_1", ts: BASE_TS + 4000, kind: "member", sender: { label: "研发" }, text: "合并完成，已验证线上指标正常" },
    ],
  });
  const plentyCtx = buildChatReferenceContext(withMeaningfulSystem, { maxMessages: 10 });
  assert.deepEqual(
    plentyCtx.messages.map((m) => m.id),
    ["o_1", "s_merged", "m_1"],
  );
  const tightSlotsCtx = buildChatReferenceContext(withMeaningfulSystem, { maxMessages: 2 });
  assert.deepEqual(
    tightSlotsCtx.messages.map((m) => m.id),
    ["o_1", "m_1"],
  );
  assert.equal(tightSlotsCtx.truncated, true);
});

// =============================================================================
// 3. formatChatRefsForPrompt
// =============================================================================

test("formatChatRefsForPrompt resolves live state (active & archived), deduplicates, handles deleted chats, and includes wrapper", () => {
  const active = makeActiveChat();
  const archived = makeArchivedChat();
  const store = new Map([
    [active.id, active],
    [archived.id, archived],
  ]);

  let lookupCalls = [];
  const prompt = formatChatRefsForPrompt(
    [
      { kind: "file", name: "ignore-me.txt", path: "/tmp/a.txt" },
      { kind: "chat_ref", chatId: active.id, title: "旧缓存标题", note: "重点看 single-flight 方案" },
      { kind: "chat_ref", chatId: active.id, title: "重复引用" }, // duplicate
      // Simulate chip selected when chat was active, then archived before send
      { kind: "chat_ref", chatId: archived.id, title: "归档前旧标题", status: "active" },
      { kind: "chat_ref", chatId: "chat_deleted_404", title: "已被删除的历史会话" },
    ],
    {
      getChat: (id) => {
        lookupCalls.push(id);
        return store.get(id) || null;
      },
      getChatFilePath: (id) => `/state/chats/${id}.json`,
    },
  );

  // Deduplicated: each unique chatId fetched once
  assert.deepEqual(lookupCalls, [active.id, archived.id, "chat_deleted_404"]);

  assert.ok(prompt.startsWith("[跨对话引用上下文（用户显式引用，包含已归档对话记录）]"));
  // Live title read from store, not stale chip title
  assert.match(prompt, /OAuth 刷新竞态排查/);
  assert.match(prompt, /重点看 single-flight 方案/);
  assert.match(prompt, /\/state\/chats\/chat_active_1\.json/);
  // Archived chat resolved with 已归档 label
  assert.match(prompt, /历史 Redis 缓存雪崩复盘/);
  assert.match(prompt, /状态: 已归档/);
  // Missing/deleted fallback emitted without crashing
  assert.match(prompt, /\[引用对话未找到或已删除: 已被删除的历史会话 \(chat_deleted_404\)\]/);

  // Empty / non-chat_ref list returns empty string
  assert.equal(formatChatRefsForPrompt([]), "");
  assert.equal(formatChatRefsForPrompt([{ kind: "image", name: "a.png" }]), "");
});

test("formatChatRefsForPrompt proportionally splits maxTotalChars across multiple large chats so all get represented", () => {
  const makeLargeChat = (idx) =>
    makeActiveChat({
      id: `chat_big_${idx}`,
      title: `大型协作对话_${idx}`,
      timeline: Array.from({ length: 15 }, (_, j) => ({
        id: `m_${idx}_${j}`,
        ts: BASE_TS + j * 1000,
        kind: j === 0 ? "owner" : "member",
        sender: { label: j === 0 ? "我" : "研发" },
        text: `对话${idx}第${j}条详细记录：` + `核心内容片段_${idx}_${j}。`.repeat(25),
      })),
    });

  const chats = [makeLargeChat(1), makeLargeChat(2), makeLargeChat(3), makeLargeChat(4)];
  const map = new Map(chats.map((c) => [c.id, c]));

  const maxTotalChars = 2400;
  const prompt = formatChatRefsForPrompt(
    chats.map((c) => ({ kind: "chat_ref", chatId: c.id, title: c.title })),
    {
      getChat: (id) => map.get(id) || null,
      maxCharsPerChat: 4500,
      maxTotalChars,
    },
  );

  assert.ok(prompt.length <= maxTotalChars, `expected <= ${maxTotalChars}, got ${prompt.length}`);
  for (const c of chats) {
    assert.ok(prompt.includes(c.title), `missing representation for ${c.title}`);
  }
});

test("formatChatRefsForPrompt redistributes unused budget from short chats to longer chats", () => {
  const shortChat = makeActiveChat({
    id: "chat_short",
    title: "简短备忘",
    resources: [],
    linkedChannel: null,
    previewDomain: "",
    timeline: [
      { id: "s1", ts: BASE_TS, kind: "owner", sender: { label: "我" }, text: "端口改为 19000" },
    ],
  });
  const longChat = makeActiveChat({
    id: "chat_long",
    title: "超长设计讨论",
    timeline: Array.from({ length: 10 }, (_, j) => ({
      id: `l_${j}`,
      ts: BASE_TS + j * 1000,
      kind: j === 0 ? "owner" : "member",
      sender: { label: j === 0 ? "我" : "研发" },
      text: `详细方案段落_${j}：` + "字段定义与兼容说明。".repeat(30),
    })),
  });
  const map = new Map([
    [shortChat.id, shortChat],
    [longChat.id, longChat],
  ]);

  const prompt = formatChatRefsForPrompt(
    [
      { kind: "chat_ref", chatId: shortChat.id },
      { kind: "chat_ref", chatId: longChat.id },
    ],
    {
      getChat: (id) => map.get(id),
      maxCharsPerChat: 2500,
      maxTotalChars: 2200,
    },
  );

  assert.ok(prompt.length <= 2200);
  assert.match(prompt, /端口改为 19000/);
  assert.match(prompt, /超长设计讨论/);
  // Long chat should have received well over half the budget (since shortChat is small)
  assert.ok(prompt.length > 1600, `expected long chat to reuse spare budget, got len=${prompt.length}`);
});

// =============================================================================
// 4. searchReferenceableChats
// =============================================================================

test("searchReferenceableChats lists recent chats sorted by updatedAt desc with self-exclusion and archive filter", () => {
  const c1 = makeActiveChat({ id: "c1", title: "最新活跃", updatedAt: BASE_TS + 30_000 });
  const c2 = makeArchivedChat({ id: "c2", title: "次新已归档", updatedAt: BASE_TS + 20_000 });
  const c3 = makeActiveChat({ id: "c3", title: "较早活跃", updatedAt: BASE_TS + 10_000 });

  // Include archived (default) + exclude c1
  const resAll = searchReferenceableChats({
    chats: [c3, c1, c2],
    excludeChatId: "c1",
    query: "",
  });
  assert.deepEqual(
    resAll.map((r) => r.chatId),
    ["c2", "c3"],
  );
  assert.equal(resAll[0].status, "archived");
  assert.equal(resAll[0].messageCount, 2);
  assert.equal(resAll[0].defaultCwd, "/workspace/cache-proxy");
  assert.deepEqual(resAll[0].memberLabels, ["主管理", "测试工程师"]);
  assert.ok(resAll[0].previewSnippet.length > 0);
  assert.deepEqual(resAll[0].matchedIn, []);

  // Exclude archived
  const resActiveOnly = searchReferenceableChats({
    chats: [c3, c1, c2],
    excludeChatId: "c1",
    includeArchived: false,
    query: "",
  });
  assert.deepEqual(
    resActiveOnly.map((r) => r.chatId),
    ["c3"],
  );

  // Limit
  const limited = searchReferenceableChats({
    chats: [c3, c1, c2],
    limit: 2,
  });
  assert.equal(limited.length, 2);
  assert.deepEqual(
    limited.map((r) => r.chatId),
    ["c1", "c2"],
  );
});

test("searchReferenceableChats searches title and content across active and archived chats via conversation-search", () => {
  const active = makeActiveChat();
  const archived = makeArchivedChat();
  const selfChat = makeActiveChat({
    id: "chat_self",
    title: "当前会话也提到 jitter TTL",
  });

  // Search archived content while excluding current chat
  const hits = searchReferenceableChats({
    chats: [active, archived, selfChat],
    excludeChatId: "chat_self",
    query: "jitter TTL",
    includeArchived: true,
  });

  assert.equal(hits.length, 1);
  assert.equal(hits[0].chatId, archived.id);
  assert.equal(hits[0].status, "archived");
  assert.equal(hits[0].messageCount, 2);
  assert.equal(hits[0].defaultCwd, "/workspace/cache-proxy");
  assert.deepEqual(hits[0].memberLabels, ["主管理", "测试工程师"]);
  assert.deepEqual(hits[0].matchedIn, ["content"]);
  assert.ok(Array.isArray(hits[0].snippets) && hits[0].snippets.length >= 1);
  assert.ok(hits[0].score > 0);
  assert.match(hits[0].previewSnippet, /jitter TTL/i);

  // With includeArchived: false, archived match is filtered out
  const noArch = searchReferenceableChats({
    chats: [active, archived, selfChat],
    excludeChatId: "chat_self",
    query: "jitter TTL",
    includeArchived: false,
  });
  assert.equal(noArch.length, 0);
});

// =============================================================================
// 5. formatChatLookupResultForPrompt
// =============================================================================

test("formatChatLookupResultForPrompt formats search and read modes cleanly", () => {
  const active = makeActiveChat();
  const archived = makeArchivedChat();

  const searchItems = searchReferenceableChats({
    chats: [active, archived],
    query: "jitter",
  });
  const searchPrompt = formatChatLookupResultForPrompt({
    mode: "search",
    query: "jitter",
    results: searchItems,
  });
  assert.match(searchPrompt, /lookup_chat · search/);
  assert.match(searchPrompt, /历史 Redis 缓存雪崩复盘/);
  assert.match(searchPrompt, /chatId=chat_archived_1/);
  assert.match(searchPrompt, /已归档/);
  assert.match(searchPrompt, /命中片段/);

  // Empty search results
  const emptySearchPrompt = formatChatLookupResultForPrompt({
    mode: "search",
    query: "不存在的关键词",
    results: [],
  });
  assert.match(emptySearchPrompt, /未找到匹配的协作对话/);

  // Read mode with context
  const readCtx = buildChatReferenceContext(archived, {
    query: "jitter",
    maxChars: 2000,
    filePath: "/state/chats/chat_archived_1.json",
  });
  const readPrompt = formatChatLookupResultForPrompt({
    mode: "read",
    query: "jitter",
    context: readCtx,
  });
  assert.match(readPrompt, /lookup_chat · read/);
  assert.match(readPrompt, /聚焦关键词: jitter/);
  assert.match(readPrompt, /历史 Redis 缓存雪崩复盘/);
  assert.match(readPrompt, /\/state\/chats\/chat_archived_1\.json/);

  // Read mode with truncated context includes guidance note
  const truncReadPrompt = formatChatLookupResultForPrompt({
    mode: "read",
    context: { ...readCtx, truncated: true },
  });
  assert.match(truncReadPrompt, /已按字符预算截断/);

  // Read mode when chat not found
  const notFoundReadPrompt = formatChatLookupResultForPrompt({
    mode: "read",
    context: null,
  });
  assert.match(notFoundReadPrompt, /未找到目标协作对话/);
});
