import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import {
  WORKSPACE_NONE,
  WorkspaceStore,
  isExistingDir,
  normalizeWorkspaceFolderPath,
  normalizeWorkspaceFolders,
} from "../src/workspace-store.mjs";
import { ChatStore, buildChatIndexEntry } from "../src/chat-store.mjs";
import { CollabChatManager, buildAgyArgs } from "../src/collab-chat-manager.mjs";
import { createAdminServer } from "../src/admin-server.mjs";

function makeTempDir(prefix = "workbench-ws-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

function createFakeSessionFactory(onCreate, onTurn) {
  let seq = 0;
  return (opts) => {
    const id = `fake-ws-conv-${++seq}`;
    let alive = true;
    const session = {
      get alive() {
        return alive;
      },
      conversationId: opts.resumeConversationId || id,
      async sendTurn(prompt) {
        const res = onTurn ? await onTurn({ ...opts, prompt, conversationId: opts.resumeConversationId || id }) : "ok";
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
    onCreate?.({ ...opts, session });
    return session;
  };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

function rawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk.toString("utf8");
        });
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, raw, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== null && body !== undefined) {
      req.write(typeof body === "string" ? body : JSON.stringify(body));
    }
    req.end();
  });
}

test("WorkspaceStore normalizes paths (~, trailing slashes, order-preserving dedup) and computes folderMeta", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const existingDirA = path.join(tmpDir, "repo-alpha");
  const existingDirB = path.join(tmpDir, "repo-beta");
  const missingDir = path.join(tmpDir, "repo-missing");
  fs.mkdirSync(existingDirA, { recursive: true });
  fs.mkdirSync(existingDirB, { recursive: true });

  // Unit path normalization checks
  assert.equal(normalizeWorkspaceFolderPath("~"), path.resolve(os.homedir()));
  assert.equal(
    normalizeWorkspaceFolderPath("~/sub/folder///"),
    path.resolve(path.join(os.homedir(), "sub/folder")),
  );
  assert.equal(normalizeWorkspaceFolderPath("/"), path.parse("/").root);
  assert.equal(normalizeWorkspaceFolderPath("   "), "");
  assert.deepEqual(
    normalizeWorkspaceFolders([`${existingDirA}/`, existingDirB, `${existingDirA}//`, "", missingDir]),
    [path.resolve(existingDirA), path.resolve(existingDirB), path.resolve(missingDir)],
  );

  const store = new WorkspaceStore({ stateDir: path.join(tmpDir, "state"), logger: makeSilentLogger() });
  assert.equal(store.statePath, path.join(tmpDir, "state", "workspaces.json"));
  assert.deepEqual(store.list(), []);

  // Validation: empty name throws 400
  assert.throws(
    () => store.create({ name: "   " }),
    (err) => err.statusCode === 400,
  );

  // Create with duplicates & trailing slashes
  const ws = store.create({
    name: "Acme 全栈",
    folders: [`${existingDirA}/`, missingDir, existingDirA, `${existingDirB}//`],
    color: "#3b82f6",
  });
  assert.match(ws.id, /^ws_\d+_[a-f0-9]+$/);
  assert.equal(ws.name, "Acme 全栈");
  assert.equal(ws.color, "#3b82f6");
  assert.deepEqual(ws.folders, [path.resolve(existingDirA), path.resolve(missingDir), path.resolve(existingDirB)]);
  assert.deepEqual(ws.folderMeta, [
    { path: path.resolve(existingDirA), name: "repo-alpha", exists: true },
    { path: path.resolve(missingDir), name: "repo-missing", exists: false },
    { path: path.resolve(existingDirB), name: "repo-beta", exists: true },
  ]);
  assert.equal(isExistingDir(existingDirA), true);
  assert.equal(isExistingDir(missingDir), false);

  // Add folders (single + multiple with duplicate)
  const existingDirC = path.join(tmpDir, "repo-gamma");
  fs.mkdirSync(existingDirC, { recursive: true });
  const afterAdd = store.addFolders(ws.id, [`${existingDirB}/`, existingDirC]);
  assert.deepEqual(afterAdd.folders, [
    path.resolve(existingDirA),
    path.resolve(missingDir),
    path.resolve(existingDirB),
    path.resolve(existingDirC),
  ]);

  // Remove folder (with trailing slash)
  const afterRemove = store.removeFolder(ws.id, `${missingDir}/`);
  assert.deepEqual(afterRemove.folders, [
    path.resolve(existingDirA),
    path.resolve(existingDirB),
    path.resolve(existingDirC),
  ]);

  // Update name & color
  const updated = store.update(ws.id, { name: "Acme Core", color: "#22c55e" });
  assert.equal(updated.name, "Acme Core");
  assert.equal(updated.color, "#22c55e");

  // Reload from disk in fresh WorkspaceStore instance
  const reloaded = new WorkspaceStore({ stateDir: path.join(tmpDir, "state"), logger: makeSilentLogger() });
  const loadedWs = reloaded.get(ws.id);
  assert.ok(loadedWs);
  assert.equal(loadedWs.name, "Acme Core");
  assert.equal(loadedWs.color, "#22c55e");
  assert.deepEqual(loadedWs.folders, [
    path.resolve(existingDirA),
    path.resolve(existingDirB),
    path.resolve(existingDirC),
  ]);
  assert.equal(loadedWs.folderMeta.every((m) => m.exists === true), true);

  // Delete workspace
  reloaded.delete(ws.id);
  assert.equal(reloaded.get(ws.id), null);
  assert.equal(reloaded.list().length, 0);
  assert.throws(
    () => reloaded.delete("ws_nonexistent"),
    (err) => err.statusCode === 404,
  );
});

