import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildSnippetWithHighlights,
  parseSearchTerms,
  searchConversations,
} from "../src/conversation-search.mjs";
import { createAdminServer } from "../src/admin-server.mjs";
import { AgentBridge } from "../src/bridge.mjs";
import { AgentRunner } from "../src/agent-runner.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "workbench-search-test-"));
}

function assertValidHighlights(snippet, expectedSubstrings = []) {
  assert.equal(typeof snippet.text, "string");
  assert.ok(!/[\r\n]/.test(snippet.text), "snippet text must be single-line");
  assert.ok(Array.isArray(snippet.highlights), "highlights must be an array");

  let prevEnd = 0;
  for (const pair of snippet.highlights) {
    assert.ok(Array.isArray(pair) && pair.length === 2, "each highlight must be [start, end]");
    const [start, end] = pair;
    assert.ok(Number.isInteger(start) && Number.isInteger(end), "bounds must be integers");
    assert.ok(start >= 0 && start < end && end <= snippet.text.length, `invalid bounds [${start}, ${end}] for len ${snippet.text.length}`);
    assert.ok(start >= prevEnd, `highlights overlap: prevEnd=${prevEnd}, nextStart=${start}`);
    const slice = snippet.text.slice(start, end);
    assert.notEqual(slice, "…", "must not highlight synthetic ellipsis");
    prevEnd = end;
  }

  if (expectedSubstrings.length > 0) {
    const highlightedTexts = snippet.highlights.map(([s, e]) => snippet.text.slice(s, e).toLowerCase());
    for (const exp of expectedSubstrings) {
      assert.ok(
        highlightedTexts.some((h) => h.includes(exp.toLowerCase())),
        `expected highlight containing ${JSON.stringify(exp)}, got ${JSON.stringify(highlightedTexts)} in ${JSON.stringify(snippet.text)}`,
      );
    }
  }
}

