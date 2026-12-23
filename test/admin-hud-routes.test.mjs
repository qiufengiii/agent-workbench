import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { createAdminServer } from "../src/admin-server.mjs";
import { DeliveryJournalError } from "../src/runtime/delivery-journal.mjs";

function makeShortTempDir(prefix = "wb-hud-") {
  // Keep Unix socket path below the 104-byte macOS sun_path limit
  return fs.mkdtempSync(path.join("/tmp", prefix));
}

function makeFakeSessionFactory(responder) {
  return async ({ prompt = "" } = {}) => ({
    alive: true,
    ready: true,
    used: false,
    conversationId: "conv-hud-1",
    supportsPersistent: false,
    sendTurn: async (p) => {
      const res = await responder({ prompt: p || prompt });
      return { conversation_id: "conv-hud-1", status: "SUCCESS", response: res.response || "ok", workLog: [] };
    },
    close() {
      this.alive = false;
    },
  });
}

async function reqJson(base, urlPath, { method = "GET", body = undefined } = {}) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, json, headers: res.headers };
}

test("Wave 2C admin-server mounts usage, quotas, hooks, MCP, composer, capabilities, sync, and 9 UI assets", async (t) => {
  const dataDir = makeShortTempDir();
  const wsDir = path.join(dataDir, "workspace");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, "notes.txt"), "HUD context sample line\n", "utf8");

  const hookReceived = [];
  const hookSrv = http.createServer(async (req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    hookReceived.push(JSON.parse(raw));
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => hookSrv.listen(0, "127.0.0.1", resolve));
  const hookUrl = `http://127.0.0.1:${hookSrv.address().port}/hook`;

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    disableQuotaAutoStart: true,
    chatSessionFactory: makeFakeSessionFactory(() => ({ response: "收到" })),
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  t.after(async () => {
    await admin.stop();
    await new Promise((resolve) => hookSrv.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // 1. All 9 new static UI files served HTTP 200
  for (const asset of [
    "/usage-charts.js",
    "/usage-panel.js",
    "/usage-panel.css",
    "/hooks-panel.js",
    "/hooks-panel.css",
    "/project-group-helper.js",
    "/composer-pro.js",
    "/composer-snippets.js",
    "/composer-pro.css",
  ]) {
    const res = await reqJson(base, asset);
    assert.equal(res.status, 200, `expected 200 for ${asset}, got ${res.status}`);
    assert.ok(res.text.length > 0, `empty body for ${asset}`);
  }

  // 2. Usage routes
  admin.usageLedger.recordTurnUsage({
    eventKey: "evt_hud_1",
    chatId: "chat_u1",
    provider: "codex",
    model: "gpt-5",
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 100,
    cacheWriteTokens: 50,
    reasoningTokens: 40,
  });
  const usageSum = await reqJson(base, "/api/usage/summary?range=24h");
  assert.equal(usageSum.status, 200);
  assert.equal(usageSum.json.ok, true);
  assert.ok(usageSum.json.totals);

  const usageAll = await reqJson(base, "/api/usage/summary?range=24h&provider=all&model=ALL&project=all");
  assert.equal(usageAll.status, 200);
  assert.equal(usageAll.json.totals.totalTokens, usageSum.json.totals.totalTokens);

  const usageChat = await reqJson(base, "/api/usage/chats/chat_u1");
  assert.equal(usageChat.status, 200);
  assert.equal(usageChat.json.ok, true);

  // 3. Quota routes
  const quotas = await reqJson(base, "/api/quotas");
  assert.equal(quotas.status, 200);
  assert.equal(quotas.json.ok, true);
  assert.equal(Array.isArray(quotas.json.providers), true);

  const prefs = await reqJson(base, "/api/quotas/preferences", {
    method: "PUT",
    body: { displayMode: "used", statusPageEnabled: false },
  });
  assert.equal(prefs.status, 200);
  assert.equal(prefs.json.preferences.displayMode, "used");

  const prefsAlias = await reqJson(base, "/api/quotas/preferences", {
    method: "PUT",
    body: { mode: "remaining" },
  });
  assert.equal(prefsAlias.status, 200);
  assert.equal(prefsAlias.json.preferences.displayMode, "remaining");

  const statusLineBad = await reqJson(base, "/api/quotas/status-line", { method: "POST", body: {} });
  assert.equal(statusLineBad.status, 400);

  const refresh = await reqJson(base, "/api/quotas/refresh", {
    method: "POST",
    body: { provider: "codex", occasion: "manual" },
  });
  assert.equal(refresh.status, 200);
  assert.equal(refresh.json.ok, true);

  // 4. Hooks & local MCP routes
  const hooksList = await reqJson(base, "/api/hooks");
  assert.equal(hooksList.status, 200);
  assert.equal(hooksList.json.ok, true);
  assert.equal(Array.isArray(hooksList.json.supportedEvents), true);
  assert.equal(hooksList.json.mcp.enabled, true);

  const hookCreate = await reqJson(base, "/api/hooks/webhook", {
    method: "POST",
    body: { name: "HUD Test Hook", url: hookUrl, events: ["session.request.*"], contentGranted: false },
  });
  assert.equal(hookCreate.status, 201);
  const hookId = hookCreate.json.hook.id;

  const hookUpd = await reqJson(base, `/api/hooks/${encodeURIComponent(hookId)}`, {
    method: "PUT",
    body: { enabled: true },
  });
  assert.equal(hookUpd.status, 200);

  const hookTest = await reqJson(base, `/api/hooks/${encodeURIComponent(hookId)}/test`, {
    method: "POST",
    body: { payload: { content: "should-strip" } },
  });
  assert.equal(hookTest.status, 200);
  assert.equal(hookTest.json.ok, true);
  assert.equal(hookReceived.length, 1);
  assert.equal("content" in hookReceived[0].payload, false);

  const hookRefresh = await reqJson(base, "/api/hooks/refresh", { method: "POST" });
  assert.equal(hookRefresh.status, 200);
  assert.equal(Array.isArray(hookRefresh.json.supportedEvents), true);
  assert.equal(hookRefresh.json.mcp.enabled, true);

  const hookDel = await reqJson(base, `/api/hooks/${encodeURIComponent(hookId)}`, { method: "DELETE" });
  assert.equal(hookDel.status, 200);
  assert.equal(hookDel.json.removed, true);

  // 5. Capabilities route
  const caps = await reqJson(base, "/api/capabilities");
  assert.equal(caps.status, 200);
  assert.equal(caps.json.ok, true);
  assert.equal(caps.json.capabilities.length, 3);
  assert.equal(caps.json.matrix.providers.length, 3);

  // 6. Create chat with composerContexts/delivery/requestId + Composer catalog & dynamic context
  const created = await reqJson(base, "/api/chats", {
    method: "POST",
    body: {
      title: "HUD Chat",
      defaultCwd: wsDir,
      delivery: "queue",
      requestId: "create_req_1",
      composerContexts: [{ kind: "file", label: "notes.txt", content: "sample" }],
    },
  });
  assert.equal(created.status, 201);
  const chatId = created.json.chat.id;

  const badDelivery = await reqJson(base, "/api/chats", { method: "POST", body: { delivery: "invalid" } });
  assert.equal(badDelivery.status, 400);

  const catalog = await reqJson(base, `/api/composer/catalog?chatId=${encodeURIComponent(chatId)}&limit=50`);
  assert.equal(catalog.status, 200);
  assert.equal(catalog.json.ok, true);

  const ctxOk = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/composer/context`, {
    method: "POST",
    body: { kind: "file_range", params: { path: "notes.txt", startLine: 1, endLine: 5 } },
  });
  assert.equal(ctxOk.status, 200);
  assert.equal(ctxOk.json.ok, true);
  assert.match(ctxOk.json.content, /HUD context sample line/);
  assert.equal(ctxOk.json.context.content, ctxOk.json.content);
  assert.equal(ctxOk.json.item.content, ctxOk.json.content);

  // kind:'file' and body.type alias + ref parsing on both chat and workspace-level routes
  const ctxFileAlias = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/composer/context`, {
    method: "POST",
    body: { type: "file", ref: "notes.txt:1-1" },
  });
  assert.equal(ctxFileAlias.status, 200);
  assert.equal(ctxFileAlias.json.kind, "file_range");
  assert.match(ctxFileAlias.json.content, /1: HUD context sample line/);

  const ctxWorkspace = await reqJson(base, "/api/composer/context", {
    method: "POST",
    body: { kind: "file", cwd: wsDir, ref: "notes.txt:1-1" },
  });
  assert.equal(ctxWorkspace.status, 200);
  assert.equal(ctxWorkspace.json.ok, true);
  assert.match(ctxWorkspace.json.content, /HUD context sample line/);

  const ctxWorkspaceBad = await reqJson(base, "/api/composer/context", {
    method: "POST",
    body: { kind: "file", cwd: path.join(dataDir, "does-not-exist"), ref: "notes.txt:1-1" },
  });
  assert.equal(ctxWorkspaceBad.status, 400);

  const ctxBadKind = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/composer/context`, {
    method: "POST",
    body: { kind: "unsupported_kind" },
  });
  assert.equal(ctxBadKind.status, 400);

  const ctxMissing = await reqJson(base, "/api/chats/nonexistent/composer/context", {
    method: "POST",
    body: { kind: "file", params: { path: "notes.txt" } },
  });
  assert.equal(ctxMissing.status, 404);

  // 7. Scoped GET /api/chats & /api/sync/changes (200 + 410)
  const chatsLight = await reqJson(base, `/api/chats?scope=light&activeChatId=${encodeURIComponent(chatId)}`);
  assert.equal(chatsLight.status, 200);
  assert.equal(chatsLight.json.chats[0].bodyStripped, false);

  const chatsList = await reqJson(base, "/api/chats?scope=list");
  assert.equal(chatsList.status, 200);
  assert.equal("timeline" in chatsList.json.chats[0], false);

  const syncInit = await reqJson(base, "/api/sync/changes?scope=light");
  assert.equal(syncInit.status, 200);
  assert.equal(syncInit.json.upToDate, true);
  const cursor = syncInit.json.cursor;

  const syncStale = await reqJson(base, "/api/sync/changes?since=bv_old:0");
  assert.equal(syncStale.status, 410);
  assert.equal(syncStale.json.ok, false);
  assert.equal(syncStale.json.resetRequired, true);

  // Append a message to trigger cursor delta
  const msgRes = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/messages`, {
    method: "POST",
    body: { text: "hello hud", delivery: "steer", requestId: "msg_req_1", async: true },
  });
  assert.equal(msgRes.status, 202);

  const syncDelta = await reqJson(
    base,
    `/api/sync/changes?since=${encodeURIComponent(`${cursor.baseVersion}:${cursor.changeSequence}`)}&scope=light`,
  );
  assert.equal(syncDelta.status, 200);
  assert.equal(syncDelta.json.resetRequired, false);
  assert.ok(syncDelta.json.changes.length >= 1);

  // Invalid delivery returns 400
  const msgBad = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/messages`, {
    method: "POST",
    body: { text: "nope", delivery: "teleport" },
  });
  assert.equal(msgBad.status, 400);

  // REQUEST_ID_CONFLICT returns HTTP 409
  const origSend = admin.collabChats.sendOwnerMessage.bind(admin.collabChats);
  admin.collabChats.sendOwnerMessage = async () => {
    throw new DeliveryJournalError("REQUEST_ID_CONFLICT", "payload mismatch", { statusCode: 409 });
  };
  try {
    const conflictRes = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/messages`, {
      method: "POST",
      body: { text: "conflict", requestId: "dup_1" },
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json.code, "REQUEST_ID_CONFLICT");
  } finally {
    admin.collabChats.sendOwnerMessage = origSend;
  }

  // Light SSE subscription tracks lightClientCount and quiet clock frame emits cleanly
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${base}/api/events?delta=1&scope=light&clientId=hud_light_1`, {
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  await reader.read();
  assert.equal(admin.sseDeltaBus.getStats().lightClientCount, 1);
  const clockRes = admin.sseDeltaBus.emitQuietClock({ revision: 7 });
  assert.equal(clockRes.recipients, 1);
  sseAbort.abort();
  await reader.cancel().catch(() => {});
});
