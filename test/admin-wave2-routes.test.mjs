import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAdminServer } from "../src/admin-server.mjs";
import { hashPassword } from "../src/remote-auth.mjs";

function makeTempDir(prefix = "wb-admin-wave2-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeSessionFactory(onTurn) {
  let seq = 0;
  return (opts) => {
    const id = `fake-w2-conv-${++seq}`;
    let alive = true;
    return {
      get alive() {
        return alive;
      },
      conversationId: opts.resumeConversationId || id,
      async sendTurn(prompt) {
        const res = onTurn ? await onTurn({ ...opts, prompt }) : "收到并已处理";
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

function initTempGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo Repo\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoDir, stdio: "ignore" });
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

test("Wave 2 admin-server routes: static assets, providers, workspaces, chats quick-entry, automations, extensions, inbox, permissions, terminals, git-ops, checkpoints, export", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const dataDir = path.join(tmpDir, "data");
  const fakeHome = path.join(tmpDir, "home");
  const repoDir = path.join(tmpDir, "repo-demo");
  const outsideDir = path.join(tmpDir, "outside-secret");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "OUTSIDE", "utf8");
  initTempGitRepo(repoDir);

  // Seed fakeHome with Skill, Rule, MCP config & Hook
  const skillPath = path.join(fakeHome, ".gemini", "config", "skills", "demo-skill", "SKILL.md");
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  fs.writeFileSync(skillPath, "---\nname: demo-skill\ndescription: 测试技能\n---\n\n# Demo Skill\n", "utf8");

  const mcpPath = path.join(fakeHome, ".gemini", "antigravity-cli", "mcp_config.json");
  fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
  fs.writeFileSync(
    mcpPath,
    JSON.stringify(
      {
        mcpServers: {
          "sample-srv": {
            command: process.execPath,
            args: ["-v"],
            env: { API_TOKEN: "sk-secret1234567890" },
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const settingsPath = path.join(fakeHome, ".gemini", "config", "settings.json");
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({ hooks: { SessionStart: [{ type: "command", command: "echo hi" }] } }, null, 2),
    "utf8",
  );

  const providerCalls = [];
  const automationExecs = [];
  const deliveredPrompts = [];

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    extensionsHomeDir: fakeHome,
    chatSessionFactory: makeFakeSessionFactory(({ prompt }) => {
      deliveredPrompts.push(prompt);
      return { response: "已处理快捷输入", workLog: [] };
    }),
    executeAutomationTask: async (task) => {
      automationExecs.push(task.id);
      if (task.name.includes("失败")) {
        throw new Error("模拟任务失败");
      }
      return { chatId: "chat_auto_res_1", summary: "自动化巡检完成" };
    },
    detectAvailableProviders: async ({ forceRefresh }) => {
      providerCalls.push(Boolean(forceRefresh));
      return [
        { id: "agy", name: "Antigravity (agy)", available: true, version: "1.0.0" },
        { id: "claude", name: "Claude Code", available: false, version: "" },
      ];
    },
  });

  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });
  const base = `http://${host}:${port}`;

  // 1. New static assets served properly
  for (const asset of [
    "/automations-panel.js",
    "/automations-panel.css",
    "/extensions-panel.js",
    "/extensions-panel.css",
    "/inbox-panel.js",
    "/terminal-tab.js",
    "/permission-dock.js",
    "/context-meter.js",
    "/voice-input.js",
    "/file-mention-picker.js",
    "/mermaid-lite.js",
  ]) {
    const r = await fetch(`${base}${asset}`);
    assert.equal(r.status, 200, `Expected 200 for static asset ${asset}`);
    const ct = r.headers.get("content-type") || "";
    assert.ok(
      asset.endsWith(".css") ? ct.includes("text/css") : ct.includes("javascript"),
      `Unexpected content-type for ${asset}: ${ct}`,
    );
  }

  // 2. Providers endpoint (cached & refresh=1)
  const prov1 = await reqJson(base, "/api/providers");
  assert.equal(prov1.status, 200);
  assert.equal(prov1.json.ok, true);
  assert.equal(prov1.json.providers.length, 2);
  const prov2 = await reqJson(base, "/api/providers?refresh=1");
  assert.equal(prov2.status, 200);
  assert.deepEqual(providerCalls, [false, true]);

  // 3. Workspaces extended fields (POST + PUT + validation)
  const wsCreate = await reqJson(base, "/api/workspaces", {
    method: "POST",
    body: {
      name: "Wave2工作区",
      folders: [repoDir],
      color: "#3b82f6",
      instructions: "优先使用纯 Node.js",
      defaultModel: "gemini-2.5-pro",
      defaultEffort: "high",
      defaultPermissionMode: "safe_auto",
      defaultPreviewCommand: "node server.mjs --port {{port}}",
      envVars: { DEMO_FLAG: "1" },
    },
  });
  assert.equal(wsCreate.status, 201);
  const wsId = wsCreate.json.workspace.id;
  assert.equal(wsCreate.json.workspace.instructions, "优先使用纯 Node.js");
  assert.equal(wsCreate.json.workspace.defaultPermissionMode, "safe_auto");
  assert.deepEqual(wsCreate.json.workspace.envVars, { DEMO_FLAG: "1" });

  const wsPut = await reqJson(base, `/api/workspaces/${encodeURIComponent(wsId)}`, {
    method: "PUT",
    body: {
      defaultPermissionMode: "full_auto",
      envVars: { DEMO_FLAG: "2", EXTRA_KEY: "abc" },
    },
  });
  assert.equal(wsPut.status, 200);
  assert.equal(wsPut.json.workspace.defaultPermissionMode, "full_auto");
  assert.deepEqual(wsPut.json.workspace.envVars, { DEMO_FLAG: "2", EXTRA_KEY: "abc" });

  const wsBadPut = await reqJson(base, `/api/workspaces/${encodeURIComponent(wsId)}`, {
    method: "PUT",
    body: { defaultPermissionMode: "invalid_mode" },
  });
  assert.equal(wsBadPut.status, 400);

  // 4. POST /api/chats with permissionMode, provider & macOS Quick Entry initialPrompt/initialAttachments
  const badChat = await reqJson(base, "/api/chats", {
    method: "POST",
    body: { title: "非法权限", permissionMode: "god_mode" },
  });
  assert.equal(badChat.status, 400);

  const attCreate = await reqJson(base, "/api/attachments", {
    method: "POST",
    body: { name: "clip.txt", textContent: "Quick Entry snippet" },
  });
  assert.equal(attCreate.status, 201);

  const chatCreate = await reqJson(base, "/api/chats", {
    method: "POST",
    body: {
      title: "Wave2主对话",
      workspaceId: wsId,
      defaultCwd: repoDir,
      permissionMode: "readonly",
      provider: "agy",
      initialPrompt: "请排查当前仓库状态",
      initialAttachments: [attCreate.json.attachment],
    },
  });
  assert.equal(chatCreate.status, 201);
  const chatId = chatCreate.json.chat.id;
  assert.equal(chatCreate.json.chat.permissionMode, "readonly");
  // Wait briefly for async initialPrompt delivery
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(deliveredPrompts.some((p) => p.includes("请排查当前仓库状态")));

  // 5. Automations CRUD + toggle + run + runs + error validation
  const autoBad = await reqJson(base, "/api/automations", {
    method: "POST",
    body: { name: "bad", scheduleType: "cron", cronExpr: "invalid", prompt: "hi" },
  });
  assert.equal(autoBad.status, 400);

  const autoOk = await reqJson(base, "/api/automations", {
    method: "POST",
    body: {
      name: "每日巡检",
      scheduleType: "cron",
      cronExpr: "0 9 * * 1-5",
      prompt: "检查状态",
      cwd: repoDir,
    },
  });
  assert.equal(autoOk.status, 201);
  const autoId = autoOk.json.task.id;

  const autoFail = await reqJson(base, "/api/automations", {
    method: "POST",
    body: {
      name: "必然失败任务",
      scheduleType: "interval",
      intervalMinutes: 30,
      prompt: "触发失败",
    },
  });
  assert.equal(autoFail.status, 201);
  const failAutoId = autoFail.json.task.id;

  const autoList = await reqJson(base, "/api/automations");
  assert.equal(autoList.status, 200);
  assert.equal(autoList.json.tasks.length, 2);

  const autoPut = await reqJson(base, `/api/automations/${encodeURIComponent(autoId)}`, {
    method: "PUT",
    body: { name: "每日巡检v2", intervalMinutes: 15, scheduleType: "interval" },
  });
  assert.equal(autoPut.status, 200);
  assert.equal(autoPut.json.task.name, "每日巡检v2");

  const autoToggle = await reqJson(base, `/api/automations/${encodeURIComponent(autoId)}/toggle`, {
    method: "POST",
    body: { enabled: false },
  });
  assert.equal(autoToggle.status, 200);
  assert.equal(autoToggle.json.task.enabled, false);

  const autoRun = await reqJson(base, `/api/automations/${encodeURIComponent(autoId)}/run`, {
    method: "POST",
    body: {},
  });
  assert.equal(autoRun.status, 200);
  assert.equal(autoRun.json.ok, true);
  assert.equal(autoRun.json.run.chatId, "chat_auto_res_1");
  assert.ok(automationExecs.includes(autoId));

  // Run failing automation so it appears in Inbox!
  const autoFailRun = await reqJson(base, `/api/automations/${encodeURIComponent(failAutoId)}/run`, {
    method: "POST",
    body: {},
  });
  assert.equal(autoFailRun.status, 200);
  assert.equal(autoFailRun.json.run.status, "error");

  const autoRuns = await reqJson(base, `/api/automations/${encodeURIComponent(autoId)}/runs`);
  assert.equal(autoRuns.status, 200);
  assert.equal(autoRuns.json.runs.length, 1);

  const autoMissingRuns = await reqJson(base, "/api/automations/auto_missing/runs");
  assert.equal(autoMissingRuns.status, 404);

  const autoDel = await reqJson(base, `/api/automations/${encodeURIComponent(autoId)}`, {
    method: "DELETE",
  });
  assert.equal(autoDel.status, 200);

  // 6. Extensions & Templates routes (including sandbox security 403)
  const extAll = await reqJson(base, `/api/extensions?cwd=${encodeURIComponent(repoDir)}`);
  assert.equal(extAll.status, 200);
  assert.equal(extAll.json.skills.length, 1);
  assert.equal(extAll.json.mcpServers.length, 1);
  assert.equal(extAll.json.hooks.length, 1);
  assert.equal(JSON.stringify(extAll.json).includes("sk-secret1234567890"), false);

  const extFileGet = await reqJson(base, `/api/extensions/file?path=${encodeURIComponent(skillPath)}`);
  assert.equal(extFileGet.status, 200);
  assert.match(extFileGet.json.content, /Demo Skill/);

  const extFilePut = await reqJson(base, "/api/extensions/file", {
    method: "PUT",
    body: { path: skillPath, content: "---\nname: demo-skill\ndescription: 已更新\n---\n\n# Updated\n" },
  });
  assert.equal(extFilePut.status, 200);

  const extForbidden = await reqJson(base, `/api/extensions/file?path=${encodeURIComponent("/etc/passwd")}`);
  assert.equal(extForbidden.status, 403);
  const extMissingParam = await reqJson(base, "/api/extensions/file");
  assert.equal(extMissingParam.status, 400);

  const mcpBadToggle = await reqJson(base, "/api/extensions/mcp/toggle", {
    method: "POST",
    body: { name: "sample-srv", enabled: "yes" },
  });
  assert.equal(mcpBadToggle.status, 400);

  const mcpToggle = await reqJson(base, "/api/extensions/mcp/toggle", {
    method: "POST",
    body: { name: "sample-srv", enabled: false },
  });
  assert.equal(mcpToggle.status, 200);
  assert.equal(mcpToggle.json.server.enabled, false);

  const tplCreate = await reqJson(base, "/api/extensions/templates", {
    method: "POST",
    body: { cmd: "audit", title: "安全审计", desc: "检查权限边界", prompt: "请审计当前 Diff。", scope: "global" },
  });
  assert.equal(tplCreate.status, 201);
  const tplId = tplCreate.json.template.id;
  assert.equal(tplCreate.json.template.cmd, "/audit");

  const tplList = await reqJson(base, "/api/extensions/templates");
  assert.equal(tplList.status, 200);
  assert.equal(tplList.json.templates.length, 1);

  const tplDel = await reqJson(base, `/api/extensions/templates/${encodeURIComponent(tplId)}`, {
    method: "DELETE",
  });
  assert.equal(tplDel.status, 200);
  assert.equal(tplDel.json.templates.length, 0);

  // 7. Permissions routes + Inbox aggregation & dismiss/clear-dismissed
  const permModeBad = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/permission-mode`, {
    method: "PUT",
    body: { permissionMode: "invalid" },
  });
  assert.equal(permModeBad.status, 400);

  const permModeOk = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/permission-mode`, {
    method: "PUT",
    body: { permissionMode: "safe_auto" },
  });
  assert.equal(permModeOk.status, 200);
  assert.equal(permModeOk.json.permissionMode, "safe_auto");

  const approvalPromise = admin.permissionGuard.requestApproval({
    chatId,
    memberId: "mem_dev",
    memberLabel: "研发",
    mode: "safe_auto",
    riskLevel: "high",
    category: "git_hard_reset",
    toolName: "run_command",
    command: "git reset --hard HEAD~1",
    reason: "需要审批",
  });
  const reqId = approvalPromise.reqId;

  const permsGet = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/permissions`);
  assert.equal(permsGet.status, 200);
  assert.equal(permsGet.json.pending.length, 1);
  assert.equal(permsGet.json.pending[0].id, reqId);

  // Inbox should contain BOTH pending approval AND failed automation run
  const inboxGet = await reqJson(base, "/api/inbox");
  assert.equal(inboxGet.status, 200);
  assert.ok(inboxGet.json.items.some((it) => it.type === "pending_approval"));
  assert.ok(inboxGet.json.items.some((it) => it.type === "automation_failed"));
  const failInboxItem = inboxGet.json.items.find((it) => it.type === "automation_failed");

  const inboxDismiss = await reqJson(base, `/api/inbox/${encodeURIComponent(failInboxItem.id)}/dismiss`, {
    method: "POST",
    body: {},
  });
  assert.equal(inboxDismiss.status, 200);
  assert.equal(inboxDismiss.json.items.some((it) => it.id === failInboxItem.id), false);

  const inboxClear = await reqJson(base, "/api/inbox/clear-dismissed", { method: "POST", body: {} });
  assert.equal(inboxClear.status, 200);
  assert.ok(inboxClear.json.clearedCount >= 1);
  assert.ok(inboxClear.json.items.some((it) => it.id === failInboxItem.id));

  // Permission decision validation & approval
  const permDecideBad = await reqJson(
    base,
    `/api/chats/${encodeURIComponent(chatId)}/permissions/${encodeURIComponent(reqId)}/decide`,
    { method: "POST", body: { decision: "maybe" } },
  );
  assert.equal(permDecideBad.status, 400);

  const permDecideOk = await reqJson(
    base,
    `/api/chats/${encodeURIComponent(chatId)}/permissions/${encodeURIComponent(reqId)}/decide`,
    { method: "POST", body: { decision: "allow_session" } },
  );
  assert.equal(permDecideOk.status, 200);
  assert.equal(permDecideOk.json.result.allowed, true);
  assert.equal(permDecideOk.json.pending.length, 0);
  const settledApproval = await approvalPromise;
  assert.equal(settledApproval.allowed, true);

  // 8. Terminals routes (including workspace 403 guard)
  const termForbidden = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/terminals`, {
    method: "POST",
    body: { cwd: outsideDir },
  });
  assert.equal(termForbidden.status, 403);

  const termCreate = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/terminals`, {
    method: "POST",
    body: { cwd: repoDir, cols: 90, rows: 24, title: "测试终端" },
  });
  assert.equal(termCreate.status, 201);
  const termId = termCreate.json.terminal.termId;

  const termList = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/terminals`);
  assert.equal(termList.status, 200);
  assert.equal(termList.json.terminals.length, 1);

  const termResizeBad = await reqJson(
    base,
    `/api/chats/${encodeURIComponent(chatId)}/terminals/${encodeURIComponent(termId)}/resize`,
    { method: "POST", body: { cols: "NaN", rows: 24 } },
  );
  assert.equal(termResizeBad.status, 400);

  const termResize = await reqJson(
    base,
    `/api/chats/${encodeURIComponent(chatId)}/terminals/${encodeURIComponent(termId)}/resize`,
    { method: "POST", body: { cols: 110, rows: 32 } },
  );
  assert.equal(termResize.status, 200);
  assert.equal(termResize.json.cols, 110);

  const termInput = await reqJson(
    base,
    `/api/chats/${encodeURIComponent(chatId)}/terminals/${encodeURIComponent(termId)}/input`,
    { method: "POST", body: { data: "echo WAVE2_PTY_OK\n" } },
  );
  assert.equal(termInput.status, 200);

  let bufText = "";
  for (let i = 0; i < 20; i++) {
    const bufRes = await reqJson(
      base,
      `/api/chats/${encodeURIComponent(chatId)}/terminals/${encodeURIComponent(termId)}/buffer`,
    );
    assert.equal(bufRes.status, 200);
    bufText = bufRes.json.buffer || "";
    if (bufText.includes("WAVE2_PTY_OK")) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.match(bufText, /WAVE2_PTY_OK/);

  const termDel = await reqJson(
    base,
    `/api/chats/${encodeURIComponent(chatId)}/terminals/${encodeURIComponent(termId)}`,
    { method: "DELETE" },
  );
  assert.equal(termDel.status, 200);
  assert.equal(termDel.json.closed, true);

  // 9. Git Ops routes (workspace guard + stage/unstage/discard/commit/branches/checkout)
  const gitForbiddenCwd = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/git/branches?cwd=${encodeURIComponent(outsideDir)}`);
  assert.equal(gitForbiddenCwd.status, 403);

  const gitForbiddenFile = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/git/stage`, {
    method: "POST",
    body: { cwd: repoDir, filePath: "../outside-secret/secret.txt" },
  });
  assert.equal(gitForbiddenFile.status, 403);

  fs.writeFileSync(path.join(repoDir, "feature.txt"), "v1\n", "utf8");
  const gitStage = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/git/stage`, {
    method: "POST",
    body: { cwd: repoDir, filePath: "feature.txt" },
  });
  assert.equal(gitStage.status, 200);

  const gitUnstage = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/git/unstage`, {
    method: "POST",
    body: { cwd: repoDir, filePath: "feature.txt" },
  });
  assert.equal(gitUnstage.status, 200);

  const gitDiscard = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/git/discard`, {
    method: "POST",
    body: { cwd: repoDir, filePath: "feature.txt" },
  });
  assert.equal(gitDiscard.status, 200);
  assert.equal(fs.existsSync(path.join(repoDir, "feature.txt")), false);

  fs.writeFileSync(path.join(repoDir, "committed.txt"), "hello\n", "utf8");
  const gitCommit = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/git/commit`, {
    method: "POST",
    body: { cwd: repoDir, message: "feat: add committed file", stageAll: true },
  });
  assert.equal(gitCommit.status, 200);
  assert.ok(gitCommit.json.shortCommit);

  const gitCheckoutNew = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/git/checkout`, {
    method: "POST",
    body: { cwd: repoDir, branch: "feat/wave2-test", create: true },
  });
  assert.equal(gitCheckoutNew.status, 200);
  assert.equal(gitCheckoutNew.json.branch, "feat/wave2-test");

  const gitBranches = await reqJson(
    base,
    `/api/chats/${encodeURIComponent(chatId)}/git/branches?cwd=${encodeURIComponent(repoDir)}`,
  );
  assert.equal(gitBranches.status, 200);
  assert.equal(gitBranches.json.current, "feat/wave2-test");
  assert.ok(gitBranches.json.branches.some((b) => b.name === "main"));

  // 10. Checkpoints, Rewind, Fork, Compact & Export
  const cpSnap = await admin.checkpointManager.captureSnapshot({
    chatId,
    cwd: repoDir,
    summary: "修改前快照",
  });
  fs.writeFileSync(path.join(repoDir, "committed.txt"), "mutated content\n", "utf8");

  const cpList = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/checkpoints`);
  assert.equal(cpList.status, 200);
  assert.ok(cpList.json.checkpoints.some((c) => c.id === cpSnap.id));

  const rewindBad = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/rewind`, {
    method: "POST",
    body: {},
  });
  assert.equal(rewindBad.status, 400);

  const rewindOk = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/rewind`, {
    method: "POST",
    body: { checkpointId: cpSnap.id, mode: "code" },
  });
  assert.equal(rewindOk.status, 200);
  assert.equal(fs.readFileSync(path.join(repoDir, "committed.txt"), "utf8"), "hello\n");

  const forkRes = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/fork`, {
    method: "POST",
    body: { title: "Wave2 分叉对话" },
  });
  assert.equal(forkRes.status, 201);
  assert.ok(forkRes.json.chat?.id);
  assert.notEqual(forkRes.json.chat.id, chatId);

  const compactRes = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/compact`, {
    method: "POST",
    body: {},
  });
  assert.equal(compactRes.status, 200);
  assert.equal(compactRes.json.ok, true);

  // Export Markdown & HTML + download headers + invalid format 400
  const expMd = await reqJson(
    base,
    `/api/chats/${encodeURIComponent(chatId)}/export?format=md&includeTools=1&includeThinking=1&download=1`,
  );
  assert.equal(expMd.status, 200);
  assert.match(expMd.headers.get("content-type") || "", /text\/markdown/);
  assert.match(expMd.headers.get("content-disposition") || "", /attachment;/);
  assert.match(expMd.text, /# Wave2主对话/);

  const expHtml = await reqJson(
    base,
    `/api/chats/${encodeURIComponent(chatId)}/export?format=html&includeTools=0&includeThinking=0&download=1`,
  );
  assert.equal(expHtml.status, 200);
  assert.match(expHtml.headers.get("content-type") || "", /text\/html/);
  assert.match(expHtml.headers.get("content-disposition") || "", /attachment;/);
  assert.match(expHtml.text, /<!DOCTYPE html>/);

  const expBad = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/export?format=pdf`);
  assert.equal(expBad.status, 400);
});

test("All new Wave 2 /api/* routes are protected by remoteAuth when authentication is required", async (t) => {
  const tmpDir = makeTempDir("wb-admin-wave2-auth-");
  fs.mkdirSync(path.join(tmpDir, "state"), { recursive: true });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const password = "wave2-strong-password";
  const admin = createAdminServer({
    rootDir: tmpDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    extensionsHomeDir: path.join(tmpDir, "home"),
    initialConfig: {
      remoteAccess: {
        enabled: true,
        host: "127.0.0.1",
        tunnelPort: 0,
        allowLoopbackBypass: false,
        passwordHash: hashPassword(password),
      },
    },
    detectAvailableProviders: async () => [{ id: "agy", available: true }],
  });

  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });
  const base = `http://${host}:${port}`;

  const protectedPaths = [
    ["GET", "/api/inbox"],
    ["POST", "/api/inbox/clear-dismissed"],
    ["GET", "/api/automations"],
    ["POST", "/api/automations"],
    ["GET", "/api/extensions"],
    ["GET", "/api/extensions/templates"],
    ["GET", "/api/providers"],
    ["GET", "/api/chats/chat_1/terminals"],
    ["GET", "/api/chats/chat_1/git/branches"],
    ["GET", "/api/chats/chat_1/permissions"],
    ["GET", "/api/chats/chat_1/checkpoints"],
    ["GET", "/api/chats/chat_1/export?format=md"],
  ];

  for (const [method, p] of protectedPaths) {
    const r = await reqJson(base, p, { method, body: method === "POST" ? {} : undefined });
    assert.equal(r.status, 401, `Expected 401 for unauthenticated ${method} ${p}, got ${r.status}`);
    assert.equal(r.json?.code, "AUTH_REQUIRED");
  }

  // Authenticate and verify routes become accessible
  const loginRes = await fetch(`${base}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  assert.equal(loginRes.status, 200);
  const rawCookie = loginRes.headers.get("set-cookie") || "";
  const cookieHeader = rawCookie.split(";")[0];
  assert.ok(cookieHeader.includes("="));

  for (const p of ["/api/inbox", "/api/automations", "/api/extensions", "/api/providers"]) {
    const r = await reqJson(base, p, { headers: { Cookie: cookieHeader } });
    assert.equal(r.status, 200, `Expected 200 for authenticated GET ${p}, got ${r.status}`);
    assert.equal(r.json?.ok, true);
  }
});

test("SSE /api/events broadcasts permission, automation, inbox, and terminal events", async (t) => {
  const tmpDir = makeTempDir("wb-admin-wave2-sse-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const admin = createAdminServer({
    rootDir: path.join(tmpDir, "data"),
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    extensionsHomeDir: path.join(tmpDir, "home"),
    executeAutomationTask: async () => ({ summary: "sse ok" }),
  });
  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });
  const base = `http://${host}:${port}`;

  const controller = new AbortController();
  t.after(() => controller.abort());
  const sseResp = await fetch(`${base}/api/events`, { signal: controller.signal });
  assert.equal(sseResp.status, 200);

  const seenEvents = new Set();
  const reader = sseResp.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = "";
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        const blocks = sseBuf.split("\n\n");
        sseBuf = blocks.pop() || "";
        for (const block of blocks) {
          const m = block.match(/^event:\s*(\S+)/m);
          if (m) seenEvents.add(m[1]);
        }
      }
    } catch {
      // Aborted on teardown
    }
  })();

  // Create chat, trigger permission request + decision, automation run, and terminal output
  const chatRes = await reqJson(base, "/api/chats", {
    method: "POST",
    body: { title: "SSE测试对话", defaultCwd: repoDir },
  });
  const chatId = chatRes.json.chat.id;

  const permPromise = admin.permissionGuard.requestApproval({
    chatId,
    memberId: "mem_1",
    memberLabel: "研发",
    mode: "safe_auto",
    riskLevel: "high",
    category: "rm_recursive",
    toolName: "run_command",
    command: "rm -rf /tmp/demo",
    reason: "测试审批SSE",
  });
  await reqJson(
    base,
    `/api/chats/${encodeURIComponent(chatId)}/permissions/${encodeURIComponent(permPromise.reqId)}/decide`,
    { method: "POST", body: { decision: "allow_once" } },
  );
  await permPromise;

  const autoRes = await reqJson(base, "/api/automations", {
    method: "POST",
    body: { name: "SSE任务", scheduleType: "interval", intervalMinutes: 10, prompt: "ping" },
  });
  await reqJson(base, `/api/automations/${encodeURIComponent(autoRes.json.task.id)}/run`, {
    method: "POST",
    body: {},
  });

  const termRes = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/terminals`, {
    method: "POST",
    body: { cwd: repoDir, cmd: "echo SSE_TERM_HELLO" },
  });
  const termId = termRes.json.terminal.termId;

  // Wait up to 2.5s for all SSE event types to arrive
  const expected = [
    "permission_requested",
    "permission_decided",
    "inbox_updated",
    "automation_updated",
    "automation_run_started",
    "automation_run_finished",
    "terminal_output",
  ];
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline && !expected.every((ev) => seenEvents.has(ev))) {
    await new Promise((r) => setTimeout(r, 60));
  }

  await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/terminals/${encodeURIComponent(termId)}`, {
    method: "DELETE",
  });
  controller.abort();
  await pump;

  for (const ev of expected) {
    assert.ok(seenEvents.has(ev), `Expected SSE event "${ev}" to be broadcast, saw: ${[...seenEvents].join(", ")}`);
  }
});

