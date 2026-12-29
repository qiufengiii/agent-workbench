import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAdminServer } from "../src/admin-server.mjs";

function makeTempDir(prefix = "wb-summary-res-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("summary chat contract omits resources while keeping resourceSummary and full/_buildChatMetaPatch preserve resources", async () => {
  const rootDir = makeTempDir();
  const ws = path.join(rootDir, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const shotPath = path.join(ws, "battle_proof.png");
  fs.writeFileSync(shotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    initialConfig: { allowAllSessions: true, agent: { cwd: ws } },
    chatSessionFactory: () => ({ runTurn: async () => "ok", abort: () => {}, reset: () => {} }),
  });

  try {
    const { host, port } = await admin.start();
    const base = `http://${host}:${port}`;

    const created = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Summary Resources Contract", defaultCwd: ws }),
      })
    ).json();
    assert.equal(created.ok, true);
    const chatId = created.chat.id;

    // Register real primary evidence + secondary test-like resource
    const addedEv = await (
      await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/resources`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "evidence", title: "战斗截图", path: shotPath }),
      })
    ).json();
    assert.equal(addedEv.ok, true);

    const rawChat = admin.collabChats.getRawChat(chatId);
    assert.equal(rawChat.resources.length, 1);

    // 1. Direct _formatChatForApi({ includeTimeline: false }) omits `resources` key entirely (no fake [])
    const summaryFormatted = admin.collabChats._formatChatForApi(rawChat, { includeTimeline: false });
    assert.equal(summaryFormatted._summary, true);
    assert.equal(Object.prototype.hasOwnProperty.call(summaryFormatted, "resources"), false);
    assert.equal(summaryFormatted.resources, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(summaryFormatted, "questionHistory"), false);
    assert.equal(summaryFormatted.resourceSummary.total, 1);
    assert.equal(summaryFormatted.resourceSummary.primaryTotal, 1);
    assert.equal(summaryFormatted.resourceSummary.evidence, 1);

    // 2. Direct _formatChatForApi({ includeTimeline: true }) keeps full resources
    const fullFormatted = admin.collabChats._formatChatForApi(rawChat, { includeTimeline: true });
    assert.equal(Array.isArray(fullFormatted.resources), true);
    assert.equal(fullFormatted.resources.length, 1);
    assert.equal(fullFormatted.resources[0].title, "战斗截图");

    // 3. _buildChatMetaPatch explicitly preserves full chat.resources
    const metaPatch = admin.collabChats._buildChatMetaPatch(rawChat);
    assert.ok(metaPatch);
    assert.equal(Array.isArray(metaPatch.resources), true);
    assert.equal(metaPatch.resources.length, 1);
    assert.equal(metaPatch.resources[0].title, "战斗截图");
    assert.equal(metaPatch.resourceSummary.total, 1);
    assert.equal(metaPatch.resourceSummary.primaryTotal, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(metaPatch, "_summary"), false);

    // 4. listChats({ includeTimeline: false }) omits resources key
    const listedSummary = admin.collabChats
      .listChats({ includeArchived: true, includeTimeline: false })
      .find((c) => c.id === chatId);
    assert.ok(listedSummary);
    assert.equal(Object.prototype.hasOwnProperty.call(listedSummary, "resources"), false);
    assert.equal(listedSummary.resourceSummary.total, 1);

    // 5. GET /api/chats?summary=1 omits resources key and includes accurate resourceSummary
    const sumRes = await (await fetch(`${base}/api/chats?summary=1`)).json();
    assert.equal(sumRes.ok, true);
    const sumChat = sumRes.chats.find((c) => c.id === chatId);
    assert.ok(sumChat);
    assert.equal(sumChat._summary, true);
    assert.equal(Object.prototype.hasOwnProperty.call(sumChat, "resources"), false);
    assert.equal(sumChat.resourceSummary.total, 1);
    assert.equal(sumChat.resourceSummary.primaryTotal, 1);
    assert.equal(sumChat.resourceSummary.evidence, 1);

    // 6. GET /api/chats (full) and GET /api/chats/:id preserve full resources
    const fullListRes = await (await fetch(`${base}/api/chats`)).json();
    const fullListChat = fullListRes.chats.find((c) => c.id === chatId);
    assert.equal(fullListChat.resources.length, 1);

    const detailRes = await (await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}`)).json();
    assert.equal(detailRes.chat.resources.length, 1);
    assert.equal(detailRes.chat.resourceSummary.primaryTotal, 1);
  } finally {
    await admin.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
