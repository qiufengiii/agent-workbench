import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAdminServer } from "../src/admin-server.mjs";

function makeTempDir(prefix = "wb-admin-delta-perf-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeSessionFactory() {
  let seq = 0;
  return (opts) => {
    const id = `fake-delta-conv-${++seq}`;
    let alive = true;
    return {
      get alive() {
        return alive;
      },
      conversationId: opts.resumeConversationId || id,
      async sendTurn() {
        return { conversation_id: opts.resumeConversationId || id, response: "ok", workLog: [] };
      },
      async abortTurn() {},
      close() {
        alive = false;
      },
      async closeAndWait() {
        alive = false;
      },
    };
  };
}

async function reqJson(base, urlPath, { method = "GET", body = undefined, headers = {} } = {}) {
  const resp = await fetch(`${base}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      "X-Requested-With": "fetch",
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Non-JSON response
  }
  return { status: resp.status, headers: resp.headers, text, json };
}

async function openSseStream(url, signal) {
  const resp = await fetch(url, { signal });
  assert.equal(resp.status, 200);
  const events = [];
  const waiters = [];
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  const notify = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (w.predicate(events)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(events);
      }
    }
  };

  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const blocks = buf.split("\n\n");
        buf = blocks.pop() || "";
        for (const raw of blocks) {
          const block = raw.trim();
          if (!block || block.startsWith(":")) continue;
          let event = "message";
          let dataRaw = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataRaw += line.slice(5).trim();
          }
          let data = null;
          try {
            data = dataRaw ? JSON.parse(dataRaw) : null;
          } catch {
            data = dataRaw;
          }
          events.push({ event, data });
          notify();
        }
      }
    } catch {
      // Aborted on close
    }
  })();

  const waitFor = (predicate, timeoutMs = 2000) => {
    if (predicate(events)) return Promise.resolve(events);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`SSE waitFor timeout (${timeoutMs}ms); received events: ${events.map((e) => e.event).join(",")}`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, timer });
    });
  };

  return { resp, events, waitFor, pump };
}

test("SSE /api/events?delta=1 handshake, focus scoping, POST /api/events/focus, coalescing, ordering, and legacy compatibility", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    chatSessionFactory: makeFakeSessionFactory(),
  });
  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });
  const base = `http://${host}:${port}`;

  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  const ctrlLegacy = new AbortController();
  t.after(() => {
    ctrlA.abort();
    ctrlB.abort();
    ctrlLegacy.abort();
  });

  // 1) Connect two delta clients (focused on chat_a and chat_b) + one legacy client
  const deltaA = await openSseStream(`${base}/api/events?delta=1&chats=chat_a`, ctrlA.signal);
  const deltaB = await openSseStream(`${base}/api/events?delta=true&clientId=cli_b&chats=chat_b`, ctrlB.signal);
  const legacy = await openSseStream(`${base}/api/events`, ctrlLegacy.signal);

  await Promise.all([
    deltaA.waitFor((evs) => evs.some((e) => e.event === "sse_hello") && evs.some((e) => e.event === "status")),
    deltaB.waitFor((evs) => evs.some((e) => e.event === "sse_hello") && evs.some((e) => e.event === "status")),
    legacy.waitFor((evs) => evs.some((e) => e.event === "status")),
  ]);

  assert.equal(deltaA.events[0].event, "sse_hello");
  assert.equal(deltaA.events[0].data.supportsDelta, true);
  assert.match(deltaA.events[0].data.clientId, /^sse_/);

  assert.equal(deltaB.events[0].event, "sse_hello");
  assert.equal(deltaB.events[0].data.clientId, "cli_b");
  assert.equal(deltaB.events[0].data.supportsDelta, true);

  assert.equal(legacy.events.some((e) => e.event === "sse_hello"), false);
  assert.equal(legacy.events[0].event, "status");

  // Seed baseline full-chat size so bandwidthSavedPct is populated
  admin.sseDeltaBus.setChatFullSizeEstimate("chat_a", 50_000);

  // 2) Rapid turn_stream events for chat_a -> coalesced for deltaA only, never sent to deltaB or legacy
  admin.collabChats._emit("turn_stream", {
    chatId: "chat_a",
    memberId: "mem_dev",
    seq: 1,
    textDelta: "Hel",
    thinkingDelta: "plan-",
    activity: "编写代码",
  });
  admin.collabChats._emit("turn_stream", {
    chatId: "chat_a",
    memberId: "mem_dev",
    seq: 2,
    textDelta: "lo ",
    thinkingDelta: "1",
  });
  admin.collabChats._emit("turn_stream", {
    chatId: "chat_a",
    memberId: "mem_dev",
    seq: 3,
    textDelta: "world",
  });

  await deltaA.waitFor((evs) => evs.some((e) => e.event === "turn_stream"));
  const firstStream = deltaA.events.find((e) => e.event === "turn_stream");
  assert.equal(firstStream.data.chatId, "chat_a");
  assert.equal(firstStream.data.textDelta, "Hello world");
  assert.equal(firstStream.data.thinkingDelta, "plan-1");
  assert.equal(firstStream.data.seq, 3);
  assert.equal(deltaB.events.some((e) => e.event === "turn_stream"), false);
  assert.equal(legacy.events.some((e) => e.event === "turn_stream"), false);

  // 3) member_progress -> deltaA only; must NEVER emit chat_updated
  admin.collabChats._emit("member_progress", {
    chatId: "chat_a",
    memberId: "mem_dev",
    busy: true,
    status: "running",
    progress: { percent: 50 },
    workLogPatch: { mode: "patch", ops: [{ op: "append", index: 0, item: { id: "w1", state: "running" } }] },
  });
  await deltaA.waitFor((evs) => evs.some((e) => e.event === "member_progress"));
  assert.equal(deltaB.events.some((e) => e.event === "member_progress"), false);
  assert.equal(legacy.events.some((e) => e.event === "member_progress"), false);
  assert.equal(legacy.events.some((e) => e.event === "chat_updated"), false);

  // 4) Pending turn_stream must auto-flush strictly BEFORE message_appended (using message.sender.memberId)
  admin.collabChats._emit("turn_stream", {
    chatId: "chat_a",
    memberId: "mem_dev",
    seq: 4,
    textDelta: " tail",
  });
  admin.collabChats._emit("message_appended", {
    chatId: "chat_a",
    message: { id: "msg_1", sender: { memberId: "mem_dev", label: "研发" }, content: "Hello world tail" },
    unreadCount: 1,
    lastMessagePreview: "Hello world tail",
  });
  await deltaA.waitFor((evs) => evs.some((e) => e.event === "message_appended"));

  const tailIdx = deltaA.events.findIndex((e) => e.event === "turn_stream" && e.data.seq === 4);
  const appendedIdx = deltaA.events.findIndex((e) => e.event === "message_appended");
  assert.ok(tailIdx >= 0 && appendedIdx > tailIdx, "pending turn_stream must flush before message_appended");

  // 5) message_updated -> deltaA only
  admin.collabChats._emit("message_updated", {
    chatId: "chat_a",
    messageId: "msg_1",
    patch: { content: "Hello world tail (edited)" },
  });
  await deltaA.waitFor((evs) => evs.some((e) => e.event === "message_updated"));
  assert.equal(deltaB.events.some((e) => e.event === "message_updated"), false);

  // 6) chat_meta_delta -> ALL delta clients regardless of focus, timeline stripped; never legacy
  admin.collabChats._emit("chat_meta_delta", {
    chatId: "chat_a",
    patch: { unreadCount: 2, title: "Updated", timeline: [{ id: "leaked" }] },
  });
  await Promise.all([
    deltaA.waitFor((evs) => evs.some((e) => e.event === "chat_meta_delta")),
    deltaB.waitFor((evs) => evs.some((e) => e.event === "chat_meta_delta")),
  ]);
  const metaB = deltaB.events.find((e) => e.event === "chat_meta_delta");
  assert.equal(metaB.data.patch.unreadCount, 2);
  assert.equal("timeline" in metaB.data.patch, false);
  assert.equal(legacy.events.some((e) => e.event === "chat_meta_delta"), false);

  // 7) Dynamic focus change via POST /api/events/focus -> cli_b switches to chat_a
  const badFocus1 = await reqJson(base, "/api/events/focus", {
    method: "POST",
    body: { activeChatIds: ["chat_a"] },
  });
  assert.equal(badFocus1.status, 400);

  const badFocus2 = await reqJson(base, "/api/events/focus", {
    method: "POST",
    body: { clientId: "cli_b", activeChatIds: "not-an-array" },
  });
  assert.equal(badFocus2.status, 400);

  const focusRes = await reqJson(base, "/api/events/focus", {
    method: "POST",
    body: { clientId: "cli_b", activeChatIds: ["chat_a"] },
  });
  assert.equal(focusRes.status, 200);
  assert.deepEqual(focusRes.json, {
    ok: true,
    clientId: "cli_b",
    activeChatIds: ["chat_a"],
    updated: true,
  });

  admin.collabChats._emit("turn_stream", {
    chatId: "chat_a",
    memberId: "mem_dev",
    seq: 5,
    textDelta: "after-focus-switch",
  });
  await deltaB.waitFor((evs) => evs.some((e) => e.event === "turn_stream" && e.data.seq === 5));

  // 8) chat_updated routing: legacyOnly -> legacy only; structural -> both legacy and delta
  admin.collabChats._emit("chat_updated", {
    chat: { id: "chat_a", title: "LegacyOnly", timeline: [] },
    legacyOnly: true,
  });
  await legacy.waitFor((evs) => evs.some((e) => e.event === "chat_updated" && e.data.chat?.title === "LegacyOnly"));
  assert.equal(deltaA.events.some((e) => e.event === "chat_updated" && e.data.chat?.title === "LegacyOnly"), false);

  admin.collabChats._emit("chat_updated", {
    chat: { id: "chat_a", title: "StructuralSync", timeline: [] },
  });
  await Promise.all([
    legacy.waitFor((evs) => evs.some((e) => e.event === "chat_updated" && e.data.chat?.title === "StructuralSync")),
    deltaA.waitFor((evs) => evs.some((e) => e.event === "chat_updated" && e.data.chat?.title === "StructuralSync")),
  ]);
});

