import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createAdminServer } from "../src/admin-server.mjs";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function makeTempDir(prefix = "wb-desktop-notify-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function connectSseStream(url, headers = {}) {
  const controller = new AbortController();
  const events = [];
  let buffer = "";
  let readyResolve;
  const ready = new Promise((resolve) => {
    readyResolve = resolve;
  });

  const pump = (async () => {
    const res = await fetch(url, {
      headers: { Accept: "text/event-stream", ...headers },
      signal: controller.signal,
    });
    assert.equal(res.status, 200, `SSE ${url} returned ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      while (true) {
        const sep = buffer.indexOf("\n\n");
        if (sep < 0) break;
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let eventName = "message";
        const dataLines = [];
        for (const line of block.split(/\r?\n/)) {
          if (!line || line.startsWith(":")) continue;
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length > 0) {
          const raw = dataLines.join("\n");
          let data = raw;
          try {
            data = JSON.parse(raw);
          } catch {}
          events.push({ event: eventName, data });
          if (eventName === "ready" || eventName === "sse_hello") {
            readyResolve();
          }
        }
      }
    }
  })().catch((err) => {
    if (err?.name !== "AbortError") throw err;
  });

  return {
    events,
    ready,
    async waitForEvent(name, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = events.find((e) => e.event === name);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for SSE event "${name}" (got: ${events.map((e) => e.event).join(",")})`);
    },
    async close() {
      controller.abort();
      await pump.catch(() => {});
    },
  };
}

test("admin-server notifyDesktop routes to nativeBrowserClients then sseClients, sanitizes payload, and wires gateway", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const attachedNotifiers = [];
  const fakeGateway = {
    attachBridge() {},
    setDesktopNotifier(fn) {
      attachedNotifiers.push(fn);
    },
    setBindingsProvider() {},
    setChatMatcher() {},
    onEvent() {
      return () => {};
    },
    applyConfig() {},
    startPolling() {},
    stop() {},
  };

  const server = createAdminServer({
    rootDir: dir,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    disableAutomationAutoStart: true,
    codeReviewGateway: fakeGateway,
    logger: { log() {}, warn() {}, error() {} },
  });
  await server.start();
  t.after(async () => {
    await server.stop();
  });

  assert.equal(attachedNotifiers.length, 1, "codeReviewGateway should receive setDesktopNotifier");
  const injectedNotify = attachedNotifiers[0];
  assert.equal(typeof injectedNotify, "function");

  // 1. No clients connected -> delivered: false, channel: "none"
  const rNone = server.notifyDesktop({
    title: "  无连接\n\n标题  ",
    subtitle: "  副标题\t测试 ",
    body: "内容\r\n换行   多空格",
    chatId: "chat_none",
    itemId: "item_none",
  });
  assert.equal(rNone.delivered, false);
  assert.equal(rNone.channel, "none");
  assert.equal(rNone.id, "item_none");

  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;

  // 2. Only web SSE client connected -> channel: "web_sse"
  const webStream = connectSseStream(`${baseUrl}/api/events?delta=1`);
  await webStream.ready;
  t.after(() => webStream.close());

  const rWeb = injectedNotify({
    title: `T${"x".repeat(120)}`,
    subtitle: `S${"y".repeat(150)}`,
    body: `B${"z".repeat(300)}`,
    chatId: " chat_web_1 ",
  });
  assert.equal(rWeb.delivered, true);
  assert.equal(rWeb.channel, "web_sse");
  assert.match(rWeb.id, /^notif-/);

  const webEv = await webStream.waitForEvent("desktop_notify");
  assert.equal(webEv.data.id, rWeb.id);
  assert.equal(webEv.data.itemId, rWeb.id);
  assert.equal(webEv.data.chatId, "chat_web_1");
  assert.equal(webEv.data.title.length, 80);
  assert.equal(webEv.data.subtitle.length, 100);
  assert.equal(webEv.data.body.length, 220);

  // 3. Native SSE client also connected -> prefers channel: "native_sse" and does NOT duplicate to web SSE
  const nativeStream = connectSseStream(`${baseUrl}/api/native-browser/events`, {
    "X-Workbench-Client": "macos-native",
  });
  await nativeStream.ready;
  t.after(() => nativeStream.close());

  const webCountBefore = webStream.events.filter((e) => e.event === "desktop_notify").length;
  const rNative = server.notifyDesktop({
    title: "MR !42\n已合入",
    subtitle: "协作群聊",
    body: "分支 main\t合并完成",
    chatId: "chat_native_42",
    itemId: "mr-merged-42-chat_native_42",
  });
  assert.equal(rNative.delivered, true);
  assert.equal(rNative.channel, "native_sse");
  assert.equal(rNative.id, "mr-merged-42-chat_native_42");

  const nativeEv = await nativeStream.waitForEvent("desktop_notify");
  assert.deepEqual(
    {
      id: nativeEv.data.id,
      title: nativeEv.data.title,
      subtitle: nativeEv.data.subtitle,
      body: nativeEv.data.body,
      chatId: nativeEv.data.chatId,
      itemId: nativeEv.data.itemId,
    },
    {
      id: "mr-merged-42-chat_native_42",
      title: "MR !42 已合入",
      subtitle: "协作群聊",
      body: "分支 main 合并完成",
      chatId: "chat_native_42",
      itemId: "mr-merged-42-chat_native_42",
    },
  );
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(
    webStream.events.filter((e) => e.event === "desktop_notify").length,
    webCountBefore,
    "native_sse delivery must not also broadcast to web SSE clients",
  );

  // 4. botCollabLauncher notifies via notifyDesktop with chatId and itemId
  const botRes = server.bridge.onBotCollabLaunch({
    triage: { title: "机器人拉起任务", taskSummary: "排查通知问题", collabAction: "create" },
    msg: { sessionId: "0_1001", senderName: "提醒机器人", messageId: "msg_777", text: "请处理" },
    auditEntry: { id: "aud_1" },
    recentMessages: [],
    sessionTitle: "机器人会话",
  });
  assert.ok(botRes?.chat?.id);
  const botDeadline = Date.now() + 3000;
  let botEv = null;
  while (Date.now() < botDeadline) {
    botEv = nativeStream.events.find(
      (e) => e.event === "desktop_notify" && e.data?.chatId === botRes.chat.id,
    );
    if (botEv) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(botEv, "botCollabLauncher should emit desktop_notify over native_sse");
  assert.equal(botEv.data.itemId, `bot-collab-${botRes.chat.id}-msg_777`);
  assert.equal(botEv.data.title, "已拉起协作群聊");
});