function buildFixtureData() {
  const baseTs = 1730000000000;

  const collabChats = [
    {
      id: "chat_acme_mr",
      title: "ACME 权限重构",
      status: "active",
      updatedAt: baseTs + 5000,
      defaultCwd: "/workspace/acme-core",
      busy: false,
      linkedChannel: {
        sessionId: "4_88888",
        sessionTitle: "ACME 核心研发群",
      },
      members: [
        { id: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理", status: "idle" },
        { id: "m_dev", role: "dev", label: "前端研发", roleTag: "研发", status: "idle" },
        {
          id: "m_mr",
          role: "mr_review",
          engine: "mr_gateway",
          label: "MR !506",
          roleTag: "MR 评审",
          status: "reviewing",
          mr: { repoName: "acme-web", mrId: 506 },
        },
      ],
      timeline: [
        {
          id: "msg_1",
          ts: baseTs + 1000,
          kind: "owner",
          sender: { memberId: "owner", role: "owner", label: "我" },
          text: "请帮我排查 OAuth token 刷新失败导致的 401 报错",
        },
        {
          id: "msg_2",
          ts: baseTs + 2000,
          kind: "member",
          sender: { memberId: "m_dev", role: "dev", label: "前端研发" },
          text: "定位到了 auth-refresh.mjs 中的竞态问题，已附设计文档",
          attachments: [{ id: "att_1", name: "oauth-sequence-diagram.pdf", kind: "file" }],
        },
        {
          id: "msg_3",
          ts: baseTs + 3000,
          kind: "member",
          sender: { memberId: "m_mod", role: "moderator", label: "主管理" },
          text: "确认这个修复方案很稳妥",
          replyTo: { id: "msg_2", author: "前端研发", snippet: "并发锁 token-mutex 保护" },
        },
        {
          id: "msg_4",
          ts: baseTs + 4000,
          kind: "system",
          sender: { memberId: "system", role: "system", label: "系统" },
          text: "MR !506 已触发复审，OAuth 回归用例全部通过",
        },
      ],
    },
    {
      id: "chat_archived_perf",
      title: "历史性能压测归档",
      status: "archived",
      updatedAt: baseTs + 9000,
      defaultCwd: "/workspace/perf-bench",
      members: [{ id: "m_qa", role: "qa", label: "压测专家", roleTag: "测试", status: "idle" }],
      timeline: [
        {
          id: "msg_arch_1",
          ts: baseTs + 8500,
          kind: "member",
          sender: { memberId: "m_qa", role: "qa", label: "压测专家" },
          text: "OAuth 鉴权网关在 5000 QPS 下 P99 延迟稳定在 18ms",
        },
      ],
    },
    {
      id: "chat_prefix_test",
      title: "OAuth",
      status: "active",
      updatedAt: baseTs + 100,
      defaultCwd: "/workspace/auth",
      members: [{ id: "m_mod2", role: "moderator", label: "主管理", roleTag: "主管理", status: "idle" }],
      timeline: [
        {
          id: "msg_exact_1",
          ts: baseTs + 100,
          kind: "owner",
          sender: { memberId: "owner", role: "owner", label: "我" },
          text: "无关正文内容",
        },
      ],
    },
    {
      id: "chat_prefix_longer",
      title: "OAuth 迁移方案",
      status: "active",
      updatedAt: baseTs + 200,
      defaultCwd: "/workspace/auth-v2",
      members: [{ id: "m_mod3", role: "moderator", label: "主管理", roleTag: "主管理", status: "idle" }],
      timeline: [],
    },
    {
      id: "chat_contains_title",
      title: "登录 OAuth 改造计划",
      status: "active",
      updatedAt: baseTs + 300,
      defaultCwd: "/workspace/login",
      members: [{ id: "m_mod4", role: "moderator", label: "主管理", roleTag: "主管理", status: "idle" }],
      timeline: [],
    },
  ];

  const autoReplyChats = [
    {
      sessionId: "0_2001",
      sessionTitle: "张三",
      chatType: "dm",
      lastActivityAt: baseTs + 6000,
      lastPreview: "回复: 已确认 OAuth 回调地址配置正确",
      lastSender: "张三",
      repliedCount: 2,
      skippedCount: 0,
      pausedCount: 0,
      errorCount: 0,
      processingCount: 0,
      humanCooldownActive: false,
      isNoiseOnly: false,
      entries: [
        {
          id: "aud_dm_1",
          sessionId: "0_2001",
          sessionTitle: "张三",
          chatType: "dm",
          receivedAt: baseTs + 5500,
          updatedAt: baseTs + 5600,
          senderName: "张三",
          text: "帮我看看测试环境的网关配置有没有过期",
          cleanText: "帮我看看测试环境的网关配置有没有过期",
          replyText: "已检查，测试环境的 OAuth 回调地址配置正确",
          status: "replied",
          reason: "dm_triage_accept",
        },
        {
          id: "aud_dm_2",
          sessionId: "0_2001",
          sessionTitle: "张三",
          chatType: "dm",
          receivedAt: baseTs + 5900,
          updatedAt: baseTs + 6000,
          senderName: "张三",
          text: "还有个 redis-cluster 连接池超时问题顺便看下",
          cleanText: "还有个 redis-cluster 连接池超时问题顺便看下",
          replyText: "好的，已提交工单跟踪连接池参数",
          status: "replied",
          reason: "dm_triage_accept",
        },
      ],
    },
    {
      sessionId: "4_noise_999",
      sessionTitle: "日常摸鱼闲聊群",
      chatType: "group",
      lastActivityAt: baseTs + 9999,
      lastPreview: "中午吃什么",
      lastSender: "李四",
      repliedCount: 0,
      skippedCount: 1,
      pausedCount: 0,
      errorCount: 0,
      processingCount: 0,
      humanCooldownActive: false,
      isNoiseOnly: true,
      entries: [
        {
          id: "aud_noise_1",
          sessionId: "4_noise_999",
          sessionTitle: "日常摸鱼闲聊群",
          chatType: "group",
          receivedAt: baseTs + 9999,
          updatedAt: baseTs + 9999,
          senderName: "李四",
          text: "中午吃什么，顺便吐槽下 OAuth 登录真麻烦",
          cleanText: "中午吃什么，顺便吐槽下 OAuth 登录真麻烦",
          replyText: "",
          status: "skipped",
          reason: "group_not_mentioned",
        },
      ],
    },
  ];

  // Additional older audit entry for a session NOT in autoReplyChats + older entry for 0_2001
  const auditEntries = [
    ...autoReplyChats[0].entries,
    {
      id: "aud_dm_0_old",
      sessionId: "0_2001",
      sessionTitle: "张三",
      chatType: "dm",
      receivedAt: baseTs + 50,
      updatedAt: baseTs + 60,
      senderName: "张三",
      text: "早期遗留的 webhook-secret-rotator 告警",
      cleanText: "早期遗留的 webhook-secret-rotator 告警",
      replyText: "已轮换 secret",
      status: "replied",
      reason: "dm_triage_accept",
    },
    {
      id: "aud_old_group_1",
      sessionId: "4_old_777",
      sessionTitle: "老版本发布值班群",
      chatType: "group",
      receivedAt: baseTs + 10,
      updatedAt: baseTs + 20,
      senderName: "王五",
      text: "灰度发布脚本 canary-deploy-v1 报错回滚",
      cleanText: "灰度发布脚本 canary-deploy-v1 报错回滚",
      replyText: "已自动回滚 canary-deploy-v1 至稳定镜像",
      status: "replied",
      reason: "group_mentioned",
    },
  ];

  return { collabChats, autoReplyChats, auditEntries, baseTs };
}

test("parseSearchTerms handles whitespace, case-insensitivity, Chinese text, and deduplication", () => {
  assert.deepEqual(parseSearchTerms(""), []);
  assert.deepEqual(parseSearchTerms("   \t\n "), []);
  assert.deepEqual(parseSearchTerms("  ACME   !506  acme  崩溃 "), ["acme", "!506", "崩溃"]);
});

test("title search covers collab metadata, MR IDs, autoreply titles/IDs, Chinese text, and archived filtering", () => {
  const { collabChats, autoReplyChats, auditEntries } = buildFixtureData();

  // Search by MR !506 and repoName in title scope
  const mrRes = searchConversations({
    collabChats,
    autoReplyChats,
    auditEntries,
    query: "acme-web !506",
    scope: "title",
  });
  assert.equal(mrRes.ok, true);
  assert.equal(mrRes.mode, "search");
  assert.equal(mrRes.total, 1);
  assert.equal(mrRes.results[0].id, "chat_acme_mr");
  assert.equal(mrRes.results[0].kind, "collab");
  assert.equal(mrRes.results[0].titleMatch, true);
  assert.deepEqual(mrRes.results[0].matchedIn, ["title"]);
  assert.deepEqual(mrRes.results[0].mrBadges, ["!506"]);
  assert.equal(mrRes.results[0].hasLinkedChannel, true);
  assert.equal(mrRes.results[0].dotColor, "blue");
  assert.equal(mrRes.results[0].snippets.length, 0);
  assert.equal(mrRes.results[0].contentMatchCount, 0);

  // Search by Chinese title + archived filter
  const archOn = searchConversations({
    collabChats,
    autoReplyChats,
    query: "性能压测",
    scope: "title",
    includeArchived: true,
  });
  assert.equal(archOn.total, 1);
  assert.equal(archOn.results[0].id, "chat_archived_perf");
  assert.equal(archOn.results[0].archived, true);
  assert.equal(archOn.results[0].status, "archived");
  assert.equal(archOn.results[0].dotColor, "gray");

  const archOff = searchConversations({
    collabChats,
    autoReplyChats,
    query: "性能压测",
    scope: "title",
    includeArchived: false,
  });
  assert.equal(archOff.total, 0);
  assert.equal(archOff.counts.all, 0);
  assert.equal(archOff.counts.titleMatches, 0);

  // Search autoreply by sessionId and lastSender
  const arTitle = searchConversations({
    collabChats,
    autoReplyChats,
    query: "0_2001 张三",
    scope: "title",
  });
  assert.equal(arTitle.total, 1);
  assert.equal(arTitle.results[0].kind, "autoreply");
  assert.equal(arTitle.results[0].id, "0_2001");
  assert.equal(arTitle.results[0].dotColor, "green");
});

test("relevance scoring preserves exact > prefix > full title > title+content > content-only > noise ordering", () => {
  const { collabChats, autoReplyChats, auditEntries } = buildFixtureData();

  const res = searchConversations({
    collabChats,
    autoReplyChats,
    auditEntries,
    query: "oauth",
    scope: "all",
    includeArchived: true,
  });

  const ids = res.results.map((r) => r.id);
  // Exact title "OAuth" -> Prefix "OAuth 迁移方案" -> Full title "登录 OAuth 改造计划" -> content-only active chats -> archived / noise
  assert.equal(ids[0], "chat_prefix_test", `expected exact title first, got ${JSON.stringify(ids)}`);
  assert.equal(ids[1], "chat_prefix_longer", `expected prefix title second, got ${JSON.stringify(ids)}`);
  assert.equal(ids[2], "chat_contains_title", `expected full title third, got ${JSON.stringify(ids)}`);

  // Content-only active chats rank ahead of noise-only group
  const noiseIdx = ids.indexOf("4_noise_999");
  const dmIdx = ids.indexOf("0_2001");
  const acmeIdx = ids.indexOf("chat_acme_mr");
  assert.ok(dmIdx > 2 && acmeIdx > 2);
  assert.ok(noiseIdx > dmIdx && noiseIdx > acmeIdx, `noise group should rank below active content matches: ${JSON.stringify(ids)}`);

  // Verify split title + content beats content-only on multi-term query
  const splitRes = searchConversations({
    collabChats: [
      {
        id: "c_split",
        title: "Alpha 设计",
        status: "active",
        updatedAt: 1000,
        members: [],
        timeline: [{ id: "m1", ts: 1000, kind: "owner", sender: { label: "我" }, text: "这里讨论 beta 模块" }],
      },
      {
        id: "c_content_only",
        title: "无关标题",
        status: "active",
        updatedAt: 9999999999,
        members: [],
        timeline: [{ id: "m2", ts: 9999999999, kind: "owner", sender: { label: "我" }, text: "alpha 和 beta 都在正文中" }],
      },
    ],
    query: "alpha beta",
    scope: "all",
  });
  assert.deepEqual(splitRes.results.map((r) => r.id), ["c_split", "c_content_only"]);
  assert.deepEqual(splitRes.results[0].matchedIn, ["title", "content"]);
  assert.deepEqual(splitRes.results[1].matchedIn, ["content"]);
  // Verify split conversation does NOT match scope=title or scope=content!
  assert.equal(splitRes.counts.titleMatches, 0);
  assert.equal(splitRes.counts.contentMatches, 1);
});

test("content search covers collab timeline, attachments, replyTo, autoreply incoming & reply, and merged auditEntries", () => {
  const { collabChats, autoReplyChats, auditEntries } = buildFixtureData();

  // 1. Attachment filename match
  const attRes = searchConversations({
    collabChats,
    autoReplyChats,
    auditEntries,
    query: "oauth-sequence-diagram.pdf",
    scope: "content",
  });
  assert.equal(attRes.total, 1);
  assert.equal(attRes.results[0].id, "chat_acme_mr");
  assert.equal(attRes.results[0].snippets.length, 1);
  assert.equal(attRes.results[0].snippets[0].messageId, "msg_2");
  assert.equal(attRes.results[0].snippets[0].entryId, "");
  assert.equal(attRes.results[0].snippets[0].role, "member");
  assertValidHighlights(attRes.results[0].snippets[0], ["oauth-sequence-diagram.pdf"]);

  // 2. replyTo snippet match
  const replyToRes = searchConversations({
    collabChats,
    autoReplyChats,
    auditEntries,
    query: "token-mutex",
    scope: "content",
  });
  assert.equal(replyToRes.total, 1);
  assert.equal(replyToRes.results[0].snippets[0].messageId, "msg_3");
  assertValidHighlights(replyToRes.results[0].snippets[0], ["token-mutex"]);

  // 3. Auto-reply incoming match -> role: "incoming", entryId set, messageId empty
  const incomingRes = searchConversations({
    collabChats,
    autoReplyChats,
    auditEntries,
    query: "redis-cluster",
    scope: "content",
  });
  assert.equal(incomingRes.total, 1);
  assert.equal(incomingRes.results[0].kind, "autoreply");
  assert.equal(incomingRes.results[0].id, "0_2001");
  assert.equal(incomingRes.results[0].snippets[0].messageId, "");
  assert.equal(incomingRes.results[0].snippets[0].entryId, "aud_dm_2");
  assert.equal(incomingRes.results[0].snippets[0].role, "incoming");
  assert.equal(incomingRes.results[0].snippets[0].author, "张三");
  assertValidHighlights(incomingRes.results[0].snippets[0], ["redis-cluster"]);

  // 4. Auto-reply replyText match -> role: "reply"
  const replyRes = searchConversations({
    collabChats,
    autoReplyChats,
    auditEntries,
    query: "回调地址配置正确",
    scope: "content",
  });
  assert.equal(replyRes.total, 1);
  assert.equal(replyRes.results[0].snippets[0].entryId, "aud_dm_1");
  assert.equal(replyRes.results[0].snippets[0].role, "reply");
  assertValidHighlights(replyRes.results[0].snippets[0], ["回调地址配置正确"]);

  // 5. Older audit entry merged into existing session (0_2001) without duplicating newer entries
  const oldMergedRes = searchConversations({
    collabChats,
    autoReplyChats,
    auditEntries,
    query: "webhook-secret-rotator",
    scope: "content",
  });
  assert.equal(oldMergedRes.total, 1);
  assert.equal(oldMergedRes.results[0].id, "0_2001");
  assert.equal(oldMergedRes.results[0].snippets[0].entryId, "aud_dm_0_old");

  // 6. Session present ONLY in auditEntries (not in autoReplyChats)
  const oldSessionRes = searchConversations({
    collabChats,
    autoReplyChats,
    auditEntries,
    query: "canary-deploy-v1",
    scope: "all",
  });
  assert.equal(oldSessionRes.total, 1);
  assert.equal(oldSessionRes.results[0].kind, "autoreply");
  assert.equal(oldSessionRes.results[0].id, "4_old_777");
  assert.equal(oldSessionRes.results[0].title, "老版本发布值班群");
  assert.equal(oldSessionRes.results[0].snippets[0].entryId, "aud_old_group_1");
});

test("cross-facet counts stay accurate across scope, kind, includeArchived, limit, and maxSnippets", () => {
  const { collabChats, autoReplyChats, auditEntries } = buildFixtureData();

  // Baseline: query="oauth", scope="all", kind="all", includeArchived=true
  // Collab matches:
  //   - chat_acme_mr: content only (3 msgs: msg_1, msg_2 attachment, msg_4)
  //   - chat_archived_perf: content only (1 msg)
  //   - chat_prefix_test: title only
  //   - chat_prefix_longer: title only
  //   - chat_contains_title: title only
  // Autoreply matches:
  //   - 0_2001: content only (aud_dm_1 replyText)
  //   - 4_noise_999: content only (aud_noise_1 text)
  const allAll = searchConversations({
    collabChats,
    autoReplyChats,
    auditEntries,
    query: "oauth",
    scope: "all",
    kind: "all",
    includeArchived: true,
    limit: 2,
    maxSnippets: 2,
  });
  assert.equal(allAll.results.length, 2, "limit slices results");
  assert.equal(allAll.total, 7, "total is pre-limit count");
  assert.deepEqual(allAll.counts, {
    all: 7,
    collab: 5,
    autoreply: 2,
    titleMatches: 3,
    contentMatches: 4,
  });

  // Switch kind="collab" with scope="all":
  // counts.all/collab/autoreply still ignore kind; counts.titleMatches/contentMatches reflect kind="collab"!
  const collabOnly = searchConversations({
    collabChats,
    autoReplyChats,
    auditEntries,
    query: "oauth",
    scope: "all",
    kind: "collab",
    includeArchived: true,
    maxSnippets: 2,
  });
  assert.equal(collabOnly.total, 5);
  assert.equal(collabOnly.results.every((r) => r.kind === "collab"), true);
  assert.deepEqual(collabOnly.counts, {
    all: 7,
    collab: 5,
    autoreply: 2,
    titleMatches: 3,
    contentMatches: 2,
  });

  // Verify maxSnippets clamping and contentMatchCount accuracy on chat_acme_mr (3 matching msgs, maxSnippets=2)
  const acmeResult = collabOnly.results.find((r) => r.id === "chat_acme_mr");
  assert.equal(acmeResult.contentMatchCount, 3);
  assert.equal(acmeResult.snippets.length, 2);

  // Switch scope="title" with kind="autoreply":
  // counts.all/collab/autoreply reflect scope="title" (3 collab, 0 autoreply), while titleMatches/contentMatches reflect kind="autoreply" (0 title, 2 content)!
  const arTitleScope = searchConversations({
    collabChats,
    autoReplyChats,
    auditEntries,
    query: "oauth",
    scope: "title",
    kind: "autoreply",
    includeArchived: true,
  });
  assert.equal(arTitleScope.total, 0);
  assert.equal(arTitleScope.results.length, 0);
  assert.deepEqual(arTitleScope.counts, {
    all: 3,
    collab: 3,
    autoreply: 0,
    titleMatches: 0,
    contentMatches: 2,
  });

  // Verify maxSnippets clamping bounds (0 -> 1, 99 -> 8)
  const manyMsgs = Array.from({ length: 12 }, (_, i) => ({
    id: `m_${i}`,
    ts: 1000 + i,
    kind: "owner",
    sender: { label: "我" },
    text: `第 ${i} 条命中 needle 关键字`,
  }));
  const clampedLow = searchConversations({
    collabChats: [{ id: "c_many", title: "测试", status: "active", updatedAt: 2000, members: [], timeline: manyMsgs }],
    query: "needle",
    maxSnippets: 0,
  });
  assert.equal(clampedLow.results[0].contentMatchCount, 12);
  assert.equal(clampedLow.results[0].snippets.length, 1);

  const clampedHigh = searchConversations({
    collabChats: [{ id: "c_many", title: "测试", status: "active", updatedAt: 2000, members: [], timeline: manyMsgs }],
    query: "needle",
    maxSnippets: 99,
  });
  assert.equal(clampedHigh.results[0].contentMatchCount, 12);
  assert.equal(clampedHigh.results[0].snippets.length, 8);
});

test("snippet truncation and highlight ranges are accurate for middle, start, end, multiline, and overlapping terms", () => {
  const terms = parseSearchTerms("auth auth-service");
  const matchers = terms.map((term) => ({
    term,
    regex: new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"),
  }));

  // Middle match in long multiline text
  const longMid = `${"前导背景信息 ".repeat(25)}\n这里触发了 Auth-Service\t鉴权超时\n${"后续排查日志 ".repeat(25)}`;
  const midSnippet = buildSnippetWithHighlights(longMid, matchers, 130);
  assert.ok(midSnippet.text.startsWith("…"), "middle match should have leading ellipsis");
  assert.ok(midSnippet.text.endsWith("…"), "middle match should have trailing ellipsis");
  assert.ok(midSnippet.text.length <= 132, `snippet too long: ${midSnippet.text.length}`);
  assertValidHighlights(midSnippet, ["auth-service"]);
  // Overlapping "auth" + "auth-service" should be merged into one non-overlapping range
  assert.equal(midSnippet.highlights.length, 1);
  assert.equal(midSnippet.text.slice(...midSnippet.highlights[0]), "Auth-Service");

  // Match at very start
  const longStart = `Auth-Service 刚启动就失败了 ${"详细堆栈信息 ".repeat(30)}`;
  const startSnippet = buildSnippetWithHighlights(longStart, matchers, 130);
  assert.ok(!startSnippet.text.startsWith("…"), "start match should not have leading ellipsis");
  assert.ok(startSnippet.text.endsWith("…"), "start match should have trailing ellipsis");
  assertValidHighlights(startSnippet, ["auth-service"]);
  assert.equal(startSnippet.highlights[0][0], 0);

  // Match at very end
  const longEnd = `${"历史记录摘要 ".repeat(30)}最终根因在 Auth-Service`;
  const endSnippet = buildSnippetWithHighlights(longEnd, matchers, 130);
  assert.ok(endSnippet.text.startsWith("…"), "end match should have leading ellipsis");
  assert.ok(!endSnippet.text.endsWith("…"), "end match should not have trailing ellipsis");
  assertValidHighlights(endSnippet, ["auth-service"]);
  assert.equal(endSnippet.highlights[0][1], endSnippet.text.length);
});

test("empty query returns recent mode excluding noise-only chats and ordered by updatedAt desc", () => {
  const { collabChats, autoReplyChats, auditEntries } = buildFixtureData();

  const recent = searchConversations({
    collabChats,
    autoReplyChats,
    auditEntries,
    query: "   ",
    includeArchived: true,
  });
  assert.equal(recent.ok, true);
  assert.equal(recent.mode, "recent");
  assert.equal(recent.query, "");
  assert.deepEqual(recent.terms, []);
  // Noise-only session 4_noise_999 must be excluded from recent mode
  assert.equal(recent.results.some((r) => r.id === "4_noise_999"), false);
  // Strictly sorted by updatedAt desc
  for (let i = 1; i < recent.results.length; i++) {
    assert.ok(recent.results[i - 1].updatedAt >= recent.results[i].updatedAt);
  }
  assert.equal(recent.results[0].id, "chat_archived_perf");
  assert.equal(recent.results[1].id, "0_2001");
  assert.equal(recent.results[2].id, "chat_acme_mr");
  assert.equal(recent.counts.all, recent.counts.collab + recent.counts.autoreply);
  assert.equal(recent.counts.titleMatches, 0);
  assert.equal(recent.counts.contentMatches, 0);

  // With includeArchived: false, archived collab chat disappears
  const recentActive = searchConversations({
    collabChats,
    autoReplyChats,
    auditEntries,
    query: "",
    includeArchived: false,
  });
  assert.equal(recentActive.results.some((r) => r.archived), false);
  assert.equal(recentActive.results[0].id, "0_2001");
});

test("HTTP GET /api/search searches collab chats, archived chats, and ALL in-memory audit entries beyond 300 slice", async () => {
  const dir = makeTempDir();
  const configPath = path.join(dir, "config.json");
  const stateFile = path.join(dir, "state", "sessions.json");
  const auditLogPath = path.join(dir, "state", "audit.jsonl");

  const initialConfig = {
    allowAllSessions: true,
    ignoreBotSenders: false,
    maxAuditEntries: 350,
    topicFilter: { enabled: true, patterns: ["\\bnevermatch\\b"] },
    stateFile,
    auditLogPath,
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  let connected = false;
  const mockClient = {
    activeMode: "pipe",
    isConnected: () => connected,
    onDisconnect: () => () => {},
    connect: async () => {
      connected = true;
    },
    getAccountInfo: async () => ({ userId: "9999", displayName: "测试用户", userName: "tester" }),
    getSessions: async () => [
      { id: "4_legacy_group", title: "远古架构讨论群", type: "group", unreadCount: 0 },
      { id: "0_3001", title: "赵六", type: "dm", unreadCount: 0 },
    ],
    subscribeMessages: async () => async () => {},
    replyMessage: async () => ({ id: "out-1", seqId: "out-1" }),
    sendMessage: async () => ({ id: "out-2", seqId: "out-2" }),
    close: async () => {
      connected = false;
    },
  };

  const runner = new AgentRunner({
    stateFile,
    logger: { log() {}, warn() {}, error() {} },
    conversationRouting: { mode: "auto", fastHeuristic: true, cleanupRouterConversations: false },
    execAgy: async () => ({
      code: 0,
      stdout: JSON.stringify({ conversation_id: "conv-1", status: "SUCCESS", response: "收到" }),
      stderr: "",
    }),
  });

  const bridge = new AgentBridge(
    { ...initialConfig, reconnect: false },
    { client: mockClient, agentRunner: runner, logger: { log() {}, warn() {}, error() {} } },
  );

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    port: 0,
    bridge,
    initialConfig,
    autoStartBridge: true,
    takeOverStandalone: false,
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    // Seed collab chats via HTTP API
    const createActive = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "全局搜索需求评审",
          defaultCwd: "/repo/agent-workbench",
          linkedChannel: { sessionId: "4_legacy_group", sessionTitle: "远古架构讨论群" },
        }),
      })
    ).json();
    assert.equal(createActive.ok, true);
    const activeChatId = createActive.chat.id;

    // Append a real timeline message directly on collabChats (without triggering agy)
    const rawChat = admin.collabChats.getRawChat(activeChatId);
    admin.collabChats._appendTimeline(rawChat, {
      kind: "owner",
      sender: { memberId: "owner", role: "owner", label: "我" },
      text: "需要支持跨会话全文检索 spotlight-modal-v2 以及高亮定位",
    });

    // Create an archived collab chat and rename its title so it matches ONLY in title (not initial system timeline)
    const createArchived = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "已归档旧实验" }),
      })
    ).json();
    const archivedChatId = createArchived.chat.id;
    await fetch(`${base}/api/chats/${encodeURIComponent(archivedChatId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "已归档旧实验 spotlight-modal-v2", status: "archived" }),
    });

    // Seed 315 audit entries: entry #0 is older than the 300 slice used by buildAutoReplyChatsPayload!
    const baseNow = Date.now() - 400_000;
    bridge._recordAuditEntry({
      id: "aud_ancient_0",
      receivedAt: baseNow,
      updatedAt: baseNow + 10,
      sessionId: "4_legacy_group",
      chatType: "group",
      msgId: "legacy_msg_0",
      senderId: "1001",
      senderName: "老架构师",
      senderType: "USER",
      text: "这里藏着一条超过300条之前的古老线索 ancient-fossil-needle",
      cleanText: "这里藏着一条超过300条之前的古老线索 ancient-fossil-needle",
      replyText: "已记录古老线索",
      status: "replied",
      reason: "group_mentioned",
    });

    for (let i = 1; i <= 314; i++) {
      bridge._recordAuditEntry({
        id: `aud_filler_${i}`,
        receivedAt: baseNow + i * 1000,
        updatedAt: baseNow + i * 1000,
        sessionId: "0_3001",
        chatType: "dm",
        msgId: `filler_${i}`,
        senderId: "3001",
        senderName: "赵六",
        senderType: "USER",
        text: `普通填充消息 #${i}`,
        cleanText: `普通填充消息 #${i}`,
        replyText: i === 314 ? "最新一条回复包含 spotlight-modal-v2 确认" : "",
        status: i === 314 ? "replied" : "skipped",
        reason: i === 314 ? "dm_triage_accept" : "topic_not_matched",
      });
    }

    // 1. Empty query -> recent mode
    const recentRes = await (await fetch(`${base}/api/search`)).json();
    assert.equal(recentRes.ok, true);
    assert.equal(recentRes.mode, "recent");
    assert.ok(recentRes.results.length >= 3);

    // 2. Search older audit entry (>300 entries back!)
    const ancientRes = await (await fetch(`${base}/api/search?q=ancient-fossil-needle`)).json();
    assert.equal(ancientRes.ok, true);
    assert.equal(ancientRes.mode, "search");
    assert.equal(ancientRes.total, 1);
    assert.equal(ancientRes.results[0].kind, "autoreply");
    assert.equal(ancientRes.results[0].id, "4_legacy_group");
    assert.equal(ancientRes.results[0].title, "远古架构讨论群");
    assert.equal(ancientRes.results[0].snippets[0].entryId, "aud_ancient_0");
    assert.equal(ancientRes.results[0].snippets[0].role, "incoming");
    assertValidHighlights(ancientRes.results[0].snippets[0], ["ancient-fossil-needle"]);

    // 3. Cross-kind search (collab title + collab content + autoreply reply)
    const crossRes = await (await fetch(`${base}/api/search?q=spotlight-modal-v2`)).json();
    assert.equal(crossRes.ok, true);
    assert.equal(crossRes.total, 3);
    assert.deepEqual(crossRes.counts, {
      all: 3,
      collab: 2,
      autoreply: 1,
      titleMatches: 1,
      contentMatches: 2,
    });
    // Archived title match ranks above content-only matches
    assert.equal(crossRes.results[0].id, archivedChatId);

    // 4. Filter includeArchived=false + scope=content + kind=autoreply
    const filteredRes = await (
      await fetch(`${base}/api/search?q=spotlight-modal-v2&includeArchived=false&scope=content&kind=autoreply`)
    ).json();
    assert.equal(filteredRes.ok, true);
    assert.equal(filteredRes.total, 1);
    assert.equal(filteredRes.results[0].kind, "autoreply");
    assert.equal(filteredRes.results[0].id, "0_3001");
    assert.equal(filteredRes.results[0].snippets[0].entryId, "aud_filler_314");
    assert.equal(filteredRes.results[0].snippets[0].role, "reply");
    assert.deepEqual(filteredRes.counts, {
      all: 2,
      collab: 1,
      autoreply: 1,
      titleMatches: 0,
      contentMatches: 1,
    });

    // 5. Filter scope=title + includeArchived=false -> archived title excluded
    const titleNoArch = await (
      await fetch(`${base}/api/search?q=spotlight-modal-v2&includeArchived=false&scope=title`)
    ).json();
    assert.equal(titleNoArch.total, 0);
    assert.equal(titleNoArch.counts.all, 0);
    assert.equal(titleNoArch.counts.contentMatches, 2);

    // 6. Verify static HTML injects cache-busting ?v= query strings for global-search assets
    const indexHtml = await (await fetch(`${base}/?unbundled=1`)).text();
    assert.match(indexHtml, /href="\/global-search\.css\?v=\d+"/);
    assert.match(indexHtml, /src="\/global-search\.js\?v=\d+"/);
    assert.equal((await fetch(`${base}/global-search.css`)).status, 200);
    assert.equal((await fetch(`${base}/global-search.js`)).status, 200);
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("indexed searchConversations invalidates cache immediately on in-place chat/member/audit mutations and handles 1-char terms", () => {
  const chat = {
    id: "chat_live_mut",
    title: "初始标题 Alpha",
    status: "active",
    createdAt: 1000,
    updatedAt: 2000,
    members: [{ id: "m1", role: "dev", label: "研发A", status: "idle" }],
    timeline: Array.from({ length: 15 }, (_, i) => ({
      id: `lm_${i}`,
      ts: 1000 + i * 10,
      kind: "owner",
      sender: { memberId: "owner", role: "owner", label: "我" },
      text: `历史消息 #${i} 常规内容`,
    })),
  };
  const audits = [
    {
      id: "aud_mut_1",
      sessionId: "4_mut_grp",
      sessionTitle: "变更群",
      chatType: "group",
      senderName: "张三",
      cleanText: "初始问题",
      replyText: "",
      status: "processing",
      receivedAt: 1500,
      updatedAt: 1500,
    },
  ];

  // Warm corpus cache
  const r1 = searchConversations({ collabChats: [chat], auditEntries: audits, query: "GammaNeedle" });
  assert.equal(r1.total, 0);

  // Mutate chat timeline & title & member MR in place
  chat.title = "更新后标题 BetaTitle";
  chat.updatedAt = 3000;
  chat.members[0].mr = { mrId: 888, repoName: "example-server" };
  chat.timeline.push({
    id: "lm_15",
    ts: 3000,
    kind: "member",
    sender: { memberId: "m1", role: "dev", label: "研发A" },
    text: "新增包含 GammaNeedle 和单字 龙 的回复",
  });
  // Mutate audit entry in place
  audits[0].status = "replied";
  audits[0].replyText = "已补全 AuditDeltaToken";
  audits[0].updatedAt = 3100;

  const r2 = searchConversations({ collabChats: [chat], auditEntries: audits, query: "GammaNeedle" });
  assert.equal(r2.total, 1);
  assert.equal(r2.results[0].id, "chat_live_mut");

  const rMr = searchConversations({ collabChats: [chat], auditEntries: audits, query: "!888" });
  assert.equal(rMr.total, 1);
  assert.deepEqual(rMr.results[0].matchedIn, ["title"]);

  const rSingleChar = searchConversations({ collabChats: [chat], auditEntries: audits, query: "龙" });
  assert.equal(rSingleChar.total, 1);
  assert.equal(rSingleChar.results[0].id, "chat_live_mut");

  const rAudit = searchConversations({ collabChats: [chat], auditEntries: audits, query: "AuditDeltaToken" });
  assert.equal(rAudit.total, 1);
  assert.equal(rAudit.results[0].kind, "autoreply");
});