test("Wave 4 P0/P1/P2 regressions: rewind dual-path & mode/scope, compact real+fallback, fork messageId truncation, permission state & auditLog, async automation", async (t) => {
  const tmpDir = makeTempDir("wb-admin-wave4-reg-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const dataDir = path.join(tmpDir, "data");
  const repoDir = path.join(tmpDir, "repo-w4");
  fs.mkdirSync(dataDir, { recursive: true });
  initTempGitRepo(repoDir);

  let turnSeq = 0;
  let asyncRunCount = 0;
  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    extensionsHomeDir: path.join(tmpDir, "home"),
    chatSessionFactory: makeFakeSessionFactory(({ prompt }) => {
      if (prompt.includes("上下文压缩")) {
        return { response: "## 压缩摘要\n已完成核心需求并清理上下文。", workLog: [] };
      }
      turnSeq += 1;
      return { response: `第${turnSeq}轮回复内容`, workLog: [] };
    }),
    executeAutomationTask: async () => {
      asyncRunCount += 1;
      await new Promise((r) => setTimeout(r, 40));
      return { chatId: "chat_auto_async_1", summary: "异步巡检完成" };
    },
  });

  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });
  const base = `http://${host}:${port}`;

  // Create default chat (no explicit permissionMode -> must align with collabChats default full_auto)
  const chatCreate = await reqJson(base, "/api/chats", {
    method: "POST",
    body: { title: "Wave4回归对话", defaultCwd: repoDir },
  });
  assert.equal(chatCreate.status, 201);
  const chatId = chatCreate.json.chat.id;

  const otherChatCreate = await reqJson(base, "/api/chats", {
    method: "POST",
    body: { title: "其他对话", defaultCwd: repoDir },
  });
  assert.equal(otherChatCreate.status, 201);
  const otherChatId = otherChatCreate.json.chat.id;

  // [P1-2] GET /api/chats/:id/permissions aligns mode with collabChats.getPermissionState & returns real auditLog
  const permDefault = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/permissions`);
  assert.equal(permDefault.status, 200);
  assert.equal(permDefault.json.permissionMode, "full_auto");
  assert.equal(permDefault.json.mode, "full_auto");
  assert.deepEqual(permDefault.json.auditLog, []);

  // Create audit entries on both chats and verify chatId filtering works (no [object Object] bug)
  const otherApproval = admin.permissionGuard.requestApproval({
    chatId: otherChatId,
    memberId: "mem_other",
    memberLabel: "研发",
    mode: "safe_auto",
    riskLevel: "high",
    category: "rm_recursive",
    toolName: "run_command",
    command: "rm -rf /tmp/other",
    reason: "其他对话审批",
  });
  admin.permissionGuard.decideApproval(otherChatId, otherApproval.reqId, { decision: "deny" });
  await otherApproval;

  const targetApproval = admin.permissionGuard.requestApproval({
    chatId,
    memberId: "mem_dev",
    memberLabel: "研发",
    mode: "safe_auto",
    riskLevel: "high",
    category: "git_push_force",
    toolName: "run_command",
    command: "git push --force origin feat",
    reason: "测试审计记录",
  });
  const decideRes = await reqJson(
    base,
    `/api/chats/${encodeURIComponent(chatId)}/permissions/${encodeURIComponent(targetApproval.reqId)}/decide`,
    { method: "POST", body: { decision: "allow_once" } },
  );
  assert.equal(decideRes.status, 200);
  await targetApproval;

  const permAfterAudit = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/permissions`);
  assert.equal(permAfterAudit.status, 200);
  assert.ok(Array.isArray(permAfterAudit.json.auditLog));
  assert.ok(permAfterAudit.json.auditLog.length >= 1, "auditLog should contain real records for chatId");
  assert.ok(permAfterAudit.json.auditLog.every((entry) => entry.chatId === chatId));
  assert.ok(permAfterAudit.json.auditLog.some((entry) => entry.command?.includes("git push --force")));

  // Run 2 chat turns and capture a checkpoint right after turn 1
  await admin.collabChats.sendOwnerMessage(chatId, "第一轮任务");
  const chatAfterTurn1 = admin.collabChats.getChat(chatId);
  const turn1Reply = chatAfterTurn1.timeline.find((m) => m.kind === "member" && m.text.includes("第1轮回复内容"));
  assert.ok(turn1Reply, "turn 1 reply recorded");

  const cpSnap = await admin.checkpointManager.captureSnapshot({
    chatId,
    cwd: repoDir,
    messageId: turn1Reply.id,
    summary: "第一轮结束后快照",
  });

  fs.writeFileSync(path.join(repoDir, "README.md"), "# Mutated After Turn 1\n", "utf8");
  await admin.collabChats.sendOwnerMessage(chatId, "第二轮任务");
  const chatAfterTurn2 = admin.collabChats.getChat(chatId);
  const turn2Reply = chatAfterTurn2.timeline.find((m) => m.kind === "member" && m.text.includes("第2轮回复内容"));
  assert.ok(turn2Reply, "turn 2 reply recorded");

  // [P0-1] POST /api/chats/:id/rewind with mode='code' restores files without deleting turn 2 and returns backupCheckpointId
  const rewindCode1 = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/rewind`, {
    method: "POST",
    body: { checkpointId: cpSnap.id, mode: "code" },
  });
  assert.equal(rewindCode1.status, 200);
  assert.equal(rewindCode1.json.ok, true);
  assert.equal(rewindCode1.json.scope, "code");
  assert.ok(rewindCode1.json.backupCheckpoint?.id);
  assert.equal(rewindCode1.json.backupCheckpointId, rewindCode1.json.backupCheckpoint.id);
  assert.equal(fs.readFileSync(path.join(repoDir, "README.md"), "utf8"), "# Demo Repo\n");
  assert.ok(
    rewindCode1.json.chat.timeline.some((m) => m.id === turn2Reply.id),
    "mode='code' must not delete chat messages",
  );

  // [P0-1] Dual path POST /api/chats/:id/checkpoints/:checkpointId/rewind with scope='code'
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Mutated Again\n", "utf8");
  const rewindCode2 = await reqJson(
    base,
    `/api/chats/${encodeURIComponent(chatId)}/checkpoints/${encodeURIComponent(cpSnap.id)}/rewind`,
    { method: "POST", body: { scope: "code" } },
  );
  assert.equal(rewindCode2.status, 200);
  assert.equal(rewindCode2.json.ok, true);
  assert.equal(rewindCode2.json.scope, "code");
  assert.ok(rewindCode2.json.backupCheckpoint?.id);
  assert.equal(rewindCode2.json.backupCheckpointId, rewindCode2.json.backupCheckpoint.id);
  assert.equal(fs.readFileSync(path.join(repoDir, "README.md"), "utf8"), "# Demo Repo\n");
  assert.ok(rewindCode2.json.chat.timeline.some((m) => m.id === turn2Reply.id));

  const rewindBadScope = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/rewind`, {
    method: "POST",
    body: { checkpointId: cpSnap.id, scope: "bogus" },
  });
  assert.equal(rewindBadScope.status, 400);

  // [P0-3] POST /api/chats/:id/fork truncates precisely at messageId (and supports upToMessageId alias)
  const forkExact = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/fork`, {
    method: "POST",
    body: { messageId: turn1Reply.id, title: "精确截断分叉" },
  });
  assert.equal(forkExact.status, 201);
  assert.equal(forkExact.json.ok, true);
  assert.equal(forkExact.json.chat.title, "精确截断分叉");
  assert.equal(forkExact.json.chat.forkedFrom?.messageId, turn1Reply.id);
  assert.ok(forkExact.json.chat.timeline.some((m) => m.id === turn1Reply.id));
  assert.ok(!forkExact.json.chat.timeline.some((m) => m.id === turn2Reply.id), "fork must exclude messages after messageId");

  const forkAlias = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/fork`, {
    method: "POST",
    body: { upToMessageId: turn1Reply.id, title: "兼容参数分叉" },
  });
  assert.equal(forkAlias.status, 201);
  assert.ok(forkAlias.json.chat.timeline.some((m) => m.id === turn1Reply.id));
  assert.ok(!forkAlias.json.chat.timeline.some((m) => m.id === turn2Reply.id));

  // [P0-1] mode='conversation' maps to scope='chat' and truncates timeline without touching working files
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Keep On Chat Rewind\n", "utf8");
  const rewindConv = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/rewind`, {
    method: "POST",
    body: { checkpointId: cpSnap.id, mode: "conversation" },
  });
  assert.equal(rewindConv.status, 200);
  assert.equal(rewindConv.json.scope, "chat");
  assert.equal(fs.readFileSync(path.join(repoDir, "README.md"), "utf8"), "# Keep On Chat Rewind\n");
  assert.ok(!rewindConv.json.chat.timeline.some((m) => m.id === turn2Reply.id));

  // [P0-2] POST /api/chats/:id/compact invokes real compactMemberContext with clean structured payload (no numeric char keys)
  const compactReal = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/compact`, {
    method: "POST",
    body: {},
  });
  assert.equal(compactReal.status, 200);
  assert.equal(compactReal.json.ok, true);
  assert.ok(String(compactReal.json.summary || "").includes("压缩摘要"));
  assert.equal(Object.prototype.hasOwnProperty.call(compactReal.json, "0"), false, "must not spread string into numeric keys");
  assert.equal(Object.prototype.hasOwnProperty.call(compactReal.json, "1"), false);
  const modAfterCompact = compactReal.json.chat.members.find((m) => m.role === "moderator");
  assert.equal(modAfterCompact.conversationId, "");
  assert.ok(compactReal.json.chat.timeline.some((m) => m.meta?.eventType === "context_compacted"));

  // [P0-2] Fallback path (buildCompactPrompt returning string) safely wraps prompt without character spreading
  const origCompactMemberContext = admin.collabChats.compactMemberContext;
  const origCompactChat = admin.collabChats.compactChat;
  try {
    admin.collabChats.compactMemberContext = undefined;
    admin.collabChats.compactChat = undefined;
    const compactFallback = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/compact`, {
      method: "POST",
      body: {},
    });
    assert.equal(compactFallback.status, 200);
    assert.equal(compactFallback.json.ok, true);
    assert.equal(typeof compactFallback.json.prompt, "string");
    assert.ok(compactFallback.json.prompt.length > 0);
    assert.equal(compactFallback.json.summary, "");
    assert.equal(Object.prototype.hasOwnProperty.call(compactFallback.json, "0"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(compactFallback.json, "1"), false);
  } finally {
    admin.collabChats.compactMemberContext = origCompactMemberContext;
    admin.collabChats.compactChat = origCompactChat;
  }

  // [P2-1] POST /api/automations/:id/run with { async: true } returns 202 immediately without blocking
  const autoCreate = await reqJson(base, "/api/automations", {
    method: "POST",
    body: { name: "异步巡检", scheduleType: "interval", intervalMinutes: 30, prompt: "ping async" },
  });
  assert.equal(autoCreate.status, 201);
  const asyncRunRes = await reqJson(
    base,
    `/api/automations/${encodeURIComponent(autoCreate.json.task.id)}/run`,
    { method: "POST", body: { async: true } },
  );
  assert.equal(asyncRunRes.status, 202);
  assert.equal(asyncRunRes.json.ok, true);
  assert.equal(asyncRunRes.json.queued, true);
  assert.equal(asyncRunRes.json.taskId, autoCreate.json.task.id);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(asyncRunCount, 1);
});

test("Wave 4 P1-1 regression: SSE broadcasts permission_timeout once and triggers inbox_updated", async (t) => {
  const tmpDir = makeTempDir("wb-admin-wave4-timeout-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const admin = createAdminServer({
    rootDir: path.join(tmpDir, "data"),
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    extensionsHomeDir: path.join(tmpDir, "home"),
  });
  const { host, port } = await admin.start();
  t.after(async () => {
    await admin.stop();
  });
  const base = `http://${host}:${port}`;

  const controller = new AbortController();
  t.after(() => controller.abort());
  const sseResp = await fetch(`${base}/api/events`, { signal: controller.signal });
  assert.equal(sseResp.status, 200);

  const eventLog = [];
  const reader = sseResp.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = "";
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        const blocks = sseBuf.split("\n\n");
        sseBuf = blocks.pop() || "";
        for (const block of blocks) {
          const m = block.match(/^event:\s*(\S+)/m);
          if (m) eventLog.push(m[1]);
        }
      }
    } catch {
      // Aborted on teardown
    }
  })();

  const chatRes = await reqJson(base, "/api/chats", {
    method: "POST",
    body: { title: "超时SSE测试", defaultCwd: repoDir },
  });
  const chatId = chatRes.json.chat.id;

  const timeoutPromise = admin.permissionGuard.requestApproval(
    {
      chatId,
      memberId: "mem_1",
      memberLabel: "研发",
      mode: "safe_auto",
      riskLevel: "high",
      category: "rm_recursive",
      toolName: "run_command",
      command: "rm -rf /tmp/timeout-test",
      reason: "测试超时广播",
    },
    { timeoutMs: 45 },
  );

  const settled = await timeoutPromise;
  assert.equal(settled.allowed, false);
  assert.equal(settled.timedOut, true);

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !(eventLog.includes("permission_timeout") && eventLog.includes("inbox_updated"))) {
    await new Promise((r) => setTimeout(r, 40));
  }

  // Wait briefly to confirm no duplicate permission_timeout is emitted
  await new Promise((r) => setTimeout(r, 150));

  controller.abort();
  await pump;

  const timeoutEvents = eventLog.filter((e) => e === "permission_timeout");
  assert.equal(timeoutEvents.length, 1, `Expected exactly 1 permission_timeout SSE event, got ${timeoutEvents.length}`);
  assert.ok(eventLog.includes("inbox_updated"), "Expected inbox_updated SSE event after permission_timeout");

  const permsRes = await reqJson(base, `/api/chats/${encodeURIComponent(chatId)}/permissions`);
  assert.equal(permsRes.status, 200);
  assert.ok(permsRes.json.auditLog.some((e) => e.command?.includes("timeout-test")));
});
