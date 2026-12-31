import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  AgentBridge,
  buildMentionPayload,
  formatTextForPlainChannel,
  splitReplyChunks,
} from "../src/bridge.mjs";
import {
  MessageFilter,
  REVIEW_CONTEXT_FOLLOWUP_CUE_RE,
  compilePatterns,
  hasStrongReviewReference,
  isBotSender,
  isMentioningBot,
  isMentioningMe,
  matchesCodeReviewPatterns,
  matchesGroupMentionScope,
  matchesTopicPatterns,
  normalizeIncomingMessage,
  shouldFastSkipGroupMentionBeforeTriage,
  stripLeadingSelfMention,
} from "../src/message-filter.mjs";
import {
  AgentRunner,
  ConversationStateStore,
  MR_TRIAGE_JSON_SCHEMA,
  MR_TRIAGE_KINDS,
  buildBotMessageTriagePrompt,
  buildMrGroupTriagePrompt,
  buildPinnedGroupTriagePrompt,
  extractAutoReplyEscalation,
  fastHeuristicRoute,
} from "../src/agent-runner.mjs";
import { createPluginHost } from "../src/plugin-host.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix = "workbench-bridge-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSilentLogger() {
  return {
    log() {},
    info() {},
    warn() {},
    error() {},
    debug() {},
  };
}

function createMockSessionChannel(id = "mock-chat") {
  let connected = false;
  let onMessageCb = null;
  const sent = [];
  const replied = [];
  let sessions = [];
  let accountInfo = { userId: "1001", userName: "owner", displayName: "Alex" };

  return {
    id,
    configKey: "cdp",
    sent,
    replied,
    setSessions(list) {
      sessions = list;
    },
    setAccount(acc) {
      accountInfo = acc;
    },
    isConnected() {
      return connected;
    },
    async start({ onMessage } = {}) {
      connected = true;
      onMessageCb = onMessage || null;
      return this.getStatus();
    },
    async stop() {
      connected = false;
      onMessageCb = null;
      return this.getStatus();
    },
    async getAccountInfo() {
      return accountInfo;
    },
    async getSessions() {
      return sessions;
    },
    async sendMessage(sessionId, text, opts = {}) {
      const msgId = `out_${sent.length + replied.length + 1}`;
      sent.push({ sessionId, text, opts, msgId });
      return { id: msgId, seqId: msgId };
    },
    async replyMessage(sessionId, refMsgId, text, opts = {}) {
      const msgId = `rep_${sent.length + replied.length + 1}`;
      replied.push({ sessionId, refMsgId, text, opts, msgId });
      return { id: msgId, seqId: msgId };
    },
    emitIncoming(rawMsg) {
      return onMessageCb ? onMessageCb(rawMsg) : null;
    },
    getStatus() {
      return { id, connected, running: connected };
    },
  };
}

test("MessageFilter enforces whitelist, group @me, anti-loop, dedup, stale history, and generic mention extraction", () => {
  const now = Date.now();
  const filter = new MessageFilter({
    allowedSessions: ["0_2001", "4_9001"],
    allowAllSessions: false,
    allowSelfChat: false,
    groupOnlyMrReview: false,
    myUserId: "1001",
    myUserName: "owner",
    myDisplayName: "Alex",
    startedAt: now,
    ignoreOlderThanMs: 15000,
  });

  // 1. Whitelisted DM accepted
  const dmVerdict = filter.evaluate({
    id: "m1",
    sessionId: "0_2001",
    senderId: "2001",
    senderName: "Alice",
    text: "Hi, can you check the latest build?",
    timestamp: now + 100,
  });
  assert.equal(dmVerdict.accept, true);
  assert.equal(dmVerdict.reason, "dm_whitelisted");
  assert.equal(dmVerdict.message.senderName, "Alice");

  // 2. Duplicate ID rejected
  const dupVerdict = filter.evaluate({
    id: "m1",
    sessionId: "0_2001",
    senderId: "2001",
    senderName: "Alice",
    text: "Hi, can you check the latest build?",
    timestamp: now + 100,
  });
  assert.equal(dupVerdict.accept, false);
  assert.equal(dupVerdict.reason, "duplicate");

  // 3. Stale historical sync message rejected
  const staleVerdict = filter.evaluate({
    id: "m_old",
    sessionId: "0_2001",
    senderId: "2001",
    senderName: "Alice",
    text: "Old message",
    timestamp: now - 60_000,
  });
  assert.equal(staleVerdict.accept, false);
  assert.equal(staleVerdict.reason, "stale_history");

  // 4. Non-whitelisted session rejected
  const nonWl = filter.evaluate({
    id: "m_nonwl",
    sessionId: "0_9999",
    senderId: "9999",
    senderName: "Stranger",
    text: "Hello",
    timestamp: now + 200,
  });
  assert.equal(nonWl.accept, false);
  assert.equal(nonWl.reason, "not_in_whitelist");

  // 5. Group without @me rejected
  const unmentionedGroup = filter.evaluate({
    id: "m_g1",
    sessionId: "4_9001",
    senderId: "2001",
    senderName: "Alice",
    text: "Lunch anyone?",
    timestamp: now + 300,
  });
  assert.equal(unmentionedGroup.accept, false);
  assert.equal(unmentionedGroup.reason, "group_not_mentioned");

  // 6. Group with HTML data-user-id mention accepted and leading @mention stripped
  const htmlMentionGroup = filter.evaluate({
    id: "m_g2",
    sessionId: "4_9001",
    from: { userId: "2001", displayName: "Alice", username: "alice", type: "USER" },
    content: { content: '<span class="mention" data-user-id="1001">@Alex</span> please check API latency' },
    timestamp: now + 400,
  });
  assert.equal(htmlMentionGroup.accept, true);
  assert.equal(htmlMentionGroup.reason, "group_mentioned");
  assert.equal(htmlMentionGroup.message.cleanText, "please check API latency");

  // 7. Anti-loop: remembered own-sent text fingerprint blocks echo
  filter.rememberOwnSent("0_2001", "Build is green on main.", { id: "srv_out_1" }, "conv_1");
  const echoVerdict = filter.evaluate({
    id: "srv_echo_new",
    sessionId: "0_2001",
    senderId: "1001",
    senderName: "Alex",
    isSendByMe: true,
    text: "Build is green on main.",
    timestamp: now + 500,
  });
  assert.equal(echoVerdict.accept, false);
  assert.equal(echoVerdict.reason, "bridge_reply_echo");
  assert.equal(echoVerdict.matchedConversationId, "conv_1");
});