test("admin-server respects options.notifyMacOs=false and injects notifyDesktop into plugin createGateway", async (t) => {
  const dir = makeTempDir("wb-desktop-notify-plugin-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const disabledServer = createAdminServer({
    rootDir: dir,
    host: "127.0.0.1",
    port: 0,
    notifyMacOs: false,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    disableAutomationAutoStart: true,
    logger: { log() {}, warn() {}, error() {} },
  });
  const resDisabled = disabledServer.notifyDesktop({ title: "x", body: "y", itemId: "id1" });
  assert.equal(resDisabled.delivered, false);
  assert.equal(resDisabled.channel, "disabled");

  const dir2 = makeTempDir("wb-desktop-notify-gw-");
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  let createGatewayCtx = null;
  let setterArg = null;
  const fakePluginHost = {
    loaded: true,
    async loadAll() {},
    async unloadAll() {},
    getModelPresets() {
      return [];
    },
    getConfigNormalizers() {
      return [];
    },
    getChannels() {
      return [];
    },
    getTriageProviders() {
      return [];
    },
    getCollabExtensions() {
      return [];
    },
    getUiExtensions() {
      return [];
    },
    getRoutes() {
      return [];
    },
    getPrimaryCodeReview() {
      return {
        id: "fake-review",
        createGateway(ctx) {
          createGatewayCtx = ctx;
          return {
            attachBridge() {},
            setDesktopNotifier(fn) {
              setterArg = fn;
            },
            setBindingsProvider() {},
            setChatMatcher() {},
            onEvent() {
              return () => {};
            },
            applyConfig() {},
            startPolling() {},
            stop() {},
          };
        },
      };
    },
  };
  const pluginServer = createAdminServer({
    rootDir: dir2,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    disableAutomationAutoStart: true,
    pluginHost: fakePluginHost,
    logger: { log() {}, warn() {}, error() {} },
  });
  await pluginServer.ensurePluginsInitialized();
  t.after(async () => {
    await pluginServer.stop().catch(() => {});
  });
  assert.equal(typeof createGatewayCtx?.notifyDesktop, "function");
  assert.equal(setterArg, createGatewayCtx.notifyDesktop);
});

