import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { createAdminServer } from "../src/admin-server.mjs";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import { BOOTSTRAP_CHILD_MODULES, IMMUTABLE_CACHE_CONTROL } from "../src/transport/ui-asset-bundler.mjs";

function makeTempDir(prefix = "wb-wave2-be-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeSessionFactory() {
  let seq = 0;
  return (opts) => {
    const id = `fake-w2-${++seq}`;
    let alive = true;
    return {
      get alive() { return alive; },
      conversationId: opts.resumeConversationId || id,
      async sendTurn() { return { conversation_id: opts.resumeConversationId || id, response: "ok", workLog: [] }; },
      async abortTurn() {},
      close() { alive = false; },
      async closeAndWait() { alive = false; },
    };
  };
}

function httpRequestRaw(base, urlPath, { method = "GET", headers = {}, body = undefined } = {}) {
  const url = new URL(urlPath, base);
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : null;
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          "X-Requested-With": "fetch",
          ...(payload !== null ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const rawBuf = Buffer.concat(chunks);
          const enc = String(res.headers["content-encoding"] || "").toLowerCase();
          let decoded = rawBuf;
          if (enc === "br" && rawBuf.length > 0) decoded = zlib.brotliDecompressSync(rawBuf);
          else if (enc === "gzip" && rawBuf.length > 0) decoded = zlib.gunzipSync(rawBuf);
          const text = decoded.toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch { /* non-JSON */ }
          resolve({ status: res.statusCode, headers: res.headers, rawBuf, text, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test("Wave 2 backend wiring: bundles, ?unbundled=1, tail pagination, worklog API, resource GC, inbox cache, zero-stringify SSE, and flushSync", async () => {
  const rootDir = makeTempDir();
  const usageFlush = { count: 0 };
  const journalFlush = { count: 0 };
  const fakeUsageLedger = {
    record() {},
    recordTurn() {},
    querySummary() { return { ok: true }; },
    queryChatDetail() { return { ok: true }; },
    flushSync() { usageFlush.count++; },
  };
  const fakeDeliveryJournal = {
    record() {},
    flushSync() { journalFlush.count++; },
    close() {},
  };

  // Verify BOOTSTRAP_CHILD_MODULES includes all Wave 1/2 ESM modules
  for (const mod of [
    "modules/stream-markdown-engine.js",
    "modules/timeline-window-controller.js",
    "modules/app-perf-bridge.js",
  ]) {
    assert.ok(BOOTSTRAP_CHILD_MODULES.includes(mod), `missing ${mod} in BOOTSTRAP_CHILD_MODULES`);
  }

  const admin = createAdminServer({
    rootDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    disableBackgroundJobs: true,
    disableQuotaAutoStart: true,
    sessionFactory: makeFakeSessionFactory(),
    usageLedger: fakeUsageLedger,
    deliveryJournal: fakeDeliveryJournal,
    logger: { log() {}, warn() {}, error() {} },
  });

  const info = await admin.start();
  const base = `http://127.0.0.1:${info.port}`;

  try {
    // 1. GET / rewrites to 1 core.css + 1 core.js + lazy-loader + manifest + bootstrap
    const indexRes = await httpRequestRaw(base, "/", { headers: { "Accept-Encoding": "br, gzip" } });
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers["content-encoding"], "br");
    const cssLinks = [...indexRes.text.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
    const scripts = [...indexRes.text.matchAll(/<script[^>]*src="([^"]+)"[^>]*><\/script>/g)].map((m) => m[1]);
    assert.equal(cssLinks.length, 1);
    assert.match(cssLinks[0], /^\/bundle\/core\.css\?v=/);
    assert.equal(scripts.length, 3);
    assert.match(scripts[0], /^\/modules\/bootstrap\.js\?v=/);
    assert.match(scripts[1], /^\/modules\/lazy-loader\.js\?v=/);
    assert.match(scripts[2], /^\/bundle\/core\.js\?v=/);
    assert.ok(indexRes.text.includes("window.__WORKBENCH_LAZY_MANIFEST__="));

    // Warm GET / performs 0 extra stat() calls and supports 304 ETag
    const statCallsBefore = admin.perfRoutes.getStats().bundler.statCalls;
    const indexWarm = await httpRequestRaw(base, "/", { headers: { "If-None-Match": indexRes.headers.etag } });
    assert.equal(indexWarm.status, 304);
    assert.equal(admin.perfRoutes.getStats().bundler.statCalls, statCallsBefore);

    // 2. ?unbundled=1 escape hatch + single-file compatibility
    const unbundled = await httpRequestRaw(base, "/?unbundled=1");
    assert.equal(unbundled.status, 200);
    assert.equal([...unbundled.text.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)].length, 25);
    assert.equal([...unbundled.text.matchAll(/<script[^>]*src="([^"]+)"[^>]*><\/script>/g)].length, 32);
    const singleCss = await httpRequestRaw(base, "/styles.css");
    assert.equal(singleCss.status, 200);

    // 3. /bundle/core.css, /bundle/core.js, /bundle/lazy/inbox.js -> 200 + br + immutable + 304
    const manifestMatch = indexRes.text.match(/window\.__WORKBENCH_LAZY_MANIFEST__=(\{.*?\});<\/script>/s);
    assert.ok(manifestMatch);
    const clientManifest = JSON.parse(manifestMatch[1]);
    for (const bundleUrl of [cssLinks[0], scripts[2], clientManifest.inbox.js]) {
      const r1 = await httpRequestRaw(base, bundleUrl, { headers: { "Accept-Encoding": "br, gzip" } });
      assert.equal(r1.status, 200, bundleUrl);
      assert.equal(r1.headers["content-encoding"], "br", bundleUrl);
      assert.equal(r1.headers["cache-control"], IMMUTABLE_CACHE_CONTROL, bundleUrl);
      assert.ok(r1.headers.etag, bundleUrl);
      const r304 = await httpRequestRaw(base, bundleUrl, { headers: { "If-None-Match": r1.headers.etag } });
      assert.equal(r304.status, 304, bundleUrl);
    }

    // 4. Create a chat with 25 messages + workLog + saved resource file
    const created = admin.collabChats.createChat({ title: "Wave2 压测对话", defaultCwd: rootDir });
    const rawChat = admin.collabChats._getRawChat(created.id);
    for (let i = 1; i <= 25; i++) {
      rawChat.timeline.push({
        id: `m_w2_${i}`,
        kind: "member",
        sender: { memberId: "mem_1", role: "dev", label: "研发" },
        text: `Message body ${i}`,
        ts: Date.now() + i,
        workLog: [
          { id: `wl_${i}_1`, kind: "tool", toolName: "read_file", verb: "读取", target: `src/f_${i}.mjs`, fullOutput: "huge-output-".repeat(20) },
        ],
      });
    }
    const savedRes = admin.resourceManager.saveEvidenceFile(rawChat, {
      name: "proof.png",
      buffer: Buffer.from("fake-image-bytes"),
      title: "proof",
    });
    const chatResDir = path.dirname(savedRes.path);
    assert.equal(fs.existsSync(chatResDir), true);

    // Search projection attaches _sourceRef for WeakMap cache
    const searchRows = admin.collabChats.getRawChatsForSearch();
    const searchHit = searchRows.find((r) => r.id === created.id);
    assert.equal(searchHit._sourceRef, rawChat);

    // 5. GET /api/chats/:id?tail=10&includeWorkLog=0 returns cropped window + ETag 304
    const pagedRes = await httpRequestRaw(base, `/api/chats/${created.id}?tail=10&includeWorkLog=0`, {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    assert.equal(pagedRes.status, 200);
    assert.equal(pagedRes.json.chat.timeline.length, 10);
    assert.equal(pagedRes.json.chat.timelineMeta.hasMoreBefore, true);
    assert.equal(pagedRes.json.chat.timelineMeta.workLogStripped, true);
    assert.equal(pagedRes.json.chat.timeline[9].workLog, undefined);
    assert.equal(pagedRes.json.chat.timeline[9].hasWorkLog, true);
    assert.ok(pagedRes.json.chat.timeline[9].workLogPreview.length > 0);
    const paged304 = await httpRequestRaw(base, `/api/chats/${created.id}?tail=10&includeWorkLog=0`, {
      headers: { "If-None-Match": pagedRes.headers.etag },
    });
    assert.equal(paged304.status, 304);

    // Full GET /api/chats/:id returns all messages + 304 + updates SSE size estimate
    const fullRes = await httpRequestRaw(base, `/api/chats/${created.id}`);
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.json.chat.timeline.length, 26);
    const full304 = await httpRequestRaw(base, `/api/chats/${created.id}`, {
      headers: { "If-None-Match": fullRes.headers.etag },
    });
    assert.equal(full304.status, 304);

    // 6. GET /api/chats/:id/messages/:msgId/worklog returns full workLog (fullOutput stripped) + 304
    const wlRes = await httpRequestRaw(base, `/api/chats/${created.id}/messages/m_w2_25/worklog`);
    assert.equal(wlRes.status, 200);
    assert.equal(wlRes.json.workLogCount, 1);
    assert.equal(wlRes.json.workLog[0].toolName, "read_file");
    assert.equal(wlRes.json.workLog[0].fullOutput, "");
    const wl304 = await httpRequestRaw(base, `/api/chats/${created.id}/messages/m_w2_25/worklog`, {
      headers: { "If-None-Match": wlRes.headers.etag },
    });
    assert.equal(wl304.status, 304);

    // 7. Delta-only SSE client never triggers lazy chat getter / full _formatChatForApi on chat_updated
    const receivedFrames = [];
    admin.sseDeltaBus.registerClient(
      "delta_probe",
      {
        destroyed: false,
        writableEnded: false,
        writableLength: 0,
        once() {},
        off() {},
        removeListener() {},
        write(chunk) { receivedFrames.push(String(chunk)); return true; },
      },
      { activeChatIds: [created.id], supportsDelta: true },
    );
    let getterAccessed = false;
    const lazyEv = {
      chatId: created.id,
      estimatedBytes: 123456,
      legacyOnly: true,
      get chat() {
        getterAccessed = true;
        throw new Error("lazy ev.chat getter must NOT be evaluated for delta-only clients");
      },
    };
    admin.perfRoutes.broadcastChatUpdated(lazyEv, { legacyOnly: true });
    assert.equal(getterAccessed, false);
    assert.equal(receivedFrames.some((f) => f.includes("event: chat_updated")), false);
    admin.sseDeltaBus.unregisterClient("delta_probe");

    // 8. /api/inbox and /api/status hit InboxAggregator cache; /api/inbox/seen builds snapshot only ONCE
    const inbox1 = await httpRequestRaw(base, "/api/inbox");
    assert.equal(inbox1.status, 200);
    const buildsAfterFirst = admin.inboxAggregator.getCacheStats().builds;
    const statusRes = await httpRequestRaw(base, "/api/status");
    assert.equal(statusRes.status, 200);
    const inbox2 = await httpRequestRaw(base, "/api/inbox");
    assert.equal(inbox2.status, 200);
    assert.equal(admin.inboxAggregator.getCacheStats().builds, buildsAfterFirst, "status + repeat inbox should hit cache");
    assert.ok(admin.inboxAggregator.getCacheStats().hits >= 2);

    const seenRes = await httpRequestRaw(base, "/api/inbox/seen", {
      method: "POST",
      body: { chatId: created.id },
    });
    assert.equal(seenRes.status, 200);
    assert.equal(admin.inboxAggregator.getCacheStats().builds, buildsAfterFirst + 1, "mutation must build snapshot exactly once");

    // 9. DELETE /api/chats/:id removes state/resources/<chatId>
    const delRes = await httpRequestRaw(base, `/api/chats/${created.id}`, { method: "DELETE" });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.deleted, true);
    assert.equal(fs.existsSync(chatResDir), false);
  } finally {
    await admin.stop();
  }

  // 10. stop() flushes usageLedger and deliveryJournal synchronously
  assert.equal(usageFlush.count, 1);
  assert.equal(journalFlush.count, 1);
  fs.rmSync(rootDir, { recursive: true, force: true });
});

test("CollabChatManager lazy-loads cold chats as _lazyStub and transparently hydrates on access", () => {
  const rootDir = makeTempDir("wb-w2-lazy-");
  try {
    const m1 = new CollabChatManager({
      rootDir,
      sessionFactory: makeFakeSessionFactory(),
      logger: { log() {}, warn() {}, error() {} },
    });
    const cold = m1.createChat({ title: "Cold Idle Chat", defaultCwd: rootDir });
    const pinned = m1.createChat({ title: "Pinned Hot Chat", defaultCwd: rootDir });
    m1.updateChat(pinned.id, { pinned: true });
    const archived = m1.createChat({ title: "Archived Cold Chat", defaultCwd: rootDir });
    m1.updateChat(archived.id, { status: "archived" });
    m1.chatStore.flushSync();
    m1.stop();

    const m2 = new CollabChatManager({
      rootDir,
      sessionFactory: makeFakeSessionFactory(),
      logger: { log() {}, warn() {}, error() {} },
    });
    try {
      const coldEntry = m2.state.chats.find((c) => c.id === cold.id);
      const archEntry = m2.state.chats.find((c) => c.id === archived.id);
      const pinEntry = m2.state.chats.find((c) => c.id === pinned.id);
      assert.equal(coldEntry._lazyStub, true);
      assert.equal(archEntry._lazyStub, true);
      assert.ok(!pinEntry._lazyStub, "pinned chat should hydrate eagerly");

      // Cold stub remains searchable by message body, member label, and preview WITHOUT hydrating hot LRU
      const searchPass1 = m2.getRawChatsForSearch({ includeArchived: true });
      const coldSearch1 = searchPass1.find((c) => c.id === cold.id);
      assert.ok(coldSearch1.members.length >= 1, "cold chat search must include members");
      assert.ok(coldSearch1.timeline.length >= 1, "cold chat search must include timeline messages");
      assert.ok(coldSearch1.lastMessagePreview?.text?.includes("Cold Idle Chat"));
      assert.equal(m2.state.chats.find((c) => c.id === cold.id)._lazyStub, true, "search must not hydrate cold LRU slot");
      const searchPass2 = m2.getRawChatsForSearch({ includeArchived: true });
      const coldSearch2 = searchPass2.find((c) => c.id === cold.id);
      assert.equal(coldSearch2._sourceRef, coldSearch1._sourceRef, "repeat cold search reuses stable _sourceRef for WeakMap cache");

      // Transparent hydration via getChat
      const hydrated = m2.getChat(cold.id);
      assert.ok(hydrated && !hydrated._lazyStub);
      assert.ok(hydrated.members.length >= 1);
      assert.ok(m2.getLazyLoaderStats().hydrateSyncCount >= 1);

      // getRawActiveChatsForInbox skips archived chats
      const inboxChats = m2.getRawActiveChatsForInbox();
      assert.ok(inboxChats.some((c) => c.id === cold.id));
      assert.ok(!inboxChats.some((c) => c.id === archived.id));
    } finally {
      m2.stop();
    }
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
