import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { buildAugmentedCommandEnv, createAdminServer } from "../src/admin-server.mjs";
import { createPluginHost } from "../src/plugin-host.mjs";
import { AgentBridge } from "../src/bridge.mjs";
import { AgentRunner } from "../src/agent-runner.mjs";

function makeTempDir(prefix = "wb-admin-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Admin server supports status, pause/resume, audit manual dispatch, thread management, and config hot reload", async () => {
  const dir = makeTempDir();
  const configPath = path.join(dir, "config.json");
  const stateFile = path.join(dir, "state", "sessions.json");
  const auditLogPath = path.join(dir, "state", "audit.jsonl");

  const initialConfig = {
    allowAllSessions: true,
    ignoreBotSenders: true,
    topicFilter: { enabled: true, patterns: ["\\bmr\\b", "review"] },
    humanMessageGuard: { enabled: true, dmCooldownMinutes: 15, groupCooldownMinutes: 5 },
    stateFile,
    auditLogPath,
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  const sent = [];
  let connected = false;
  const mockClient = {
    activeMode: "pipe",
    isConnected: () => connected,
    onDisconnect: () => () => {},
    connect: async () => {
      connected = true;
    },
    getAccountInfo: async () => ({ userId: "9999", displayName: "Alice", userName: "alice" }),
    getSessions: async () => [
      { id: "4_550011", title: "Demo Engineering Group", type: "group", unreadCount: 0 },
      { id: "0_2001", title: "Bob", type: "dm", unreadCount: 1 },
    ],
    subscribeMessages: async () => async () => {},
    replyMessage: async (sid, refId, text) => {
      const id = `out-${sent.length + 1}`;
      sent.push({ kind: "reply", sid, refId, text, id });
      return { id, seqId: id };
    },
    sendMessage: async (sid, text) => {
      const id = `out-${sent.length + 1}`;
      sent.push({ kind: "send", sid, text, id });
      return { id, seqId: id };
    },
    close: async () => {
      connected = false;
    },
  };

  let agyCalls = 0;
  const runner = new AgentRunner({
    stateFile,
    logger: { log() {}, warn() {}, error() {} },
    conversationRouting: { mode: "auto", fastHeuristic: true, cleanupRouterConversations: false },
    execAgy: async (args) => {
      agyCalls++;
      const prompt = args[args.indexOf("-p") + 1] || "";
      return {
        code: 0,
        stdout: JSON.stringify({
          conversation_id: `admin-conv-${agyCalls}`,
          status: "SUCCESS",
          response: prompt.includes("人工指派补充说明") ? "收到补充指示，已处理" : `正常回复#${agyCalls}`,
        }),
        stderr: "",
      };
    },
  });

  const bridge = new AgentBridge(
    { ...initialConfig, reconnect: false },
    { channels: { mock: mockClient }, agentRunner: runner, logger: { log() {}, warn() {}, error() {} } },
  );

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    port: 0,
    bridge,
    initialConfig,
    autoStartBridge: true,
    takeOverStandalone: false,
    disableLocalPlugins: true,
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    // 1. Static UI loads cleanly
    const htmlResp = await fetch(`${base}/`);
    assert.equal(htmlResp.status, 200);
    const html = await htmlResp.text();
    assert.match(html, /Agent Workbench/);

    // 2. Status and plugin list endpoints
    const statusRes = await (await fetch(`${base}/api/status`)).json();
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.status.connected, true);
    assert.equal(statusRes.status.account.myDisplayName, "Alice");

    const pluginsRes = await (await fetch(`${base}/api/plugins`)).json();
    assert.equal(pluginsRes.ok, true);
    assert.deepEqual(
      pluginsRes.plugins.map((p) => p.id).sort(),
      ["channel-webhook", "review-github"],
    );

    // 3. Skipped message (non-MR/review) appears in audit & can be manually dispatched
    const now = Date.now();
    await bridge.handleRawMessage({
      id: "skip-msg-1",
      sessionId: "0_2001",
      date: now + 1000,
      isSendByMe: false,
      _fromId: "2001",
      from: { type: "USER", displayName: "Bob" },
      content: { textData: [{ type: "text", raw: "下午一起喝杯咖啡？" }] },
    });
    assert.equal(sent.length, 0);

    const auditBefore = await (await fetch(`${base}/api/audit`)).json();
    assert.equal(auditBefore.entries.length, 1);
    assert.equal(auditBefore.entries[0].status, "skipped");
    assert.equal(auditBefore.entries[0].reason, "topic_not_matched");
    assert.equal(auditBefore.entries[0].sessionTitle, "Bob");

    const dispatchRes = await (
      await fetch(`${base}/api/audit/${encodeURIComponent(auditBefore.entries[0].id)}/dispatch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extraInstruction: "帮我礼貌回复说晚上忙完再约" }),
      })
    ).json();
    assert.equal(dispatchRes.ok, true);
    assert.equal(dispatchRes.entry.status, "replied");
    assert.equal(dispatchRes.entry.replyText, "收到补充指示，已处理");
    assert.equal(sent.length, 1);

    // 4. Pause & Resume auto-reply
    await fetch(`${base}/api/bridge/pause`, { method: "POST" });
    await bridge.handleRawMessage({
      id: "paused-mr-1",
      sessionId: "0_2001",
      date: now + 2000,
      isSendByMe: false,
      _fromId: "2001",
      from: { type: "USER", displayName: "Bob" },
      content: { textData: [{ type: "text", raw: "帮我看下 PR #199 review" }] },
    });
    assert.equal(sent.length, 1); // Did NOT auto-reply while paused
    const pausedAudit = await (await fetch(`${base}/api/audit?status=paused`)).json();
    assert.equal(pausedAudit.entries.length, 1);

    await fetch(`${base}/api/bridge/resume`, { method: "POST" });

    // 5. Threads endpoint & clear-cooldown
    bridge.agentRunner.recordHumanMessage({ sessionId: "0_2001", msgIds: ["h1"], now: Date.now() + 5000 });
    const threads1 = await (await fetch(`${base}/api/threads`)).json();
    assert.equal(threads1.threads.length, 1);
    assert.equal(threads1.threads[0].humanCooldownActive, true);

    const cleared = await (
      await fetch(`${base}/api/threads/${encodeURIComponent("0_2001")}/clear-cooldown`, { method: "POST" })
    ).json();
    assert.equal(cleared.threads[0].humanCooldownActive, false);

    // 6. Hot-reload config via PUT /api/config
    const nextCfg = {
      ...initialConfig,
      topicFilter: { enabled: false, patterns: [] },
    };
    const putRes = await (
      await fetch(`${base}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: nextCfg }),
      })
    ).json();
    assert.equal(putRes.ok, true);
    assert.equal(putRes.status.configSummary.topicFilterEnabled, false);
    const savedOnDisk = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(savedOnDisk.topicFilter.enabled, false);
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Admin HTTP API supports GET /api/chats/:id/reference-context (incl. archived) and POST /api/chats/:id/messages with chat_ref", async () => {
  const dir = makeTempDir();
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
  let seq = 0;
  const chatSessionFactory = (opts) => {
    const id = `ref-http-conv-${++seq}`;
    return {
      alive: true,
      conversationId: id,
      async sendTurn(prompt) {
        seenTurns.push({ chatId: opts.chatId, role: opts.role, prompt });
        const response = prompt.includes("灰度放量检查清单")
          ? "已整理灰度放量检查清单：先切 5% 流量观察 P99 与错误率。"
          : "已收到引用上下文。";
        return { conversation_id: id, response, workLog: [] };
      },
      async abortTurn() {},
      close() {},
      async closeAndWait() {},
    };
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
    // 1. Create source chat, send a message, and archive it
    const createResp = await fetch(`${base}/api/chats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "灰度发布复盘", defaultCwd: dir }),
    });
    assert.equal(createResp.status, 201);
    const { chat: sourceChat } = await createResp.json();

    const msgResp = await fetch(`${base}/api/chats/${encodeURIComponent(sourceChat.id)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "请给出灰度放量检查清单" }),
    });
    assert.equal(msgResp.status, 200);

    const archiveResp = await fetch(`${base}/api/chats/${encodeURIComponent(sourceChat.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "archived" }),
    });
    assert.equal(archiveResp.status, 200);
    const archiveData = await archiveResp.json();
    assert.equal(archiveData.chat.status, "archived");

    // 2. GET /api/chats/:id/reference-context works on archived chat and returns 404 for unknown id
    const refCtxResp = await fetch(
      `${base}/api/chats/${encodeURIComponent(sourceChat.id)}/reference-context?q=${encodeURIComponent("灰度放量")}&maxMessages=10&maxChars=4000`,
    );
    assert.equal(refCtxResp.status, 200);
    const refCtx = await refCtxResp.json();
    assert.equal(refCtx.ok, true);
    assert.equal(refCtx.meta.id, sourceChat.id);
    assert.equal(refCtx.meta.status, "archived");
    assert.equal(refCtx.meta.statusLabel, "已归档");
    assert.ok(refCtx.filePath.endsWith(`${sourceChat.id}.json`));
    assert.match(refCtx.promptText, /灰度发布复盘/);
    assert.match(refCtx.promptText, /5% 流量观察 P99/);

    const missingCtxResp = await fetch(`${base}/api/chats/nonexistent_chat_xyz/reference-context`);
    assert.equal(missingCtxResp.status, 404);

    // 3. Create target chat and POST /api/chats/:id/messages with chat_ref attachment and empty text
    const targetCreateResp = await fetch(`${base}/api/chats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "本次上线准备", defaultCwd: dir }),
    });
    assert.equal(targetCreateResp.status, 201);
    const { chat: targetChat } = await targetCreateResp.json();

    const turnsBefore = seenTurns.length;
    const refMsgResp = await fetch(`${base}/api/chats/${encodeURIComponent(targetChat.id)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "",
        chatRefs: [{ chatId: sourceChat.id, note: "复用上次灰度标准" }],
      }),
    });
    assert.equal(refMsgResp.status, 200);
    const refMsgData = await refMsgResp.json();
    assert.equal(refMsgData.ok, true);
    assert.equal(refMsgData.ownerEntry.attachments?.[0]?.kind, "chat_ref");
    assert.equal(refMsgData.ownerEntry.attachments?.[0]?.chatId, sourceChat.id);
    assert.equal(refMsgData.ownerEntry.attachments?.[0]?.status, "archived");

    const promptTurn = seenTurns[turnsBefore];
    assert.ok(promptTurn, "expected moderator turn to be invoked");
    assert.match(promptTurn.prompt, /\[跨对话引用上下文（用户显式引用，包含已归档对话记录）\]/);
    assert.match(promptTurn.prompt, /灰度发布复盘/);
    assert.match(promptTurn.prompt, /复用上次灰度标准/);
    assert.match(promptTurn.prompt, /5% 流量观察 P99/);

    // 4. POST /api/chats with initialChatRefs works cleanly
    const turnsBeforeInit = seenTurns.length;
    const initRefResp = await fetch(`${base}/api/chats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        defaultCwd: dir,
        initialPrompt: "按历史复盘模板执行",
        initialChatRefs: [sourceChat.id],
      }),
    });
    assert.equal(initRefResp.status, 201);
    const initRefData = await initRefResp.json();
    assert.equal(initRefData.ok, true);

    const deadline = Date.now() + 3000;
    while (seenTurns.length <= turnsBeforeInit && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const initTurn = seenTurns[turnsBeforeInit];
    assert.ok(initTurn, "expected moderator turn for createChat with initialChatRefs");
    assert.match(initTurn.prompt, /按历史复盘模板执行/);
    assert.match(initTurn.prompt, /灰度发布复盘/);
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Admin HTTP API generically redacts, preserves, updates, and clears plugin config tokens in GET/PUT /api/config", async () => {
  const dir = makeTempDir("wb-admin-secret-");
  const configPath = path.join(dir, "config.json");
  const savedToken = "saved_plugin_secret_token_abc123";
  const updatedToken = "updated_plugin_secret_token_def456";

  const initialConfig = {
    allowAllSessions: false,
    startPaused: true,
    mrReview: { enabled: false },
    stateFile: path.join(dir, "state", "sessions.json"),
    auditLogPath: path.join(dir, "state", "audit.jsonl"),
    customChannel: {
      enabled: false,
      endpoint: "https://bot.example.test/api",
      token: savedToken,
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    port: 0,
    initialConfig,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableLocalPlugins: true,
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    // 1. GET /api/config redacts plaintext token into token="" + hasToken=true
    const get1 = await (await fetch(`${base}/api/config`)).json();
    assert.equal(get1.ok, true);
    assert.equal(get1.config.customChannel.token, "");
    assert.equal(get1.config.customChannel.hasToken, true);
    assert.equal(get1.config.customChannel.endpoint, "https://bot.example.test/api");

    // 2. PUT /api/config with token="" (no clearToken) preserves savedToken and strips temp fields
    const putPreserve = await (
      await fetch(`${base}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          config: {
            ...get1.config,
            customChannel: {
              ...get1.config.customChannel,
              endpoint: "https://bot-v2.example.test/api",
              token: "",
              hasToken: true,
              clearToken: false,
            },
          },
        }),
      })
    ).json();
    assert.equal(putPreserve.ok, true);
    assert.equal(putPreserve.config.customChannel.token, "");
    assert.equal(putPreserve.config.customChannel.hasToken, true);

    let onDisk = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(onDisk.customChannel.token, savedToken, "empty token without clearToken must preserve saved token");
    assert.equal(onDisk.customChannel.endpoint, "https://bot-v2.example.test/api");
    assert.equal("hasToken" in onDisk.customChannel, false, "hasToken must be stripped before persisting");
    assert.equal("clearToken" in onDisk.customChannel, false, "clearToken must be stripped before persisting");

    // 3. PUT /api/config with new non-empty token updates disk while staying redacted in response
    const putUpdate = await (
      await fetch(`${base}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          config: {
            ...get1.config,
            customChannel: {
              ...get1.config.customChannel,
              token: updatedToken,
            },
          },
        }),
      })
    ).json();
    assert.equal(putUpdate.ok, true);
    assert.equal(putUpdate.config.customChannel.token, "");
    assert.equal(putUpdate.config.customChannel.hasToken, true);

    onDisk = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(onDisk.customChannel.token, updatedToken);

    // 4. PUT /api/config with clearToken=true wipes token & flips hasToken=false
    const putClear = await (
      await fetch(`${base}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          config: {
            ...get1.config,
            customChannel: {
              ...get1.config.customChannel,
              token: "",
              clearToken: true,
            },
          },
        }),
      })
    ).json();
    assert.equal(putClear.ok, true);
    assert.equal(putClear.config.customChannel.token, "");
    assert.equal(putClear.config.customChannel.hasToken, false);

    onDisk = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(onDisk.customChannel.token, "");
    assert.equal("hasToken" in onDisk.customChannel, false);
    assert.equal("clearToken" in onDisk.customChannel, false);
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Admin HTTP API pure open-source mode (disableLocalPlugins: true): built-in webhook & review-github plugins, UI manifest, asset serving, traversal guard, and custom plugin routes", async () => {
  const dir = makeTempDir("wb-admin-oss-plugins-");
  const extraPluginsRoot = path.join(dir, "extra-plugins");
  const samplePluginDir = path.join(extraPluginsRoot, "demo-ui-plugin");
  const sampleUiDir = path.join(samplePluginDir, "ui");
  fs.mkdirSync(sampleUiDir, { recursive: true });

  fs.writeFileSync(
    path.join(samplePluginDir, "plugin.json"),
    JSON.stringify(
      {
        id: "demo-ui-plugin",
        name: "Demo UI Plugin",
        version: "1.0.0",
        description: "Test plugin for UI manifest, assets, and route delegation",
        entry: "index.mjs",
        capabilities: ["ui", "route"],
        defaultEnabled: true,
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(path.join(sampleUiDir, "widget.js"), "window.__DEMO_PLUGIN_WIDGET__ = true;\n", "utf8");
  fs.writeFileSync(path.join(sampleUiDir, "widget.css"), ".demo-widget { display: flex; }\n", "utf8");
  fs.writeFileSync(
    path.join(samplePluginDir, "index.mjs"),
    `export default function register(api) {
  api.registerUiExtension({
    id: "demo-ui",
    uiDir: "ui",
    navItems: [{ id: "demo-tab", label: "Demo", order: 90 }],
    scripts: ["widget.js"],
    styles: ["widget.css"],
  });
  api.registerRoute({
    id: "demo-ping",
    method: "GET",
    path: "/api/demo-plugin/ping",
    async handler(_req, res, ctx) {
      return ctx.sendJson(res, 200, {
        ok: true,
        pluginId: ctx.pluginId,
        hasBridge: Boolean(ctx.bridge),
        hasCollabChats: Boolean(ctx.collabChats),
      });
    },
  });
}
`,
    "utf8",
  );

  const configPath = path.join(dir, "config.json");
  const initialConfig = {
    allowAllSessions: true,
    startPaused: true,
    dryRun: true,
    mrReview: { enabled: false },
    webhookChannel: {
      enabled: true,
      secret: "demo-webhook-secret-999",
    },
    stateFile: path.join(dir, "state", "sessions.json"),
    auditLogPath: path.join(dir, "state", "audit.jsonl"),
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  // 1. Pure open-source server (no extra pluginDirs)
  const pureOssAdmin = createAdminServer({
    rootDir: dir,
    configPath,
    port: 0,
    initialConfig,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableLocalPlugins: true,
  });

  const pureStarted = await pureOssAdmin.start();
  const pureBase = `http://${pureStarted.host}:${pureStarted.port}`;

  try {
    const pluginsRes = await (await fetch(`${pureBase}/api/plugins`)).json();
    assert.equal(pluginsRes.ok, true);
    assert.deepEqual(
      pluginsRes.plugins.map((p) => p.id).sort(),
      ["channel-webhook", "review-github"],
    );
    assert.equal(pureOssAdmin.codeReviewGateway, null, "pure open-source mode degrades gracefully with no gateway");

    const manifestRes = await (await fetch(`${pureBase}/api/plugins/ui-manifest`)).json();
    assert.equal(manifestRes.ok, true);
    assert.deepEqual(manifestRes.navItems, []);
    assert.deepEqual(manifestRes.scripts, []);
    assert.deepEqual(manifestRes.styles, []);
    assert.deepEqual(manifestRes.endpoints, {});

    const pureStatusRes = await (await fetch(`${pureBase}/api/status`)).json();
    assert.equal(pureStatusRes.ok, true);
    assert.deepEqual(pureStatusRes.status.channelCapabilities, {});
    assert.deepEqual(pureStatusRes.status.channelEndpoints, {});

    // Built-in review-github plugin matches GitHub PR URLs
    const ghMatch = pureOssAdmin.pluginHost.matchCodeReviewUrl("Please check https://github.com/acme/demo/pull/42");
    assert.ok(ghMatch);
    assert.equal(ghMatch.pluginId, "review-github");
    assert.equal(ghMatch.providerId, "github-gitlab");
    assert.equal(String(ghMatch.parsed?.mrId || ghMatch.parsed?.prNumber || ghMatch.parsed?.number), "42");

    // Built-in channel-webhook plugin mounts on AgentBridge and exposes its inbound route (not 404)
    const webhookAdapter = pureOssAdmin.bridge.getChannelByConfigKey("webhookChannel");
    assert.ok(webhookAdapter, "channel-webhook adapter must mount when webhookChannel.enabled=true");
    assert.equal(webhookAdapter.getStatus().enabled, true);
    const whResp = await fetch(`${pureBase}/api/plugins/channel-webhook/inbound`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-webhook-secret": "wrong" },
      body: JSON.stringify({ sessionId: "wh_1", text: "hello" }),
    });
    assert.notEqual(whResp.status, 404, "channel-webhook inbound route must be registered via PluginHost");
  } finally {
    await pureOssAdmin.stop();
  }

  // 2. Open-source server with an extra UI/route plugin directory
  const extDir = makeTempDir("wb-admin-ext-plugins-");
  const extCfgPath = path.join(extDir, "config.json");
  fs.writeFileSync(extCfgPath, JSON.stringify({ allowAllSessions: false, startPaused: true }, null, 2), "utf8");

  const extHost = createPluginHost({
    codeDir: extDir,
    dataDir: extDir,
    homeDir: extDir,
    config: { allowAllSessions: false, startPaused: true },
    disableLocalPlugins: false,
    extraDirs: [extraPluginsRoot],
    env: {},
  });

  const extAdmin = createAdminServer({
    rootDir: extDir,
    configPath: extCfgPath,
    port: 0,
    initialConfig: { allowAllSessions: false, startPaused: true },
    pluginHost: extHost,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
  });

  const extStarted = await extAdmin.start();
  const extBase = `http://${extStarted.host}:${extStarted.port}`;

  try {
    const manifestRes = await (await fetch(`${extBase}/api/plugins/ui-manifest`)).json();
    assert.equal(manifestRes.ok, true);
    assert.equal(manifestRes.navItems.length, 1);
    assert.equal(manifestRes.navItems[0].id, "demo-tab");
    assert.equal(manifestRes.scripts[0].url, "/api/plugins/demo-ui-plugin/assets/widget.js");
    assert.equal(manifestRes.styles[0].url, "/api/plugins/demo-ui-plugin/assets/widget.css");

    const jsResp = await fetch(`${extBase}/api/plugins/demo-ui-plugin/assets/widget.js`);
    assert.equal(jsResp.status, 200);
    assert.match(jsResp.headers.get("content-type") || "", /javascript/);
    assert.match(await jsResp.text(), /__DEMO_PLUGIN_WIDGET__/);

    const cssResp = await fetch(`${extBase}/api/plugins/demo-ui-plugin/assets/widget.css`);
    assert.equal(cssResp.status, 200);
    assert.match(cssResp.headers.get("content-type") || "", /text\/css/);
    assert.match(await cssResp.text(), /\.demo-widget/);

    // Path traversal attempts must return 404
    const trav1 = await fetch(`${extBase}/api/plugins/demo-ui-plugin/assets/..%2Fplugin.json`);
    assert.equal(trav1.status, 404);
    const trav2 = await fetch(`${extBase}/api/plugins/demo-ui-plugin/assets/..%2F..%2Fpackage.json`);
    assert.equal(trav2.status, 404);

    // Custom plugin route delegated via pluginHost.handleHttpRequest
    const pingRes = await (await fetch(`${extBase}/api/demo-plugin/ping`)).json();
    assert.equal(pingRes.ok, true);
    assert.equal(pingRes.pluginId, "demo-ui-plugin");
    assert.equal(pingRes.hasBridge, true);
    assert.equal(pingRes.hasCollabChats, true);
  } finally {
    await extAdmin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test("Admin HTTP API filters plugin-suppressed audit noise across /api/audit, /api/autoreply-chats, /api/search, and /escalate without mutating audit.jsonl", async () => {
  const dir = makeTempDir("wb-admin-audit-filter-");
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const auditPath = path.join(stateDir, "audit.jsonl");

  const boundGroupSid = "4_880011";
  const unboundGroupSid = "4_880099";
  const baseTs = 1770001000000;

  const seededAuditEntries = [
    {
      id: "aud_real_1",
      receivedAt: baseTs + 1000,
      updatedAt: baseTs + 1500,
      sessionId: boundGroupSid,
      chatType: "group",
      channel: "demo_bot",
      bindingId: "bind_demo_001",
      botName: "DemoBot",
      senderName: "Alice",
      senderType: "USER",
      text: "真实有效提问DEMO_REAL_Q1",
      cleanText: "真实有效提问DEMO_REAL_Q1",
      status: "replied",
      reason: "demo_bot",
      replyText: "这是真实的机器人回复",
    },
    {
      id: "aud_self_1",
      receivedAt: baseTs + 2000,
      updatedAt: baseTs + 2000,
      sessionId: boundGroupSid,
      chatType: "group",
      senderName: "我",
      senderType: "USER",
      text: "我本人刚在群里回复过了",
      cleanText: "我本人刚在群里回复过了",
      status: "skipped",
      reason: "self_message",
    },
    {
      id: "aud_unbound_1",
      receivedAt: baseTs + 3000,
      updatedAt: baseTs + 3000,
      sessionId: unboundGroupSid,
      chatType: "group",
      senderName: "Charlie",
      senderType: "USER",
      text: "未绑定群普通消息UNBOUND_KEEP_TOKEN",
      cleanText: "未绑定群普通消息UNBOUND_KEEP_TOKEN",
      status: "skipped",
      reason: "not_in_whitelist",
    },
    ...Array.from({ length: 8 }, (_, idx) => ({
      id: `aud_noise_${idx + 1}`,
      receivedAt: baseTs + 5000 + idx * 100,
      updatedAt: baseTs + 5000 + idx * 100,
      sessionId: boundGroupSid,
      chatType: "group",
      senderName: `NoiseUser${idx + 1}`,
      senderType: "USER",
      text: `冗余白名单噪声NOISE_ONLY_TOKEN_${idx + 1}`,
      cleanText: `冗余白名单噪声NOISE_ONLY_TOKEN_${idx + 1}`,
      status: "skipped",
      reason: "not_in_whitelist",
    })),
  ];
  const originalAuditContent = `${seededAuditEntries.map((e) => JSON.stringify(e)).join("\n")}\n`;
  fs.writeFileSync(auditPath, originalAuditContent, "utf8");

  const configPath = path.join(dir, "config.json");
  const initialConfig = {
    allowAllSessions: false,
    allowedSessions: [],
    auditLogPath: auditPath,
    stateFile: path.join(stateDir, "threads.json"),
    mrReview: { enabled: false },
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  // Mock channel adapter providing generic binding metadata + read-side audit noise suppression
  const mockBotChannel = {
    id: "demo_bot",
    getStatus: () => ({ id: "demo_bot", running: false, connected: false }),
    getAllBindings: () => [{ bindingId: "bind_demo_001", groupId: "880011", groupName: "Demo Bound Group", botName: "DemoBot" }],
    findBindingBySessionId: (sid) =>
      sid === boundGroupSid
        ? { bindingId: "bind_demo_001", groupId: "880011", groupName: "Demo Bound Group", botName: "DemoBot" }
        : null,
    shouldFilterAuditEntry: (entry) =>
      entry?.sessionId === boundGroupSid && entry?.status === "skipped" && entry?.reason === "not_in_whitelist",
  };

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    initialConfig,
    channels: { demo_bot: mockBotChannel },
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const { port } = await admin.start();
    const base = `http://127.0.0.1:${port}`;

    // 1. /api/autoreply-chats filters suppressed noise while preserving real & unbound records
    const arRes = await (await fetch(`${base}/api/autoreply-chats`)).json();
    assert.equal(arRes.ok, true);
    const boundChat = arRes.chats.find((c) => c.sessionId === boundGroupSid);
    assert.ok(boundChat);
    assert.equal(boundChat.sessionTitle, "Demo Bound Group");
    assert.equal(boundChat.channel, "demo_bot");
    assert.equal(boundChat.bindingId, "bind_demo_001");
    assert.deepEqual(
      boundChat.entries.map((e) => e.id),
      ["aud_real_1", "aud_self_1"],
    );
    assert.doesNotMatch(boundChat.lastPreview, /NOISE_ONLY_TOKEN/);

    const unboundChat = arRes.chats.find((c) => c.sessionId === unboundGroupSid);
    assert.ok(unboundChat);
    assert.equal(unboundChat.entries.length, 1);

    // 2. /api/audit filters BEFORE limit slicing
    const auditPage = await (await fetch(`${base}/api/audit?limit=10`)).json();
    assert.equal(auditPage.ok, true);
    assert.equal(auditPage.entries.length, 3);
    assert.equal(
      auditPage.entries.some((e) => e.id.startsWith("aud_noise_")),
      false,
    );

    // 3. /api/search excludes filtered noise while still finding real and unbound entries
    const searchNoise = await (await fetch(`${base}/api/search?q=NOISE_ONLY_TOKEN`)).json();
    assert.equal(searchNoise.total, 0);
    const searchReal = await (await fetch(`${base}/api/search?q=DEMO_REAL_Q1`)).json();
    assert.equal(searchReal.total, 1);
    const searchUnbound = await (await fetch(`${base}/api/search?q=UNBOUND_KEEP_TOKEN`)).json();
    assert.equal(searchUnbound.total, 1);

    // 4. Escalation recentMessages also excludes filtered noise and sets linkedSession
    const escRes = await (
      await fetch(`${base}/api/autoreply-chats/${encodeURIComponent(boundGroupSid)}/escalate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "跟进处理" }),
      })
    ).json();
    assert.equal(escRes.ok, true);
    const escText = JSON.stringify(escRes.chat);
    assert.doesNotMatch(escText, /NOISE_ONLY_TOKEN/);
    assert.match(escText, /DEMO_REAL_Q1/);
    assert.equal(escRes.chat.linkedSession?.sessionId, boundGroupSid);
    assert.equal(escRes.chat.linkedSession?.channel, "demo_bot");

    // 5. Read-side filtering never mutates audit.jsonl on disk
    assert.equal(fs.readFileSync(auditPath, "utf8"), originalAuditContent);
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Admin server supports static asset ETag/304, br/gzip compression, immutable versioned assets, dev hot-reflection, and /api/chats?summary=1", async () => {
  const dir = makeTempDir();
  const uiDir = makeTempDir();
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ allowAllSessions: false }, null, 2), "utf8");

  const largeScriptV1 = `// test bundle\n${"console.log('hello agent workbench');\n".repeat(120)}`;
  const largeScriptV2 = `// test bundle v2 updated\n${"console.log('updated agent workbench');\n".repeat(125)}`;
  fs.writeFileSync(
    path.join(uiDir, "index.html"),
    '<!doctype html><html><head><link rel="stylesheet" href="/memory-panel.css" /></head><body><script src="/app.js"></script><script src="/memory-panel.js"></script></body></html>',
    "utf8",
  );
  fs.writeFileSync(path.join(uiDir, "app.js"), largeScriptV1, "utf8");
  fs.writeFileSync(path.join(uiDir, "memory-panel.css"), "body { color: #fff; }\n", "utf8");
  fs.writeFileSync(path.join(uiDir, "memory-panel.js"), "window.WorkbenchMemoryPanel = {};\n", "utf8");

  const rawHttpGet = (port, reqPath, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, path: reqPath, method: "GET", headers }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });

  const admin = createAdminServer({
    rootDir: dir,
    uiDir,
    configPath,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
  });
  const { port } = await admin.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. /index.html stamps ?v= on memory-panel.{css,js} and app.js, returns ETag & 304 on If-None-Match
    const idx1 = await rawHttpGet(port, "/?unbundled=1", { "Accept-Encoding": "gzip" });
    assert.equal(idx1.status, 200);
    assert.ok(idx1.headers.etag, "index.html should include ETag");
    const htmlStr = idx1.buf.toString("utf8");
    const appVerMatch = htmlStr.match(/src="\/app\.js\?v=(\d+)"/);
    assert.ok(appVerMatch, "index.html should stamp ?v= on /app.js");
    assert.match(htmlStr, /href="\/memory-panel\.css\?v=\d+"/);
    assert.match(htmlStr, /src="\/memory-panel\.js\?v=\d+"/);

    const idx304 = await rawHttpGet(port, "/?unbundled=1", { "If-None-Match": idx1.headers.etag });
    assert.equal(idx304.status, 304);
    assert.equal(idx304.buf.length, 0);

    // 2. Versioned /app.js?v=<mtime> returns br/gzip compressed payload, immutable Cache-Control, and 304 on match
    const verUrl = `/app.js?v=${appVerMatch[1]}`;
    const jsBr = await rawHttpGet(port, verUrl, { "Accept-Encoding": "br, gzip" });
    assert.equal(jsBr.status, 200);
    assert.equal(jsBr.headers["content-encoding"], "br");
    assert.match(String(jsBr.headers["cache-control"] || ""), /immutable/);
    assert.ok(jsBr.buf.length < Buffer.byteLength(largeScriptV1) / 3, "brotli should significantly shrink JS");

    const jsPlain = await rawHttpGet(port, verUrl);
    assert.equal(jsPlain.status, 200);
    assert.equal(jsPlain.headers["content-encoding"], undefined);
    assert.equal(jsPlain.buf.toString("utf8"), largeScriptV1);

    const js304 = await rawHttpGet(port, verUrl, { "If-None-Match": jsBr.headers.etag, "Accept-Encoding": "br" });
    assert.equal(js304.status, 304);

    // 3. Dev hot-reflection: editing app.js on disk immediately invalidates cache & ETag
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(path.join(uiDir, "app.js"), largeScriptV2, "utf8");
    const jsUpdated = await rawHttpGet(port, "/app.js", { "If-None-Match": jsBr.headers.etag });
    assert.equal(jsUpdated.status, 200);
    assert.notEqual(jsUpdated.headers.etag, jsBr.headers.etag);
    assert.equal(jsUpdated.buf.toString("utf8"), largeScriptV2);

    // 4. GET /api/chats?summary=1 strips timeline, includes _summary/timelineCount/sidebar fields, supports ETag/304 & invalidates on change
    const created = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Summary Contract Chat", defaultCwd: dir }),
      })
    ).json();
    assert.equal(created.ok, true);
    const chatId = created.chat.id;
    // Append a synthetic timeline entry via raw chat so we can verify summary vs full
    const rawChat = admin.collabChats.getRawChat(chatId);
    rawChat.timeline.push({ id: "m_sum_1", ts: Date.now(), kind: "owner", sender: { label: "我" }, text: "Large message ".repeat(200) });

    const fullRes = await (await fetch(`${base}/api/chats`)).json();
    const fullChat = fullRes.chats.find((c) => c.id === chatId);
    assert.ok(fullChat.timeline.length >= 1, "default /api/chats must preserve full timeline");
    assert.equal(fullChat._summary, undefined);

    const sumResp1 = await rawHttpGet(port, "/api/chats?summary=1");
    assert.equal(sumResp1.status, 200);
    assert.equal(sumResp1.headers["content-encoding"], undefined, "client without Accept-Encoding must receive plain JSON");
    assert.ok(sumResp1.headers.etag, "/api/chats?summary=1 should return ETag");
    const sumJson = JSON.parse(sumResp1.buf.toString("utf8"));
    const sumChat = sumJson.chats.find((c) => c.id === chatId);
    assert.equal(sumChat._summary, true);
    assert.deepEqual(sumChat.timeline, []);
    assert.equal(sumChat.timelineCount, rawChat.timeline.length);
    assert.equal(sumChat.title, "Summary Contract Chat");
    assert.equal(typeof sumChat.archived, "boolean");
    assert.equal(typeof sumChat.unreadCount, "number");
    assert.ok(Array.isArray(sumChat.members));

    // Conditional 304 when unchanged
    const sum304 = await rawHttpGet(port, "/api/chats?summary=1", { "If-None-Match": sumResp1.headers.etag });
    assert.equal(sum304.status, 304);

    // Compression when Accept-Encoding: gzip is advertised on >=1KB JSON
    const fullGz = await rawHttpGet(port, "/api/chats", { "Accept-Encoding": "gzip" });
    assert.equal(fullGz.status, 200);
    assert.equal(fullGz.headers["content-encoding"], "gzip");

    // Mutating chat invalidates cached ETag immediately
    rawChat.timeline.push({ id: "m_sum_2", ts: Date.now() + 1, kind: "owner", sender: { label: "我" }, text: "Second msg" });
    const sumAfterMut = await rawHttpGet(port, "/api/chats?summary=1", { "If-None-Match": sumResp1.headers.etag });
    assert.equal(sumAfterMut.status, 200);
    const sumJson2 = JSON.parse(sumAfterMut.buf.toString("utf8"));
    assert.equal(sumJson2.chats.find((c) => c.id === chatId).timelineCount, rawChat.timeline.length);

    // Ingesting browser telemetry invalidates /api/chats ETag so browserSummary is never stale
    const teleRes = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/browser/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        events: [{ category: "console", level: "error", text: "Uncaught boom", ts: Date.now() }],
      }),
    });
    assert.equal(teleRes.status, 200);
    const sumAfterTele = await rawHttpGet(port, "/api/chats?summary=1", { "If-None-Match": sumAfterMut.headers.etag });
    assert.equal(sumAfterTele.status, 200, "browser_telemetry must invalidate /api/chats ETag");
    const sumJson3 = JSON.parse(sumAfterTele.buf.toString("utf8"));
    assert.equal(sumJson3.chats.find((c) => c.id === chatId).browserSummary.errorCount, 1);
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(uiDir, { recursive: true, force: true });
  }
});

