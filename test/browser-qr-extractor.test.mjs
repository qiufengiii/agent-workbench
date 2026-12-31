import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createAdminServer } from "../src/admin-server.mjs";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import { BrowserQrCoordinator, buildBrowserQrProbeExpression } from "../src/browser-qr-extractor.mjs";
import { ResourceManager } from "../src/resource-manager.mjs";
import { decodePngBuffer, detectQrInPngBuffer, encodePngBuffer } from "../src/qr-detector.mjs";

function makeQrMatrix(version = 2, seed = 42) {
  const n = 17 + version * 4;
  const m = Array.from({ length: n }, () => new Uint8Array(n));
  const reserved = Array.from({ length: n }, () => new Uint8Array(n));
  const drawFinder = (ox, oy) => {
    for (let dy = -1; dy <= 7; dy++) for (let dx = -1; dx <= 7; dx++) {
      const x = ox + dx, y = oy + dy;
      if (x < 0 || x >= n || y < 0 || y >= n) continue;
      const inBox = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
      m[y][x] = inBox && (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4)) ? 1 : 0;
      reserved[y][x] = 1;
    }
  };
  drawFinder(0, 0); drawFinder(n - 7, 0); drawFinder(0, n - 7);
  for (let i = 8; i < n - 8; i++) {
    m[6][i] = i % 2 === 0 ? 1 : 0; reserved[6][i] = 1;
    m[i][6] = i % 2 === 0 ? 1 : 0; reserved[i][6] = 1;
  }
  if (version >= 2) {
    const ax = n - 7, ay = n - 7;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      m[ay + dy][ax + dx] = Math.abs(dx) === 2 || Math.abs(dy) === 2 || (dx === 0 && dy === 0) ? 1 : 0;
      reserved[ay + dy][ax + dx] = 1;
    }
  }
  let s = seed >>> 0;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if (reserved[y][x]) continue;
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    m[y][x] = (s >>> 31) & 1;
  }
  return m;
}

function makeQrPng(seed = 42, scale = 6, quiet = 4, transparentBg = false) {
  const mat = makeQrMatrix(2, seed);
  const size = (mat.length + quiet * 2) * scale;
  const ch = transparentBg ? 4 : 3;
  const px = new Uint8Array(size * size * ch);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const mx = Math.floor(x / scale) - quiet, my = Math.floor(y / scale) - quiet;
    const dark = mx >= 0 && my >= 0 && mx < mat.length && my < mat.length && mat[my][mx] === 1;
    const o = (y * size + x) * ch;
    px[o] = dark ? 0 : 255; px[o + 1] = dark ? 0 : 255; px[o + 2] = dark ? 0 : 255;
    if (ch === 4) px[o + 3] = dark ? 255 : 0;
  }
  return encodePngBuffer(size, size, px, ch);
}

function makeScreenshotWithQr(seed = 77) {
  const W = 1440, H = 900;
  const px = new Uint8Array(W * H * 3).fill(245);
  const mat = makeQrMatrix(2, seed), scale = 6, ox = 900, oy = 280;
  for (let my = 0; my < mat.length; my++) for (let mx = 0; mx < mat.length; mx++) {
    if (!mat[my][mx]) continue;
    for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) {
      const o = ((oy + my * scale + sy) * W + (ox + mx * scale + sx)) * 3;
      px[o] = 0; px[o + 1] = 0; px[o + 2] = 0;
    }
  }
  return encodePngBuffer(W, H, px, 3);
}

function openSseClient(base, urlPath) {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    let buffer = "";
    const u = new URL(`${base}${urlPath}`);
    const req = http.get({ hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, headers: { Accept: "text/event-stream" } }, (res) => {
      if (res.statusCode !== 200) { reject(new Error(`SSE ${res.statusCode}`)); return; }
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let event = "message";
          const dataLines = [];
          for (const line of raw.split(/\r?\n/)) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) continue;
          let data = dataLines.join("\n");
          try { data = JSON.parse(data); } catch {}
          const item = { event, data };
          events.push(item);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].pred(item)) { const w = waiters.splice(i, 1)[0]; clearTimeout(w.timer); w.resolve(item); }
          }
        }
      });
      resolve({
        events,
        waitFor(pred, ms = 3000) {
          const hit = events.find(pred);
          if (hit) return Promise.resolve(hit);
          return new Promise((ok, fail) => {
            const timer = setTimeout(() => fail(new Error(`SSE timeout waiting for event`)), ms);
            waiters.push({ pred, resolve: ok, timer });
          });
        },
        close() {
          for (const w of waiters.splice(0)) clearTimeout(w.timer);
          try { res.destroy(); } catch {}
          try { req.destroy(); } catch {}
        },
      });
    });
    req.on("error", reject);
  });
}

