import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAdminServer } from "../src/admin-server.mjs";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import { ResourceManager } from "../src/resource-manager.mjs";
import {
  cleanupChatResourcesDir,
  pruneAutoScreenshots,
  pruneAutoScreenshotsSync,
  removeResourceFileSafeSync,
} from "../src/transport/resource-gc.mjs";
import {
  MAX_ARCHIVED_MEDIA_BYTES,
  archiveVolatileMediaFileSync,
  canonicalizeMediaPath,
  isVolatileMediaPath,
  resolveArchivedFallbackPath,
} from "../src/volatile-media-archiver.mjs";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const PNG_BYTES_V2 = Buffer.from([...PNG_BYTES, 0x01, 0x02, 0x03, 0x04]);

function makeTempDir(prefix = "wb-vma-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

function makeFakeSessionFactory() {
  return (opts) => ({
    alive: true,
    conversationId: opts.resumeConversationId || "",
    async sendTurn() { return { response: "ok", workLog: [] }; },
    async abortTurn() {},
    close() { this.alive = false; },
    async closeAndWait() { this.alive = false; },
  });
}

test("isVolatileMediaPath classifies brain, tmp, worktrees as volatile and excludes persistent/repo paths", () => {
  const resourcesBaseDir = "/Users/alice/app/state/resources";
  const attachmentsDir = "/Users/alice/app/state/attachments";
  const worktreesDir = "/Users/alice/app/state/worktrees";
  const brainDirs = ["/Users/alice/.gemini/antigravity-cli/brain"];
  const ctx = { brainDirs, resourcesBaseDir, attachmentsDir, worktreesDir };

  assert.equal(isVolatileMediaPath("/Users/alice/.gemini/antigravity-cli/brain/cid-1/scratch/shot.png", ctx), true);
  assert.equal(isVolatileMediaPath("/tmp/preview.png", ctx), true);
  assert.equal(isVolatileMediaPath("/private/tmp/preview.png", ctx), true);
  assert.equal(isVolatileMediaPath("/var/folders/ab/cd/T/shot.webp", ctx), true);
  assert.equal(isVolatileMediaPath(path.join(os.tmpdir(), "cap.png"), ctx), true);
  assert.equal(isVolatileMediaPath("/Users/alice/app/state/worktrees/wt-1/out/ui.png", ctx), true);
  assert.equal(isVolatileMediaPath("/Users/alice/custom-wt/ui.png", { ...ctx, extraVolatileRoots: ["/Users/alice/custom-wt"] }), true);

  assert.equal(isVolatileMediaPath(`${resourcesBaseDir}/chat_1/archived/abc123456789_shot.png`, ctx), false);
  assert.equal(isVolatileMediaPath(`${attachmentsDir}/upload_1.png`, ctx), false);
  assert.equal(isVolatileMediaPath("/Users/alice/projects/demo/assets/logo.png", ctx), false);

  // Even when rootDir itself resides under os.tmpdir(), persistent dirs must win over tmp roots
  const tmpRoot = makeTempDir("wb-vma-persist-");
  try {
    const tmpCtx = {
      brainDirs: [path.join(tmpRoot, "brain")],
      resourcesBaseDir: path.join(tmpRoot, "state", "resources"),
      attachmentsDir: path.join(tmpRoot, "state", "attachments"),
      worktreesDir: path.join(tmpRoot, "state", "worktrees"),
    };
    assert.equal(isVolatileMediaPath(path.join(tmpCtx.resourcesBaseDir, "c1", "a.png"), tmpCtx), false);
    assert.equal(isVolatileMediaPath(path.join(tmpCtx.attachmentsDir, "b.png"), tmpCtx), false);
    assert.equal(isVolatileMediaPath(path.join(tmpCtx.brainDirs[0], "cid", "c.png"), tmpCtx), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("registerExplicitResource archives volatile media safely, avoids collisions, preserves dedupeKey/title/external url, and skips persistent/invalid files", (t) => {
  const rootDir = makeTempDir("wb-vma-reg-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const brainBase = path.join(rootDir, "brain");
  const cidDir = path.join(brainBase, "11111111-1111-1111-1111-111111111111");
  const dirA = path.join(cidDir, "scratch", "a");
  const dirB = path.join(cidDir, "scratch", "b");
  const wtDir = path.join(rootDir, "state", "worktrees", "wt_1");
  const attDir = path.join(rootDir, "state", "attachments");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });
  fs.mkdirSync(attDir, { recursive: true });

  const shotA = path.join(dirA, "首页截图.png");
  const shotB = path.join(dirB, "首页截图.png");
  const wtImg = path.join(wtDir, "board.webp");
  const attImg = path.join(attDir, "keep_att.png");
  const emptyImg = path.join(dirA, "empty.png");
  const missingImg = path.join(dirA, "missing.png");
  const oversizedImg = path.join(dirA, "huge.png");
  fs.writeFileSync(shotA, PNG_BYTES);
  fs.writeFileSync(shotB, PNG_BYTES_V2);
  fs.writeFileSync(wtImg, PNG_BYTES);
  fs.writeFileSync(attImg, PNG_BYTES);
  fs.writeFileSync(emptyImg, Buffer.alloc(0));
  fs.writeFileSync(oversizedImg, Buffer.alloc(MAX_ARCHIVED_MEDIA_BYTES + 1, 1));

  const rm = new ResourceManager({ rootDir, brainDirs: [brainBase], logger: makeSilentLogger() });
  const chat = { id: "chat_reg", defaultCwd: rootDir, members: [], timeline: [], resources: [] };

  const resA = rm.registerExplicitResource(chat, { kind: "evidence", path: shotA, title: "首页截图.png", url: "https://example.com/preview" }, { source: "agent" });
  const resB = rm.registerExplicitResource(chat, { kind: "evidence", path: shotB, title: "首页截图.png" }, { source: "agent" });
  const resWt = rm.registerExplicitResource(chat, { kind: "artifact", path: wtImg }, { source: "agent" });
  const resAtt = rm.registerExplicitResource(chat, { kind: "evidence", path: attImg }, { source: "agent" });
  const resEmpty = rm.registerExplicitResource(chat, { kind: "evidence", path: emptyImg }, { source: "agent" });
  const resMissing = rm.registerExplicitResource(chat, { kind: "evidence", path: missingImg }, { source: "agent" });
  const resHuge = rm.registerExplicitResource(chat, { kind: "evidence", path: oversizedImg }, { source: "agent" });

  const archivedRoot = path.join(rootDir, "state", "resources", "chat_reg", "archived");
  assert.ok(resA.path.startsWith(fs.realpathSync(archivedRoot)));
  assert.ok(resB.path.startsWith(fs.realpathSync(archivedRoot)));
  assert.notEqual(resA.path, resB.path, "same basename in different dirs must not collide");
  assert.equal(resA.dedupeKey, `evidence:path:${fs.realpathSync(shotA)}`);
  assert.equal(resA.meta.originalPath, fs.realpathSync(shotA));
  assert.equal(resA.meta.archivedPath, resA.path);
  assert.equal(resA.title, "首页截图.png", "human-readable title must not show hash prefix");
  assert.equal(resA.url, "https://example.com/preview", "external webpage url must be preserved");
  assert.ok(resA.rawUrl.includes(encodeURIComponent(resA.path)));
  assert.ok(resB.url.includes(encodeURIComponent(resB.path)));
  assert.ok(resWt.path.startsWith(fs.realpathSync(archivedRoot)), "worktree image must be archived");

  // Persistent attachment is NOT copied into archived/
  assert.equal(resAtt.path, fs.realpathSync(attImg));
  assert.equal(resAtt.meta.archivedPath, undefined);

  // Invalid/empty/missing/oversized degrade gracefully without throwing
  assert.equal(resEmpty.meta.archivedPath, undefined);
  assert.equal(resMissing.meta.archivedPath, undefined);
  assert.equal(resHuge.meta.archivedPath, undefined);

  // Idempotency: unchanged source is not rewritten; same path overwrites in place without piling up
  const firstCopy = archiveVolatileMediaFileSync(shotA, { resourcesBaseDir: rm.resourcesBaseDir, chatId: chat.id });
  assert.equal(firstCopy.copied, false);
  const filesBefore = fs.readdirSync(archivedRoot).length;
  const futureSec = Date.now() / 1000 + 5;
  fs.writeFileSync(shotA, PNG_BYTES_V2);
  fs.utimesSync(shotA, futureSec, futureSec);
  const refreshed = archiveVolatileMediaFileSync(shotA, { resourcesBaseDir: rm.resourcesBaseDir, chatId: chat.id });
  assert.equal(refreshed.copied, true);
  assert.equal(refreshed.archivedPath, resA.path);
  assert.deepEqual(fs.readFileSync(resA.path), PNG_BYTES_V2);
  assert.equal(fs.readdirSync(archivedRoot).length, filesBefore);
});

test("syncChatResources deduplicates, keeps archived paths after source deletion, refreshes on change, and heals missing archive", async (t) => {
  const rootDir = makeTempDir("wb-vma-sync-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const brainBase = path.join(rootDir, "brain");
  const cid = "22222222-2222-2222-2222-222222222222";
  const convDir = path.join(brainBase, cid);
  fs.mkdirSync(convDir, { recursive: true });
  const proofPath = path.join(convDir, "ui_proof.png");
  fs.writeFileSync(proofPath, PNG_BYTES);

  const rm = new ResourceManager({ rootDir, brainDirs: [brainBase], logger: makeSilentLogger() });
  const chat = {
    id: "chat_sync",
    defaultCwd: rootDir,
    members: [{ id: "m_dev", role: "dev", label: "研发", conversationId: cid }],
    timeline: [
      {
        id: "msg_1",
        kind: "member",
        ts: Date.now(),
        sender: { memberId: "m_dev", role: "dev", label: "研发" },
        text: `截图见 [proof](file://${proofPath})`,
        workLog: [{ kind: "tool", toolName: "write_file", rawPath: proofPath, verb: "Created" }],
      },
    ],
    resources: [],
  };

  const s1 = rm.syncChatResources(chat);
  assert.equal(s1.changed, true);
  const evList = chat.resources.filter((r) => r.kind === "evidence");
  assert.equal(evList.length, 1);
  const ev = evList[0];
  const archivedPath = ev.meta.archivedPath;
  assert.equal(ev.path, archivedPath);
  assert.equal(ev.meta.originalPath, fs.realpathSync(proofPath));
  assert.equal(ev.title, "ui_proof.png");
  assert.deepEqual(fs.readFileSync(archivedPath), PNG_BYTES);

  // Repeat sync hits fast path without duplicating or reverting
  const s2 = rm.syncChatResources(chat);
  assert.equal(s2.changed, false);
  assert.equal(chat.resources.filter((r) => r.kind === "evidence").length, 1);

  // Source modification refreshes archived copy in-place
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(proofPath, PNG_BYTES_V2);
  const s3 = rm.syncChatResources(chat);
  assert.equal(s3.changed, true);
  assert.equal(chat.resources.filter((r) => r.kind === "evidence").length, 1);
  assert.deepEqual(fs.readFileSync(archivedPath), PNG_BYTES_V2);

  // If archive file is somehow deleted while original survives, next full sync heals it
  fs.unlinkSync(archivedPath);
  chat.resources[0] = { ...chat.resources[0] };
  const sHeal = rm.syncChatResources(chat);
  assert.equal(sHeal.changed, true);
  assert.equal(fs.existsSync(archivedPath), true);
  assert.deepEqual(fs.readFileSync(archivedPath), PNG_BYTES_V2);

  // Delete entire brain/<cid>; subsequent sync MUST keep archived path and never regress
  fs.rmSync(convDir, { recursive: true, force: true });
  const s4 = rm.syncChatResources(chat);
  const afterEv = chat.resources.find((r) => r.id === ev.id);
  assert.ok(afterEv, "archived evidence must survive brain removal");
  assert.equal(afterEv.path, archivedPath);
  assert.equal(afterEv.meta.originalPath, canonicalizeMediaPath(proofPath));
  assert.ok(afterEv.rawUrl.includes(encodeURIComponent(archivedPath)));
  assert.equal(fs.existsSync(archivedPath), true);
  assert.equal(s4.resources.filter((r) => r.kind === "evidence").length, 1);
});

test("removeMember archives pre-existing unarchived brain & worktree media before cleanup, and /api/chats/:id/files/raw falls back with 200", async (t) => {
  const rootDir = makeTempDir("wb-vma-remove-");
  const agyHome = path.join(rootDir, "agy-home");
  const brainBase = path.join(agyHome, "brain");
  const cid = "33333333-3333-3333-3333-333333333333";
  const convDir = path.join(brainBase, cid);
  const wtDir = path.join(rootDir, "custom-worktree");
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(path.join(agyHome, "conversations"), { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });

  const brainImg = path.join(convDir, "dismiss_proof.png");
  const wtImg = path.join(wtDir, "wt_proof.png");
  const brainDoc = path.join(convDir, "plan.md");
  fs.writeFileSync(brainImg, PNG_BYTES);
  fs.writeFileSync(wtImg, PNG_BYTES_V2);
  fs.writeFileSync(brainDoc, "# Plan\n");

  const rm = new ResourceManager({ rootDir, brainDirs: [brainBase], logger: makeSilentLogger() });
  const order = [];
  const worktreeManager = {
    async cleanupWorktree({ worktreePath }) {
      order.push("cleanup_worktree");
      fs.rmSync(worktreePath, { recursive: true, force: true });
      return true;
    },
  };
  const mgr = new CollabChatManager({
    rootDir,
    resourceManager: rm,
    worktreeManager,
    agyHomeDir: agyHome,
    cleanupBrainDir: true,
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async () => {
      order.push("exec_agy_clean");
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    resourceManager: rm,
    worktreeManager,
    collabChats: mgr,
    logger: makeSilentLogger(),
  });
  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;
  t.after(async () => {
    await admin.stop();
    mgr.dispose();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const chat = mgr.createChat({ title: "移出保底归档测试", defaultCwd: rootDir });
  const { member: dev } = await mgr.inviteMember(chat.id, { role: "dev", label: "研发·归档", cwd: wtDir });
  const rawChat = mgr.getRawChat(chat.id);
  const rawDev = rawChat.members.find((m) => m.id === dev.id);
  Object.assign(rawDev, { conversationId: cid, worktreePath: wtDir, ownedWorktree: true });

  // Seed unarchived legacy entries directly into chat.resources (bypassing registerExplicitResource)
  const brainImgReal = fs.realpathSync(brainImg);
  const wtImgReal = fs.realpathSync(wtImg);
  const brainDocReal = fs.realpathSync(brainDoc);
  rawChat.resources.push(
    { id: "r_brain_img", dedupeKey: `evidence:path:${brainImgReal}`, kind: "evidence", subtype: "image", title: "dismiss_proof.png", path: brainImgReal, url: `/api/chats/${chat.id}/files/raw?path=${encodeURIComponent(brainImgReal)}`, rawUrl: `/api/chats/${chat.id}/files/raw?path=${encodeURIComponent(brainImgReal)}`, mimeType: "image/png", meta: {} },
    { id: "r_wt_img", dedupeKey: `evidence:path:${wtImgReal}`, kind: "evidence", subtype: "image", title: "wt_proof.png", path: wtImgReal, url: `/api/chats/${chat.id}/files/raw?path=${encodeURIComponent(wtImgReal)}`, rawUrl: `/api/chats/${chat.id}/files/raw?path=${encodeURIComponent(wtImgReal)}`, mimeType: "image/png", meta: {} },
    { id: "r_brain_doc", dedupeKey: `doc:path:${brainDocReal}`, kind: "doc", subtype: "brain_doc", title: "Plan", path: brainDocReal, url: "", rawUrl: `/api/chats/${chat.id}/files/raw?path=${encodeURIComponent(brainDocReal)}`, mimeType: "text/markdown", meta: {} },
  );
  mgr.chatStore.saveChat(rawChat);

  const archiveEvents = [];
  const prevOnEvent = rm.onEvent;
  rm.onEvent = (type, payload) => {
    if (type === "resource_updated") {
      archiveEvents.push({
        type,
        payload,
        snapshot: Array.isArray(payload?.resources) ? payload.resources.map((r) => ({ id: r.id, path: r.path, archivedPath: r.meta?.archivedPath })) : null,
        at: order.length,
      });
    }
    return prevOnEvent(type, payload);
  };
  const removed = await mgr.removeMember(chat.id, dev.id, { reason: "任务完成" });
  assert.equal(removed, true);
  await mgr.flushAgyConversationCleanups();
  assert.ok(archiveEvents.length >= 1, "archiveResourcesForDirs must emit resource_updated");
  assert.equal(archiveEvents[0].at, 0, "archiving must happen strictly before execAgy and cleanupWorktree");
  assert.equal(archiveEvents[0].payload.chatId, chat.id);
  assert.ok(Array.isArray(archiveEvents[0].payload.resources), "resource_updated payload must include resources array");
  assert.ok(archiveEvents[0].snapshot.some((r) => r.id === "r_brain_img" && r.archivedPath && r.path === r.archivedPath));
  assert.ok(archiveEvents[0].snapshot.some((r) => r.id === "r_wt_img" && r.archivedPath && r.path === r.archivedPath));
  assert.ok(order.includes("exec_agy_clean") && order.includes("cleanup_worktree"));

  // Both brain/<cid> and owned worktree must actually be deleted!
  assert.equal(fs.existsSync(convDir), false, "cleanupAgyBrainDir should delete brain/<cid>");
  assert.equal(fs.existsSync(wtDir), false, "cleanupWorktree should delete owned worktree");

  const updatedChat = mgr.getRawChat(chat.id);
  const recBrain = updatedChat.resources.find((r) => r.id === "r_brain_img");
  const recWt = updatedChat.resources.find((r) => r.id === "r_wt_img");
  const recDoc = updatedChat.resources.find((r) => r.id === "r_brain_doc");
  assert.ok(recBrain.meta.archivedPath && fs.existsSync(recBrain.meta.archivedPath));
  assert.ok(recWt.meta.archivedPath && fs.existsSync(recWt.meta.archivedPath));
  assert.equal(recDoc.meta.archivedPath, undefined, "non-media markdown doc should not be archived");

  // Direct fallback helper works including /tmp <-> /private/tmp alias
  const tmpAlias = brainImgReal.startsWith("/private/") ? brainImgReal.slice(8) : brainImgReal;
  assert.equal(rm.resolveArchivedFallbackPath(updatedChat, tmpAlias), recBrain.meta.archivedPath);
  assert.equal(rm.resolveArchivedFallbackPath(updatedChat, brainImgReal), recBrain.meta.archivedPath);
  assert.equal(rm.readFilePreview(updatedChat, { filePath: brainImgReal }).path, recBrain.meta.archivedPath);

  // HTTP /api/chats/:id/files/raw seamlessly serves 200 OK for deleted original brain & worktree paths
  const rawResp = await fetch(`${base}/api/chats/${encodeURIComponent(chat.id)}/files/raw?path=${encodeURIComponent(brainImgReal)}`);
  assert.equal(rawResp.status, 200);
  assert.deepEqual(Buffer.from(await rawResp.arrayBuffer()), PNG_BYTES);

  const headResp = await fetch(`${base}/api/chats/${encodeURIComponent(chat.id)}/files/raw?path=${encodeURIComponent(wtImgReal)}`, { method: "HEAD" });
  assert.equal(headResp.status, 200);

  // Tampered archivedPath outside archived/ is rejected
  const tamperedChat = {
    id: chat.id,
    resources: [{ id: "evil", meta: { originalPath: "/tmp/ghost.png", archivedPath: path.join(rootDir, "secret.png") }, path: path.join(rootDir, "secret.png") }],
  };
  fs.writeFileSync(path.join(rootDir, "secret.png"), PNG_BYTES);
  assert.equal(resolveArchivedFallbackPath(tamperedChat, "/tmp/ghost.png", { resourcesBaseDir: rm.resourcesBaseDir }), "");
});

test("resource-gc deletes single archived file safely, never prunes archived/ during screenshot quota GC, and removes all on chat delete", async (t) => {
  const rootDir = makeTempDir("wb-vma-gc-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const brainBase = path.join(rootDir, "brain");
  const convDir = path.join(brainBase, "44444444-4444-4444-4444-444444444444");
  fs.mkdirSync(convDir, { recursive: true });
  const shot1 = path.join(convDir, "browser_screenshot_arch1.png");
  const shot2 = path.join(convDir, "browser_screenshot_arch2.png");
  fs.writeFileSync(shot1, PNG_BYTES);
  fs.writeFileSync(shot2, PNG_BYTES_V2);

  const rm = new ResourceManager({ rootDir, brainDirs: [brainBase], logger: makeSilentLogger() });
  const chat = { id: "chat_gc", defaultCwd: rootDir, members: [], timeline: [], resources: [] };
  const r1 = rm.registerExplicitResource(chat, { kind: "evidence", path: shot1 }, { source: "agent" });
  const r2 = rm.registerExplicitResource(chat, { kind: "evidence", path: shot2 }, { source: "agent" });
  assert.equal(fs.existsSync(r1.path), true);
  assert.equal(fs.existsSync(r2.path), true);

  // Add 22 top-level auto screenshots and trigger both sync and async quota pruning
  for (let i = 0; i < 22; i++) {
    rm.saveEvidenceFile(chat, { name: `browser_screenshot_top_${i}.png`, buffer: Buffer.alloc(1024, i) });
  }
  const syncRes = pruneAutoScreenshotsSync(rm.resourcesBaseDir, chat.id, chat.resources, { maxCount: 2, mutateResources: true });
  assert.equal(syncRes.ok, true);
  const asyncRes = await pruneAutoScreenshots(rm.resourcesBaseDir, chat.id, chat.resources, { maxCount: 1, mutateResources: true });
  assert.equal(asyncRes.ok, true);

  // Archived files and records MUST remain completely untouched
  assert.equal(fs.existsSync(r1.path), true);
  assert.equal(fs.existsSync(r2.path), true);
  assert.ok(chat.resources.some((r) => r.id === r1.id));
  assert.ok(chat.resources.some((r) => r.id === r2.id));

  // Single resource delete removes only r1's archived file (not r2's)
  assert.equal(rm.removeChatResource(chat, r1.id), true);
  assert.equal(fs.existsSync(r1.path), false);
  assert.equal(fs.existsSync(r2.path), true);

  // Symlink inside archived/ must never be unlinked
  const outsideFile = path.join(rootDir, "do_not_delete.png");
  fs.writeFileSync(outsideFile, PNG_BYTES);
  const archDir = path.dirname(r2.path);
  const symPath = path.join(archDir, "bad_sym.png");
  fs.symlinkSync(outsideFile, symPath);
  const symDel = removeResourceFileSafeSync(rm.resourcesBaseDir, chat.id, { path: symPath, meta: { archivedPath: symPath } });
  assert.equal(symDel.removed, false);
  assert.equal(fs.existsSync(outsideFile), true);

  // Deleting chat removes archived/ directory completely
  const cleaned = await cleanupChatResourcesDir(rm.resourcesBaseDir, chat.id);
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.removed, true);
  assert.equal(fs.existsSync(path.join(rm.resourcesBaseDir, chat.id)), false);
});
