import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createAdminServer } from "../src/admin-server.mjs";

function makeTempDir(prefix = "wb-browser-watch-int-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeSessionFactory(onTurn) {
  let seq = 0;
  return (opts) => {
    const id = `fake-bw-conv-${++seq}`;
    let alive = true;
    return {
      get alive() {
        return alive;
      },
      conversationId: opts.resumeConversationId || id,
      async sendTurn(prompt) {
        const res = onTurn ? await onTurn({ ...opts, prompt }) : "已处理";
        return typeof res === "string"
          ? { conversation_id: opts.resumeConversationId || id, response: res, workLog: [] }
          : { conversation_id: opts.resumeConversationId || id, workLog: [], ...res };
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
  } catch {}
  return { status: resp.status, text, json };
}

function openSseClient(base, urlPath) {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    let buffer = "";

    const url = new URL(`${base}${urlPath}`);
    const req = http.get(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        headers: { Accept: "text/event-stream" },
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`SSE ${urlPath} failed with status ${res.statusCode}`));
          return;
        }
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const raw = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            let eventName = "message";
            const dataLines = [];
            for (const line of raw.split(/\r?\n/)) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length === 0) continue;
            let data = dataLines.join("\n");
            try {
              data = JSON.parse(data);
            } catch {}
            const item = { event: eventName, data };
            events.push(item);
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i].pred(item)) {
                const w = waiters.splice(i, 1)[0];
                clearTimeout(w.timer);
                w.resolve(item);
              }
            }
          }
        });

        resolve({
          events,
          waitFor(pred, timeoutMs = 4000) {
            const hit = events.find(pred);
            if (hit) return Promise.resolve(hit);
            return new Promise((resWait, rejWait) => {
              const timer = setTimeout(() => {
                const pos = waiters.findIndex((w) => w.resolve === resWait);
                if (pos >= 0) waiters.splice(pos, 1);
                rejWait(new Error(`Timed out waiting for SSE event on ${urlPath}`));
              }, timeoutMs);
              waiters.push({ pred, resolve: resWait, timer });
            });
          },
          close() {
            for (const w of waiters.splice(0, waiters.length)) {
              clearTimeout(w.timer);
            }
            try {
              res.destroy();
            } catch {}
            try {
              req.destroy();
            } catch {}
          },
        });
      },
    );
    req.on("error", reject);
  });
}

async function waitUntil(pred, timeoutMs = 4000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("waitUntil timed out");
}