test("ChatStore persists and compares workspaceId in index.json cleanly", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new ChatStore({
    statePath: path.join(tmpDir, "state", "chats.json"),
    logger: makeSilentLogger(),
  });

  const entryWithWs = buildChatIndexEntry({
    id: "chat_ws_1",
    title: "工作区对话",
    workspaceId: "ws_123_abc",
    defaultCwd: "/tmp/a",
  });
  assert.equal(entryWithWs.workspaceId, "ws_123_abc");

  store.saveChat({
    id: "chat_ws_1",
    title: "工作区对话",
    status: "active",
    workspaceId: "ws_123_abc",
    defaultCwd: "/tmp/a",
    createdAt: 1000,
    updatedAt: 2000,
    members: [],
    timeline: [],
  });

  const indexBefore = store.readIndex();
  assert.equal(indexBefore.chats[0].workspaceId, "ws_123_abc");

  // Mutate chat file directly on disk to clear workspaceId; loadAll must detect index mismatch and heal index.json
  const chatPath = store.getChatFilePath("chat_ws_1");
  const diskChat = JSON.parse(fs.readFileSync(chatPath, "utf8"));
  diskChat.workspaceId = "";
  fs.writeFileSync(chatPath, JSON.stringify(diskChat, null, 2), "utf8");

  const freshStore = new ChatStore({
    statePath: path.join(tmpDir, "state", "chats.json"),
    logger: makeSilentLogger(),
  });
  freshStore.loadAll();
  const healedIndex = freshStore.readIndex();
  assert.equal(healedIndex.chats[0].workspaceId, undefined);
});