test("POST /api/pool/prewarm is non-blocking and safely degrades when hintWarmWorkspace is absent", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    chatSessionFactory: makeFakeSessionFactory(),
  });
  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });
  const base = `http://${host}:${port}`;

  // 1) Inject a slow async hintWarmWorkspace -> endpoint must return immediately without waiting
  const receivedSpecs = [];
  const origHint = admin.collabChats.hintWarmWorkspace;
  admin.collabChats.hintWarmWorkspace = async (spec) => {
    receivedSpecs.push(spec);
    await new Promise((r) => setTimeout(r, 150));
    return { scheduled: true };
  };

  const t0 = performance.now();
  const res1 = await reqJson(base, "/api/pool/prewarm", {
    method: "POST",
    body: {
      chatId: "chat_prewarm_1",
      workspaceId: "ws_1",
      cwd: dataDir,
      provider: "agy",
      model: "gemini-2.5-pro",
      effort: "high",
      permissionMode: "full_auto",
      count: 2,
    },
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(res1.status, 200);
  assert.deepEqual(res1.json, { ok: true, scheduled: true });
  assert.ok(elapsedMs < 100, `Expected non-blocking prewarm response <100ms, got ${elapsedMs.toFixed(1)}ms`);
  assert.equal(receivedSpecs.length, 1);
  assert.deepEqual(receivedSpecs[0], {
    chatId: "chat_prewarm_1",
    workspaceId: "ws_1",
    cwd: dataDir,
    provider: "agy",
    model: "gemini-2.5-pro",
    effort: "high",
    permissionMode: "full_auto",
    count: 2,
  });

  // 2) Graceful degradation when hintWarmWorkspace is not implemented
  admin.collabChats.hintWarmWorkspace = undefined;
  const res2 = await reqJson(base, "/api/pool/prewarm", {
    method: "POST",
    body: { chatId: "chat_prewarm_2" },
  });
  assert.equal(res2.status, 200);
  assert.deepEqual(res2.json, { ok: true, scheduled: false });

  admin.collabChats.hintWarmWorkspace = origHint;
});