describe("browser-watch end-to-end integration", () => {
  it("supports full REST watch CRUD, cross-chat 404 guards, manual resume, and activeBrowserWatches exposure", async (t) => {
    const tmpDir = makeTempDir();
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const turnLog = [];
    const admin = createAdminServer({
      rootDir: tmpDir,
      port: 0,
      autoStartBridge: false,
      autoStartMrPolling: false,
      takeOverStandalone: false,
      notifyMacOs: false,
      disableAutomationAutoStart: true,
      chatSessionFactory: makeFakeSessionFactory(({ prompt, env }) => {
        turnLog.push({ prompt, env });
        return { response: "收到并继续后续操作", workLog: [] };
      }),
    });

    const { host, port } = await admin.start();
    t.after(async () => {
      await admin.stop();
    });
    const base = `http://${host}:${port}`;

    const chatA = admin.collabChats.createChat({ title: "Watch Chat A" });
    const chatB = admin.collabChats.createChat({ title: "Watch Chat B" });
    const modA = chatA.members.find((m) => m.role === "moderator");

    // 0. Static UI assets carry ?v=<mtime> in GET / HTML and serve HTTP 200
    const indexRes = await fetch(`${base}/?unbundled=1`);
    assert.equal(indexRes.status, 200);
    const indexHtml = await indexRes.text();
    assert.match(indexHtml, /href="\/browser-watch-ui\.css\?v=\d+"/);
    assert.match(indexHtml, /src="\/browser-watch-ui\.js\?v=\d+"/);
    const cssRes = await fetch(`${base}/browser-watch-ui.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") || "", /text\/css/);
    const jsRes = await fetch(`${base}/browser-watch-ui.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") || "", /javascript/);

    // 1. Initial list empty
    const list0 = await reqJson(base, `/api/chats/${chatA.id}/browser/watches`);
    assert.equal(list0.status, 200);
    assert.equal(list0.json.ok, true);
    assert.deepEqual(list0.json.watches, []);

    // 2. Invalid urlMatches returns 400
    const badCreate = await reqJson(base, `/api/chats/${chatA.id}/browser/watches`, {
      method: "POST",
      body: { urlMatches: "[invalid-regex" },
    });
    assert.equal(badCreate.status, 400);
    assert.equal(badCreate.json.ok, false);

    // 3. Create watch without memberId -> defaults to chat moderator
    const created = await reqJson(base, `/api/chats/${chatA.id}/browser/watches`, {
      method: "POST",
      body: {
        reason: "等待用户完成扫码登录",
        until: { urlNotContains: ["/login"], selector: [".dashboard"] },
        matchMode: "all",
        resumePrompt: "登录完成后继续导出数据",
        pollIntervalMs: 5000,
      },
    });
    assert.equal(created.status, 200);
    assert.equal(created.json.ok, true);
    assert.equal(created.json.watch.chatId, chatA.id);
    assert.equal(created.json.watch.memberId, modA.id);
    assert.equal(created.json.watch.memberLabel, modA.label);
    assert.equal(created.json.watches.length, 1);

    const watchId = created.json.watch.id;

    // 4. _formatChatForApi exposes activeBrowserWatches in both summary & full API responses
    const fullChat = admin.collabChats.getChat(chatA.id);
    assert.equal(fullChat.activeBrowserWatches.length, 1);
    assert.equal(fullChat.activeBrowserWatches[0].id, watchId);
    const summaryChats = admin.collabChats.listChats({ includeTimeline: false });
    const summaryA = summaryChats.find((c) => c.id === chatA.id);
    assert.equal(summaryA.activeBrowserWatches.length, 1);
    assert.equal(summaryA.activeBrowserWatches[0].id, watchId);

    // 5. Cross-chatId 404 guards on DELETE and POST .../resume
    const crossDel = await reqJson(base, `/api/chats/${chatB.id}/browser/watches/${watchId}`, {
      method: "DELETE",
    });
    assert.equal(crossDel.status, 404);
    assert.equal(admin.browserWatcher.listWatches(chatA.id).length, 1);

    const crossResume = await reqJson(base, `/api/chats/${chatB.id}/browser/watches/${watchId}/resume`, {
      method: "POST",
    });
    assert.equal(crossResume.status, 404);
    assert.equal(admin.browserWatcher.listWatches(chatA.id).length, 1);

    // 6. Manual resume succeeds, clears active watch, appends system timeline, and wakes moderator
    const resumed = await reqJson(base, `/api/chats/${chatA.id}/browser/watches/${watchId}/resume`, {
      method: "POST",
    });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.ok, true);
    assert.equal(resumed.json.resumed, true);
    assert.equal(resumed.json.watch.status, "resumed_manual");
    assert.deepEqual(resumed.json.watches, []);

    await waitUntil(() => turnLog.length >= 1);
    assert.match(turnLog[0].prompt, /用户手动触发续跑/);
    assert.match(turnLog[0].prompt, /登录完成后继续导出数据/);
    // Also verify mandatory watch discipline, protocol & WORKBENCH_MEMBER_ID env injection
    assert.match(turnLog[0].prompt, /人工操作卡点实时监测纪律/);
    assert.match(turnLog[0].prompt, /"type":"browser_watch"/);
    assert.match(turnLog[0].prompt, /"type":"browser_watch_cancel"/);
    assert.equal(turnLog[0].env?.WORKBENCH_MEMBER_ID, modA.id);

    const updatedA = admin.collabChats.getChat(chatA.id);
    assert.ok(
      updatedA.timeline.some(
        (m) => m.kind === "system" && m.meta?.eventType === "browser_watch_triggered" && m.meta?.manual === true,
      ),
    );

    // 7. Create three watches across different members, verify DELETE ?memberId isolates strictly to target member
    const c1 = await reqJson(base, `/api/chats/${chatA.id}/browser/watches`, {
      method: "POST",
      body: { memberId: modA.id, reason: "w1", pollIntervalMs: 5000 },
    });
    const c2 = await reqJson(base, `/api/chats/${chatA.id}/browser/watches`, {
      method: "POST",
      body: { memberId: "mem_extra", memberLabel: "研发", reason: "w2", pollIntervalMs: 5000 },
    });
    const c3 = await reqJson(base, `/api/chats/${chatA.id}/browser/watches`, {
      method: "POST",
      body: { memberId: "mem_qa", memberLabel: "测试", reason: "w3", pollIntervalMs: 5000 },
    });
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    assert.equal(c3.status, 200);

    const delFiltered = await reqJson(
      base,
      `/api/chats/${chatA.id}/browser/watches?memberId=${encodeURIComponent("mem_extra")}`,
      { method: "DELETE" },
    );
    assert.equal(delFiltered.status, 200);
    assert.equal(delFiltered.json.cancelledCount, 1);
    assert.equal(delFiltered.json.watches.length, 2);
    assert.deepEqual(
      delFiltered.json.watches.map((w) => w.memberId).sort(),
      [modA.id, "mem_qa"].sort(),
    );

    const delSingle = await reqJson(base, `/api/chats/${chatA.id}/browser/watches/${c1.json.watch.id}`, {
      method: "DELETE",
    });
    assert.equal(delSingle.status, 200);
    assert.equal(delSingle.json.cancelled, true);
    assert.equal(delSingle.json.watches.length, 1);
    assert.equal(delSingle.json.watches[0].id, c3.json.watch.id);

    const delAll = await reqJson(base, `/api/chats/${chatA.id}/browser/watches`, { method: "DELETE" });
    assert.equal(delAll.status, 200);
    assert.equal(delAll.json.cancelledCount, 1);
    assert.deepEqual(delAll.json.watches, []);
  });

  it("maps /api/preview-proxy/<serverId> URLs to logical preview URLs in admin-server and safely falls back for unknown serverIds", async (t) => {
    const tmpDir = makeTempDir();
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const prompts = [];
    const admin = createAdminServer({
      rootDir: tmpDir,
      port: 0,
      autoStartBridge: false,
      autoStartMrPolling: false,
      takeOverStandalone: false,
      notifyMacOs: false,
      disableAutomationAutoStart: true,
      chatSessionFactory: makeFakeSessionFactory(({ prompt }) => {
        prompts.push(prompt);
        return { response: "已收到逻辑 URL 唤醒", workLog: [] };
      }),
    });

    const { host, port } = await admin.start();
    t.after(async () => {
      await admin.stop();
    });
    const base = `http://${host}:${port}`;

    const uiSse = await openSseClient(base, "/api/events");
    const nativeSse = await openSseClient(base, "/api/native-browser/events");
    t.after(() => {
      uiSse.close();
      nativeSse.close();
    });
    await uiSse.waitFor((e) => e.event === "status");
    await nativeSse.waitFor((e) => e.event === "ready");

    const chat = admin.collabChats.createChat({ title: "Proxy Logical URL Chat" });
    const mod = chat.members.find((m) => m.role === "moderator");

    // Register a mock preview server record in resourceManager
    admin.resourceManager._servers.set("srv_1", {
      id: "srv_1",
      chatId: chat.id,
      cwd: tmpDir,
      mode: "bind-port",
      command: "",
      label: "QA Preview",
      port: 4321,
      gatewayPort: 0,
      domain: "qa.localhost",
      url: "http://127.0.0.1:4321",
      localUrl: "http://127.0.0.1:4321",
      portlessAlias: "",
      portlessActive: false,
      status: "running",
      child: null,
      startedAt: Date.now(),
      stoppedAt: 0,
      exitCode: null,
      error: "",
      logs: [],
    });

    // Direct check: unknown serverId falls back safely to original rawUrl
    assert.equal(
      admin.browserWatcher.resolveLogicalUrl("http://127.0.0.1:53329/api/preview-proxy/srv_missing/page?x=1#h", chat.id),
      "http://127.0.0.1:53329/api/preview-proxy/srv_missing/page?x=1#h",
    );
    assert.equal(
      admin.browserWatcher.resolveLogicalUrl("http://127.0.0.1:53329/api/preview-proxy/srv_1/dashboard?a=1#tab", chat.id),
      "https://qa.localhost/dashboard?a=1#tab",
    );

    // Create watch with logical baselineUrl https://qa.localhost/
    const created = await reqJson(base, `/api/chats/${chat.id}/browser/watches`, {
      method: "POST",
      body: {
        memberId: mod.id,
        tabId: "bg-1",
        baselineUrl: "https://qa.localhost/",
        reason: "等待登录进入控制台",
        until: { urlChanged: true, urlContains: ["/dashboard"] },
        matchMode: "all",
        pollIntervalMs: 500,
      },
    });
    assert.equal(created.status, 200);
    assert.equal(created.json.watch.baselineUrl, "https://qa.localhost/");

    // Probe 1 returns proxy root URL -> maps to https://qa.localhost/ == baselineUrl -> must NOT trigger
    const cmd1 = await nativeSse.waitFor(
      (e) => e.event === "browser_cmd" && e.data?.chatId === chat.id && e.data?.action === "eval",
    );
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: cmd1.data.cmdId,
        ok: true,
        target: "background",
        tabId: "bg-1",
        result: {
          value: {
            url: `http://127.0.0.1:${port}/api/preview-proxy/srv_1/`,
            title: "Login",
            readyState: "complete",
            selectorVisibleMap: {},
            textMatchMap: {},
            jsResult: null,
            jsError: "",
            textPreview: "Please sign in",
          },
        },
      },
    });
    assert.equal(admin.browserWatcher.listWatches(chat.id).length, 1);

    // Probe 2 returns proxy dashboard URL -> maps to https://qa.localhost/dashboard?a=1#tab -> triggers!
    const cmd2 = await nativeSse.waitFor(
      (e) =>
        e.event === "browser_cmd" &&
        e.data?.chatId === chat.id &&
        e.data?.action === "eval" &&
        e.data?.cmdId !== cmd1.data.cmdId,
    );
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: cmd2.data.cmdId,
        ok: true,
        target: "background",
        tabId: "bg-1",
        result: {
          value: {
            url: `http://127.0.0.1:${port}/api/preview-proxy/srv_1/dashboard?a=1#tab`,
            title: "Dashboard",
            readyState: "complete",
            selectorVisibleMap: {},
            textMatchMap: {},
            jsResult: null,
            jsError: "",
            textPreview: "控制台主页",
          },
        },
      },
    });

    const trigEv = await uiSse.waitFor(
      (e) => e.event === "browser_watch_updated" && e.data?.phase === "triggered" && e.data?.chatId === chat.id,
    );
    assert.equal(trigEv.data.matchInfo.url, "https://qa.localhost/dashboard?a=1#tab");

    await waitUntil(() => prompts.length >= 1);
    assert.match(prompts[0], /https:\/\/qa\.localhost\/dashboard\?a=1#tab/);
    assert.doesNotMatch(prompts[0], /\/api\/preview-proxy\//);
  });

  it("runs browser_watch & browser_watch_cancel group-actions, silent probes with zero native activity noise, and auto-resumes member", async (t) => {
    const tmpDir = makeTempDir();
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const prompts = [];
    let turnCount = 0;

    const admin = createAdminServer({
      rootDir: tmpDir,
      port: 0,
      autoStartBridge: false,
      autoStartMrPolling: false,
      takeOverStandalone: false,
      notifyMacOs: false,
      disableAutomationAutoStart: true,
      chatSessionFactory: makeFakeSessionFactory(({ prompt }) => {
        turnCount += 1;
        prompts.push(prompt);
        if (turnCount === 1) {
          return {
            response: [
              "请在右侧浏览器扫码完成登录，无需回复，我已在后台实时监测，你完成后会自动继续。",
              "```group-actions",
              JSON.stringify([
                {
                  type: "browser_watch",
                  target: "background",
                  tabId: "bg-1",
                  bringToFront: true,
                  reason: "等待用户完成扫码登录",
                  until: { selector: [".dashboard"], urlNotContains: ["/login"] },
                  matchMode: "all",
                  resumePrompt: "扫码成功后读取页面报表并汇总",
                  pollIntervalMs: 500,
                },
              ]),
              "```",
            ].join("\n"),
            workLog: [],
          };
        }
        if (turnCount === 2) {
          // Turn 2 triggered by browser_watch: create another watch and immediately cancel via browser_watch_cancel in turn 3
          return { response: "已收到自动唤醒并完成报表读取。", workLog: [] };
        }
        return {
          response: [
            "取消当前监测。",
            "```group-actions",
            JSON.stringify([{ type: "browser_watch_cancel", reason: "不再需要等待" }]),
            "```",
          ].join("\n"),
          workLog: [],
        };
      }),
    });

    const { host, port } = await admin.start();
    t.after(async () => {
      await admin.stop();
    });
    const base = `http://${host}:${port}`;

    const uiSse = await openSseClient(base, "/api/events");
    const nativeSse = await openSseClient(base, "/api/native-browser/events");
    t.after(() => {
      uiSse.close();
      nativeSse.close();
    });
    await uiSse.waitFor((e) => e.event === "status");
    await nativeSse.waitFor((e) => e.event === "ready");

    const chat = admin.collabChats.createChat({ title: "Group Action Watch Chat" });
    admin.browserBridge.ingestTelemetry(chat.id, {
      source: "background",
      tabId: "bg-1",
      navState: { url: "https://sso.example.com/login", title: "Login", loading: false },
    });

    // Trigger turn 1 which emits `browser_watch` group-action
    await admin.collabChats.sendOwnerMessage(chat.id, "帮我登录后台并导出报表");

    // 1. UI SSE receives `browser_watch_updated` with phase=started and bringToFront=true
    const startedEv = await uiSse.waitFor(
      (e) => e.event === "browser_watch_updated" && e.data?.phase === "started" && e.data?.chatId === chat.id,
    );
    assert.equal(startedEv.data.bringToFront, true);
    assert.equal(startedEv.data.watch.tabId, "bg-1");

    // 2. Native SSE receives silent `eval` probe command
    const cmdEv = await nativeSse.waitFor(
      (e) => e.event === "browser_cmd" && e.data?.chatId === chat.id && e.data?.action === "eval",
    );
    assert.equal(cmdEv.data.silent, true);
    assert.equal(cmdEv.data.tabId, "bg-1");

    // Verify zero `browser_native_activity` events leaked for the silent probe
    assert.equal(
      uiSse.events.filter((e) => e.event === "browser_native_activity").length,
      0,
      "silent watch probes must NOT emit browser_native_activity",
    );

    // 3. Resolve native silent eval with matched page state
    const resolveRes = await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: cmdEv.data.cmdId,
        ok: true,
        target: "background",
        tabId: "bg-1",
        result: {
          value: {
            url: "https://app.example.com/dashboard",
            title: "运营控制台",
            readyState: "complete",
            selectorVisibleMap: { ".dashboard": true },
            textMatchMap: {},
            jsResult: null,
            jsError: "",
            textPreview: "今日核心指标已就绪",
          },
        },
      },
    });
    assert.equal(resolveRes.status, 200);
    assert.equal(resolveRes.json.matched, true);

    // 4. UI SSE receives `browser_watch_updated` phase=triggered and still zero browser_native_activity
    const trigEv = await uiSse.waitFor(
      (e) => e.event === "browser_watch_updated" && e.data?.phase === "triggered" && e.data?.chatId === chat.id,
    );
    assert.equal(trigEv.data.matchInfo.url, "https://app.example.com/dashboard");
    assert.equal(uiSse.events.filter((e) => e.event === "browser_native_activity").length, 0);

    // 5. Agent turn 2 automatically invoked with formatted trigger prompt
    await waitUntil(() => prompts.length >= 2);
    assert.match(prompts[1], /浏览器状态监测已触发/);
    assert.match(prompts[1], /今日核心指标已就绪/);
    assert.match(prompts[1], /扫码成功后读取页面报表并汇总/);

    // 6. Test active watches context injection + `browser_watch_cancel` group-action
    const mod = chat.members.find((m) => m.role === "moderator");
    admin.browserWatcher.createWatch({
      chatId: chat.id,
      memberId: mod.id,
      memberLabel: mod.label,
      reason: "待取消的监测",
      pollIntervalMs: 5000,
    });
    await admin.collabChats.sendOwnerMessage(chat.id, "取消监测吧");
    await waitUntil(() => prompts.length >= 3);
    assert.match(prompts[2], /当前活跃的浏览器监测 \(1\)/);
    assert.match(prompts[2], /待取消的监测/);
    await waitUntil(() => admin.browserWatcher.listWatches(chat.id).length === 0);
  });

  it("pauses while member is busy, resumes on turn finish, and auto-cancels on non-silent mutations, tab close, archive, and handles timeout quietly", async (t) => {
    const tmpDir = makeTempDir();
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    let releaseTurn1 = null;
    let turn1Started = false;
    let totalTurns = 0;

    const admin = createAdminServer({
      rootDir: tmpDir,
      port: 0,
      autoStartBridge: false,
      autoStartMrPolling: false,
      takeOverStandalone: false,
      notifyMacOs: false,
      disableAutomationAutoStart: true,
      chatSessionFactory: makeFakeSessionFactory(async () => {
        totalTurns += 1;
        if (totalTurns === 1) {
          turn1Started = true;
          await new Promise((resolve) => {
            releaseTurn1 = resolve;
          });
        }
        return { response: "本轮完成", workLog: [] };
      }),
    });

    const { host, port } = await admin.start();
    t.after(async () => {
      await admin.stop();
    });
    const base = `http://${host}:${port}`;

    const uiSse = await openSseClient(base, "/api/events");
    const nativeSse = await openSseClient(base, "/api/native-browser/events");
    t.after(() => {
      uiSse.close();
      nativeSse.close();
    });
    await uiSse.waitFor((e) => e.event === "status");
    await nativeSse.waitFor((e) => e.event === "ready");

    const chat = admin.collabChats.createChat({ title: "Busy & Mutation Chat" });
    const mod = chat.members.find((m) => m.role === "moderator");

    admin.browserBridge.ingestTelemetry(chat.id, {
      source: "background",
      tabId: "bg-1",
      navState: { url: "https://sso.example.com/login", title: "Login", loading: false },
    });

    // Start turn 1 so moderator is busy
    const turn1Promise = admin.collabChats.sendOwnerMessage(chat.id, "操作浏览器");
    await waitUntil(() => turn1Started);
    assert.equal(admin.collabChats.isMemberBusy(chat.id, mod.id), true);

    // Create watch while member is busy (simulating `$WORKBENCH_BROWSER_CTL watch` inside turn)
    const createdBusy = await reqJson(base, `/api/chats/${chat.id}/browser/watches`, {
      method: "POST",
      body: {
        memberId: mod.id,
        tabId: "bg-1",
        reason: "等待登录",
        selector: [".ok"],
        pollIntervalMs: 5000,
      },
    });
    assert.equal(createdBusy.status, 200);
    assert.equal(createdBusy.json.watch.pausedForBusy, true);

    // Wait 300ms while still busy -> zero silent eval probes dispatched
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(
      nativeSse.events.filter((e) => e.event === "browser_cmd" && e.data?.action === "eval").length,
      0,
    );

    // Finish turn 1 -> notifyMemberTurnFinished resumes watch & dispatches silent probe after 250ms
    releaseTurn1();
    await turn1Promise;
    await waitUntil(() => admin.collabChats.isMemberBusy(chat.id, mod.id) === false);

    const resumedProbe = await nativeSse.waitFor(
      (e) => e.event === "browser_cmd" && e.data?.chatId === chat.id && e.data?.action === "eval",
      3000,
    );
    assert.equal(resumedProbe.data.silent, true);
    assert.equal(admin.browserWatcher.getWatch(createdBusy.json.watch.id).pausedForBusy, false);

    // Resolve probe as not matched yet
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: resumedProbe.data.cmdId,
        ok: true,
        target: "background",
        tabId: "bg-1",
        result: {
          value: {
            url: "https://sso.example.com/login",
            title: "Login",
            readyState: "complete",
            selectorVisibleMap: { ".ok": false },
            textMatchMap: {},
            jsResult: null,
            jsError: "",
            textPreview: "",
          },
        },
      },
    });

    // Silent command via HTTP `/browser/command` with `silent: true` must NOT cancel watch or emit native activity
    const silentCmdReq = reqJson(base, `/api/chats/${chat.id}/browser/command`, {
      method: "POST",
      body: { action: "eval", params: { expression: "1+1" }, target: "background", tabId: "bg-1", silent: true },
    });
    const silentCmdEv = await nativeSse.waitFor(
      (e) =>
        e.event === "browser_cmd" &&
        e.data?.action === "eval" &&
        e.data?.cmdId !== resumedProbe.data.cmdId,
    );
    assert.equal(silentCmdEv.data.silent, true);
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: { cmdId: silentCmdEv.data.cmdId, ok: true, target: "background", tabId: "bg-1", result: { value: 2 } },
    });
    const silentCmdRes = await silentCmdReq;
    assert.equal(silentCmdRes.status, 200);
    assert.equal(admin.browserWatcher.listWatches(chat.id).length, 1);
    assert.equal(uiSse.events.filter((e) => e.event === "browser_native_activity").length, 0);

    // Non-silent agent click command MUST auto-cancel watch with reason=agent_resumed
    const clickReq = reqJson(base, `/api/chats/${chat.id}/browser/command`, {
      method: "POST",
      body: { action: "click", params: { selector: "#submit" }, target: "background", tabId: "bg-1" },
    });
    const clickEv = await nativeSse.waitFor(
      (e) => e.event === "browser_cmd" && e.data?.action === "click",
    );
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: { cmdId: clickEv.data.cmdId, ok: true, target: "background", tabId: "bg-1", result: { clicked: true } },
    });
    await clickReq;

    const cancelledByClick = await uiSse.waitFor(
      (e) =>
        e.event === "browser_watch_updated" &&
        e.data?.phase === "cancelled" &&
        e.data?.watch?.id === createdBusy.json.watch.id,
    );
    assert.equal(cancelledByClick.data.reason, "agent_resumed");
    assert.equal(admin.browserWatcher.listWatches(chat.id).length, 0);

    // Tab close via DELETE /browser/tabs/:tabId cancels watch on that tab (reason=tab_closed)
    const tabWatch = admin.browserWatcher.createWatch({
      chatId: chat.id,
      memberId: mod.id,
      target: "background",
      tabId: "bg-1",
      pollIntervalMs: 5000,
    });
    const delTab = await reqJson(base, `/api/chats/${chat.id}/browser/tabs/bg-1?skipDispatch=1`, {
      method: "DELETE",
    });
    assert.equal(delTab.status, 200);
    assert.equal(admin.browserWatcher.getWatch(tabWatch.watch.id), null);

    // handleBrowserWatchTimeout appends quiet system notice without spawning an extra LLM turn
    const turnsBeforeTimeout = totalTurns;
    admin.collabChats.handleBrowserWatchTimeout({
      id: "bwatch_timeout_demo",
      chatId: chat.id,
      memberId: mod.id,
      memberLabel: mod.label,
      reason: "等待人脸核身",
    });
    const chatAfterTimeout = admin.collabChats.getChat(chat.id);
    assert.ok(
      chatAfterTimeout.timeline.some(
        (m) => m.kind === "system" && m.meta?.eventType === "browser_watch_timeout",
      ),
    );
    assert.equal(totalTurns, turnsBeforeTimeout);

    // Archiving chat cancels all active watches in that chat
    admin.browserWatcher.createWatch({
      chatId: chat.id,
      memberId: mod.id,
      reason: "archive test",
      pollIntervalMs: 5000,
    });
    assert.equal(admin.browserWatcher.listWatches(chat.id).length, 1);
    admin.collabChats.updateChat(chat.id, { status: "archived" });
    assert.equal(admin.browserWatcher.listWatches(chat.id).length, 0);
  });

  it("foreground browser_open + foreground browser_watch preserves tabId end-to-end across SSE, probes, and multi-tab telemetry isolation", async (t) => {
    const tmpDir = makeTempDir("wb-watch-fg-e2e-");
    const cwdDir = path.join(tmpDir, "repo");
    fs.mkdirSync(cwdDir, { recursive: true });

    let admin;
    let nativeSse;
    let uiSse;
    t.after(async () => {
      nativeSse?.close?.();
      uiSse?.close?.();
      if (admin) await admin.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const runnerCalls = [];
    admin = createAdminServer({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "config.json"),
      port: 0,
      autoStartBridge: false,
      takeOverStandalone: false,
      portlessEnabled: false,
      notifyMacOs: false,
      disableAutomationAutoStart: true,
      chatSessionFactory: makeFakeSessionFactory(({ prompt }) => {
        runnerCalls.push(prompt);
        return "已收到前台登录完成回调";
      }),
      initialConfig: { allowAllSessions: true, agent: { cwd: cwdDir } },
    });
    const { host, port } = await admin.start();
    const base = `http://${host}:${port}`;

    const chat = admin.collabChats.createChat({ title: "FG Watch E2E", defaultCwd: cwdDir });
    const mod = chat.members[0];

    nativeSse = await openSseClient(base, "/api/native-browser/events");
    uiSse = await openSseClient(base, "/api/events");
    await nativeSse.waitFor((e) => e.event === "ready");
    await uiSse.waitFor((e) => e.event === "status");

    // 1. Open foreground login page via browser_open(foreground: true)
    const chatObj = admin.collabChats._requireChat(chat.id);
    const openP = admin.collabChats._executeGroupAction(chatObj, mod, {
      type: "browser_open",
      url: "https://sso.example/qr",
      title: "QR Login",
      foreground: true,
    }, null);
    const navCmd = await nativeSse.waitFor((e) => e.event === "browser_cmd" && e.data?.action === "navigate");
    assert.equal(navCmd.data.target, "foreground");
    assert.equal(navCmd.data.bringToFront, true);

    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: navCmd.data.cmdId,
        ok: true,
        target: "foreground",
        tabId: "tab-7",
        result: { url: "https://sso.example/qr", title: "QR Login", loading: false },
      },
    });
    await openP;

    const navEnd = await uiSse.waitFor(
      (e) => e.event === "browser_native_activity" && e.data?.cmdId === navCmd.data.cmdId && e.data?.phase === "end",
    );
    assert.equal(navEnd.data.tabId, "tab-7");
    assert.equal(navEnd.data.activeForegroundTabId, "tab-7");
    assert.equal(navEnd.data.bringToFront, true);

    // 2. Create foreground watch without explicit tabId -> auto-backfills tab-7 from activeForegroundTabId
    const watchRes = await admin.collabChats._executeGroupAction(chatObj, mod, {
      type: "browser_watch",
      target: "foreground",
      bringToFront: true,
      reason: "请在前台完成扫码",
      until: { urlContains: ["/dashboard"] },
      resumePrompt: "继续前台任务",
      pollIntervalMs: 3000,
    }, null);
    assert.equal(watchRes.ok, true);
    assert.equal(watchRes.tabId, "tab-7");

    const startedEv = await uiSse.waitFor(
      (e) => e.event === "browser_watch_updated" && e.data?.phase === "started" && e.data?.watch?.id === watchRes.watchId,
    );
    assert.equal(startedEv.data.watch.target, "foreground");
    assert.equal(startedEv.data.watch.tabId, "tab-7");

    // 3. Initial silent probe targets foreground tab-7 specifically
    const probe1 = await nativeSse.waitFor(
      (e) => e.event === "browser_cmd" && e.data?.action === "eval" && e.data?.target === "foreground",
    );
    assert.equal(probe1.data.silent, true);
    assert.equal(probe1.data.tabId, "tab-7");
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: probe1.data.cmdId,
        ok: true,
        target: "foreground",
        tabId: "tab-7",
        result: {
          tabId: "tab-7",
          value: {
            url: "https://sso.example/qr",
            title: "QR Login",
            readyState: "complete",
            selectorVisibleMap: {},
            textMatchMap: {},
            jsResult: null,
            jsError: "",
            textPreview: "scan",
          },
        },
      },
    });

    // 4. Foreground telemetry from DIFFERENT tab-8 navigating to /dashboard must NOT trigger tab-7 watch
    await reqJson(base, `/api/chats/${chat.id}/browser/telemetry`, {
      method: "POST",
      body: {
        source: "foreground",
        tabId: "tab-8",
        navState: { url: "https://other.example/dashboard", title: "Other Tab", loading: false },
      },
    });
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(admin.browserWatcher.getWatch(watchRes.watchId)?.id, watchRes.watchId, "tab-8 telemetry must not trigger tab-7 watch");

    // 5. Foreground telemetry on tab-7 completing login triggers watch cleanly with watch.tabId === "tab-7"
    await reqJson(base, `/api/chats/${chat.id}/browser/telemetry`, {
      method: "POST",
      body: {
        source: "foreground",
        tabId: "tab-7",
        navState: { url: "https://sso.example/dashboard", title: "Dashboard", loading: false },
      },
    });
    const probe2 = await nativeSse.waitFor(
      (e) =>
        e.event === "browser_cmd" &&
        e.data?.action === "eval" &&
        e.data?.target === "foreground" &&
        e.data?.cmdId !== probe1.data.cmdId,
    );
    assert.equal(probe2.data.tabId, "tab-7");
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: probe2.data.cmdId,
        ok: true,
        target: "foreground",
        tabId: "tab-7",
        result: {
          tabId: "tab-7",
          value: {
            url: "https://sso.example/dashboard",
            title: "Dashboard",
            readyState: "complete",
            selectorVisibleMap: {},
            textMatchMap: {},
            jsResult: null,
            jsError: "",
            textPreview: "welcome",
          },
        },
      },
    });

    const triggeredEv = await uiSse.waitFor(
      (e) => e.event === "browser_watch_updated" && e.data?.phase === "triggered" && e.data?.watch?.id === watchRes.watchId,
    );
    assert.equal(triggeredEv.data.watch.tabId, "tab-7");
    assert.equal(triggeredEv.data.matchInfo.url, "https://sso.example/dashboard");
    await waitUntil(() => runnerCalls.length >= 1, 5000);
    assert.match(runnerCalls[0], /继续前台任务/);
  });

  it("P0-1 regression (meta.appinn.net + peerlist.io): browser_open(foreground:true, newTab:true) pre-allocates fg-1 so immediate foreground browser_watch never binds stale tab-1 or false-triggers, and empty-tabId foreground updates clear activeForegroundTabId", async (t) => {
    const tmpDir = makeTempDir("wb-watch-p01-");
    const cwdDir = path.join(tmpDir, "repo");
    fs.mkdirSync(cwdDir, { recursive: true });

    let admin;
    let nativeSse;
    let uiSse;
    t.after(async () => {
      nativeSse?.close?.();
      uiSse?.close?.();
      if (admin) await admin.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const runnerCalls = [];
    admin = createAdminServer({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "config.json"),
      port: 0,
      autoStartBridge: false,
      takeOverStandalone: false,
      portlessEnabled: false,
      notifyMacOs: false,
      disableAutomationAutoStart: true,
      chatSessionFactory: makeFakeSessionFactory(({ prompt }) => {
        runnerCalls.push(prompt);
        return "已收到 peerlist.io 登录完成通知";
      }),
      initialConfig: { allowAllSessions: true, agent: { cwd: cwdDir } },
    });
    const { host, port } = await admin.start();
    const base = `http://${host}:${port}`;

    const chat = admin.collabChats.createChat({ title: "P0-1 Appinn + Peerlist", defaultCwd: cwdDir });
    const mod = chat.members[0];
    const chatObj = admin.collabChats._requireChat(chat.id);

    nativeSse = await openSseClient(base, "/api/native-browser/events");
    uiSse = await openSseClient(base, "/api/events");
    await nativeSse.waitFor((e) => e.event === "ready");
    await uiSse.waitFor((e) => e.event === "status");

    // 1. Existing foreground tab-1 is open on meta.appinn.net
    await reqJson(base, `/api/chats/${chat.id}/browser/telemetry`, {
      method: "POST",
      body: {
        source: "foreground",
        tabId: "tab-1",
        navState: { url: "https://meta.appinn.net/", title: "小众软件论坛", loading: false },
      },
    });
    assert.equal(admin.browserBridge.getSummary(chat.id).activeForegroundTabId, "tab-1");

    // 2. Agent opens peerlist.io in a NEW foreground tab via browser_open(foreground:true, newTab:true)
    const openPeerlistP = admin.collabChats._executeGroupAction(
      chatObj,
      mod,
      {
        type: "browser_open",
        url: "https://peerlist.io/login",
        title: "Peerlist Login",
        foreground: true,
        newTab: true,
      },
      null,
    );
    const navCmd = await nativeSse.waitFor(
      (e) => e.event === "browser_cmd" && e.data?.action === "navigate" && e.data?.params?.url === "https://peerlist.io/login",
    );
    assert.equal(navCmd.data.target, "foreground");
    assert.equal(navCmd.data.newTab, true);
    assert.equal(navCmd.data.bringToFront, true);
    assert.equal(navCmd.data.tabId, "fg-1", "Native SSE browser_cmd must receive pre-allocated fg-1");

    const navStart = await uiSse.waitFor(
      (e) => e.event === "browser_native_activity" && e.data?.cmdId === navCmd.data.cmdId && e.data?.phase === "start",
    );
    assert.equal(navStart.data.tabId, "fg-1", "Web SSE browser_native_activity(start) must receive the same pre-allocated fg-1");
    assert.equal(navStart.data.bringToFront, true);
    assert.equal(navStart.data.newTab, true);

    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: navCmd.data.cmdId,
        ok: true,
        target: "foreground",
        tabId: "fg-1",
        result: { tabId: "fg-1", url: "https://peerlist.io/login", title: "Peerlist Login", loading: false },
      },
    });
    await openPeerlistP;

    const navEnd = await uiSse.waitFor(
      (e) => e.event === "browser_native_activity" && e.data?.cmdId === navCmd.data.cmdId && e.data?.phase === "end",
    );
    assert.equal(navEnd.data.tabId, "fg-1");
    assert.equal(navEnd.data.activeForegroundTabId, "fg-1");

    // 3. Immediately create foreground browser_watch(until: { urlChanged: true }) without explicit tabId
    const watchRes = await admin.collabChats._executeGroupAction(
      chatObj,
      mod,
      {
        type: "browser_watch",
        target: "foreground",
        bringToFront: true,
        reason: "请完成 Peerlist 登录",
        until: { urlChanged: true },
        resumePrompt: "Peerlist 登录完成后继续发布",
        pollIntervalMs: 3000,
      },
      null,
    );
    assert.equal(watchRes.ok, true);
    assert.equal(watchRes.tabId, "fg-1", "foreground watch must bind to new fg-1, NOT stale tab-1");

    const watchRec = admin.browserWatcher.getWatch(watchRes.watchId);
    assert.equal(watchRec.tabId, "fg-1");
    assert.equal(watchRec.baselineUrl, "https://peerlist.io/login");

    // Initial silent probe targets fg-1 specifically and sees peerlist.io/login -> must NOT false-trigger
    const probe1 = await nativeSse.waitFor(
      (e) => e.event === "browser_cmd" && e.data?.action === "eval" && e.data?.target === "foreground",
    );
    assert.equal(probe1.data.tabId, "fg-1");
    assert.equal(probe1.data.silent, true);
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: probe1.data.cmdId,
        ok: true,
        target: "foreground",
        tabId: "fg-1",
        result: {
          tabId: "fg-1",
          value: {
            url: "https://peerlist.io/login",
            title: "Peerlist Login",
            readyState: "complete",
            selectorVisibleMap: {},
            textMatchMap: {},
            jsResult: null,
            jsError: "",
            textPreview: "Sign in",
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(admin.browserWatcher.getWatch(watchRes.watchId), "watch must remain active on peerlist.io/login");
    assert.equal(runnerCalls.length, 0);

    // Telemetry from old tab-1 (meta.appinn.net) must NOT trigger fg-1's urlChanged watch
    await reqJson(base, `/api/chats/${chat.id}/browser/telemetry`, {
      method: "POST",
      body: {
        source: "foreground",
        tabId: "tab-1",
        navState: { url: "https://meta.appinn.net/t/topic/123", title: "Appinn Topic", loading: false },
      },
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(admin.browserWatcher.getWatch(watchRes.watchId), "old tab-1 telemetry must NOT trigger fg-1 watch");
    assert.equal(runnerCalls.length, 0);

    // Navigating fg-1 to peerlist.io/home triggers cleanly
    await reqJson(base, `/api/chats/${chat.id}/browser/telemetry`, {
      method: "POST",
      body: {
        source: "foreground",
        tabId: "fg-1",
        navState: { url: "https://peerlist.io/home", title: "Peerlist Home", loading: false },
      },
    });
    const probe2 = await nativeSse.waitFor(
      (e) =>
        e.event === "browser_cmd" &&
        e.data?.action === "eval" &&
        e.data?.target === "foreground" &&
        e.data?.cmdId !== probe1.data.cmdId,
    );
    assert.equal(probe2.data.tabId, "fg-1");
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: probe2.data.cmdId,
        ok: true,
        target: "foreground",
        tabId: "fg-1",
        result: {
          tabId: "fg-1",
          value: {
            url: "https://peerlist.io/home",
            title: "Peerlist Home",
            readyState: "complete",
            selectorVisibleMap: {},
            textMatchMap: {},
            jsResult: null,
            jsError: "",
            textPreview: "Feed",
          },
        },
      },
    });

    const trigEv = await uiSse.waitFor(
      (e) => e.event === "browser_watch_updated" && e.data?.phase === "triggered" && e.data?.watch?.id === watchRes.watchId,
    );
    assert.equal(trigEv.data.watch.tabId, "fg-1");
    assert.equal(trigEv.data.matchInfo.url, "https://peerlist.io/home");
    await waitUntil(() => runnerCalls.length >= 1, 5000);
    assert.match(runnerCalls[0], /Peerlist 登录完成后继续发布/);

    // 4. Non-active tab-1 telemetry without makeActive does NOT clobber fg-1; explicit makeActive switches to tab-1, then empty-tabId foreground command-result clears stale activeForegroundTabId
    await reqJson(base, `/api/chats/${chat.id}/browser/telemetry`, {
      method: "POST",
      body: {
        source: "foreground",
        tabId: "tab-1",
        navState: { url: "https://meta.appinn.net/", title: "Appinn", loading: false },
      },
    });
    assert.equal(admin.browserBridge.getSummary(chat.id).activeForegroundTabId, "fg-1");

    await reqJson(base, `/api/chats/${chat.id}/browser/telemetry`, {
      method: "POST",
      body: {
        source: "foreground",
        tabId: "tab-1",
        navState: { url: "https://meta.appinn.net/", title: "Appinn", loading: false, makeActive: true },
      },
    });
    assert.equal(admin.browserBridge.getSummary(chat.id).activeForegroundTabId, "tab-1");

    const orphanCmdP = reqJson(base, `/api/chats/${chat.id}/browser/command`, {
      method: "POST",
      body: { action: "navigate", target: "foreground", params: { url: "https://peerlist.io/verify" } },
    });
    const orphanCmd = await nativeSse.waitFor(
      (e) => e.event === "browser_cmd" && e.data?.action === "navigate" && e.data?.params?.url === "https://peerlist.io/verify",
    );
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: orphanCmd.data.cmdId,
        ok: true,
        target: "foreground",
        tabId: "",
        result: { url: "https://peerlist.io/verify", title: "Verify", loading: false },
      },
    });
    await orphanCmdP;
    assert.equal(admin.browserBridge.getSummary(chat.id).activeForegroundTabId, "");
    assert.equal(admin.browserBridge.getSummary(chat.id).foregroundNavState.url, "https://peerlist.io/verify");

    const watchAfterOrphan = admin.browserWatcher.createWatch({
      chatId: chat.id,
      memberId: mod.id,
      target: "foreground",
      until: { urlChanged: true },
      pollIntervalMs: 5000,
    });
    assert.equal(watchAfterOrphan.watch.tabId, "", "watch must NOT bind stale tab-1 after empty-tabId foreground nav update");
    assert.equal(watchAfterOrphan.watch.baselineUrl, "https://peerlist.io/verify");
    admin.browserWatcher.cancelWatch(watchAfterOrphan.watch.id);
  });

  it("multi-foreground-tab watch triggers accurately on inactive foreground tab telemetry without activeForegroundTabId crosstalk and cancels on DELETE ?target=foreground", async (t) => {
    const tmpDir = makeTempDir("wb-watch-fg-multi-e2e-");
    const cwdDir = path.join(tmpDir, "repo");
    fs.mkdirSync(cwdDir, { recursive: true });

    let admin;
    let nativeSse;
    let uiSse;
    t.after(async () => {
      nativeSse?.close?.();
      uiSse?.close?.();
      if (admin) await admin.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const runnerCalls = [];
    admin = createAdminServer({
      rootDir: tmpDir,
      configPath: path.join(tmpDir, "config.json"),
      port: 0,
      autoStartBridge: false,
      takeOverStandalone: false,
      portlessEnabled: false,
      notifyMacOs: false,
      disableAutomationAutoStart: true,
      chatSessionFactory: makeFakeSessionFactory(({ prompt }) => {
        runnerCalls.push(prompt);
        return "已续跑非活跃前景页登录完成回调";
      }),
      initialConfig: { allowAllSessions: true, agent: { cwd: cwdDir } },
    });
    const { host, port } = await admin.start();
    const base = `http://${host}:${port}`;

    const chat = admin.collabChats.createChat({ title: "Multi FG Watch E2E", defaultCwd: cwdDir });
    const mod = chat.members[0];
    const chatObj = admin.collabChats._requireChat(chat.id);

    nativeSse = await openSseClient(base, "/api/native-browser/events");
    uiSse = await openSseClient(base, "/api/events");
    await nativeSse.waitFor((e) => e.event === "ready");
    await uiSse.waitFor((e) => e.event === "status");

    // 1. Open two foreground tabs: fg-1 (site-a/login) and fg-2 (site-b/dashboard, active)
    const open1P = admin.collabChats._executeGroupAction(
      chatObj,
      mod,
      { type: "browser_open", url: "https://site-a.example/login", title: "Site A Login", foreground: true, newTab: true },
      null,
    );
    const nav1 = await nativeSse.waitFor((e) => e.event === "browser_cmd" && e.data?.tabId === "fg-1");
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: nav1.data.cmdId,
        ok: true,
        target: "foreground",
        tabId: "fg-1",
        result: { tabId: "fg-1", url: "https://site-a.example/login", title: "Site A Login", loading: false },
      },
    });
    await open1P;

    const open2P = admin.collabChats._executeGroupAction(
      chatObj,
      mod,
      { type: "browser_open", url: "https://site-b.example/dashboard", title: "Site B Dashboard", foreground: true, newTab: true },
      null,
    );
    const nav2 = await nativeSse.waitFor((e) => e.event === "browser_cmd" && e.data?.tabId === "fg-2");
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: nav2.data.cmdId,
        ok: true,
        target: "foreground",
        tabId: "fg-2",
        result: { tabId: "fg-2", url: "https://site-b.example/dashboard", title: "Site B Dashboard", loading: false },
      },
    });
    await open2P;

    assert.equal(admin.browserBridge.getSummary(chat.id).activeForegroundTabId, "fg-2");
    assert.equal(admin.browserBridge.getSummary(chat.id).foregroundTabs.length, 2);

    // 2. Watch inactive fg-1 explicitly -> baselineUrl must be fg-1's URL from foregroundTabs
    const watchRes = await admin.collabChats._executeGroupAction(
      chatObj,
      mod,
      {
        type: "browser_watch",
        target: "foreground",
        tabId: "fg-1",
        bringToFront: false,
        reason: "等待 fg-1 回调完成",
        until: { urlContains: ["/callback"] },
        resumePrompt: "继续处理 fg-1 回调",
        pollIntervalMs: 5000,
      },
      null,
    );
    assert.equal(watchRes.ok, true);
    assert.equal(watchRes.tabId, "fg-1");
    assert.equal(admin.browserWatcher.getWatch(watchRes.watchId)?.baselineUrl, "https://site-a.example/login");

    // Respond to initial silent probe on fg-1 (still on /login)
    const probe1 = await nativeSse.waitFor(
      (e) => e.event === "browser_cmd" && e.data?.action === "eval" && e.data?.tabId === "fg-1",
    );
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: probe1.data.cmdId,
        ok: true,
        target: "foreground",
        tabId: "fg-1",
        result: {
          tabId: "fg-1",
          value: {
            url: "https://site-a.example/login",
            title: "Site A Login",
            readyState: "complete",
            selectorVisibleMap: {},
            textMatchMap: {},
            jsResult: null,
            jsError: "",
            textPreview: "login",
          },
        },
      },
    });

    // 3. Inactive fg-1 completes OAuth redirect in background (no makeActive) -> activeForegroundTabId stays fg-2, while fg-1 watch triggers accurately!
    await reqJson(base, `/api/chats/${chat.id}/browser/telemetry`, {
      method: "POST",
      body: {
        source: "foreground",
        tabId: "fg-1",
        navState: { url: "https://site-a.example/callback", title: "Site A Callback", loading: false },
      },
    });
    assert.equal(admin.browserBridge.getSummary(chat.id).activeForegroundTabId, "fg-2", "inactive fg-1 telemetry must NOT steal activeForegroundTabId from fg-2");
    assert.equal(admin.browserBridge.getSummary(chat.id).foregroundNavState.url, "https://site-b.example/dashboard");

    const probe2 = await nativeSse.waitFor(
      (e) =>
        e.event === "browser_cmd" &&
        e.data?.action === "eval" &&
        e.data?.tabId === "fg-1" &&
        e.data?.cmdId !== probe1.data.cmdId,
    );
    await reqJson(base, `/api/chats/${chat.id}/browser/command-result`, {
      method: "POST",
      body: {
        cmdId: probe2.data.cmdId,
        ok: true,
        target: "foreground",
        tabId: "fg-1",
        result: {
          tabId: "fg-1",
          value: {
            url: "https://site-a.example/callback",
            title: "Site A Callback",
            readyState: "complete",
            selectorVisibleMap: {},
            textMatchMap: {},
            jsResult: null,
            jsError: "",
            textPreview: "ok",
          },
        },
      },
    });

    const trigEv = await uiSse.waitFor(
      (e) => e.event === "browser_watch_updated" && e.data?.phase === "triggered" && e.data?.watch?.id === watchRes.watchId,
    );
    assert.equal(trigEv.data.watch.tabId, "fg-1");
    assert.equal(trigEv.data.matchInfo.url, "https://site-a.example/callback");
    await waitUntil(() => runnerCalls.length >= 1, 5000);
    assert.match(runnerCalls[0], /继续处理 fg-1 回调/);

    // 4. Create watch on fg-2 then close fg-2 via DELETE /browser/tabs/fg-2?target=foreground -> cancels fg-2 watch and broadcasts cleanup telemetry
    const { watch: wFg2 } = admin.browserWatcher.createWatch({
      chatId: chat.id,
      memberId: mod.id,
      target: "foreground",
      tabId: "fg-2",
      until: { urlContains: ["/never"] },
      pollIntervalMs: 10000,
    });
    assert.ok(admin.browserWatcher.getWatch(wFg2.id));

    const delRes = await reqJson(base, `/api/chats/${chat.id}/browser/tabs/fg-2?target=foreground`, {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.closed, true);
    assert.equal(delRes.json.activeForegroundTabId, "fg-1");
    assert.deepEqual(
      delRes.json.foregroundTabs.map((t) => t.tabId),
      ["fg-1"],
    );
    assert.equal(admin.browserWatcher.getWatch(wFg2.id), null, "DELETE ?target=foreground must cancel watch on closed foreground tab");

    const cleanTelEv = await uiSse.waitFor(
      (e) => e.event === "browser_telemetry" && e.data?.source === "foreground" && e.data?.closedTabId === "fg-2",
    );
    assert.equal(cleanTelEv.data.activeForegroundTabId, "fg-1");
    assert.deepEqual(
      cleanTelEv.data.foregroundTabs.map((t) => t.tabId),
      ["fg-1"],
    );

    // 5. P1-B2: Late passive telemetry for closed fg-2 must NOT resurrect zombie tab on server
    await reqJson(base, `/api/chats/${chat.id}/browser/telemetry`, {
      method: "POST",
      body: {
        source: "foreground",
        tabId: "fg-2",
        navState: { url: "https://site-b.example/dashboard", title: "Site B Dashboard", loading: false },
      },
    });
    const tabsAfterLate = await reqJson(base, `/api/chats/${chat.id}/browser/tabs`);
    assert.equal(tabsAfterLate.status, 200);
    assert.equal(tabsAfterLate.json.activeForegroundTabId, "fg-1");
    assert.deepEqual(
      tabsAfterLate.json.foregroundTabs.map((t) => t.tabId),
      ["fg-1"],
      "late passive telemetry after DELETE ?target=foreground must NOT resurrect fg-2",
    );
  });
});