test("Admin HTTP API aggregates channelCapabilities & channelEndpoints into /api/status & /api/plugins/ui-manifest and forwards getCombinedStatus to plugin routes", async () => {
  const dir = makeTempDir("wb-admin-ch-caps-");
  const extraPluginsRoot = path.join(dir, "extra-plugins");
  const pluginDir = path.join(extraPluginsRoot, "demo-host-channel");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, "plugin.json"),
    JSON.stringify({
      id: "demo-host-channel",
      name: "Demo Host Channel",
      version: "1.0.0",
      entry: "index.mjs",
      capabilities: ["channel", "route"],
      defaultEnabled: true,
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(pluginDir, "index.mjs"),
    `
export function register(api) {
  api.registerChannel({
    id: "demo-host-channel",
    name: "Demo Host Channel",
    configKey: "demoHost",
    capabilities: { hostRestart: true },
    endpoints: {
      hostRestart: "/api/demo-host/restart",
      sessions: "/api/demo-host/sessions",
    },
    isEnabled(cfg = {}) {
      return cfg?.demoHost?.enabled !== false;
    },
    createAdapter() {
      let connected = false;
      return {
        isConnected: () => connected,
        async start() { connected = true; },
        async stop() { connected = false; },
        async getSessions() { return [{ id: "s_1", title: "Demo Room", type: "group" }]; },
        getStatus: () => ({ id: "demo-host-channel", connected }),
      };
    },
  });

  api.registerRoute({
    id: "demo-host-restart",
    method: "POST",
    path: "/api/demo-host/restart",
    async handler(_req, res, ctx) {
      const cmdRes = await ctx.runCommandAsync("demo-cli", ["host", "restart"], { timeoutMs: 5000 });
      if (cmdRes.code !== 0) {
        return ctx.sendJson(res, 500, { ok: false, error: cmdRes.stderr || "failed" });
      }
      const combined = ctx.getCombinedStatus();
      return ctx.sendJson(res, 200, { ok: true, output: cmdRes.stdout, status: combined });
    },
  });

  api.registerRoute({
    id: "demo-host-sessions",
    method: "GET",
    path: "/api/demo-host/sessions",
    async handler(_req, res, ctx) {
      const sessions = await ctx.refreshChannelSessions(50);
      return ctx.sendJson(res, 200, { ok: true, sessions });
    },
  });
}
`,
    "utf8",
  );

  const cfgPath = path.join(dir, "config.json");
  const initialConfig = { allowAllSessions: false, startPaused: true, demoHost: { enabled: true } };
  fs.writeFileSync(cfgPath, JSON.stringify(initialConfig, null, 2), "utf8");

  const host = createPluginHost({
    codeDir: dir,
    dataDir: dir,
    homeDir: dir,
    config: initialConfig,
    disableLocalPlugins: false,
    extraDirs: [extraPluginsRoot],
    env: {},
  });

  const invokedCmds = [];
  const admin = createAdminServer({
    rootDir: dir,
    configPath: cfgPath,
    port: 0,
    initialConfig,
    pluginHost: host,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    runCommandAsync: async (cmd, args, opts) => {
      invokedCmds.push({ cmd, args, opts });
      return { code: 0, stdout: "restarted ok", stderr: "" };
    },
  });

  const started = await admin.start();
  const base = `http://${started.host}:${started.port}`;

  try {
    // 1. /api/status exposes aggregated channelCapabilities & channelEndpoints
    const statusRes = await (await fetch(`${base}/api/status`)).json();
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.status.channelCapabilities?.hostRestart, true);
    assert.deepEqual(statusRes.status.channelEndpoints, {
      hostRestart: "/api/demo-host/restart",
      sessions: "/api/demo-host/sessions",
    });

    // 2. /api/plugins/ui-manifest exposes aggregated endpoints
    const manifestRes = await (await fetch(`${base}/api/plugins/ui-manifest`)).json();
    assert.equal(manifestRes.ok, true);
    assert.deepEqual(manifestRes.endpoints, {
      hostRestart: "/api/demo-host/restart",
      sessions: "/api/demo-host/sessions",
    });

    // 3. Plugin route receives getCombinedStatus & runCommandAsync and returns full combined status
    const restartRes = await (
      await fetch(`${base}/api/demo-host/restart`, { method: "POST" })
    ).json();
    assert.equal(restartRes.ok, true);
    assert.equal(invokedCmds.length, 1);
    assert.equal(invokedCmds[0].cmd, "demo-cli");
    assert.equal(restartRes.status.channelCapabilities?.hostRestart, true);
    assert.equal(restartRes.status.channelEndpoints?.hostRestart, "/api/demo-host/restart");
    assert.ok(Array.isArray(restartRes.status.plugins));
    assert.ok(restartRes.status.runtime && typeof restartRes.status.runtime === "object");

    // 4. Hot-reloading config to disable the channel removes its capability & endpoints
    const putRes = await (
      await fetch(`${base}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: { ...initialConfig, demoHost: { enabled: false } } }),
      })
    ).json();
    assert.equal(putRes.ok, true);
    assert.deepEqual(putRes.status.channelCapabilities, {});
    assert.deepEqual(putRes.status.channelEndpoints, {});

    const manifestAfterDisable = await (await fetch(`${base}/api/plugins/ui-manifest`)).json();
    assert.deepEqual(manifestAfterDisable.endpoints, {});
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildAugmentedCommandEnv preserves existing PATH first and appends common tool bin directories", () => {
  const augmented = buildAugmentedCommandEnv(
    { CUSTOM_FLAG: "1" },
    { PATH: "/custom/first:/usr/bin:/bin" },
  );
  const dirs = augmented.PATH.split(path.delimiter);
  assert.equal(augmented.CUSTOM_FLAG, "1");
  assert.equal(dirs[0], "/custom/first");
  assert.ok(dirs.includes(path.dirname(process.execPath)), "must include active Node bin dir");
  assert.ok(dirs.includes(path.join(os.homedir(), ".local", "bin")), "must include ~/.local/bin");
  assert.ok(dirs.includes("/opt/homebrew/bin"), "must include /opt/homebrew/bin");
  assert.ok(dirs.includes("/usr/local/bin"), "must include /usr/local/bin");
  assert.equal(new Set(dirs).size, dirs.length, "PATH entries must be deduplicated");
});

test("Admin HTTP API filters expired ghost buckets, prevents clock-skew preview loss, exposes primaryChannelId/isPrimaryChannel, and syncs primary titles with autoreply_refresh SSE", async () => {
  const dir = makeTempDir("wb-admin-autoreply-fixes-");
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const now = Date.now();
  const auditPath = path.join(stateDir, "audit.jsonl");
  const threadsPath = path.join(stateDir, "threads.json");

  fs.writeFileSync(
    threadsPath,
    JSON.stringify({
      version: 1,
      sessions: {
        // Expired cooldown, zero conversations -> must NOT be seeded into /api/autoreply-chats
        "4_ghost_expired": {
          latestConversationId: null,
          lastAgentReplyAt: 0,
          lastHumanMessageAt: now - 60 * 60 * 1000,
          lastHumanDelegatedAt: 0,
          conversations: [],
        },
        // Active cooldown, zero conversations -> MUST be seeded (isNoiseOnly: false)
        "4_cooldown_active": {
          latestConversationId: null,
          lastAgentReplyAt: 0,
          lastHumanMessageAt: now - 10 * 1000,
          lastHumanDelegatedAt: 0,
          conversations: [],
        },
        // Clock skew: server lastAgentReplyAt is ahead of audit entry timestamps
        "4_skew_chat": {
          sessionTitle: "桶内兜底标题",
          latestConversationId: "conv_skew",
          lastAgentReplyAt: now + 60_000,
          lastHumanMessageAt: 0,
          lastHumanDelegatedAt: 0,
          conversations: [
            {
              conversationId: "conv_skew",
              topicSummary: "时钟偏移测试",
              lastActiveAt: now + 60_000,
              turnCount: 1,
              recentTurns: [{ role: "user", sender: "Bob", text: "兜底原文" }],
            },
          ],
        },
        // Zero audit entries -> preview falls back to latest conversation recentTurns assistant reply
        "4_turn_fallback": {
          sessionTitle: "会话记录兜底群",
          latestConversationId: "conv_tf",
          lastAgentReplyAt: now - 5_000,
          lastHumanMessageAt: 0,
          lastHumanDelegatedAt: 0,
          conversations: [
            {
              conversationId: "conv_tf",
              topicSummary: "摘要文本",
              lastActiveAt: now - 5_000,
              turnCount: 1,
              recentTurns: [
                { role: "user", sender: "Carol", text: "问题" },
                { role: "assistant", text: "已处理完成" },
              ],
            },
          ],
        },
        // Zero audit entries & empty recentTurns -> preview falls back to topicSummary
        "4_summary_fallback": {
          latestConversationId: "conv_sf",
          lastAgentReplyAt: now - 8_000,
          lastHumanMessageAt: 0,
          lastHumanDelegatedAt: 0,
          conversations: [
            {
              conversationId: "conv_sf",
              topicSummary: "仅摘要兜底",
              lastActiveAt: now - 8_000,
              turnCount: 1,
              recentTurns: [],
            },
          ],
        },
      },
    }),
    "utf8",
  );

  const auditEntries = [
    {
      id: "aud_skew_1",
      receivedAt: now - 20_000,
      updatedAt: now - 19_000,
      sessionId: "4_skew_chat",
      chatType: "group",
      channel: "mock-primary",
      senderName: "Bob",
      text: "skew user text",
      cleanText: "skew user text",
      replyText: "时钟偏移下仍应显示回复",
      status: "replied",
      reason: "group_mr_llm_accept",
    },
    {
      id: "aud_self_only",
      receivedAt: now - 30_000,
      updatedAt: now - 30_000,
      sessionId: "4_self_only",
      chatType: "group",
      channel: "mock-primary",
      senderName: "Owner",
      text: "just my own message",
      cleanText: "just my own message",
      status: "skipped",
      reason: "self_message",
    },
    {
      id: "aud_bound_chat",
      receivedAt: now - 25_000,
      updatedAt: now - 25_000,
      sessionId: "4_bound_bot",
      chatType: "group",
      channel: "mock-primary",
      bindingId: "bind_x",
      botName: "HelperBot",
      senderName: "Dave",
      text: "bound message",
      cleanText: "bound message",
      status: "replied",
      reason: "bot_reply",
      replyText: "bound answer",
    },
  ];
  fs.writeFileSync(auditPath, `${auditEntries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

  let primaryConnected = false;
  let primaryGetSessionsCalls = 0;
  let primarySessions = [
    { id: "4_turn_fallback", title: "主通道冷启动同步群", type: "group" },
    { id: "4_self_only", title: "主通道普通群", type: "group" },
  ];
  const mockPrimary = {
    id: "mock-primary",
    isConnected: () => primaryConnected,
    getStatus: () => ({ id: "mock-primary", connected: primaryConnected, running: primaryConnected }),
    getSessions: async () => {
      primaryGetSessionsCalls++;
      return primarySessions.map((s) => ({ ...s }));
    },
  };
  const mockSecondary = {
    id: "mock-secondary",
    isConnected: () => true,
    getStatus: () => ({ id: "mock-secondary", connected: true, running: true }),
    getAllBindings: () => [{ bindingId: "bind_x", groupId: "bound_bot", groupName: "辅助通道群", botName: "HelperBot" }],
    findBindingBySessionId: (sid) =>
      sid === "4_bound_bot"
        ? { bindingId: "bind_x", groupId: "bound_bot", groupName: "辅助通道群", botName: "HelperBot" }
        : null,
  };

  const configPath = path.join(dir, "config.json");
  const initialConfig = {
    allowAllSessions: false,
    allowedSessions: [],
    auditLogPath: auditPath,
    stateFile: threadsPath,
    mrReview: { enabled: false },
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    initialConfig,
    channels: { "mock-primary": mockPrimary, "mock-secondary": mockSecondary },
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    logger: { log() {}, warn() {}, error() {} },
  });

  const controller = new AbortController();
  const refreshEvents = [];
  let sseTask = null;

  try {
    const { port } = await admin.start();
    const base = `http://127.0.0.1:${port}`;

    // Connect SSE stream to observe autoreply_refresh events
    const sseRes = await fetch(`${base}/api/events`, { signal: controller.signal });
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    sseTask = (async () => {
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() || "";
          for (const frame of frames) {
            if (frame.includes("event: autoreply_refresh")) {
              const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
              if (dataLine) refreshEvents.push(JSON.parse(dataLine.slice(5).trim()));
            }
          }
        }
      } catch {
        // Expected abort
      }
    })();
    await new Promise((r) => setTimeout(r, 80));

    // 1. Check /api/status exposes primaryChannelId
    const statusRes = await (await fetch(`${base}/api/status`)).json();
    assert.equal(statusRes.status.primaryChannelId, "mock-primary");

    // 2. Check /api/autoreply-chats before primary connects (note secondary already seeded sessionTitleMap!)
    const arBefore = await (await fetch(`${base}/api/autoreply-chats`)).json();
    assert.equal(arBefore.ok, true);
    const byId = new Map(arBefore.chats.map((c) => [c.sessionId, c]));

    assert.equal(byId.has("4_ghost_expired"), false, "expired zero-conversation ghost bucket must be omitted");
    assert.equal(byId.has("4_cooldown_active"), true, "active cooldown bucket must appear");
    assert.equal(byId.get("4_cooldown_active").isNoiseOnly, false);

    assert.equal(byId.get("4_self_only").isNoiseOnly, true, "self_message-only session must be noise-only");
    assert.equal(byId.get("4_self_only").isPrimaryChannel, true);

    assert.equal(byId.get("4_bound_bot").isPrimaryChannel, false, "binding/bot chat must not be marked isPrimaryChannel");

    assert.equal(byId.get("4_skew_chat").lastPreview, "回复: 时钟偏移下仍应显示回复");
    assert.equal(byId.get("4_skew_chat").lastSender, "Bob");
    assert.equal(byId.get("4_skew_chat").sessionTitle, "桶内兜底标题");

    assert.equal(byId.get("4_turn_fallback").lastPreview, "回复: 已处理完成");
    assert.equal(byId.get("4_turn_fallback").sessionTitle, "会话记录兜底群");

    assert.equal(byId.get("4_summary_fallback").lastPreview, "仅摘要兜底");

    // 3. Primary channel connects AFTER secondary already populated sessionTitleMap -> must STILL sync titles & emit SSE
    primaryConnected = true;
    admin.bridge._emitStatus();
    for (let i = 0; i < 40 && refreshEvents.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(primaryGetSessionsCalls, 1);
    assert.equal(refreshEvents.length, 1);
    assert.deepEqual(refreshEvents[0], { reason: "titles_synced", count: 2 });
    assert.equal(admin.bridge.agentRunner.getThreadsSnapshot()["4_turn_fallback"].sessionTitle, "主通道冷启动同步群");

    const arAfter = await (await fetch(`${base}/api/autoreply-chats`)).json();
    assert.equal(arAfter.chats.find((c) => c.sessionId === "4_turn_fallback").sessionTitle, "主通道冷启动同步群");

    // 4. Disconnect + reconnect with unchanged titles does not emit redundant SSE; renamed title emits once
    primaryConnected = false;
    admin.bridge._emitStatus();
    primaryConnected = true;
    admin.bridge._emitStatus();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(primaryGetSessionsCalls, 2);
    assert.equal(refreshEvents.length, 1, "unchanged titles must not broadcast duplicate autoreply_refresh");

    primarySessions = [
      { id: "4_turn_fallback", title: "主通道重命名群", type: "group" },
      { id: "4_self_only", title: "主通道普通群", type: "group" },
    ];
    primaryConnected = false;
    admin.bridge._emitStatus();
    primaryConnected = true;
    admin.bridge._emitStatus();
    for (let i = 0; i < 40 && refreshEvents.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(refreshEvents.length, 2);
    assert.deepEqual(refreshEvents[1], { reason: "titles_synced", count: 1 });
    assert.equal(admin.bridge.agentRunner.getThreadsSnapshot()["4_turn_fallback"].sessionTitle, "主通道重命名群");
  } finally {
    controller.abort();
    await sseTask;
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Admin HTTP API syncs primary titles immediately on startup when primary is already connected with autoStartBridge=false", async () => {
  const dir = makeTempDir("wb-admin-startup-titles-");
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const auditPath = path.join(stateDir, "audit.jsonl");
  const threadsPath = path.join(stateDir, "threads.json");
  const now = Date.now();
  fs.writeFileSync(
    auditPath,
    `${JSON.stringify({
      id: "aud_personal_1",
      receivedAt: now - 1000,
      updatedAt: now - 1000,
      sessionId: "4_primary_personal",
      chatType: "group",
      channel: "mock-primary",
      senderName: "Alice",
      text: "hello",
      cleanText: "hello",
      status: "replied",
      reason: "group_mr_llm_accept",
      replyText: "world",
    })}\n`,
    "utf8",
  );
  const configPath = path.join(dir, "config.json");
  const initialConfig = {
    allowAllSessions: false,
    allowedSessions: [],
    auditLogPath: auditPath,
    stateFile: threadsPath,
    mrReview: { enabled: false },
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  let getSessionsCalls = 0;
  const mockPrimary = {
    id: "mock-primary",
    isConnected: () => true,
    getStatus: () => ({ id: "mock-primary", connected: true, running: true }),
    getSessions: async () => {
      getSessionsCalls++;
      return [{ id: "4_primary_personal", title: "主通道启动直连群", type: "group" }];
    },
  };

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    initialConfig,
    channels: { "mock-primary": mockPrimary },
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const { port } = await admin.start();
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 40 && getSessionsCalls === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(getSessionsCalls, 1);
    let resolvedTitle = "";
    for (let i = 0; i < 20; i++) {
      const arRes = await (await fetch(`${base}/api/autoreply-chats`)).json();
      resolvedTitle = arRes.chats.find((c) => c.sessionId === "4_primary_personal")?.sessionTitle || "";
      if (resolvedTitle === "主通道启动直连群") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(resolvedTitle, "主通道启动直连群");
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Admin HTTP API lazily syncs bare primary titles on GET /api/autoreply-chats without status transitions and broadcasts autoreply_refresh", async () => {
  const dir = makeTempDir("wb-admin-lazy-titles-");
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const auditPath = path.join(stateDir, "audit.jsonl");
  const threadsPath = path.join(stateDir, "threads.json");
  const now = Date.now();
  fs.writeFileSync(
    auditPath,
    `${JSON.stringify({
      id: "aud_silent_1",
      receivedAt: now - 1000,
      updatedAt: now - 1000,
      sessionId: "4_silent_ready",
      chatType: "group",
      channel: "mock-primary",
      senderName: "Alice",
      text: "ping",
      cleanText: "ping",
      status: "replied",
      reason: "group_mr_llm_accept",
      replyText: "pong",
    })}\n`,
    "utf8",
  );
  const configPath = path.join(dir, "config.json");
  const initialConfig = {
    allowAllSessions: false,
    allowedSessions: [],
    auditLogPath: auditPath,
    stateFile: threadsPath,
    mrReview: { enabled: false },
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  let connected = false;
  let getSessionsCalls = 0;
  const mockPrimary = {
    id: "mock-primary",
    isConnected: () => connected,
    getStatus: () => ({ id: "mock-primary", connected, running: connected }),
    getSessions: async () => {
      getSessionsCalls++;
      return [{ id: "4_silent_ready", title: "懒刷新补全群名", type: "group" }];
    },
  };

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    initialConfig,
    channels: { "mock-primary": mockPrimary },
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    logger: { log() {}, warn() {}, error() {} },
  });

  const controller = new AbortController();
  const refreshEvents = [];
  let sseTask = null;

  try {
    const { port } = await admin.start();
    const base = `http://127.0.0.1:${port}`;
    const sseRes = await fetch(`${base}/api/events`, { signal: controller.signal });
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    sseTask = (async () => {
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() || "";
          for (const frame of frames) {
            if (frame.includes("event: autoreply_refresh")) {
              const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
              if (dataLine) refreshEvents.push(JSON.parse(dataLine.slice(5).trim()));
            }
          }
        }
      } catch {
        // Expected abort
      }
    })();
    await new Promise((r) => setTimeout(r, 80));

    // Flip connected WITHOUT emitting any bridge status change event
    connected = true;
    const firstRes = await (await fetch(`${base}/api/autoreply-chats`)).json();
    assert.equal(firstRes.chats.find((c) => c.sessionId === "4_silent_ready").sessionTitle, "");

    for (let i = 0; i < 40 && refreshEvents.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(getSessionsCalls, 1);
    assert.equal(refreshEvents.length, 1);
    assert.deepEqual(refreshEvents[0], { reason: "titles_synced", count: 1 });

    const secondRes = await (await fetch(`${base}/api/autoreply-chats`)).json();
    assert.equal(secondRes.chats.find((c) => c.sessionId === "4_silent_ready").sessionTitle, "懒刷新补全群名");
  } finally {
    controller.abort();
    await sseTask;
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