test("MessageFilter generic helpers normalize messages, match PR/MR reviews via PluginHost, and detect bots", async () => {
  const dataDir = makeTempDir("workbench-mf-");
  try {
    const host = createPluginHost({
      codeDir: REPO_ROOT,
      dataDir,
      disableLocalPlugins: true,
      logger: createSilentLogger(),
    });
    await host.loadAll();

    // Normalized message preserves flat text, quotes, mentions, senderUserName
    const normalized = normalizeIncomingMessage({
      id: "m100",
      sessionId: "4_500",
      from: { userId: "3001", displayName: "Bob", username: "bob_dev", type: "USER" },
      text: "@Alex please review https://github.com/acme/service/pull/42",
      timestamp: Date.now(),
    });
    assert.equal(normalized.chatType, "group");
    assert.equal(normalized.senderId, "3001");
    assert.equal(normalized.senderUserName, "bob_dev");
    assert.equal(isMentioningMe(normalized, { myDisplayName: "Alex" }), true);
    assert.equal(
      stripLeadingSelfMention(normalized.text, { myDisplayName: "Alex" }),
      "please review https://github.com/acme/service/pull/42",
    );

    // Code review URL matching works natively and via PluginHost
    assert.equal(hasStrongReviewReference("https://github.com/acme/service/pull/42", { pluginHost: host }), true);
    assert.equal(
      hasStrongReviewReference("https://gitlab.com/org/team/app/-/merge_requests/18", { pluginHost: host }),
      true,
    );
    assert.equal(matchesCodeReviewPatterns(normalized, { pluginHost: host }), true);
    assert.equal(
      matchesCodeReviewPatterns({ text: "下午三点开一下需求评审会" }),
      false,
    );
    assert.equal(REVIEW_CONTEXT_FOLLOWUP_CUE_RE.test("帮忙再看下这个"), true);

    // Bot detection and mention matching
    assert.equal(isBotSender({ senderType: "BOT", senderName: "CI Bot" }), true);
    assert.equal(isBotSender({ senderType: "USER", senderName: "Review·Agent" }), true);
    assert.equal(isBotSender({ senderType: "USER", senderName: "Alice" }), false);
    assert.equal(
      isMentioningBot(
        { text: "@HelperBot run check", mentions: [{ targetId: "bot_88", raw: "@HelperBot", isAll: false }] },
        { botUserId: "bot_88", botName: "HelperBot" },
      ),
      true,
    );

    // Group scope gate: accepts PR review & bug/code Q&A, skips trivial ack & requirement dispatch
    const reviewScope = matchesGroupMentionScope(normalized, { pluginHost: host });
    assert.equal(reviewScope.matched, true);
    assert.equal(reviewScope.kind, "mr_review");

    const bugScope = matchesGroupMentionScope({
      chatType: "group",
      text: "登录接口报 500 timeout 异常，帮忙定位下原因？",
    });
    assert.equal(bugScope.matched, true);
    assert.equal(bugScope.kind, "code_query");

    const ackScope = matchesGroupMentionScope({ chatType: "group", text: "收到，谢谢！" });
    assert.equal(ackScope.matched, false);
    assert.equal(ackScope.kind, "trivial_ack");

    const dispatchScope = matchesGroupMentionScope({
      chatType: "group",
      text: "这个需求派给你负责，本周四前交付并报下人日排期",
    });
    assert.equal(dispatchScope.matched, false);
    assert.equal(dispatchScope.kind, "dispatch");

    assert.equal(shouldFastSkipGroupMentionBeforeTriage({ text: "好的收到" }), true);
    assert.equal(
      shouldFastSkipGroupMentionBeforeTriage(normalized, { pluginHost: host }),
      false,
    );
    assert.equal(
      matchesTopicPatterns({ text: "Redis cache TTL issue" }, compilePatterns(["redis|cache"])),
      true,
    );

    // Triage provider fast-skip hook integration
    const customSkipHost = {
      getTriageProviders() {
        return [{ id: "skip-deploy", priority: 100, shouldFastSkip: (m) => m.text.includes("[DEPLOY]") }];
      },
    };
    assert.equal(
      shouldFastSkipGroupMentionBeforeTriage({ text: "[DEPLOY] PR #42 released" }, { pluginHost: customSkipHost }),
      true,
    );

    await host.unloadAll();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("formatTextForPlainChannel, splitReplyChunks, and buildMentionPayload format text cleanly", () => {
  const md = [
    "### Summary",
    "",
    "- Checked **snake_case_var** and `inline_code_a*b`",
    "- See [PR #42](https://github.com/acme/repo/pull/42)",
    "",
    "| Key | Value |",
    "| --- | --- |",
    "| status | ok |",
    "",
    "> Quote line",
    "",
    "```js",
    "const x = a * b;",
    "```",
  ].join("\n");

  const plain = formatTextForPlainChannel(md);
  assert.match(plain, /【Summary】/);
  assert.match(plain, /• Checked snake_case_var and inline_code_a\*b/);
  assert.match(plain, /PR #42: https:\/\/github\.com\/acme\/repo\/pull\/42/);
  assert.match(plain, /Key \| Value/);
  assert.match(plain, /｜ Quote line/);
  assert.match(plain, /const x = a \* b;/);
  assert.doesNotMatch(plain, /```|\*\*|\[PR #42\]/);

  const longText = `${"Paragraph one. ".repeat(40)}\n\n${"Paragraph two. ".repeat(40)}`;
  const chunks = splitReplyChunks(longText, 700);
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every((c) => c.length <= 700));

  const mentioned = buildMentionPayload("please review this PR", [
    { uid: "2001", name: "Alice" },
    { userId: "2002", displayName: "Bob" },
  ]);
  assert.equal(mentioned.text, "@Alice @Bob please review this PR");
  assert.equal(mentioned.mentions.length, 2);
  assert.equal(mentioned.mentions[0].uid, "2001");
  assert.equal(mentioned.mentions[0].startIndex, 0);
  assert.equal(mentioned.mentions[1].uid, "2002");
});

test("AgentRunner routes conversations dynamically, retries failed --resume, and uses PluginHost triage providers", async () => {
  const dir = makeTempDir("workbench-runner-");
  try {
    const stateFile = path.join(dir, "sessions.json");
    const calls = [];
    let failFirstResume = true;

    const runner = new AgentRunner({
      useWarmPool: false,
      stateFile,
      account: { myUserId: "1001", myUserName: "owner", myDisplayName: "Alex" },
      conversationRouting: { mode: "auto", fastHeuristic: true, routerModel: "gemini-2.5-flash" },
      logger: createSilentLogger(),
      async execAgy(args) {
        calls.push(args);
        const prompt = args[args.indexOf("-p") + 1] || "";
        const resumeIdx = args.indexOf("--resume");
        if (resumeIdx >= 0 && failFirstResume) {
          failFirstResume = false;
          return { code: 1, stdout: JSON.stringify({ status: "ERROR", error: "expired conversation" }), stderr: "" };
        }
        if (args.includes("--json-schema")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              status: "SUCCESS",
              conversation_id: "router_1",
              response: JSON.stringify({ action: "reuse", conversationId: "conv_1", reason: "same topic" }),
            }),
            stderr: "",
          };
        }
        const convId = resumeIdx >= 0 ? args[resumeIdx + 1] : `conv_${calls.length}`;
        return {
          code: 0,
          stdout: JSON.stringify({
            status: "SUCCESS",
            conversation_id: convId,
            response: `Reply for: ${prompt.slice(-40)}`,
          }),
          stderr: "",
        };
      },
    });

    // 1. First turn opens new conversation
    const r1 = await runner.handleMessage({
      sessionId: "0_2001",
      chatType: "dm",
      senderName: "Alice",
      msgId: "in_1",
      allIds: ["in_1"],
      text: "Explain OAuth token refresh flow",
      cleanText: "Explain OAuth token refresh flow",
      quotes: [],
    });
    assert.equal(r1.decision.action, "new");
    assert.ok(r1.conversationId);

    // 2. Quoted follow-up triggers L1 quote match, fails first --resume, and retries cleanly as fresh conversation
    const r2 = await runner.handleMessage({
      sessionId: "0_2001",
      chatType: "dm",
      senderName: "Alice",
      msgId: "in_2",
      allIds: ["in_2"],
      text: "What about retry backoff?",
      cleanText: "What about retry backoff?",
      quotes: [{ ids: ["in_1"], fromId: "2001", fromName: "Alice", text: "Explain OAuth token refresh flow" }],
    });
    assert.match(r2.decision.reason, /resume_retry_new/);

    // 3. Explicit /reset clears session without invoking provider
    const rReset = await runner.handleMessage({
      sessionId: "0_2001",
      chatType: "dm",
      senderName: "Alice",
      msgId: "in_3",
      allIds: ["in_3"],
      text: "/reset",
      cleanText: "/reset",
      quotes: [],
    });
    assert.equal(rReset.decision.resetOnly, true);
    assert.match(rReset.replyText, /已重置/);

    // 4. fastHeuristicRoute 0ms decisions
    const now = Date.now();
    const candidates = [
      {
        conversationId: "c_oauth",
        topicSummary: "OAuth refresh race",
        lastActiveAt: now - 30_000,
        recentTurns: [{ role: "user", sender: "Alice", text: "Check OAuth refresh mutex" }],
      },
    ];
    assert.equal(
      fastHeuristicRoute({ senderName: "Alice", cleanText: "继续讲下它的锁机制" }, candidates, { now })?.action,
      "reuse",
    );
    assert.equal(
      fastHeuristicRoute({ senderName: "Alice", cleanText: "推荐一道简单家常晚餐菜谱" }, candidates, { now })?.action,
      "new",
    );

    // 5. Neutral triage prompts use configured owner displayName ("Alex") & respect plugin triage providers
    const neutralPinnedPrompt = buildPinnedGroupTriagePrompt(
      { chatType: "group", sessionId: "4_1", senderName: "Bob", text: "Review PR #42" },
      { mrOnly: true, owner: { myDisplayName: "Alex" } },
    );
    assert.match(neutralPinnedPrompt, /Alex/);

    const neutralBotPrompt = buildBotMessageTriagePrompt(
      { chatType: "group", sessionId: "4_1", senderName: "CI Bot", text: "PR #42 needs review" },
      { owner: { myDisplayName: "Alex", myUserName: "owner" } },
    );
    assert.match(neutralBotPrompt, /Alex/);

    const mockPluginHost = {
      getTriageProviders() {
        return [
          {
            id: "mock-triage",
            priority: 100,
            shouldFastSkip: (m) => String(m.text || "").includes("[DEPLOY]"),
            buildTriagePrompt: () => "PLUGIN_TRIAGE_PROMPT_V1",
            classifyDispatcherMessage: () => ({
              kind: "approved",
              mrId: "42",
              repoId: "7",
              repoName: "demo-app",
              assignedReviewerName: "",
              authorName: "Alex",
              reason: "plugin approved",
            }),
          },
        ];
      },
    };
    runner.setPluginHost(mockPluginHost);
    assert.equal(
      buildMrGroupTriagePrompt({ text: "test" }, { pluginHost: mockPluginHost }),
      "PLUGIN_TRIAGE_PROMPT_V1",
    );
    const skipped = await runner.classifyMrGroupMessage({ text: "[DEPLOY] release v2" });
    assert.equal(skipped.model, "plugin-fast-skip");
    const deterministic = runner.classifyDispatcherMessage({ text: "PR #42 approved" });
    assert.equal(deterministic.kind, "approved");

    // 6. Escalation extraction strips block cleanly
    const esc = extractAutoReplyEscalation(
      '收到，我转后台排查。\n```escalate-collab\n{"title":"排查超时","prompt":"详细排查链路","autoReplyOnComplete":true}\n```',
    );
    assert.equal(esc.cleanText, "收到，我转后台排查。");
    assert.equal(esc.escalation.title, "排查超时");
    assert.equal(esc.escalation.autoReplyOnComplete, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentBridge runs in pure local mode and dynamically mounts PluginHost channels (channel-webhook)", async () => {
  const dataDir = makeTempDir("workbench-local-bridge-");
  try {
    const logger = createSilentLogger();
    const host = createPluginHost({
      codeDir: REPO_ROOT,
      dataDir,
      disableLocalPlugins: true,
      logger,
    });
    await host.loadAll();

    // 1. Pure local mode (0 enabled channels)
    const localBridge = new AgentBridge(
      {
        stateFile: path.join(dataDir, "sessions-local.json"),
        auditLogPath: path.join(dataDir, "audit-local.jsonl"),
        dryRun: true,
        agent: { useWarmPool: false },
      },
      { pluginHost: host, logger },
    );
    await localBridge.start();
    const localStatus = localBridge.getStatus();
    assert.equal(localStatus.running, true);
    assert.equal(localStatus.localOnly, true);
    assert.deepEqual(localStatus.activeChannels, []);
    localBridge.pause();
    assert.equal(localBridge.isPaused(), true);
    localBridge.resume();
    assert.equal(localBridge.isPaused(), false);
    await localBridge.stop();

    // 2. Enable built-in webhookChannel -> AgentBridge dynamically mounts & starts it
    const webhookBridge = new AgentBridge(
      {
        stateFile: path.join(dataDir, "sessions-wh.json"),
        auditLogPath: path.join(dataDir, "audit-wh.jsonl"),
        dryRun: true,
        webhookChannel: { enabled: true },
        agent: { useWarmPool: false },
      },
      { pluginHost: host, logger },
    );
    await webhookBridge.start();
    assert.ok(webhookBridge.getChannel("webhook"));
    assert.ok(webhookBridge.getChannelByConfigKey("webhookChannel"));
    assert.ok(webhookBridge.getPrimaryChannel());
    assert.equal(webhookBridge.getChannelStatus("webhook").running, true);
    assert.equal(webhookBridge.getChannelsMap().has("webhook"), true);

    // Hot-reload disables channel cleanly
    await webhookBridge.reloadConfig({
      ...webhookBridge.config,
      webhookChannel: { enabled: false },
    });
    assert.equal(webhookBridge.getChannelStatus("webhook").running, false);

    await webhookBridge.stop();
    await host.unloadAll();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("AgentBridge handles end-to-end channel flow, human cooldown + /agent delegation, codeReviewGateway, error workLog, and audit compaction", async () => {
  const dir = makeTempDir("workbench-e2e-bridge-");
  try {
    const mockChannel = createMockSessionChannel("mock-chat");
    const now = Date.now();
    let shouldFailNext = false;
    const gatewayEvents = [];

    const mockRunner = new AgentRunner({
      useWarmPool: false,
      stateFile: path.join(dir, "sessions.json"),
      logger: createSilentLogger(),
      async execAgy(args) {
        const prompt = args[args.indexOf("-p") + 1] || "";
        if (shouldFailNext) {
          const err = new Error("simulated provider error");
          err.timedOut = true;
          err.workLog = [{ kind: "tool", toolName: "run_command", state: "error" }];
          throw err;
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            status: "SUCCESS",
            conversation_id: "conv_e2e_1",
            response: `**Handled**: ${prompt.slice(-24).replace(/\n/g, " ")}`,
          }),
          stderr: "",
        };
      },
    });

    const bridge = new AgentBridge(
      {
        allowedSessions: ["0_2001", "4_9001"],
        allowAllSessions: false,
        groupOnlyMrReview: false,
        dryRun: false,
        auditLogPath: path.join(dir, "audit.jsonl"),
        maxAuditEntries: 50,
        agent: { useWarmPool: false, processTimeoutMs: 0, idleTimeoutMs: 45_000 },
        humanMessageGuard: { enabled: true, dmCooldownMinutes: 15, groupCooldownMinutes: 5 },
      },
      {
        channels: { "mock-chat": mockChannel },
        agentRunner: mockRunner,
        logger: createSilentLogger(),
      },
    );

    bridge.setCodeReviewGateway({
      async handleChannelMessage(msg) {
        if (String(msg.text || "").includes("[REVIEW_GATEWAY]")) {
          gatewayEvents.push(msg);
          return { consumed: true, taskId: "gw_task_1", kind: "review_feedback" };
        }
        return { consumed: false };
      },
    });
    bridge.setCollabChatManager({ id: "mock-collab" });

    await bridge.start();
    assert.equal(bridge.getStatus().connected, true);

    // 1. CodeReviewGateway intercepts review callback before filter
    const gwRes = await bridge.handleChannelMessage("mock-chat", {
      id: "gw_1",
      sessionId: "4_9001",
      senderId: "9009",
      senderName: "ReviewerBot",
      text: "[REVIEW_GATEWAY] PR #42 approved",
      timestamp: now + 100,
    });
    assert.equal(gwRes.handled, true);
    assert.equal(gwRes.mrReviewTaskId, "gw_task_1");
    assert.equal(gatewayEvents.length, 1);

    // 2. Normal DM triggers Agent and sends plain-formatted reply via channel
    const dmRes = await bridge.handleChannelMessage("mock-chat", {
      id: "dm_1",
      sessionId: "0_2001",
      senderId: "2001",
      senderName: "Alice",
      text: "Check service status",
      timestamp: now + 200,
    });
    assert.equal(dmRes.handled, true);
    assert.equal(mockChannel.sent.length, 1);
    assert.doesNotMatch(mockChannel.sent[0].text, /\*\*/);

    // 3. Owner speaks manually -> activates human cooldown; peer reply is skipped
    await bridge.handleChannelMessage("mock-chat", {
      id: "own_human_1",
      sessionId: "0_2001",
      senderId: "1001",
      senderName: "Alex",
      isSendByMe: true,
      text: "I am taking over manually now",
      timestamp: now + 300,
    });
    const blockedRes = await bridge.handleChannelMessage("mock-chat", {
      id: "dm_2",
      sessionId: "0_2001",
      senderId: "2001",
      senderName: "Alice",
      text: "Got it, thanks!",
      timestamp: now + 400,
    });
    assert.equal(blockedRes.handled, false);
    assert.equal(blockedRes.reason, "human_active_in_session");

    // 4. Owner explicitly delegates a quoted peer message via `/agent` -> immediately triggers reply quoting peer msg
    const delegatedRes = await bridge.handleChannelMessage("mock-chat", {
      id: "own_del_1",
      sessionId: "0_2001",
      senderId: "1001",
      senderName: "Alex",
      isSendByMe: true,
      text: "/agent please summarize logs",
      quotes: [{ ids: ["dm_2"], fromId: "2001", fromName: "Alice", text: "Got it, thanks!" }],
      timestamp: now + 500,
    });
    assert.equal(delegatedRes.handled, true);
    assert.equal(mockChannel.replied.length, 1);
    assert.equal(mockChannel.replied[0].refMsgId, "dm_2");

    // 5. Agent error preserves err.workLog on audit entry
    shouldFailNext = true;
    const errRes = await bridge.handleChannelMessage("mock-chat", {
      id: "dm_err_1",
      sessionId: "0_2001",
      senderId: "2001",
      senderName: "Alice",
      text: "Trigger simulated failure",
      quotes: [{ ids: [mockChannel.sent[0].msgId], fromId: "1001", fromName: "Alex", text: "prev" }],
      timestamp: now + 600,
    });
    shouldFailNext = false;
    assert.equal(errRes.handled, false);
    const errAudit = bridge.getAuditEntryById(errRes.auditId);
    assert.equal(errAudit.status, "error");
    assert.equal(errAudit.workLog?.[0]?.toolName, "run_command");

    // 6. Direct send & audit persistence reload consistency
    const directRes = await bridge.sendDirectMessage("4_9001", "**Status** update", {
      mentions: [{ uid: "2001", name: "Alice" }],
    });
    assert.equal(directRes.ok, true);
    assert.equal(directRes.sentText, "@Alice Status update");

    const reloaded = new AgentBridge(
      {
        auditLogPath: path.join(dir, "audit.jsonl"),
        agent: { useWarmPool: false, processTimeoutMs: 0, idleTimeoutMs: 45_000 },
      },
      { logger: createSilentLogger() },
    );
    assert.ok(reloaded.getAuditEntries().length >= 3);
    assert.equal(reloaded.agentRunner.processTimeoutMs, 0);
    assert.equal(reloaded.agentRunner.idleTimeoutMs, 45_000);

    // Reload config preserves processTimeoutMs=0
    await reloaded.reloadConfig({
      ...reloaded.config,
      agent: { useWarmPool: false, processTimeoutMs: 0, idleTimeoutMs: 30_000 },
    });
    assert.equal(reloaded.agentRunner.processTimeoutMs, 0);
    assert.equal(reloaded.agentRunner.idleTimeoutMs, 30_000);

    // ConversationStateStore O(1) index consistency across mutations
    const store = new ConversationStateStore(path.join(dir, "idx.json"));
    store.recordTurn({
      sessionId: "s1",
      conversationId: "c1",
      senderName: "Alice",
      userText: "hello",
      assistantText: "hi",
      incomingMsgIds: ["in1"],
      outgoingMsgIds: ["out1"],
    });
    assert.equal(store.findByQuotedMsgIds("s1", ["out1"])?.conversationId, "c1");
    store.removeConversation("s1", "c1");
    assert.equal(store.findByQuotedMsgIds("s1", ["out1"]), null);

    await bridge.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentBridge._handleBindingBotMessage silently routes gateway-consumed messages with shouldAck=true, respects dryRun, and falls through for non-consumed peer messages", async () => {
  assert.equal(MR_TRIAGE_KINDS.has("precheck_block"), true);
  assert.equal(JSON.parse(MR_TRIAGE_JSON_SCHEMA).properties.kind.enum.includes("precheck_block"), true);

  const dir = makeTempDir("workbench-bot-gw-bridge-");
  try {
    let agentCalls = 0;
    const sentReplies = [];
    const botChannel = {
      id: "mock-bot-channel",
      isConnected: () => true,
      getStatus: () => ({ running: true, connected: true }),
      parseInboundText(raw) {
        const m = String(raw || "").match(/^\[PeerBot · ([^\]]+) #([a-z0-9_-]+)\]\n\n([\s\S]*)$/i);
        if (!m) return { header: "", cleanText: String(raw || "").trim(), source: null };
        return {
          header: `[PeerBot · ${m[1]} #${m[2]}]`,
          cleanText: m[3].trim(),
          source: { kind: "bot", name: m[1].trim(), questionId: m[2].trim().toLowerCase() },
        };
      },
      async sendMessage(sessionId, text, opts) {
        sentReplies.push({ sessionId, text, opts });
        return { ok: true, id: `bot_out_${sentReplies.length}` };
      },
      async start() {},
      async stop() {},
    };

    const mockRunner = new AgentRunner({
      useWarmPool: false,
      stateFile: path.join(dir, "sessions.json"),
      logger: createSilentLogger(),
      async execAgy() {
        agentCalls++;
        return {
          code: 0,
          stdout: JSON.stringify({
            status: "SUCCESS",
            conversation_id: "conv_bot_1",
            response: "Reviewed colleague PR",
          }),
          stderr: "",
        };
      },
    });

    const bridge = new AgentBridge(
      {
        dryRun: false,
        auditLogPath: path.join(dir, "audit.jsonl"),
        agent: { useWarmPool: false, processTimeoutMs: 0, idleTimeoutMs: 45_000 },
      },
      {
        channels: { "mock-bot-channel": botChannel },
        agentRunner: mockRunner,
        logger: createSilentLogger(),
      },
    );

    const gatewaySeen = [];
    bridge.setCodeReviewGateway({
      async handleChannelMessage(msg) {
        gatewaySeen.push(msg);
        if (String(msg.cleanText || "").includes("!521")) {
          return {
            consumed: true,
            taskId: "mr_470110_521",
            kind: "dispatcher_precheck",
            chatId: "chat_521",
            memberId: "mem_mr_521",
          };
        }
        return { consumed: false };
      },
    });

    const binding = {
      bindingId: "bind_1",
      groupId: "9001",
      groupName: "Review Group",
      botId: "bot_self",
      botName: "Alice·Agent",
    };

    // 1. Gateway consumes precheck message -> NO agent execution, NO external reply, shouldAck=true, audit=escalated
    const res1 = await bridge.handleChannelMessage("mock-bot-channel", {
      binding,
      message: {
        messageId: "m_pre_1",
        senderUserId: "bot:dispatcher",
        senderName: "ReviewDispatcher",
        text: "[PeerBot · ReviewDispatcher #q123456]\n\nPrecheck failed on demo-server !521: 2 pending status=3 comments.",
      },
    });
    assert.equal(res1.handled, true);
    assert.equal(res1.shouldAck, true);
    assert.equal(res1.mrReviewTaskId, "mr_470110_521");
    assert.equal(res1.kind, "dispatcher_precheck");
    assert.equal(res1.chatId, "chat_521");
    assert.equal(res1.memberId, "mem_mr_521");
    assert.equal(agentCalls, 0);
    assert.equal(sentReplies.length, 0);
    assert.equal(gatewaySeen.length, 1);
    assert.equal(gatewaySeen[0].isBotChannel, true);
    assert.equal(gatewaySeen[0].channelMeta?.source?.questionId, "q123456");

    const audit1 = bridge.getAuditEntryById(res1.auditId);
    assert.equal(audit1.status, "escalated");
    assert.equal(audit1.reason, "dispatcher_precheck");
    assert.equal(audit1.escalatedChatId, "chat_521");

    // 2. Gateway still intercepts even when bridge auto-reply is paused
    bridge.pause();
    const resPaused = await bridge.handleChannelMessage("mock-bot-channel", {
      binding,
      message: {
        messageId: "m_pre_2",
        senderUserId: "bot:dispatcher",
        senderName: "ReviewDispatcher",
        text: "[PeerBot · ReviewDispatcher #q123457]\n\nPrecheck failed on demo-server !521 again.",
      },
    });
    assert.equal(resPaused.handled, true);
    assert.equal(resPaused.shouldAck, true);
    assert.equal(agentCalls, 0);
    assert.equal(sentReplies.length, 0);
    bridge.resume();

    // 3. dryRun without dryRunInvokeAgent returns dryRun=true and does NOT set shouldAck=true
    bridge.dryRun = true;
    bridge.dryRunInvokeAgent = false;
    const resDry = await bridge.handleChannelMessage("mock-bot-channel", {
      binding,
      message: {
        messageId: "m_pre_3",
        senderUserId: "bot:dispatcher",
        senderName: "ReviewDispatcher",
        text: "[PeerBot · ReviewDispatcher #q123458]\n\nPrecheck failed on demo-server !521 in dryRun.",
      },
    });
    assert.equal(resDry.handled, true);
    assert.equal(resDry.dryRun, true);
    assert.equal(resDry.shouldAck, undefined);
    assert.equal(bridge.getAuditEntryById(resDry.auditId).status, "dry_run");
    assert.equal(agentCalls, 0);
    assert.equal(sentReplies.length, 0);
    bridge.dryRun = false;

    // 4. Non-consumed message (e.g. colleague's PR !600) falls through to normal bot agent reply
    const resOther = await bridge.handleChannelMessage("mock-bot-channel", {
      binding,
      message: {
        messageId: "m_other_600",
        senderUserId: "bot:dispatcher",
        senderName: "ReviewDispatcher",
        text: "[PeerBot · ReviewDispatcher #q600001]\n\nPlease review colleague PR !600.",
      },
    });
    assert.equal(resOther.handled, true);
    assert.equal(agentCalls, 1);
    assert.equal(sentReplies.length, 1);

    await bridge.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentBridge binding inbound metadata propagation, peer reply dedup/fallbackText, human @username rendering, and non-binding mention preservation", async () => {
  const dir = makeTempDir("workbench-binding-meta-");
  try {
    const callPayloads = [];
    const sendPayloads = [];
    let forceFallback = false;

    const bindingAdapter = {
      id: "mock-binding",
      isConnected: () => true,
      getStatus: () => ({ running: true, connected: true }),
      findBindingBySessionId: (sid) => (sid === "4_7001" ? { bindingId: "bind_7001", groupId: "7001" } : null),
      parseInboundText(raw) {
        const s = String(raw || "");
        const peer = s.match(/^\[Peer · ([^(#\]]+)\(#([a-f0-9]{6})\) (ask|answer) #([a-f0-9]{12})\]\n\n([\s\S]*)$/i);
        if (peer) {
          return {
            header: `[Peer · ${peer[1]}(#${peer[2]}) ${peer[3]} #${peer[4]}]`,
            cleanText: peer[5].trim(),
            source: {
              kind: "bot",
              name: peer[1].trim(),
              botRef: peer[2].toLowerCase(),
              direction: peer[3].toLowerCase(),
              questionId: peer[4].toLowerCase(),
            },
          };
        }
        const person = s.match(/^\[Person · ([^(\]]+)\(@([^)]+)\)\]\n\n([\s\S]*)$/);
        if (person) {
          return {
            header: `[Person · ${person[1]}(@${person[2]})]`,
            cleanText: person[3].trim(),
            source: { kind: "person", name: person[1].trim(), username: person[2].trim() },
          };
        }
        return { header: "", cleanText: s.trim(), source: null };
      },
      async replyPeerQuestion(bindingId, payload) {
        callPayloads.push({ bindingId, ...payload });
        if (forceFallback) {
          const fb = payload.fallbackText || payload.text;
          sendPayloads.push({ bindingId, text: fb });
          return { status: "sent", via: "send_fallback", sentText: fb, messageKeys: ["fb_1"], chunksSent: 1 };
        }
        return { status: "sent", via: "calls", sentText: payload.text, messageKeys: ["call_1"], chunksSent: 1 };
      },
      async sendMessage(bindingId, text, opts) {
        sendPayloads.push({ bindingId, text, opts });
        return { status: "sent", via: "send", messageKeys: [`send_${sendPayloads.length}`], chunksSent: 1 };
      },
      async start() {},
      async stop() {},
    };

    const cdpSent = [];
    const cdpAdapter = {
      id: "mock-cdp",
      isConnected: () => true,
      getStatus: () => ({ running: true, connected: true }),
      async sendMessage(sessionId, text, opts) {
        cdpSent.push({ sessionId, text, opts });
        return { ok: true, id: "cdp_1" };
      },
      async start() {},
      async stop() {},
    };

    const mockRunner = new AgentRunner({
      useWarmPool: false,
      stateFile: path.join(dir, "sessions.json"),
      logger: createSilentLogger(),
      async execAgy() {
        return {
          code: 0,
          stdout: JSON.stringify({ status: "SUCCESS", conversation_id: "conv_meta", response: "OK" }),
          stderr: "",
        };
      },
    });

    const bridge = new AgentBridge(
      {
        dryRun: false,
        auditLogPath: path.join(dir, "audit.jsonl"),
        agent: { useWarmPool: false, processTimeoutMs: 0, idleTimeoutMs: 45_000 },
      },
      {
        channels: { "mock-binding": bindingAdapter, "mock-cdp": cdpAdapter },
        agentRunner: mockRunner,
        logger: createSilentLogger(),
      },
    );

    const binding = { bindingId: "bind_7001", groupId: "7001", groupName: "Group 7001", botId: "b1", botName: "SelfBot" };

    // 1. Peer ask: null fields in message.source must NOT clobber parsed.source; writes channelMeta.questionId & audit.questionId
    const askRes = await bridge.handleChannelMessage("mock-binding", {
      binding,
      message: {
        messageId: "m_ask_1",
        senderUserId: "bot_patrol",
        senderName: "PatrolBot",
        text: "[Peer · PatrolBot(#aabbcc) ask #0123456789ab]\n\nCheck timeout",
        source: { kind: "bot", direction: null, questionId: null, name: "PatrolBot" },
      },
    });
    const askAudit = bridge.getAuditEntryById(askRes.auditId);
    assert.equal(askAudit.questionId, "0123456789ab");
    assert.equal(askAudit.senderUserName, undefined);
    assert.equal(callPayloads.length, 1);
    assert.equal(callPayloads[0].questionId, "0123456789ab");

    // 2. Peer answer: MUST NOT write top-level questionId and MUST NOT call replyPeerQuestion
    const callsBeforeAns = callPayloads.length;
    const ansRes = await bridge.handleChannelMessage("mock-binding", {
      binding,
      message: {
        messageId: "m_ans_1",
        senderUserId: "bot_patrol",
        senderName: "PatrolBot",
        text: "[Peer · PatrolBot(#aabbcc) answer #fedcba987654]\n\nDone",
        source: { kind: "bot", direction: "answer", questionId: "fedcba987654" },
      },
    });
    const ansAudit = bridge.getAuditEntryById(ansRes.auditId);
    assert.equal(ansAudit.questionId, undefined);
    assert.equal(callPayloads.length, callsBeforeAns);

    // 3. Human message: source.username populates senderUserName; ASCII non-BOT senderUserId also works; pure digits ignored
    const pRes = await bridge.handleChannelMessage("mock-binding", {
      binding,
      message: {
        messageId: "m_person_1",
        senderUserId: "100889900",
        senderName: "Alice",
        text: "[Person · Alice(@alice.dev)]\n\nHello",
        source: null,
      },
    });
    assert.equal(bridge.getAuditEntryById(pRes.auditId).senderUserName, "alice.dev");

    const pAsciiRes = await bridge.handleChannelMessage("mock-binding", {
      binding,
      message: {
        messageId: "m_person_2",
        senderUserId: "bob_eng",
        senderName: "Bob",
        text: "Direct ASCII sender",
        source: null,
      },
    });
    assert.equal(bridge.getAuditEntryById(pAsciiRes.auditId).senderUserName, "bob_eng");

    const pNumericRes = await bridge.handleChannelMessage("mock-binding", {
      binding,
      message: {
        messageId: "m_person_3",
        senderUserId: "123456789",
        senderName: "Carol",
        text: "Numeric sender",
        source: null,
      },
    });
    assert.equal(bridge.getAuditEntryById(pNumericRes.auditId).senderUserName, undefined);

    // 4. dispatchAuditEntry preserves senderUserName, channelHeader, and questionId
    const dispatchRes = await bridge.dispatchAuditEntry(askRes.auditId);
    assert.equal(dispatchRes.handled, true);
    assert.equal(callPayloads[callPayloads.length - 1].questionId, "0123456789ab");

    // 5. sendDirectMessage -> /calls strips peer bot mention, keeps extra human @username, passes fallbackText
    const callsBeforeDm = callPayloads.length;
    const dmCall = await bridge.sendDirectMessage("4_7001", "All checked.", {
      channel: "mock-binding",
      bindingId: "bind_7001",
      questionId: "0123456789ab",
      peerSenderId: "bot_patrol",
      peerSenderName: "PatrolBot",
      mentions: [
        { uid: "bot_patrol", name: "PatrolBot" },
        { uid: "u_helper", name: "Dev Helper", username: "dev.helper" },
      ],
    });
    assert.equal(dmCall.sentText, "@dev.helper All checked.");
    assert.equal(callPayloads[callsBeforeDm].text, "@dev.helper All checked.");
    assert.equal(callPayloads[callsBeforeDm].fallbackText, "@PatrolBot @dev.helper All checked.");

    // 6. sendDirectMessage -> /calls fallback reports fallbackText and mentions accurately
    forceFallback = true;
    const dmFb = await bridge.sendDirectMessage("4_7001", "Fallback delivered.", {
      channel: "mock-binding",
      bindingId: "bind_7001",
      questionId: "0123456789ab",
      mentions: [{ uid: "bot:patrol", name: "PatrolBot" }],
    });
    assert.equal(dmFb.sentText, "@PatrolBot Fallback delivered.");
    assert.equal(dmFb.mentions.length, 1);
    assert.equal(dmFb.mentions[0].name, "PatrolBot");
    assert.equal(bridge.getAuditEntryById(dmFb.entry.id).replyText, "@PatrolBot Fallback delivered.");
    forceFallback = false;

    // 7. Human on binding /send renders @username; non-binding channel keeps @DisplayName + uid/startIndex/length
    const dmHumanBinding = await bridge.sendDirectMessage("4_7001", "Done.", {
      channel: "mock-binding",
      bindingId: "bind_7001",
      mentions: [{ uid: "u_owner", name: "Alice Chen", username: "alice.chen" }],
    });
    assert.equal(dmHumanBinding.sentText, "@alice.chen Done.");
    assert.equal(sendPayloads[sendPayloads.length - 1].text, "@alice.chen Done.");

    const dmNonBinding = await bridge.sendDirectMessage("4_8002", "Done.", {
      channel: "mock-cdp",
      mentions: [{ uid: "u_owner", name: "Alice Chen", username: "alice.chen" }],
    });
    assert.equal(dmNonBinding.sentText, "@Alice Chen Done.");
    assert.equal(cdpSent[0].opts.mentions[0].uid, "u_owner");
    assert.equal(cdpSent[0].opts.mentions[0].startIndex, 0);
    assert.equal(cdpSent[0].opts.mentions[0].length, 11);

    await bridge.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentBridge prevents self_message ghost buckets, applies tiered audit eviction, syncs sessionTitle without noisy repeats, and prefers myUserId", async () => {
  const dir = makeTempDir("wb-ghost-audit-titles-");
  try {
    const stateFile = path.join(dir, "threads.json");
    const auditLogPath = path.join(dir, "audit.jsonl");
    const sessions = [
      { id: "4_pinned", title: "置顶群A", type: "group", top: true, favorite: false },
      { id: "4_allowed", title: "白名单群B", type: "group", top: false, favorite: false },
      { id: "4_bare", title: "4_bare", type: "group", top: false, favorite: false },
    ];
    let titleUpdateEvents = [];

    const mockPrimary = {
      id: "mock-primary",
      configKey: "primary",
      connected: true,
      isConnected: () => true,
      getAccountInfo: async () => ({ myUserId: "1001", userId: "uuid-1001", userName: "owner", displayName: "Owner" }),
      getSessions: async () => sessions.map((s) => ({ ...s })),
      getStatus: () => ({ id: "mock-primary", connected: true, running: true }),
      sendMessage: async () => ({ msgId: "sent_1" }),
      replyMessage: async () => ({ msgId: "reply_1" }),
    };
    const mockBinding = {
      id: "mock-binding",
      connected: true,
      isConnected: () => true,
      getStatus: () => ({ id: "mock-binding", connected: true, running: true }),
      findBindingBySessionId: (sid) =>
        sid === "4_bound" ? { bindingId: "b_1", groupId: "bound", groupName: "绑定群C" } : null,
      getAllBindings: () => [{ bindingId: "b_1", groupId: "bound", groupName: "绑定群C" }],
    };

    const bridge = new AgentBridge(
      {
        allowAllSessions: false,
        allowedSessions: ["4_allowed"],
        maxAuditEntries: 50,
        auditLogPath,
        stateFile,
        account: {},
        pinnedGroupTriage: { enabled: true },
        agent: { useWarmPool: false, stateFile },
      },
      {
        channels: { "mock-primary": mockPrimary, "mock-binding": mockBinding },
        logger: createSilentLogger(),
      },
    );
    bridge.onSessionTitlesUpdated((ev) => titleUpdateEvents.push(ev));

    // MessageFilter.setAccountInfo prefers myUserId over raw UUID userId
    bridge.filter.setAccountInfo({ userId: "uuid-1001", myUserId: "1001", userName: "owner", displayName: "Owner" });
    assert.equal(bridge.filter.myUserId, "1001");

    // Seed pinned titles (ignores bare sid === title)
    await bridge.refreshPinnedSessions();
    assert.equal(bridge.getSessionTitle("4_pinned"), "置顶群A");
    assert.equal(bridge.getSessionTitle("4_bare"), "");
    assert.equal(titleUpdateEvents.length, 1);
    assert.equal(titleUpdateEvents[0].count, 2);

    // Repeating refresh with unchanged titles must not emit duplicate updates
    await bridge.refreshPinnedSessions();
    assert.equal(titleUpdateEvents.length, 1);

    // 1. self_message in unwhitelisted, non-pinned, unbound, zero-history session creates no ghost bucket
    const now = Date.now();
    await bridge.handleChannelMessage("mock-primary", {
      id: "self_noise_1",
      sessionId: "4_stranger",
      senderId: "1001",
      senderName: "Owner",
      isSendByMe: true,
      text: "casual chat",
      timestamp: now,
    });
    assert.equal(bridge.agentRunner.getThreadsSnapshot()["4_stranger"], undefined);

    // 2. self_message in allowed, pinned, bound, and history-bearing sessions IS recorded
    bridge.agentRunner.store.recordTurn({
      sessionId: "4_history",
      conversationId: "conv_h1",
      senderName: "Alice",
      userText: "hi",
      assistantText: "hello",
      incomingMsgIds: ["h_in"],
      outgoingMsgIds: ["h_out"],
      now,
    });
    for (const [idx, sid] of ["4_allowed", "4_pinned", "4_bound", "4_history"].entries()) {
      await bridge.handleChannelMessage("mock-primary", {
        id: `self_keep_${idx}`,
        sessionId: sid,
        senderId: "1001",
        senderName: "Owner",
        isSendByMe: true,
        text: "owner reply",
        timestamp: now + idx + 1,
      });
    }
    const snapAfterSelf = bridge.agentRunner.getThreadsSnapshot();
    assert.ok(snapAfterSelf["4_allowed"]);
    assert.ok(snapAfterSelf["4_pinned"]);
    assert.ok(snapAfterSelf["4_bound"]);
    assert.ok(snapAfterSelf["4_history"]);
    assert.equal(snapAfterSelf["4_stranger"], undefined);

    // 3. setSessionTitle only updates existing buckets (never creates ghost bucket) and persists to snapshot
    assert.equal(bridge.agentRunner.setSessionTitle("4_nonexistent", "不应创建的桶"), false);
    assert.equal(bridge.agentRunner.getThreadsSnapshot()["4_nonexistent"], undefined);
    assert.equal(bridge.agentRunner.setSessionTitle("4_history", "历史群标题"), true);
    assert.equal(bridge.agentRunner.setSessionTitle("4_history", "历史群标题"), false);
    assert.equal(bridge.agentRunner.getThreadsSnapshot()["4_history"].sessionTitle, "历史群标题");

    // Changing a title in refreshPinnedSessions updates existing bucket (and backfills newly created bucket) once
    sessions[0].title = "置顶群A-新名";
    await bridge.refreshPinnedSessions();
    assert.equal(bridge.agentRunner.getThreadsSnapshot()["4_pinned"].sessionTitle, "置顶群A-新名");
    assert.equal(bridge.agentRunner.getThreadsSnapshot()["4_allowed"].sessionTitle, "白名单群B");
    assert.equal(titleUpdateEvents.length, 2);
    assert.equal(titleUpdateEvents[1].count, 2);
    await bridge.refreshPinnedSessions();
    assert.equal(titleUpdateEvents.length, 2);

    // 4. Tiered audit eviction keeps replied/error entries and protected-session skips over unbound noise
    bridge._recordAuditEntry({
      id: "aud_keep_replied",
      sessionId: "4_allowed",
      status: "replied",
      reason: "dm_direct",
      receivedAt: now,
      updatedAt: now,
      text: "important question",
      replyText: "important answer",
    });
    bridge._recordAuditEntry({
      id: "aud_keep_error",
      sessionId: "4_allowed",
      status: "error",
      reason: "agent_error",
      receivedAt: now + 1,
      updatedAt: now + 1,
      text: "boom",
    });
    bridge._recordAuditEntry({
      id: "aud_tier1_bound_skip",
      sessionId: "4_bound",
      bindingId: "b_1",
      status: "skipped",
      reason: "self_message",
      receivedAt: now + 2,
      updatedAt: now + 2,
      text: "bound skip",
    });
    const noiseReasons = ["not_in_whitelist", "group_not_mentioned", "bot_sender", "stale_history", "self_message"];
    for (let i = 0; i < 80; i++) {
      bridge._recordAuditEntry({
        id: `aud_noise_${i}`,
        sessionId: `4_noise_${i}`,
        status: "skipped",
        reason: noiseReasons[i % noiseReasons.length],
        receivedAt: now + 10 + i,
        updatedAt: now + 10 + i,
        text: `noise ${i}`,
      });
    }
    const keptIds = new Set(bridge.getAuditEntries({ limit: 200 }).map((e) => e.id));
    assert.equal(bridge._auditEntries.length, 50);
    assert.equal(keptIds.has("aud_keep_replied"), true);
    assert.equal(keptIds.has("aud_keep_error"), true);
    assert.equal(keptIds.has("aud_tier1_bound_skip"), true);

    // Reload from audit.jsonl with >50 entries (prepend noise on disk) preserves high-priority entries
    const mixedLines = [
      JSON.stringify({ id: "disk_replied", sessionId: "4_allowed", status: "replied", reason: "dm_direct", receivedAt: now }),
      ...Array.from({ length: 70 }, (_, i) =>
        JSON.stringify({
          id: `disk_noise_${i}`,
          sessionId: `4_dn_${i}`,
          status: "skipped",
          reason: "not_in_whitelist",
          receivedAt: now + 100 + i,
        }),
      ),
    ];
    const reloadAuditPath = path.join(dir, "audit-reload.jsonl");
    fs.writeFileSync(reloadAuditPath, `${mixedLines.join("\n")}\n`, "utf8");
    const reloaded = new AgentBridge(
      { maxAuditEntries: 50, auditLogPath: reloadAuditPath, agent: { useWarmPool: false } },
      { logger: createSilentLogger() },
    );
    assert.equal(reloaded._auditEntries.length, 50);
    assert.ok(reloaded.getAuditEntryById("disk_replied"));

    // When buffer is already filled with replied entries, incoming noise skip does not evict them
    for (let i = 0; i < 50; i++) {
      reloaded._recordAuditEntry({
        id: `full_replied_${i}`,
        sessionId: "4_allowed",
        status: "replied",
        reason: "dm_direct",
        receivedAt: now + 1000 + i,
      });
    }
    reloaded._recordAuditEntry({
      id: "dropped_noise_when_full",
      sessionId: "4_spam",
      status: "skipped",
      reason: "not_in_whitelist",
      receivedAt: now + 9999,
    });
    assert.equal(reloaded.getAuditEntryById("full_replied_0")?.id, "full_replied_0");
    assert.equal(reloaded.getAuditEntryById("dropped_noise_when_full"), null);

    await bridge.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