test("GET /api/perf/metrics returns turns, pool, sse, checkpoint, contextDelta and honors ?windowMs, with shared SessionPoolManager lifecycle", async (t) => {
  const dataDir = makeTempDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  // No chatSessionFactory passed -> shared SessionPoolManager should be created automatically
  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
  });
  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  assert.ok(admin.sessionPoolManager, "shared sessionPoolManager should be initialized when no chatSessionFactory is injected");

  const now = Date.now();
  admin.perfMetrics.recordTurn({
    provider: "agy",
    model: "gemini-2.5-pro",
    role: "dev",
    tier: "T1",
    hitType: "cold",
    acquireMs: 900,
    ttftMs: 1500,
    totalMs: 4000,
    promptEstimatedTokens: 2000,
    promptLegacyTokens: 10000,
    sseDeltaBytes: 1200,
    sseEquivalentFullBytes: 48000,
    timestamp: now - 120_000,
  });
  admin.perfMetrics.recordTurn({
    provider: "claude",
    model: "claude-sonnet-4-5",
    role: "dev",
    tier: "T0",
    fastPathUsed: true,
    hitType: "warm",
    acquireMs: 5,
    ttftMs: 300,
    totalMs: 1200,
    promptEstimatedTokens: 1000,
    promptLegacyTokens: 10000,
    sseDeltaBytes: 800,
    sseEquivalentFullBytes: 40000,
    timestamp: now - 5_000,
  });
  admin.perfMetrics.recordTurn({
    provider: "claude",
    model: "claude-sonnet-4-5",
    role: "qa",
    tier: "T0",
    fastPathUsed: true,
    hitType: "standby",
    acquireMs: 15,
    ttftMs: 500,
    totalMs: 1600,
    promptEstimatedTokens: 1500,
    promptLegacyTokens: 10000,
    sseDeltaBytes: 1000,
    sseEquivalentFullBytes: 40000,
    timestamp: now - 2_000,
  });

  const allRes = await reqJson(base, "/api/perf/metrics");
  assert.equal(allRes.status, 200);
  assert.equal(allRes.json.ok, true);
  assert.equal(allRes.json.turns.sampleCount, 3);
  assert.equal(allRes.json.turns.prewarmHitRatePct, 66.67);
  assert.ok(allRes.json.pool && typeof allRes.json.pool.maxTotalProcesses === "number");
  assert.ok(allRes.json.sse && typeof allRes.json.sse.deltaBytesSent === "number");
  assert.ok(allRes.json.checkpoint && typeof allRes.json.checkpoint.scheduled === "number");
  assert.ok("contextDelta" in allRes.json);

  const winRes = await reqJson(base, "/api/perf/metrics?windowMs=60000");
  assert.equal(winRes.status, 200);
  assert.equal(winRes.json.turns.sampleCount, 2);
  assert.equal(winRes.json.turns.windowMs, 60000);
  assert.equal(winRes.json.turns.ttftP50Ms, 400);
  assert.equal(winRes.json.turns.prewarmHitRatePct, 100);

  await admin.stop();
  assert.equal(admin.sessionPoolManager.getStats().closed, true);
  assert.equal(admin.asyncCheckpointScheduler.getStats().disposed, true);
});