async function waitFor(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = pred();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("waitFor timeout");
}

test("buildBrowserQrProbeExpression compiles cleanly and returns empty result without DOM", () => {
  const expr = buildBrowserQrProbeExpression();
  assert.equal(typeof expr, "string");
  const res = new Function(`return (${expr})`)();
  assert.equal(res.ok, true);
  assert.equal(res.found, false);
  assert.equal(res.needsScreenshotCrop, false);
});

test("BrowserQrCoordinator handles watch start, refresh in place, and terminal clear", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bqr-watch-"));
  try {
    const rm = new ResourceManager({ rootDir: dir });
    const chat = { id: "chat_w", defaultCwd: dir, members: [], timeline: [], resources: [] };
    const qr1 = makeQrPng(11, 6, 4);
    const qr2 = makeQrPng(22, 6, 4);
    let activePng = qr1;
    let activeHash = "hash_v1";
    const events = [];

    const bridge = {
      getSummary: () => ({ activeForegroundTabId: "fg-1", activeBackgroundTabId: "" }),
      async dispatchCommand(_cid, opts) {
        assert.equal(opts.action, "eval");
        assert.equal(opts.silent, true);
        return {
          tabId: "fg-1",
          value: {
            ok: true, found: true, kind: "canvas",
            pageUrl: "https://login.example.com/qr", pageTitle: "扫码登录",
            hintText: "请使用手机扫码登录", hash: activeHash,
            dataUrl: `data:image/png;base64,${activePng.toString("base64")}`,
          },
        };
      },
    };

    const coord = new BrowserQrCoordinator({
      browserBridge: bridge, resourceManager: rm, getChat: () => chat,
      onEvent: (type, payload) => events.push({ type, payload }),
      watchInitialDelayMs: 0, watchInitialRetryMs: 40, watchPollIntervalMs: 90,
    });
    try {
      coord.handleWatchUpdated({ phase: "started", chatId: "chat_w", watch: { id: "w1", chatId: "chat_w", target: "foreground", tabId: "fg-1", reason: "等待扫码" } });
      await waitFor(() => events.find((e) => e.payload.phase === "detected"));
      assert.equal(coord.listActiveQrs("chat_w").length, 1);
      assert.equal(chat.resources.length, 1);
      const firstId = chat.resources[0].id;
      const firstPath = chat.resources[0].path;
      assert.equal(chat.resources[0].meta.qrSource, "browser");
      assert.equal(chat.resources[0].meta.active, true);
      assert.equal(chat.resources[0].meta.watchId, "w1");
      assert.equal(chat.resources[0].meta.isQrCode, true);
      assert.equal(chat.resources[0].meta.hasQrCode, true);
      assert.equal(chat.resources[0].meta.qrCropUrl, `/api/chats/chat_w/resources/${firstId}/qr-image?v=hash_v1`);
      const detEv = events.find((e) => e.payload.phase === "detected");
      assert.equal(detEv.payload.qr.imageUrl, `/api/chats/chat_w/resources/${firstId}/qr-image?v=hash_v1`);

      // Refresh QR hash -> updated in place (same file, same resource ID, no duplicates, new ?v= cache buster)
      activePng = qr2; activeHash = "hash_v2";
      const updEv = await waitFor(() => events.find((e) => e.payload.phase === "updated"));
      assert.equal(chat.resources.length, 1);
      assert.equal(chat.resources[0].id, firstId);
      assert.equal(chat.resources[0].path, firstPath);
      assert.equal(chat.resources[0].meta.qrCropUrl, `/api/chats/chat_w/resources/${firstId}/qr-image?v=hash_v2`);
      assert.equal(updEv.payload.qr.imageUrl, `/api/chats/chat_w/resources/${firstId}/qr-image?v=hash_v2`);
      assert.notEqual(updEv.payload.qr.imageUrl, detEv.payload.qr.imageUrl);

      // Watch triggered -> cleared
      coord.handleWatchUpdated({ phase: "triggered", chatId: "chat_w", watch: { id: "w1", chatId: "chat_w" } });
      assert.equal(coord.listActiveQrs("chat_w").length, 0);
      assert.equal(chat.resources[0].meta.active, false);
      assert.equal(events.at(-1).payload.phase, "cleared");
    } finally {
      coord.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BrowserQrCoordinator supports telemetry Tier2 screenshot crop (fg & bg), nav-away clear, tab close, and dismiss", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bqr-tel-"));
  try {
    const rm = new ResourceManager({ rootDir: dir });
    const chat = { id: "chat_t", defaultCwd: dir, members: [], timeline: [], resources: [] };
    const shotBuf = makeScreenshotWithQr(99);
    const events = [];
    let probeCalls = 0;

    const bridge = {
      getSummary: () => ({ activeForegroundTabId: "", activeBackgroundTabId: "bg-1" }),
      async dispatchCommand(_cid, opts) {
        assert.equal(opts.silent, true);
        if (opts.action === "eval") {
          probeCalls++;
          return {
            tabId: "bg-1",
            value: {
              ok: true, found: false, needsScreenshotCrop: true,
              pageUrl: "https://sso.example.com/auth", pageTitle: "SSO",
              candidates: [{ kind: "iframe", rect: { x: 890, y: 270, width: 170, height: 170 }, dpr: 1, vw: 1440, vh: 900, hintText: "0Pass 扫码" }],
            },
          };
        }
        return { dataBase64: shotBuf.toString("base64") };
      },
    };

    const coord = new BrowserQrCoordinator({
      browserBridge: bridge, resourceManager: rm, getChat: () => chat,
      onEvent: (type, payload) => events.push({ type, payload }),
      telemetryDebounceMs: 30, urlCooldownMs: 5000,
    });
    try {
      coord.handleTelemetryEvent({ chatId: "chat_t", source: "background", tabId: "bg-1", backgroundTabs: [{ tabId: "bg-1", url: "https://sso.example.com/auth", loading: false }] });
      await waitFor(() => events.find((e) => e.payload.phase === "detected"));
      const qr = coord.listActiveQrs("chat_t")[0];
      assert.equal(qr.target, "background");
      assert.equal(qr.tabId, "bg-1");
      assert.equal(qr.hintText, "0Pass 扫码");
      const savedBytes = fs.readFileSync(chat.resources[0].path);
      assert.equal(detectQrInPngBuffer(savedBytes).found, true);

      // Manual dismiss prevents re-scan on same URL until forced or navigated
      const dismissed = coord.dismissQr("chat_t", qr.key);
      assert.equal(dismissed.cleared, true);
      assert.equal(coord.listActiveQrs("chat_t").length, 0);
      const callsBefore = probeCalls;
      coord.handleTelemetryEvent({ chatId: "chat_t", source: "background", tabId: "bg-1", backgroundTabs: [{ tabId: "bg-1", url: "https://sso.example.com/auth", loading: false }] });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(probeCalls, callsBefore);

      // Manual force scan brings it back
      const rescanned = await coord.scanTab("chat_t", { target: "background", tabId: "bg-1", force: true });
      assert.ok(rescanned);
      assert.equal(coord.listActiveQrs("chat_t").length, 1);

      // Navigating away clears QR
      coord.handleTelemetryEvent({ chatId: "chat_t", source: "background", tabId: "bg-1", backgroundTabs: [{ tabId: "bg-1", url: "https://sso.example.com/home", loading: true }] });
      assert.equal(coord.listActiveQrs("chat_t").length, 0);

      // Tab close clears active QR too
      await coord.scanTab("chat_t", { target: "background", tabId: "bg-1", force: true });
      assert.equal(coord.listActiveQrs("chat_t").length, 1);
      coord.handleTabClosed("chat_t", "bg-1", "background");
      assert.equal(coord.listActiveQrs("chat_t").length, 0);
    } finally {
      coord.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("admin-server exposes browser QR REST routes, activeBrowserQrs, qr-image endpoint, and SSE", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bqr-admin-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const embeddedShot = makeScreenshotWithQr(33);
  const transQr = makeQrPng(44, 6, 3, true);
  let cmdSeq = 0;

  const admin = createAdminServer({
    rootDir: tmpDir, port: 0, autoStartBridge: false, autoStartMrPolling: false,
    chatSessionFactory: () => ({ get alive() { return true; }, conversationId: `c-${++cmdSeq}`, async sendTurn() { return { conversation_id: `c-${cmdSeq}`, response: "ok", workLog: [] }; }, async abortTurn() {}, close() {}, async closeAndWait() {} }),
  });
  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;
  t.after(() => admin.stop());

  const unbundledHtml = await (await fetch(`${base}/?unbundled=1`)).text();
  assert.match(unbundledHtml, /href="\/modules\/chat-inline-media\.css\?v=\d+"/);
  assert.match(unbundledHtml, /src="\/modules\/chat-inline-media\.js\?v=\d+"/);

  const createResp = await fetch(`${base}/api/chats`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
    body: JSON.stringify({ title: "QR测试", defaultCwd: tmpDir }),
  });
  const created = await createResp.json();
  const chatId = created.chat.id;
  assert.deepEqual(created.chat.activeBrowserQrs, []);

  // Stub browserBridge dispatchCommand to return QR probe & screenshot
  admin.browserBridge.dispatchCommand = async (_cid, opts) => {
    if (opts.action === "eval") {
      return { tabId: "fg-1", value: { ok: true, found: true, kind: "img", pageUrl: "https://wx.example.com/login", pageTitle: "微信扫码", hintText: "微信扫码", hash: "wx1", dataUrl: `data:image/png;base64,${transQr.toString("base64")}` } };
    }
    if (opts.action === "screenshot") {
      return { url: "https://wx.example.com/page", title: "登录页", dataBase64: embeddedShot.toString("base64") };
    }
    return {};
  };

  const sse = await openSseClient(base, "/api/events");
  t.after(() => sse.close());

  // 1. POST /browser/qrs/scan
  const scanRes = await (await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/browser/qrs/scan`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
    body: JSON.stringify({ target: "foreground", tabId: "fg-1" }),
  })).json();
  assert.equal(scanRes.ok, true);
  assert.ok(scanRes.qr);
  assert.equal(scanRes.qrs.length, 1);

  const detEv = await sse.waitFor((e) => e.event === "browser_qr_updated" && e.data?.phase === "detected");
  assert.equal(detEv.data.chatId, chatId);
  assert.equal(detEv.data.activeQrs.length, 1);

  // 2. GET /api/chats/:chatId includes activeBrowserQrs
  const chatRes = await (await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}`)).json();
  assert.equal(chatRes.chat.activeBrowserQrs.length, 1);

  // 3. GET /api/chats/:chatId/browser/qrs
  const listRes = await (await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/browser/qrs`)).json();
  assert.equal(listRes.ok, true);
  assert.equal(listRes.qrs.length, 1);

  // 4. GET /api/chats/:chatId/resources/:rid/qr-image returns white-backed cropped PNG
  const qrImgResp = await fetch(`${base}${scanRes.qr.imageUrl}`);
  assert.equal(qrImgResp.status, 200);
  assert.equal(qrImgResp.headers.get("content-type"), "image/png");
  const cacheControl = String(qrImgResp.headers.get("cache-control") || "").toLowerCase();
  assert.match(cacheControl, /private/);
  assert.match(cacheControl, /no-cache/);
  assert.match(cacheControl, /no-store/);
  assert.match(scanRes.qr.imageUrl, /\/qr-image\?v=/);
  const qrImgBuf = Buffer.from(await qrImgResp.arrayBuffer());
  const decQr = decodePngBuffer(qrImgBuf);
  assert.ok(decQr.width >= 240 && decQr.height >= 240);
  assert.equal(decQr.rgb[0], 255);
  assert.equal(decQr.rgb[1], 255);
  assert.equal(decQr.rgb[2], 255);

  // 5. POST /browser/command screenshot auto-detects embedded QR metadata and serves cropped /qr-image
  const shotCmd = await (await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/browser/command`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
    body: JSON.stringify({ action: "screenshot", target: "foreground", tabId: "fg-1" }),
  })).json();
  assert.equal(shotCmd.ok, true);
  assert.equal(shotCmd.result.hasQrCode, true);
  assert.ok(shotCmd.result.qrCropUrl.endsWith("/qr-image"));
  const cropResp = await fetch(`${base}${shotCmd.result.qrCropUrl}`);
  assert.equal(cropResp.status, 200);
  const cropBuf = Buffer.from(await cropResp.arrayBuffer());
  const cropDet = detectQrInPngBuffer(cropBuf);
  assert.equal(cropDet.found, true);
  assert.ok(cropDet.coverageRatio > 0.35);

  // 6. DELETE /api/chats/:chatId/browser/qrs/:qrKey
  const delRes = await (await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/browser/qrs/${encodeURIComponent(scanRes.qr.key)}`, {
    method: "DELETE", headers: { "X-Requested-With": "fetch" },
  })).json();
  assert.equal(delRes.ok, true);
  assert.equal(delRes.cleared, true);
  assert.equal(delRes.qrs.length, 0);
  await sse.waitFor((e) => e.event === "browser_qr_updated" && e.data?.phase === "cleared");
});

test("CollabChatManager wires options.browserQrExtractor into deps and exposes activeBrowserQrs in getChat", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bqr-ccm-"));
  try {
    const sampleQr = { key: "bqr_fg_1", chatId: "", resourceId: "res_1", imageUrl: "/api/chats/c/resources/res_1/qr-image?v=abc", target: "foreground", tabId: "fg-1" };
    const fakeExtractor = {
      listActiveQrs(cid) { return [{ ...sampleQr, chatId: cid }]; },
    };
    const mgr = new CollabChatManager({
      rootDir: tmpDir,
      statePath: "state/chats.json",
      browserQrExtractor: fakeExtractor,
    });
    assert.equal(mgr.deps.browserQrExtractor, fakeExtractor);
    const created = mgr.createChat({ title: "水合测试", defaultCwd: tmpDir });
    const full = mgr.getChat(created.id);
    assert.equal(full.activeBrowserQrs.length, 1);
    assert.equal(full.activeBrowserQrs[0].key, "bqr_fg_1");
    assert.equal(full.activeBrowserQrs[0].chatId, created.id);
    assert.equal(full.activeBrowserQrs[0].imageUrl, sampleQr.imageUrl);
    const summary = mgr.getChat(created.id, { includeTimeline: false });
    assert.equal(summary.activeBrowserQrs.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("scanTab triggers Tier 2 screenshot fallback on force, QR watchReason, and login URL/title even when needsScreenshotCrop is false", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bqr-t2-fallback-"));
  try {
    const rm = new ResourceManager({ rootDir: dir });
    const chat = { id: "chat_t2", defaultCwd: dir, members: [], timeline: [], resources: [] };
    const shotBuf = makeScreenshotWithQr(55);
    let shotCalls = 0;
    let probeMeta = { pageUrl: "https://docs.example.com/guide", pageTitle: "帮助文档" };

    const bridge = {
      getSummary: () => ({ activeForegroundTabId: "fg-1", activeBackgroundTabId: "" }),
      async dispatchCommand(_cid, opts) {
        if (opts.action === "eval") {
          return { tabId: "fg-1", value: { ok: true, found: false, needsScreenshotCrop: false, candidates: [], ...probeMeta } };
        }
        shotCalls++;
        return { dataBase64: shotBuf.toString("base64") };
      },
    };
    const coord = new BrowserQrCoordinator({ browserBridge: bridge, resourceManager: rm, getChat: () => chat, watchInitialDelayMs: 60000, watchInitialRetryMs: 60000, watchPollIntervalMs: 60000 });
    try {
      // Negative: plain docs page without force or watch -> NO screenshot call
      const neg = await coord.scanTab("chat_t2", { target: "foreground", tabId: "fg-1" });
      assert.equal(neg, null);
      assert.equal(shotCalls, 0);

      // 1. force: true (manual refresh)
      const byForce = await coord.scanTab("chat_t2", { target: "foreground", tabId: "fg-1", force: true });
      assert.ok(byForce);
      assert.equal(shotCalls, 1);
      assert.match(byForce.imageUrl, /\/qr-image\?v=/);

      // 2. watchId + QR/login watchReason on non-login URL
      coord.handleWatchUpdated({ phase: "started", chatId: "chat_t2", watch: { id: "w_qr", chatId: "chat_t2", target: "foreground", tabId: "fg-1", reason: "等待用户完成扫码登录" } });
      const byWatch = await coord.scanTab("chat_t2", { target: "foreground", tabId: "fg-1", watchId: "w_qr", watchReason: "等待用户完成扫码登录" });
      assert.ok(byWatch);
      assert.equal(shotCalls, 2);
      coord.handleWatchUpdated({ phase: "cancelled", chatId: "chat_t2", watch: { id: "w_qr", chatId: "chat_t2" } });

      // 3. Login/SSO URL hint with force: false and no watch
      const beforeUrlCalls = shotCalls;
      probeMeta = { pageUrl: "https://sso.example.com/oauth/authorize", pageTitle: "统一认证" };
      const byUrl = await coord.scanTab("chat_t2", { target: "foreground", tabId: "fg-1" });
      assert.ok(byUrl);
      assert.equal(shotCalls, beforeUrlCalls + 1);
    } finally {
      coord.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