test("CollabChatManager passes chatId, subtitle, and itemId to mrGateway.notifyFinal for merged, approved, and all-offline events", async (t) => {
  const dir = makeTempDir("wb-collab-notify-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const notified = [];
  const fakeMrGateway = {
    setBindingsProvider() {},
    setChatMatcher() {},
    onEvent() {
      return () => {};
    },
    async notifyFinal(payload) {
      notified.push(payload);
    },
  };

  const mgr = new CollabChatManager({
    stateDir: path.join(dir, "state"),
    mrGateway: fakeMrGateway,
    logger: { log() {}, warn() {}, error() {} },
  });

  const chat = mgr.createChat({ title: "通知测试协作群", defaultCwd: dir });
  const rawChat = mgr._getRawChat(chat.id);
  const mrMember = {
    id: "mem_mr_1",
    role: "mr_review",
    engine: "mr_gateway",
    label: "MR 评审",
    status: "reviewing",
    mr: {
      repoId: 100,
      mrId: 501,
      repoName: "demo-repo",
      title: "Fix notifications",
      sourceBranch: "feat/notif",
      targetBranch: "main",
      autoMerge: false,
      reviewers: [{ userId: "u1", name: "BotA" }],
      triedReviewerIds: ["u1"],
    },
  };
  rawChat.members.push(mrMember);

  // 1. All reviewers offline
  await mgr._handleMrGatewayEvent({
    type: "reviewer_offline",
    chatId: chat.id,
    memberId: mrMember.id,
    msg: { senderId: "u1", senderName: "BotA", text: "桌面设备当前离线" },
  });
  assert.equal(notified.length, 1);
  assert.equal(notified[0].chatId, chat.id);
  assert.equal(notified[0].subtitle, "通知测试协作群");
  assert.equal(notified[0].itemId, `mr-no-reviewer-501-${chat.id}`);

  // 2. Approved (manual merge)
  mrMember.status = "reviewing";
  await mgr._forwardMrApproved(rawChat, mrMember, {
    reason: "approved",
    checkpoints: { approvedUsers: ["ReviewerA"] },
  });
  assert.equal(notified.length, 2);
  assert.equal(notified[1].chatId, chat.id);
  assert.equal(notified[1].subtitle, "通知测试协作群");
  assert.equal(notified[1].itemId, `mr-approved-501-${chat.id}`);

  // 3. Merged
  await mgr._finalizeMrState(rawChat, mrMember, "merged", "已合并");
  assert.equal(notified.length, 3);
  assert.equal(notified[2].chatId, chat.id);
  assert.equal(notified[2].subtitle, "通知测试协作群");
  assert.equal(notified[2].itemId, `mr-merged-501-${chat.id}`);
});

test("static & native/UI contract guards: no osascript display notification, dynamic UNUserNotificationCenter auth, deferred click flush, Web Notification fallback", () => {
  const adminSrc = fs.readFileSync(path.join(ROOT_DIR, "src/admin-server.mjs"), "utf8");
  const swiftSrc = fs.readFileSync(path.join(ROOT_DIR, "macos/main.swift"), "utf8");
  const uiSrc = fs.readFileSync(path.join(ROOT_DIR, "src/ui/app.js"), "utf8");

  assert.doesNotMatch(adminSrc, /display notification/);
  assert.doesNotMatch(swiftSrc, /display notification/);
  assert.doesNotMatch(swiftSrc, /deliverNotificationViaOsascript/);
  assert.doesNotMatch(swiftSrc, /appleScriptStringLiteral/);

  // Swift SSE handler handles desktop_notify and deduplicates via dedicated table
  const sseStart = swiftSrc.indexOf("private func handleNativeSSEEvent(");
  const sseEnd = swiftSrc.indexOf("private func postDirectJSON(", sseStart);
  const sseBlock = swiftSrc.slice(sseStart, sseEnd);
  assert.match(sseBlock, /if event == "desktop_notify"/);
  assert.match(sseBlock, /deliverNativeNotification\(/);
  assert.match(swiftSrc, /shouldAcceptNativeNotification\(dedupKey:/);

  // Swift checks real-time authorization status without osascript fallback
  const deliverStart = swiftSrc.indexOf("private func deliverNativeNotification(");
  const deliverEnd = swiftSrc.indexOf("func userNotificationCenter(", deliverStart);
  const deliverBlock = swiftSrc.slice(deliverStart, deliverEnd);
  assert.match(deliverBlock, /getNotificationSettings/);
  assert.match(deliverBlock, /case \.authorized, \.provisional:/);
  assert.match(deliverBlock, /case \.notDetermined:/);
  assert.match(deliverBlock, /case \.denied:/);
  assert.doesNotMatch(deliverBlock, /osascript/);

  // Swift deminiaturizes window and buffers notification click until main webView finishes loading
  assert.match(swiftSrc, /if win\.isMiniaturized \{\s*win\.deminiaturize\(nil\)\s*\}/);
  assert.match(swiftSrc, /self\.pendingNotificationClickEvent = eventPayload/);
  const didFinishStart = swiftSrc.indexOf("func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!)");
  const didFinishEnd = swiftSrc.indexOf("func webView(_ webView: WKWebView, didFail navigation:", didFinishStart);
  const didFinishBlock = swiftSrc.slice(didFinishStart, didFinishEnd);
  assert.match(didFinishBlock, /if let pending = pendingNotificationClickEvent/);
  assert.match(didFinishBlock, /dispatchNativeDesktopEvent\(pending\)/);

  // UI listens to desktop_notify, bridges to nativeDesktop, falls back to Web Notification, and preserves fetched chats during initial load
  assert.match(uiSrc, /es\.addEventListener\("desktop_notify"/);
  assert.match(uiSrc, /postNativeDesktopMessage\(\{\s*type:\s*"notify"/);
  assert.match(uiSrc, /Notification\.permission === "granted"/);
  assert.match(uiSrc, /new Notification\(title/);
  assert.match(uiSrc, /navigateToReferencedChat\(chatId\)/);
  assert.match(uiSrc, /if \(!incomingIds\.has\(prev\.id\)\) extraChats\.push\(prev\)/);
});