test("Static serving for /modules/* sets no-cache + ETag (304) and VERSIONED_UI_ASSETS stamps ?v=<mtime> in index.html", async (t) => {
  const dataDir = makeTempDir();
  const customUiDir = makeTempDir("wb-custom-ui-");
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(customUiDir, { recursive: true, force: true });
  });

  // 1) Verify real src/ui/modules/* assets via default uiDir
  const adminReal = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    chatSessionFactory: makeFakeSessionFactory(),
  });
  const realAddr = await adminReal.start();
  t.after(async () => {
    await adminReal.stop();
  });
  const realBase = `http://${realAddr.host}:${realAddr.port}`;

  const moduleChecks = [
    { path: "/modules/stream-bubble.css", mime: "text/css" },
    { path: "/modules/sse-delta-client.js", mime: "application/javascript" },
    { path: "/modules/stream-bubble.js", mime: "application/javascript" },
    { path: "/modules/timeline-virtualizer.js", mime: "application/javascript" },
    { path: "/modules/dom-patcher.js", mime: "application/javascript" },
    { path: "/modules/perf-hud.js", mime: "application/javascript" },
  ];

  for (const item of moduleChecks) {
    const resp = await fetch(`${realBase}${item.path}`);
    assert.equal(resp.status, 200, `expected 200 for ${item.path}`);
    assert.match(resp.headers.get("content-type") || "", new RegExp(item.mime));
    assert.equal(resp.headers.get("cache-control"), "no-cache");
    const etag = resp.headers.get("etag");
    assert.ok(etag, `expected ETag for ${item.path}`);

    // Revalidation with matching ETag returns 304 Not Modified
    const reval = await fetch(`${realBase}${item.path}`, { headers: { "If-None-Match": etag } });
    assert.equal(reval.status, 304);
  }

  // Path traversal must be rejected
  const traversal = await fetch(`${realBase}/modules/..%2Fadmin-server.mjs`);
  assert.ok(traversal.status === 403 || traversal.status === 404);

  // 2) Verify index.html rewrites all 7 VERSIONED_UI_ASSETS module references with ?v=<mtime>
  fs.mkdirSync(path.join(customUiDir, "modules"), { recursive: true });
  fs.writeFileSync(path.join(customUiDir, "modules", "stream-bubble.css"), ".stream{}\n");
  fs.writeFileSync(path.join(customUiDir, "modules", "bootstrap.js"), "export const boot = 1;\n");
  fs.writeFileSync(path.join(customUiDir, "modules", "sse-delta-client.js"), "export const c = 1;\n");
  fs.writeFileSync(path.join(customUiDir, "modules", "stream-bubble.js"), "export const b = 1;\n");
  fs.writeFileSync(path.join(customUiDir, "modules", "timeline-virtualizer.js"), "export const v = 1;\n");
  fs.writeFileSync(path.join(customUiDir, "modules", "dom-patcher.js"), "export const d = 1;\n");
  fs.writeFileSync(path.join(customUiDir, "modules", "perf-hud.js"), "export const p = 1;\n");
  fs.writeFileSync(
    path.join(customUiDir, "index.html"),
    `<!doctype html><html><head>
<link rel="stylesheet" href="/modules/stream-bubble.css" />
</head><body>
<script type="module" src="/modules/bootstrap.js"></script>
<script type="module" src="/modules/sse-delta-client.js"></script>
<script type="module" src="/modules/stream-bubble.js"></script>
<script type="module" src="/modules/timeline-virtualizer.js"></script>
<script type="module" src="/modules/dom-patcher.js"></script>
<script type="module" src="/modules/perf-hud.js"></script>
</body></html>`,
  );

  const adminCustom = createAdminServer({
    rootDir: dataDir,
    uiDir: customUiDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    chatSessionFactory: makeFakeSessionFactory(),
  });
  const customAddr = await adminCustom.start();
  t.after(async () => {
    await adminCustom.stop();
  });
  const customBase = `http://${customAddr.host}:${customAddr.port}`;

  const htmlResp = await fetch(`${customBase}/?unbundled=1`);
  assert.equal(htmlResp.status, 200);
  assert.equal(htmlResp.headers.get("cache-control"), "no-cache");
  const html = await htmlResp.text();

  assert.match(html, /href="\/modules\/stream-bubble\.css\?v=\d+"/);
  assert.match(html, /src="\/modules\/bootstrap\.js\?v=[0-9a-f]+"/);
  assert.match(html, /src="\/modules\/sse-delta-client\.js\?v=\d+"/);
  assert.match(html, /src="\/modules\/stream-bubble\.js\?v=\d+"/);
  assert.match(html, /src="\/modules\/timeline-virtualizer\.js\?v=\d+"/);
  assert.match(html, /src="\/modules\/dom-patcher\.js\?v=\d+"/);
  assert.match(html, /src="\/modules\/perf-hud\.js\?v=\d+"/);
});