test("CollabChatManager binds chats to workspaces, injects --add-dir (deduped & existing only) and context header", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const dirA = path.join(tmpDir, "service-api");
  const dirB = path.join(tmpDir, "service-web");
  const dirC = path.join(tmpDir, "service-shared");
  const dirMissing = path.join(tmpDir, "service-deleted");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.mkdirSync(dirC, { recursive: true });

  const wsStore = new WorkspaceStore({ stateDir: path.join(tmpDir, "state"), logger: makeSilentLogger() });
  const ws = wsStore.create({
    name: "全栈工作区",
    folders: [dirA, dirB, dirMissing, dirC],
    color: "#a855f7",
  });

  const spawnedSessions = [];
  const seenPrompts = [];

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    workspaceStore: wsStore,
    config: { extraArgs: ["--add-dir", dirC] },
    sessionFactory: createFakeSessionFactory(
      (info) => spawnedSessions.push(info),
      ({ prompt }) => {
        seenPrompts.push(prompt);
        return "已收到多目录上下文";
      },
    ),
    logger: makeSilentLogger(),
  });
  t.after(async () => {
    await mgr.stop();
  });

  // 1. createChat with valid workspaceId and no defaultCwd -> defaults to folders[0]
  const chat = mgr.createChat({ title: "跨仓改造", workspaceId: ws.id });
  assert.equal(chat.workspaceId, ws.id);
  assert.equal(chat.defaultCwd, path.resolve(dirA));
  assert.deepEqual(chat.workspaceFolders, [
    path.resolve(dirA),
    path.resolve(dirB),
    path.resolve(dirMissing),
    path.resolve(dirC),
  ]);

  // 2. Sending a message spawns agy with effectiveCwd=dirA and --add-dir for existing non-cwd folders (deduped against extraArgs!)
  await mgr.sendOwnerMessage(chat.id, "请检查跨仓接口");
  await waitFor(() => seenPrompts.length >= 1);

  assert.equal(spawnedSessions.length, 1);
  assert.equal(spawnedSessions[0].cwd, path.resolve(dirA));

  // Verify --add-dir values in spawned args:
  // - dirA is effectiveCwd -> NOT passed as --add-dir
  // - dirMissing does not exist -> NOT passed as --add-dir
  // - dirC was already in extraArgs -> appears ONCE, not duplicated
  // - dirB is added via workspace addDirs
  const args = spawnedSessions[0].args;
  const addDirValues = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--add-dir" && i + 1 < args.length) {
      addDirValues.push(path.resolve(args[i + 1]));
      i++;
    }
  }
  assert.deepEqual(addDirValues, [path.resolve(dirC), path.resolve(dirB)]);

  // Verify context snapshot header includes workspace=<name> and [工作区目录]
  assert.match(seenPrompts[0], /\[协作对话\] title=跨仓改造 \| id=chat_[^\n]+ \| defaultCwd=[^\n]+ \| workspace=全栈工作区/);
  assert.ok(
    seenPrompts[0].includes(
      `[工作区目录] ${[path.resolve(dirA), path.resolve(dirB), path.resolve(dirMissing), path.resolve(dirC)].join(", ")}`,
    ),
  );

  // 3. Direct buildAgyArgs deduplication check (handles both --add-dir x and --add-dir=x)
  const built = buildAgyArgs({
    model: "gemini-2.5-pro",
    extraArgs: [`--add-dir=${dirB}`],
    addDirs: [dirB, dirC, `${dirC}/`],
  });
  const builtAddDirs = [];
  for (let i = 0; i < built.length; i++) {
    if (built[i] === "--add-dir") builtAddDirs.push(built[i + 1]);
  }
  assert.deepEqual(builtAddDirs, [path.resolve(dirC)]);

  // 4. updateChat without defaultCwd -> fills folders[0] when moving an empty-cwd chat into workspace
  const ungroupedChat = mgr.createChat({ title: "未分组对话" });
  assert.equal(ungroupedChat.workspaceId, "");
  assert.equal(ungroupedChat.defaultCwd, "");
  assert.deepEqual(ungroupedChat.workspaceFolders, []);

  const movedIn = mgr.updateChat(ungroupedChat.id, { workspaceId: ws.id });
  assert.equal(movedIn.workspaceId, ws.id);
  assert.equal(movedIn.defaultCwd, path.resolve(dirA));
  assert.equal(movedIn.workspaceFolders.length, 4);

  // Moving back to ungrouped normalizes to WORKSPACE_NONE ('__none__') so cwd-matching never snaps it back
  const movedOut = mgr.updateChat(ungroupedChat.id, { workspaceId: "" });
  assert.equal(movedOut.workspaceId, WORKSPACE_NONE);
  assert.deepEqual(movedOut.workspaceFolders, []);

  // 5. Updating chat defaultCwd recycles idle session so next turn gets updated --add-dir (dirA instead of dirB)
  mgr.updateChat(chat.id, { defaultCwd: dirB });
  await mgr.sendOwnerMessage(chat.id, "切换到 web 目录继续");
  await waitFor(() => spawnedSessions.length >= 2);
  assert.equal(spawnedSessions[1].cwd, path.resolve(dirB));
  const args2 = spawnedSessions[1].args;
  const addDirValues2 = [];
  for (let i = 0; i < args2.length; i++) {
    if (args2[i] === "--add-dir" && i + 1 < args2.length) {
      addDirValues2.push(path.resolve(args2[i + 1]));
      i++;
    }
  }
  assert.deepEqual(addDirValues2, [path.resolve(dirC), path.resolve(dirA)]);

  // 6. clearWorkspaceFromChats unbinds both active and archived chats without deleting them
  const archivedChat = mgr.createChat({ title: "已归档对话", workspaceId: ws.id });
  mgr.updateChat(archivedChat.id, { status: "archived" });
  const prevUpdatedAt = mgr.getChat(archivedChat.id).updatedAt;

  const cleared = mgr.clearWorkspaceFromChats(ws.id);
  assert.equal(cleared.length, 2);
  assert.equal(mgr.getChat(chat.id).workspaceId, "");
  assert.equal(mgr.getChat(archivedChat.id).workspaceId, "");
  assert.equal(mgr.getChat(archivedChat.id).updatedAt, prevUpdatedAt);
  assert.equal(mgr.listChats({ includeArchived: true }).length, 3);
});