test("searchConversations invalidates auto-reply corpus cache for >32 newest-first auditEntries and >24 autoReplyChats", () => {
  const now = Date.now();
  // 45 newest-first auditEntries (index 0 = newest, index 1 = second newest, previously skipped by step+tail4 sampling)
  const auditEntries = Array.from({ length: 45 }, (_, i) => ({
    id: `aud_nf_${i}`,
    sessionId: `4_nf_grp_${i}`,
    sessionTitle: `值班群 #${i}`,
    chatType: "group",
    senderName: "值班员",
    cleanText: `告警记录编号 ${i}`,
    replyText: i === 1 ? "" : `常规回复 ${i}`,
    status: i === 1 ? "processing" : "replied",
    receivedAt: now - i * 1000,
    updatedAt: now - i * 1000,
  }));

  // 30 autoReplyChats (index 11 was previously skipped by [0, mid, last] sampling)
  const autoReplyChats = Array.from({ length: 30 }, (_, i) => ({
    sessionId: `0_dm_many_${i}`,
    sessionTitle: `联系人 #${i}`,
    chatType: "dm",
    lastActivityAt: now - i * 1000,
    repliedCount: 1,
    pausedCount: 0,
    errorCount: 0,
    processingCount: 0,
    entries: [
      {
        id: `dm_e_${i}`,
        senderName: `用户${i}`,
        cleanText: `私聊消息 ${i}`,
        replyText: `私聊回复 ${i}`,
        status: "replied",
        receivedAt: now - i * 1000,
        updatedAt: now - i * 1000,
      },
    ],
  }));

  // Warm corpus cache
  assert.equal(searchConversations({ autoReplyChats, auditEntries, query: "NewestIdx1Token" }).total, 0);
  assert.equal(searchConversations({ autoReplyChats, auditEntries, query: "MidSession11Token" }).total, 0);

  // Mutate newest-first auditEntries[1] in place (processing -> replied + replyText populated, array length unchanged)
  auditEntries[1].status = "replied";
  auditEntries[1].replyText = "已完成处理 NewestIdx1Token";
  auditEntries[1].updatedAt = now + 500;

  // Mutate autoReplyChats[11] in place (array length unchanged)
  autoReplyChats[11].sessionTitle = "联系人 #11 MidSession11Token";
  autoReplyChats[11].lastActivityAt = now + 600;

  const resAudit = searchConversations({ autoReplyChats, auditEntries, query: "NewestIdx1Token" });
  assert.equal(resAudit.total, 1, "in-place update at auditEntries[1] (>32 newest-first entries) must invalidate cache");
  assert.equal(resAudit.results[0].id, "4_nf_grp_1");

  const resAr = searchConversations({ autoReplyChats, auditEntries, query: "MidSession11Token" });
  assert.equal(resAr.total, 1, "in-place update at autoReplyChats[11] (>24 sessions) must invalidate cache");
  assert.equal(resAr.results[0].id, "0_dm_many_11");
});