test("Wave 4 P0-5/P0-6: production createAdminServer registers agy/claude/codex factories on shared pool and injects pool into bridge.agentRunner across reloads", async (t) => {
  const dataDir = makeTempDir("wb-admin-w4-pool-");
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
  });
  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });
  const base = `http://${host}:${port}`;

  // P0-5: Shared SessionPoolManager must have all three engine factories registered
  assert.ok(admin.sessionPoolManager, "shared sessionPoolManager must exist");
  for (const provider of ["agy", "claude", "codex"]) {
    assert.equal(
      typeof admin.sessionPoolManager._factories?.get(provider),
      "function",
      `expected session factory registered for provider=${provider}`,
    );
  }

  // P0-6: bridge.agentRunner receives shared sessionPoolManager
  assert.equal(admin.bridge.agentRunner.sessionPoolManager, admin.sessionPoolManager);
  assert.equal(admin.bridge.agentRunner.useSessionPoolManager, true);

  // Config hot-reload that recreates AgentRunner must preserve shared sessionPoolManager binding
  const cfgResp = await reqJson(base, "/api/config");
  assert.equal(cfgResp.status, 200);
  const nextCfg = structuredClone(cfgResp.json.config);
  nextCfg.agent = { ...(nextCfg.agent || {}), timeoutMs: (Number(nextCfg.agent?.timeoutMs) || 120000) + 1000 };
  const putResp = await reqJson(base, "/api/config", { method: "PUT", body: nextCfg });
  assert.equal(putResp.status, 200);
  assert.equal(admin.bridge.agentRunner.sessionPoolManager, admin.sessionPoolManager);
  assert.equal(admin.bridge.agentRunner.useSessionPoolManager, true);
});

test("Wave 4 P0-2/P0-1/P1-3: deltaCovered chat_updated skips ?delta=1 clients, updates bandwidth baseline, and delivers flat chat_meta_delta + member_progress lastActivity", async (t) => {
  const dataDir = makeTempDir("wb-admin-w4-delta-");
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    chatSessionFactory: makeFakeSessionFactory(),
  });
  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });
  const base = `http://${host}:${port}`;

  const ctrlDelta = new AbortController();
  const ctrlLegacy = new AbortController();
  t.after(() => {
    ctrlDelta.abort();
    ctrlLegacy.abort();
  });

  const deltaStream = await openSseStream(`${base}/api/events?delta=1&chats=chat_p02`, ctrlDelta.signal);
  const legacyStream = await openSseStream(`${base}/api/events`, ctrlLegacy.signal);
  await Promise.all([
    deltaStream.waitFor((evs) => evs.some((e) => e.event === "sse_hello")),
    legacyStream.waitFor((evs) => evs.some((e) => e.event === "status")),
  ]);

  // Simulate _appendTimeline emitting deltaCovered:true chat_updated + message_appended on a 100-msg chat
  const bigTimeline = Array.from({ length: 100 }, (_, i) => ({
    id: `m_${i}`,
    content: `Detailed historical message #${i} `.repeat(12),
    createdAt: 1700000000000 + i * 1000,
  }));
  const bigChat = { id: "chat_p02", title: "P0-2 Large Chat", timeline: bigTimeline, updatedAt: Date.now() };

  admin.collabChats._emit("chat_updated", { chat: bigChat, deltaCovered: true });
  admin.collabChats._emit("message_appended", {
    chatId: "chat_p02",
    message: { id: "m_100", sender: { memberId: "dev_1" }, content: "new msg" },
    unreadCount: 1,
  });
  admin.collabChats._emit("chat_meta_delta", {
    chatId: "chat_p02",
    updatedAt: Date.now(),
    unreadCount: 1,
    lastMessagePreview: "new msg",
  });
  admin.collabChats._emit("member_progress", {
    chatId: "chat_p02",
    memberId: "dev_1",
    busy: true,
    lastActivity: "正在执行回归验证",
    activity: "run_command",
    workLogPatch: { mode: "noop", ops: [] },
  });

  await Promise.all([
    legacyStream.waitFor((evs) => evs.some((e) => e.event === "chat_updated" && e.data.chat?.id === "chat_p02")),
    deltaStream.waitFor(
      (evs) =>
        evs.some((e) => e.event === "message_appended") &&
        evs.some((e) => e.event === "chat_meta_delta") &&
        evs.some((e) => e.event === "member_progress"),
    ),
  ]);

  // ?delta=1 client must NEVER receive deltaCovered full chat_updated
  assert.equal(deltaStream.events.some((e) => e.event === "chat_updated"), false);

  const metaEv = deltaStream.events.find((e) => e.event === "chat_meta_delta");
  assert.equal(metaEv.data.patch.unreadCount, 1);
  assert.equal(metaEv.data.patch.lastMessagePreview, "new msg");

  const progEv = deltaStream.events.find((e) => e.event === "member_progress");
  assert.equal(progEv.data.lastActivity, "正在执行回归验证");
  assert.equal(progEv.data.activity, "run_command");
  assert.equal("workLogPatch" in progEv.data, false);

  // Bandwidth savings metrics reflect full-chat baseline set by deltaCovered chat_updated
  const perf = await reqJson(base, "/api/perf/metrics");
  assert.equal(perf.status, 200);
  assert.ok(perf.json.sse.legacyEquivalentBytes > 30_000);
  assert.ok(
    perf.json.sse.bandwidthSavedPct > 90,
    `expected >90% SSE savings, got ${perf.json.sse.bandwidthSavedPct}%`,
  );
});