test("Admin server Workspace REST APIs, SSE broadcasts, delete unbinding, and pick-folder guards", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const dir1 = path.join(tmpDir, "proj-one");
  const dir2 = path.join(tmpDir, "proj-two");
  const dir3 = path.join(tmpDir, "proj-three");
  fs.mkdirSync(dir1, { recursive: true });
  fs.mkdirSync(dir2, { recursive: true });
  fs.mkdirSync(dir3, { recursive: true });

  const configPath = path.join(tmpDir, "config.json");
  const initialConfig = {
    allowAllSessions: true,
    stateFile: path.join(tmpDir, "state", "sessions.json"),
    auditLogPath: path.join(tmpDir, "state", "audit.jsonl"),
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  let mockPickResult = { canceled: false, paths: [`${dir1}/`, dir2, dir1] };
  const admin = createAdminServer({
    rootDir: tmpDir,
    dataDir: tmpDir,
    env: {},
    configPath,
    port: 0,
    initialConfig,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    platform: "darwin",
    pickFolders: async () => mockPickResult,
    chatSessionFactory: createFakeSessionFactory(null, () => "收到"),
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  // Open SSE stream to capture workspaces_updated, chat_updated, chats_updated
  const sseEvents = [];
  let sseReq = null;
  const openSse = () =>
    new Promise((resolve, reject) => {
      sseReq = http.get(`${base}/api/events`, (res) => {
        let buf = "";
        let resolved = false;
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let idx;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let event = "message";
            let dataStr = "";
            for (const line of block.split("\n")) {
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
            }
            if (dataStr) {
              try {
                sseEvents.push({ event, data: JSON.parse(dataStr) });
              } catch {}
            }
            if (!resolved && event === "status") {
              resolved = true;
              resolve();
            }
          }
        });
      });
      sseReq.on("error", reject);
    });

  await openSse();

  t.after(async () => {
    try {
      sseReq?.destroy();
    } catch {}
    await admin.stop();
  });

  // 1. GET /api/workspaces initially empty
  const list0 = await (await fetch(`${base}/api/workspaces`)).json();
  assert.equal(list0.ok, true);
  assert.deepEqual(list0.workspaces, []);

  // 2. POST /api/workspaces creates workspace & broadcasts workspaces_updated
  const createdResp = await fetch(`${base}/api/workspaces`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "核心服务", folders: [`${dir1}/`], color: "#3b82f6" }),
  });
  assert.equal(createdResp.status, 201);
  const created = await createdResp.json();
  assert.equal(created.ok, true);
  assert.equal(created.workspace.name, "核心服务");
  assert.deepEqual(created.workspace.folders, [path.resolve(dir1)]);
  assert.equal(created.workspace.folderMeta[0].exists, true);
  assert.equal(created.workspaces.length, 1);

  const wsId = created.workspace.id;
  await waitFor(() => sseEvents.some((e) => e.event === "workspaces_updated" && e.data.action === "created"));

  // 3. GET /api/status exposes workspaces & workspaceCount
  const statusRes = await (await fetch(`${base}/api/status`)).json();
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.status.workspaceCount, 1);
  assert.equal(statusRes.workspaces.length, 1);
  assert.equal(statusRes.workspaces[0].id, wsId);

  // 4. POST /api/workspaces/:id/folders supports single path & multiple paths
  const addSingle = await (
    await fetch(`${base}/api/workspaces/${encodeURIComponent(wsId)}/folders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: dir2 }),
    })
  ).json();
  assert.equal(addSingle.ok, true);
  assert.deepEqual(addSingle.workspace.folders, [path.resolve(dir1), path.resolve(dir2)]);

  const addMulti = await (
    await fetch(`${base}/api/workspaces/${encodeURIComponent(wsId)}/folders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths: [`${dir2}/`, dir3] }),
    })
  ).json();
  assert.equal(addMulti.ok, true);
  assert.deepEqual(addMulti.workspace.folders, [path.resolve(dir1), path.resolve(dir2), path.resolve(dir3)]);

  // 5. DELETE /api/workspaces/:id/folders supports both JSON body and query string
  const delBody = await (
    await fetch(`${base}/api/workspaces/${encodeURIComponent(wsId)}/folders`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: dir3 }),
    })
  ).json();
  assert.equal(delBody.ok, true);
  assert.deepEqual(delBody.workspace.folders, [path.resolve(dir1), path.resolve(dir2)]);

  const delQuery = await (
    await fetch(`${base}/api/workspaces/${encodeURIComponent(wsId)}/folders?path=${encodeURIComponent(dir2)}`, {
      method: "DELETE",
    })
  ).json();
  assert.equal(delQuery.ok, true);
  assert.deepEqual(delQuery.workspace.folders, [path.resolve(dir1)]);

  // 6. PATCH /api/workspaces/:id updates name, folders, color
  const patched = await (
    await fetch(`${base}/api/workspaces/${encodeURIComponent(wsId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "核心工作区", folders: [dir1, dir2], color: "#22c55e" }),
    })
  ).json();
  assert.equal(patched.ok, true);
  assert.equal(patched.workspace.name, "核心工作区");
  assert.equal(patched.workspace.color, "#22c55e");
  assert.deepEqual(patched.workspace.folders, [path.resolve(dir1), path.resolve(dir2)]);

  // 7. POST /api/chats with workspaceId & PATCH /api/chats/:id updating workspaceId
  const chatRes = await (
    await fetch(`${base}/api/chats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "工作区联调", workspaceId: wsId }),
    })
  ).json();
  assert.equal(chatRes.ok, true);
  assert.equal(chatRes.chat.workspaceId, wsId);
  assert.equal(chatRes.chat.defaultCwd, path.resolve(dir1));
  assert.deepEqual(chatRes.chat.workspaceFolders, [path.resolve(dir1), path.resolve(dir2)]);

  const chat2Res = await (
    await fetch(`${base}/api/chats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "独立对话" }),
    })
  ).json();
  assert.equal(chat2Res.chat.workspaceId, "");
  const patchedChat2 = await (
    await fetch(`${base}/api/chats/${encodeURIComponent(chat2Res.chat.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId: wsId }),
    })
  ).json();
  assert.equal(patchedChat2.ok, true);
  assert.equal(patchedChat2.chat.workspaceId, wsId);
  assert.equal(patchedChat2.chat.defaultCwd, path.resolve(dir1));

  // 8. POST /api/workspaces/pick-folder (local success, cancel, and remote guard)
  const pickOk = await (
    await fetch(`${base}/api/workspaces/pick-folder`, { method: "POST", body: "{}" })
  ).json();
  assert.equal(pickOk.ok, true);
  assert.deepEqual(pickOk.paths, [path.resolve(dir1), path.resolve(dir2)]);

  mockPickResult = { canceled: true, paths: [] };
  const pickCancel = await (
    await fetch(`${base}/api/workspaces/pick-folder`, { method: "POST", body: "{}" })
  ).json();
  assert.equal(pickCancel.ok, true);
  assert.equal(pickCancel.canceled, true);
  assert.deepEqual(pickCancel.paths, []);

  // Remote/proxied request should be rejected cleanly with 403
  const pickRemote = await rawHttpRequest({
    port,
    method: "POST",
    reqPath: "/api/workspaces/pick-folder",
    headers: {
      Host: `127.0.0.1:${port}`,
      "X-Forwarded-For": "10.0.0.8",
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  assert.equal(pickRemote.status, 403);
  assert.equal(pickRemote.json.ok, false);
  assert.match(pickRemote.json.error, /远程|手动/);

  // 9. DELETE /api/workspaces/:id unbinds chats WITHOUT deleting chats, broadcasts workspaces_updated + chats_updated
  const sseLenBeforeDelete = sseEvents.length;
  const delWs = await (
    await fetch(`${base}/api/workspaces/${encodeURIComponent(wsId)}`, { method: "DELETE" })
  ).json();
  assert.equal(delWs.ok, true);
  assert.deepEqual(delWs.workspaces, []);

  await waitFor(() => {
    const recent = sseEvents.slice(sseLenBeforeDelete);
    return (
      recent.some((e) => e.event === "workspaces_updated" && e.data.action === "deleted") &&
      recent.some((e) => e.event === "chats_updated" && e.data.workspaceId === wsId) &&
      recent.some((e) => e.event === "chat_updated" && e.data.chat?.id === chatRes.chat.id && e.data.chat?.workspaceId === "")
    );
  });

  // Verify chats still exist and both have workspaceId === ""
  const chatsAfter = await (await fetch(`${base}/api/chats`)).json();
  assert.equal(chatsAfter.chats.length, 2);
  for (const c of chatsAfter.chats) {
    assert.equal(c.workspaceId, "");
    assert.deepEqual(c.workspaceFolders, []);
  }
});

test("POST /api/workspaces/pick-folder returns 501 with graceful message on non-darwin platforms", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const configPath = path.join(tmpDir, "config.json");
  const initialConfig = {
    allowAllSessions: true,
    stateFile: path.join(tmpDir, "state", "sessions.json"),
    auditLogPath: path.join(tmpDir, "state", "audit.jsonl"),
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  const admin = createAdminServer({
    rootDir: tmpDir,
    dataDir: tmpDir,
    env: {},
    configPath,
    port: 0,
    initialConfig,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    platform: "linux",
  });
  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });

  const resp = await fetch(`http://${host}:${port}/api/workspaces/pick-folder`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(resp.status, 501);
  const body = await resp.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /macOS|手动/);
});