test("POST /api/events/focus backfills member_progress and moderator turn_stream snapshot without disturbing other clients", async (t) => {
  const dataDir = makeTempDir("wb-admin-focus-sync-");
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    chatSessionFactory: makeFakeSessionFactory(),
  });
  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });
  const base = `http://${host}:${port}`;

  const chat = admin.collabChats.createChat({
    title: "焦点切换补发快照测试",
    defaultCwd: dataDir,
    initialRoles: ["dev"],
  });
  const quietChat = admin.collabChats.createChat({
    title: "无在途成员对话",
    defaultCwd: dataDir,
  });
  const modMember = chat.members.find((m) => m.role === "moderator");
  const devMember = chat.members.find((m) => m.role === "dev");

  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  const ctrlLegacy = new AbortController();
  t.after(() => {
    ctrlA.abort();
    ctrlB.abort();
    ctrlLegacy.abort();
  });

  const deltaA = await openSseStream(`${base}/api/events?delta=1&clientId=cli_a&chats=${chat.id}`, ctrlA.signal);
  const deltaB = await openSseStream(`${base}/api/events?delta=1&clientId=cli_b&chats=${quietChat.id}`, ctrlB.signal);
  const legacy = await openSseStream(`${base}/api/events?clientId=cli_leg`, ctrlLegacy.signal);
  await Promise.all([
    deltaA.waitFor((evs) => evs.some((e) => e.event === "sse_hello")),
    deltaB.waitFor((evs) => evs.some((e) => e.event === "sse_hello")),
    legacy.waitFor((evs) => evs.some((e) => e.event === "status")),
  ]);

  // Seed live runtime state for both moderator and dev (simulate missed chunks 1..3 containing ```group-actions fence)
  const chunk1 = "已完成排查，准备交接。\n```group-actions\n";
  const chunk2 = '[{"type":"handoff",';
  const chunk3 = '"target":"研发"}]';
  const chunk4 = "\n```";
  const startedAt = Date.now() - 3000;

  const modRt = admin.collabChats._getRuntime(chat.id, modMember.id);
  modRt.busy = true;
  modRt.inTurn = true;
  modRt.startedAt = startedAt;
  modRt.lastActivity = "正在生成回复";
  modRt.liveWorkLog = [{ id: "wl_mod_1", kind: "tool", toolName: "read_file", state: "done" }];
  modRt.liveStreamingText = chunk1 + chunk2 + chunk3;
  modRt.liveThinkingText = "先核对协议围栏完整性";
  modRt.liveStreamSeq = 3;
  modRt.usage = { inputTokens: 120, outputTokens: 45 };

  const devRt = admin.collabChats._getRuntime(chat.id, devMember.id);
  devRt.busy = true;
  devRt.inTurn = true;
  devRt.startedAt = startedAt + 500;
  devRt.lastActivity = "研发执行单测中";
  devRt.liveWorkLog = [{ id: "wl_dev_1", kind: "tool", toolName: "run_command", state: "running" }];
  devRt.liveStreamingText = "worker-private-stream";
  devRt.liveStreamSeq = 2;

  // Verify getLiveMembersForFocusSync skips timeline serialization
  const rawChat = admin.collabChats.getRawChat(chat.id);
  const origTimeline = rawChat.timeline;
  const origFormatChat = admin.collabChats._formatChatForApi;
  let formatChatCalled = false;
  admin.collabChats._formatChatForApi = (...args) => {
    formatChatCalled = true;
    return origFormatChat.apply(admin.collabChats, args);
  };
  const liveSnapshot = admin.collabChats.getLiveMembersForFocusSync(chat.id);
  admin.collabChats._formatChatForApi = origFormatChat;
  assert.equal(formatChatCalled, false);
  assert.equal(liveSnapshot.length, 2);
  assert.equal(rawChat.timeline, origTimeline);

  // Flush chunks 1..2 to deltaA, keep chunk 3 buffered in sseDeltaBus to test pre-focus flushTurnStream ordering
  admin.collabChats._emit("turn_stream", { chatId: chat.id, memberId: modMember.id, seq: 1, textDelta: chunk1, reset: true });
  admin.collabChats._emit("turn_stream", { chatId: chat.id, memberId: modMember.id, seq: 2, textDelta: chunk2 });
  admin.sseDeltaBus.flushTurnStream(chat.id);
  await deltaA.waitFor((evs) => evs.some((e) => e.event === "turn_stream" && e.data.seq === 2));
  assert.equal(deltaB.events.some((e) => e.event === "turn_stream"), false);

  admin.collabChats._emit("turn_stream", { chatId: chat.id, memberId: modMember.id, seq: 3, textDelta: chunk3 });

  // deltaB switches focus into chat.id
  const focusRes = await reqJson(base, "/api/events/focus", {
    method: "POST",
    body: { clientId: "cli_b", activeChatIds: [chat.id] },
  });
  assert.equal(focusRes.status, 200);
  assert.deepEqual(focusRes.json, {
    ok: true,
    clientId: "cli_b",
    activeChatIds: [chat.id],
    updated: true,
  });

  await Promise.all([
    deltaA.waitFor((evs) => evs.some((e) => e.event === "turn_stream" && e.data.seq === 3)),
    deltaB.waitFor(
      (evs) =>
        evs.filter((e) => e.event === "member_progress" && e.data.chatId === chat.id).length >= 2 &&
        evs.some((e) => e.event === "turn_stream" && e.data.snapshot === true),
    ),
  ]);

  // Verify deltaB received member_progress before turn_stream snapshot, with replace workLogPatch
  const modProgIdx = deltaB.events.findIndex((e) => e.event === "member_progress" && e.data.memberId === modMember.id);
  const devProgIdx = deltaB.events.findIndex((e) => e.event === "member_progress" && e.data.memberId === devMember.id);
  const snapIdx = deltaB.events.findIndex((e) => e.event === "turn_stream" && e.data.snapshot === true);
  assert.ok(modProgIdx >= 0 && devProgIdx >= 0 && snapIdx > modProgIdx);

  const modProg = deltaB.events[modProgIdx].data;
  assert.equal(modProg.busy, true);
  assert.equal(modProg.inTurn, true);
  assert.equal(modProg.startedAt, startedAt);
  assert.equal(modProg.activity, "正在生成回复");
  assert.equal(modProg.lastActivity, "正在生成回复");
  assert.deepEqual(modProg.workLogPatch, { op: "replace", items: modRt.liveWorkLog });
  assert.ok("progress" in modProg && "diffStats" in modProg && "pendingCount" in modProg && "pendingJobs" in modProg && "usage" in modProg);

  // Only moderator gets turn_stream snapshot; dev does NOT
  const snapEvents = deltaB.events.filter((e) => e.event === "turn_stream");
  assert.equal(snapEvents.length, 1);
  assert.equal(snapEvents[0].data.memberId, modMember.id);
  assert.equal(snapEvents[0].data.firstSeq, 1);
  assert.equal(snapEvents[0].data.seq, 3);
  assert.equal(snapEvents[0].data.textDelta, "");
  assert.equal(snapEvents[0].data.thinkingDelta, "");
  assert.equal(snapEvents[0].data.accumulatedText, chunk1 + chunk2 + chunk3);
  assert.equal(snapEvents[0].data.accumulatedThinking, "先核对协议围栏完整性");
  assert.equal(snapEvents[0].data.startedAt, startedAt);
  assert.equal(snapEvents[0].data.activity, "正在生成回复");
  assert.equal(snapEvents[0].data.reset, true);
  assert.equal(snapEvents[0].data.snapshot, true);

  // deltaA received flushed chunk 3 with firstSeq=3 and NEVER received deltaB's snapshot
  const aChunk3 = deltaA.events.find((e) => e.event === "turn_stream" && e.data.seq === 3);
  assert.ok(aChunk3);
  assert.equal(aChunk3.data.firstSeq, 3);
  assert.equal(aChunk3.data.textDelta, chunk3);
  assert.equal(deltaA.events.some((e) => e.event === "turn_stream" && e.data.snapshot === true), false);

  // Next incremental chunk 4 arrives on BOTH deltaA and deltaB with firstSeq === snapshot.seq + 1
  modRt.liveStreamingText += chunk4;
  modRt.liveStreamSeq = 4;
  admin.collabChats._emit("turn_stream", { chatId: chat.id, memberId: modMember.id, seq: 4, textDelta: chunk4 });
  await Promise.all([
    deltaA.waitFor((evs) => evs.some((e) => e.event === "turn_stream" && e.data.seq === 4)),
    deltaB.waitFor((evs) => evs.some((e) => e.event === "turn_stream" && e.data.seq === 4)),
  ]);
  const bChunk4 = deltaB.events.find((e) => e.event === "turn_stream" && e.data.seq === 4);
  assert.equal(bChunk4.data.firstSeq, 4);
  assert.equal(bChunk4.data.textDelta, chunk4);

  // Repeating focus on already-focused chat emits no duplicate snapshot
  const prevBCount = deltaB.events.length;
  await reqJson(base, "/api/events/focus", {
    method: "POST",
    body: { clientId: "cli_b", activeChatIds: [chat.id] },
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(deltaB.events.length, prevBCount);

  // Legacy client calling focus must NOT receive delta frames
  await reqJson(base, "/api/events/focus", {
    method: "POST",
    body: { clientId: "cli_leg", activeChatIds: [chat.id] },
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(legacy.events.some((e) => e.event === "member_progress" || e.event === "turn_stream"), false);

  // Focusing chat with no live members sends no extra frames
  const prevCountQuiet = deltaB.events.length;
  await reqJson(base, "/api/events/focus", {
    method: "POST",
    body: { clientId: "cli_b", activeChatIds: [quietChat.id] },
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(deltaB.events.length, prevCountQuiet);
});

test("SSE wildcard-to-explicit focus and direct ?chats= connect both backfill live snapshots with startedAt", async (t) => {
  const dataDir = makeTempDir("wb-admin-init-focus-sync-");
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    chatSessionFactory: makeFakeSessionFactory(),
  });
  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });
  const base = `http://${host}:${port}`;

  const chat = admin.collabChats.createChat({
    title: "建连与wildcard收敛补发测试",
    defaultCwd: dataDir,
  });
  const modMember = chat.members.find((m) => m.role === "moderator");
  const startedAt = Date.now() - 2500;
  const modRt = admin.collabChats._getRuntime(chat.id, modMember.id);
  modRt.busy = true;
  modRt.inTurn = true;
  modRt.startedAt = startedAt;
  modRt.lastActivity = "正在输出协议块";
  modRt.liveWorkLog = [{ id: "wl_1", kind: "tool", toolName: "read_file", state: "done" }];
  modRt.liveStreamingText = "准备交接\n```group-actions\n[{\"type\":\"handoff\",";
  modRt.liveThinkingText = "校验完整围栏";
  modRt.liveStreamSeq = 2;

  const ctrlWild = new AbortController();
  const ctrlDirect = new AbortController();
  t.after(() => {
    ctrlWild.abort();
    ctrlDirect.abort();
  });

  // 1) Match real app.js flow: connect wildcard (?delta=1, no chats=), then POST /api/events/focus
  const wildStream = await openSseStream(`${base}/api/events?delta=1&clientId=cli_wild`, ctrlWild.signal);
  await wildStream.waitFor((evs) => evs.some((e) => e.event === "sse_hello") && evs.some((e) => e.event === "status"));
  assert.equal(wildStream.events.some((e) => e.event === "turn_stream"), false);

  const focusRes = await reqJson(base, "/api/events/focus", {
    method: "POST",
    body: { clientId: "cli_wild", activeChatIds: [chat.id] },
  });
  assert.equal(focusRes.status, 200);
  await wildStream.waitFor(
    (evs) =>
      evs.some((e) => e.event === "member_progress" && e.data.chatId === chat.id) &&
      evs.some((e) => e.event === "turn_stream" && e.data.snapshot === true),
  );
  const wildSnap = wildStream.events.find((e) => e.event === "turn_stream" && e.data.snapshot === true);
  assert.equal(wildSnap.data.firstSeq, 1);
  assert.equal(wildSnap.data.seq, 2);
  assert.equal(wildSnap.data.startedAt, startedAt);
  assert.equal(wildSnap.data.accumulatedText, modRt.liveStreamingText);
  assert.equal(wildSnap.data.accumulatedThinking, "校验完整围栏");
  assert.equal(wildSnap.data.reset, true);

  // Repeating same focus after focusDeclared=true sends no duplicate snapshot
  const wildCountAfterFirst = wildStream.events.length;
  await reqJson(base, "/api/events/focus", {
    method: "POST",
    body: { clientId: "cli_wild", activeChatIds: [chat.id] },
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(wildStream.events.length, wildCountAfterFirst);

  // 2) Buffer chunk 3 right before a fresh direct connect with ?delta=1&chats=<chatId>
  const chunk3 = "\"target\":\"研发\"}]";
  modRt.liveStreamingText += chunk3;
  modRt.liveStreamSeq = 3;
  admin.collabChats._emit("turn_stream", {
    chatId: chat.id,
    memberId: modMember.id,
    seq: 3,
    textDelta: chunk3,
    startedAt,
  });

  const directStream = await openSseStream(
    `${base}/api/events?delta=1&clientId=cli_direct&chats=${encodeURIComponent(chat.id)}`,
    ctrlDirect.signal,
  );
  await Promise.all([
    wildStream.waitFor((evs) => evs.some((e) => e.event === "turn_stream" && e.data.seq === 3 && !e.data.snapshot)),
    directStream.waitFor(
      (evs) =>
        evs.some((e) => e.event === "sse_hello") &&
        evs.some((e) => e.event === "status") &&
        evs.some((e) => e.event === "member_progress" && e.data.chatId === chat.id) &&
        evs.some((e) => e.event === "turn_stream" && e.data.snapshot === true),
    ),
  ]);

  const directStatusIdx = directStream.events.findIndex((e) => e.event === "status");
  const directProgIdx = directStream.events.findIndex((e) => e.event === "member_progress" && e.data.chatId === chat.id);
  const directSnapIdx = directStream.events.findIndex((e) => e.event === "turn_stream" && e.data.snapshot === true);
  assert.ok(directStatusIdx >= 0 && directProgIdx > directStatusIdx && directSnapIdx > directProgIdx);

  const directSnap = directStream.events[directSnapIdx].data;
  assert.equal(directSnap.firstSeq, 1);
  assert.equal(directSnap.seq, 3);
  assert.equal(directSnap.startedAt, startedAt);
  assert.equal(directSnap.accumulatedText, modRt.liveStreamingText);
  assert.equal(directSnap.reset, true);
  assert.equal(directSnap.snapshot, true);

  // Wild client received flushed chunk 3 with startedAt and NO snapshot meant for cli_direct
  const wildChunk3 = wildStream.events.find((e) => e.event === "turn_stream" && e.data.seq === 3 && !e.data.snapshot);
  assert.equal(wildChunk3.data.startedAt, startedAt);
  assert.equal(wildStream.events.filter((e) => e.event === "turn_stream" && e.data.snapshot === true).length, 1);
});