test("Explicit ungrouped sentinel WORKSPACE_NONE ('__none__') persists across reloads, blocks --add-dir & cwd snap-back, restores on move-in, and guards overlapping workspace deletion", async (t) => {
  const tmpDir = makeTempDir("workbench-ws-none-test-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const dirA = path.join(tmpDir, "repo-a");
  const dirB = path.join(tmpDir, "repo-b");
  const dirShared = path.join(tmpDir, "repo-shared");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.mkdirSync(dirShared, { recursive: true });

  const wsStore = new WorkspaceStore({ stateDir: path.join(tmpDir, "state"), logger: makeSilentLogger() });
  const wsPrimary = wsStore.create({ name: "主工作区", folders: [dirA, dirB, dirShared] });
  const wsSecondary = wsStore.create({ name: "辅助工作区", folders: [dirShared] });

  const spawnedSessions = [];
  const seenPrompts = [];

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    workspaceStore: wsStore,
    config: { zombieSweepIntervalMs: 0 },
    sessionFactory: createFakeSessionFactory(
      (info) => spawnedSessions.push(info),
      ({ prompt }) => {
        seenPrompts.push(prompt);
        return "已处理完毕";
      },
    ),
    logger: makeSilentLogger(),
  });
  t.after(async () => {
    await mgr.stop();
  });

  // 1. Create a chat explicitly inside wsPrimary, then move it out to ungrouped via '__none__'
  const chat1 = mgr.createChat({ title: "显式移出测试", workspaceId: wsPrimary.id });
  assert.equal(chat1.workspaceId, wsPrimary.id);
  assert.equal(chat1.defaultCwd, path.resolve(dirA));

  const movedNone = mgr.updateChat(chat1.id, { workspaceId: WORKSPACE_NONE });
  assert.equal(movedNone.workspaceId, WORKSPACE_NONE);
  assert.deepEqual(movedNone.workspaceFolders, []);

  // 2. Create a chat whose defaultCwd sits inside wsPrimary (workspaceId: ''), then move out via legacy compat '' -> normalizes to '__none__'
  const chatCwdMatch = mgr.createChat({ title: "目录命中移出", defaultCwd: dirA });
  assert.equal(chatCwdMatch.workspaceId, "");
  const movedCompat = mgr.updateChat(chatCwdMatch.id, { workspaceId: "" });
  assert.equal(movedCompat.workspaceId, WORKSPACE_NONE);
  assert.deepEqual(movedCompat.workspaceFolders, []);

  // 3. Create a brand-new chat with explicit workspaceId: '__none__' and defaultCwd inside wsPrimary -> preserves '__none__'
  const chatCreatedNone = mgr.createChat({
    title: "新建未分组",
    workspaceId: WORKSPACE_NONE,
    defaultCwd: dirA,
  });
  assert.equal(chatCreatedNone.workspaceId, WORKSPACE_NONE);
  assert.deepEqual(chatCreatedNone.workspaceFolders, []);

  // 4. Verify chats/index.json and per-chat JSON file persist '__none__'
  const indexData = mgr.chatStore.readIndex();
  const idxEntry1 = indexData.chats.find((c) => c.id === chat1.id);
  assert.equal(idxEntry1.workspaceId, WORKSPACE_NONE);
  const diskChat1 = mgr.chatStore.readChatFile(chat1.id);
  assert.equal(diskChat1.workspaceId, WORKSPACE_NONE);

  // 5. Running a turn on '__none__' chat (even though defaultCwd === dirA inside wsPrimary) MUST NOT inject --add-dir or workspace header!
  await mgr.sendOwnerMessage(chat1.id, "检查是否注入多目录");
  assert.equal(spawnedSessions.length, 1);
  assert.equal(spawnedSessions[0].args.includes("--add-dir"), false);
  assert.equal(seenPrompts[0].includes("workspace=主工作区"), false);
  assert.equal(seenPrompts[0].includes("[工作区目录]"), false);

  // 6. Reload into a fresh CollabChatManager from disk -> '__none__' MUST survive reload!
  await mgr.stop();
  const mgr2 = new CollabChatManager({
    rootDir: tmpDir,
    workspaceStore: wsStore,
    config: { zombieSweepIntervalMs: 0 },
    sessionFactory: createFakeSessionFactory(
      (info) => spawnedSessions.push(info),
      ({ prompt }) => {
        seenPrompts.push(prompt);
        return "重载后正常";
      },
    ),
    logger: makeSilentLogger(),
  });
  t.after(async () => {
    await mgr2.stop();
  });

  const reloaded1 = mgr2.getChat(chat1.id);
  const reloadedCompat = mgr2.getChat(chatCwdMatch.id);
  const reloadedCreatedNone = mgr2.getChat(chatCreatedNone.id);
  assert.equal(reloaded1.workspaceId, WORKSPACE_NONE);
  assert.deepEqual(reloaded1.workspaceFolders, []);
  assert.equal(reloadedCompat.workspaceId, WORKSPACE_NONE);
  assert.equal(reloadedCreatedNone.workspaceId, WORKSPACE_NONE);

  // 7. Re-moving chat1 back into wsPrimary restores normal workspace binding & --add-dir multi-folder injection
  const restored = mgr2.updateChat(chat1.id, { workspaceId: wsPrimary.id });
  assert.equal(restored.workspaceId, wsPrimary.id);
  assert.deepEqual(restored.workspaceFolders, [path.resolve(dirA), path.resolve(dirB), path.resolve(dirShared)]);

  const sessionsBeforeRestoreTurn = spawnedSessions.length;
  await mgr2.sendOwnerMessage(chat1.id, "重新归属后检查多目录");
  assert.equal(spawnedSessions.length, sessionsBeforeRestoreTurn + 1);
  const restoredArgs = spawnedSessions[spawnedSessions.length - 1].args;
  const restoredAddDirs = [];
  for (let i = 0; i < restoredArgs.length; i++) {
    if (restoredArgs[i] === "--add-dir" && i + 1 < restoredArgs.length) {
      restoredAddDirs.push(path.resolve(restoredArgs[i + 1]));
      i++;
    }
  }
  assert.deepEqual(restoredAddDirs, [path.resolve(dirB), path.resolve(dirShared)]);

  // 8. Deleting wsPrimary when wsSecondary overlaps dirShared:
  //    - chatA (defaultCwd=dirA, no remaining match) -> reset to ''
  //    - chatShared (defaultCwd=dirShared, overlaps wsSecondary) -> reset to '__none__' so it stays in ungrouped and doesn't jump to wsSecondary!
  const chatShared = mgr2.createChat({ title: "共享目录对话", workspaceId: wsPrimary.id, defaultCwd: dirShared });
  assert.equal(chatShared.workspaceId, wsPrimary.id);

  mgr2.clearWorkspaceFromChats(wsPrimary.id);
  wsStore.delete(wsPrimary.id);

  const afterDelA = mgr2.getChat(chat1.id);
  const afterDelShared = mgr2.getChat(chatShared.id);
  assert.equal(afterDelA.workspaceId, "");
  assert.deepEqual(afterDelA.workspaceFolders, []);
  assert.equal(afterDelShared.workspaceId, WORKSPACE_NONE);
  assert.deepEqual(afterDelShared.workspaceFolders, []);
  // wsSecondary remains intact
  assert.ok(wsStore.get(wsSecondary.id));
});

test("WorkspaceStore constructor rejects non-plain-object first argument with TypeError", () => {
  for (const [label, invalidArg, expectedPattern] of [
    ["string path", "/tmp/workspaces.json", /options object.*got string/i],
    ["null", null, /options object.*got null/i],
    ["array", ["/tmp/workspaces.json"], /options object.*got array/i],
    ["number", 123, /options object.*got number/i],
    ["URL instance", new URL("file:///tmp/workspaces.json"), /options object.*got URL/i],
  ]) {
    assert.throws(
      () => new WorkspaceStore(invalidArg, { logger: makeSilentLogger() }),
      (err) => err instanceof TypeError && expectedPattern.test(err.message),
      `expected TypeError for ${label}`,
    );
  }
});
