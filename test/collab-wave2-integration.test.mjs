import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { CollabChatManager, buildAgyArgs } from "../src/collab-chat-manager.mjs";
import { WorkspaceStore } from "../src/workspace-store.mjs";
import { ProviderRegistry } from "../src/provider-adapter.mjs";
import { PermissionGuard } from "../src/permission-guard.mjs";
import { CheckpointManager } from "../src/checkpoint-manager.mjs";

function makeTempDir(prefix = "wb-wave2-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeSessionFactory(handler) {
  const createdSessions = [];
  const factory = (opts) => {
    const sess = {
      opts,
      alive: true,
      closed: false,
      conversationId: opts.resumeConversationId || "",
      prompts: [],
      async sendTurn(prompt, _timeout, turnOpts = {}) {
        sess.prompts.push(prompt);
        const res = await handler(prompt, opts, sess, turnOpts);
        if (res?.conversation_id) {
          sess.conversationId = res.conversation_id;
          turnOpts.onConversationId?.(res.conversation_id);
        }
        return res;
      },
      close() {
        sess.alive = false;
        sess.closed = true;
      },
      async closeAndWait() {
        sess.alive = false;
        sess.closed = true;
      },
    };
    createdSessions.push(sess);
    return sess;
  };
  factory.sessions = createdSessions;
  return factory;
}

function initTempGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "wave2@test.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Wave2 Test"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.txt"), "v1\n", "utf8");
  execFileSync("git", ["add", "app.txt"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, stdio: "ignore" });
}

async function waitForCondition(fn, timeoutMs = 4000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

test("Legacy constructor compatibility and legacy chat state loading defaults", async (t) => {
  const rootDir = makeTempDir("wb-w2-legacy-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  // Pre-seed a legacy persisted chat without permissionMode / provider / checkpoints
  const chatsDir = path.join(rootDir, "state", "chats");
  fs.mkdirSync(chatsDir, { recursive: true });
  const legacyChat = {
    id: "chat_legacy_1",
    title: "历史对话",
    status: "active",
    defaultCwd: rootDir,
    createdAt: Date.now() - 10000,
    updatedAt: Date.now() - 5000,
    members: [
      {
        id: "mem_mod_legacy",
        role: "moderator",
        engine: "agy",
        label: "主管理",
        roleTag: "主管理",
        builtin: true,
        status: "idle",
        conversationId: "conv_old_1",
      },
    ],
    timeline: [],
    resources: [],
  };
  fs.writeFileSync(path.join(chatsDir, "chat_legacy_1.json"), JSON.stringify(legacyChat, null, 2));
  fs.writeFileSync(
    path.join(chatsDir, "index.json"),
    JSON.stringify({
      version: 1,
      chats: [{ id: "chat_legacy_1", title: "历史对话", status: "active", updatedAt: legacyChat.updatedAt }],
    }),
  );

  // Construct WITHOUT permissionGuard / checkpointManager / providerRegistry / workspaceStore
  const mgr = new CollabChatManager({
    rootDir,
    sessionFactory: createFakeSessionFactory(async () => ({ response: "ok", conversation_id: "conv_new" })),
  });
  t.after(() => mgr.stop());

  assert.ok(mgr.permissionGuard, "default permissionGuard auto-created");
  assert.ok(mgr.checkpointManager, "default checkpointManager auto-created");
  assert.ok(mgr.providerRegistry, "default providerRegistry auto-created");

  const loaded = mgr.formatChat("chat_legacy_1");
  assert.ok(loaded);
  assert.equal(loaded.permissionMode, "full_auto");
  assert.equal(loaded.members[0].provider, "agy");
  assert.deepEqual(loaded.pendingApprovals, []);
  assert.deepEqual(loaded.checkpoints, []);
});

test("Workspace instructions, defaults, explicit overrides, and protected envVars filtering", async (t) => {
  const rootDir = makeTempDir("wb-w2-ws-");
  const wsFolder = path.join(rootDir, "repo-a");
  fs.mkdirSync(wsFolder, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const workspaceStore = new WorkspaceStore({ rootDir });
  const ws = workspaceStore.create({
    name: "Core Platform",
    folders: [wsFolder],
    instructions: "严格遵循仓库零依赖约定，所有改动必须附带定向单测。",
    defaultModel: "gemini-ws-default",
    defaultEffort: "high",
    defaultPermissionMode: "safe_auto",
    defaultPreviewCommand: "node scripts/dev-preview.mjs --port {{port}}",
    envVars: {
      CUSTOM_API_URL: "https://internal.ws.test",
      FEATURE_FLAG_X: "1",
      PATH: "/malicious/bin",
      WORKBENCH_DATA_DIR: "/malicious/data",
      WORKBENCH_ADMIN_PORT: "1",
      WORKBENCH_CHAT_ID: "spoofed_chat",
    },
  });

  const sessionFactory = createFakeSessionFactory(async () => ({
    response: "收到工作区配置并完成分析。",
    conversation_id: "conv_ws_1",
  }));

  const mgr = new CollabChatManager({
    rootDir,
    workspaceStore,
    sessionFactory,
  });
  t.after(() => mgr.stop());

  // 1) Chat inheriting workspace defaults
  const chat = mgr.createChat({
    title: "工作区继承测试",
    workspaceId: ws.id,
  });
  assert.equal(chat.workspaceId, ws.id);
  assert.equal(chat.defaultCwd, wsFolder);
  assert.equal(chat.permissionMode, "safe_auto");
  const mod = chat.members.find((m) => m.role === "moderator");
  assert.equal(mod.model, "gemini-ws-default");
  assert.equal(mod.effort, "high");

  await mgr.sendOwnerMessage(chat.id, "请检查项目规范");
  assert.equal(sessionFactory.sessions.length, 1);
  const sess = sessionFactory.sessions[0];
  assert.equal(sess.opts.permissionMode, "safe_auto");
  assert.ok(!sess.opts.args.includes("--dangerously-skip-permissions"));
  assert.ok(sess.opts.args.includes("--mode"));
  assert.ok(sess.opts.args.includes("accept-edits"));

  // Check injected prompt contains workspace instructions & preview hint & permission policy
  const firstPrompt = sess.prompts[0] || "";
  assert.ok(firstPrompt.includes("严格遵循仓库零依赖约定"));
  assert.ok(firstPrompt.includes("node scripts/dev-preview.mjs --port {{port}}"));
  assert.ok(firstPrompt.includes("safe_auto"));

  // Check envVars merged safely without overwriting protected vars
  assert.equal(sess.opts.env.CUSTOM_API_URL, "https://internal.ws.test");
  assert.equal(sess.opts.env.FEATURE_FLAG_X, "1");
  assert.equal(sess.opts.env.PATH, undefined);
  assert.equal(sess.opts.env.WORKBENCH_DATA_DIR, undefined);
  assert.equal(sess.opts.env.WORKBENCH_ADMIN_PORT, undefined);
  assert.equal(sess.opts.env.WORKBENCH_CHAT_ID, chat.id);

  // 2) Explicit overrides win over workspace defaults
  const overridden = mgr.createChat({
    title: "显式覆盖测试",
    workspaceId: ws.id,
    model: "explicit-override-model",
    effort: "low",
    permissionMode: "readonly",
  });
  assert.equal(overridden.permissionMode, "readonly");
  const mod2 = overridden.members.find((m) => m.role === "moderator");
  assert.equal(mod2.model, "explicit-override-model");
  assert.equal(mod2.effort, "low");
});

test("Multi-engine ProviderAdapter routing, progress/usage bridge, provider switching, and abort", async (t) => {
  const rootDir = makeTempDir("wb-w2-prov-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const providerCalls = [];
  let releaseSlowTurn = null;
  const registry = new ProviderRegistry();
  registry.register("claude", {
    id: "claude",
    label: "Claude Code",
    defaultModel: "claude-sonnet-4-6",
    async run(opts) {
      providerCalls.push({ adapter: "claude", ...opts });
      opts.onProgress?.({
        conversationId: "claude_sess_001",
        summary: "Claude 正在分析代码...",
        workLog: [{ kind: "tool", title: "Read file", state: "done" }],
        planSteps: [{ title: "Inspect module", status: "done" }],
        usage: { inputTokens: 1200, outputTokens: 300, cachedTokens: 400, contextWindowMax: 200_000 },
      });
      if (opts.prompt.includes("SLOW_ABORT_TEST")) {
        await new Promise((resolve, reject) => {
          releaseSlowTurn = resolve;
          opts.signal?.addEventListener("abort", () => {
            const e = new Error("Aborted by user");
            e.name = "AbortError";
            reject(e);
          });
        });
      }
      return {
        conversationId: "claude_sess_001",
        text: "Claude 已完成分析结论。",
        workLog: [{ kind: "tool", title: "Read file", state: "done" }],
        usage: { inputTokens: 1500, outputTokens: 500, cachedTokens: 400, contextWindowMax: 200_000 },
      };
    },
  });
  registry.register("codex", {
    id: "codex",
    label: "Codex CLI",
    defaultModel: "o4-mini",
    async run(opts) {
      providerCalls.push({ adapter: "codex", ...opts });
      return {
        conversationId: "codex_sess_002",
        text: "Codex 已完成执行。",
        usage: { inputTokens: 900, outputTokens: 200, contextWindowMax: 200_000 },
      };
    },
  });

  const sessionFactory = createFakeSessionFactory(async () => ({
    response: "agy reply",
    conversation_id: "agy_conv",
  }));

  const mgr = new CollabChatManager({
    rootDir,
    providerRegistry: registry,
    sessionFactory,
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({
    title: "多引擎对话",
    defaultCwd: rootDir,
    moderatorProvider: "claude",
  });
  const mod = chat.members.find((m) => m.role === "moderator");
  assert.equal(mod.provider, "claude");

  await mgr.sendOwnerMessage(chat.id, "用 Claude 分析一下");
  assert.equal(sessionFactory.sessions.length, 0, "agy sessionFactory should NOT be invoked for claude provider");
  assert.equal(providerCalls.length, 1);
  assert.equal(providerCalls[0].adapter, "claude");
  assert.equal(providerCalls[0].model, "claude-sonnet-4-6");

  const afterClaude = mgr.formatChat(chat.id);
  const modAfter = afterClaude.members.find((m) => m.id === mod.id);
  assert.equal(modAfter.conversationId, "claude_sess_001");
  assert.equal(modAfter.lastUsage.inputTokens, 1500);
  assert.equal(modAfter.cumulativeUsage.totalTokens, 2000);
  const replyMsg = afterClaude.timeline.find((m) => m.kind === "member");
  assert.equal(replyMsg.meta.provider, "claude");
  assert.equal(replyMsg.usage.outputTokens, 500);

  // inviteRole with codex provider & run turn
  const invited = await mgr.inviteRole(chat.id, { role: "dev", label: "研发·Codex", provider: "codex" });
  assert.equal(invited.member.provider, "codex");
  await mgr.sendOwnerMessage(chat.id, "@研发·Codex 请执行任务");
  assert.equal(providerCalls.length, 2);
  assert.equal(providerCalls[1].adapter, "codex");

  // Switching provider resets conversationId
  const updated = mgr.updateRole(chat.id, invited.member.id, { provider: "claude" });
  assert.equal(updated.member.provider, "claude");
  assert.equal(updated.member.conversationId, "");

  // Abort external provider turn via abortMemberTurn
  const pendingTurn = mgr.sendOwnerMessage(chat.id, "SLOW_ABORT_TEST");
  const enteredSlow = await waitForCondition(() => providerCalls.length >= 3);
  assert.ok(enteredSlow, "slow claude turn started");
  const abortRes = await mgr.abortMemberTurn(chat.id, mod.id, "测试中止外部引擎");
  assert.equal(abortRes.aborted, true);
  if (releaseSlowTurn) releaseSlowTurn();
  await pendingTurn;

  // Verify persistence across reload
  await mgr.stop();
  const mgr2 = new CollabChatManager({ rootDir, providerRegistry: registry, sessionFactory });
  t.after(() => mgr2.stop());
  const reloaded = mgr2.formatChat(chat.id);
  assert.equal(reloaded.members.find((m) => m.role === "moderator").provider, "claude");
  assert.equal(reloaded.members.find((m) => m.role === "dev").provider, "claude");
});

test("Tiered permissions: buildAgyArgs, peer_review readonly, PermissionGuard events & decisions", async (t) => {
  const rootDir = makeTempDir("wb-w2-perm-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  // 1) Verify buildAgyArgs flag contract across all 3 permission modes
  const roArgs = buildAgyArgs({ model: "m", permissionMode: "readonly" });
  assert.ok(!roArgs.includes("--dangerously-skip-permissions"));
  assert.equal(roArgs[roArgs.indexOf("--mode") + 1], "plan");

  const saArgs = buildAgyArgs({ model: "m", permissionMode: "safe_auto" });
  assert.ok(!saArgs.includes("--dangerously-skip-permissions"));
  assert.equal(saArgs[saArgs.indexOf("--mode") + 1], "accept-edits");

  const faArgs = buildAgyArgs({ model: "m", permissionMode: "full_auto" });
  assert.ok(faArgs.includes("--dangerously-skip-permissions"));

  // 2) Verify externally injected PermissionGuard keeps its own listener AND emits CollabChatManager events
  const externalGuardEvents = [];
  const guard = new PermissionGuard({
    onEvent: (ev) => externalGuardEvents.push(ev),
  });
  const sessionFactory = createFakeSessionFactory(async () => ({
    response: "ok",
    conversation_id: "conv_perm",
  }));
  const mgr = new CollabChatManager({
    rootDir,
    permissionGuard: guard,
    sessionFactory,
  });
  t.after(() => mgr.stop());

  const mgrEvents = [];
  mgr.onEvent((ev) => mgrEvents.push(ev));

  const chat = mgr.createChat({ title: "权限治理测试", defaultCwd: rootDir, permissionMode: "full_auto" });

  // peer_review member must default to readonly even in a full_auto chat
  const peer = await mgr.inviteMember(chat.id, {
    role: "mr_review",
    reviewMode: "peer_review",
    mrUrl: "https://github.com/acme/demo-repo/pull/2",
  });
  assert.equal(peer.member.effectivePermissionMode, "readonly");

  // setPermissionMode validation + event emission
  assert.throws(() => mgr.setPermissionMode(chat.id, "invalid_mode"), (err) => err.statusCode === 400);
  const modeRes = mgr.setPermissionMode(chat.id, "safe_auto");
  assert.equal(modeRes.ok, true);
  assert.equal(modeRes.mode, "safe_auto");
  assert.equal(modeRes.chat.permissionMode, "safe_auto");
  assert.ok(mgrEvents.some((e) => e.type === "permission_mode_changed" && e.mode === "safe_auto"));

  // Pending approval lifecycle
  const approvalPromise = guard.requestApproval({
    chatId: chat.id,
    memberId: chat.members[0].id,
    memberLabel: "主管理",
    tool: "run_command",
    summary: "git push origin feature",
    command: "git push origin feature",
    riskLevel: "high",
  });

  const stateBefore = mgr.getPermissionState(chat.id);
  assert.equal(stateBefore.mode, "safe_auto");
  assert.equal(stateBefore.pending.length, 1);
  const reqId = stateBefore.pending[0].id;
  assert.equal(mgr.formatChat(chat.id).pendingApprovals.length, 1);
  assert.ok(mgrEvents.some((e) => e.type === "permission_requested"));

  const decideRes = mgr.decidePermission(chat.id, reqId, {
    decision: "allow_session",
    rememberRule: "git push",
  });
  assert.equal(decideRes.ok, true);
  assert.equal(decideRes.resolved.allowed, true);
  assert.equal(decideRes.resolved.decision, "allow_session");
  assert.equal(decideRes.chat.pendingApprovals.length, 0);

  const settled = await approvalPromise;
  assert.equal(settled.allowed, true);
  assert.equal(settled.decision, "allow_session");

  const stateAfter = mgr.getPermissionState(chat.id);
  assert.equal(stateAfter.pending.length, 0);
  assert.equal(stateAfter.sessionAllowRules.length, 1);
  assert.ok(JSON.stringify(stateAfter.sessionAllowRules[0]).includes("git push"));
  assert.ok(mgrEvents.some((e) => e.type === "permission_decided"));
  assert.ok(externalGuardEvents.some((e) => e.type === "permission_requested"));
  assert.ok(externalGuardEvents.some((e) => e.type === "permission_decided"));
});

test("Token/Cache/Context usage accumulation across turns and formatChat aggregation", async (t) => {
  const rootDir = makeTempDir("wb-w2-usage-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  let turnIdx = 0;
  const sessionFactory = createFakeSessionFactory(async (_prompt, _opts, _sess, turnOpts) => {
    turnIdx += 1;
    turnOpts.onProgress?.({
      summary: `turn ${turnIdx} running`,
      usage: { inputTokens: 1000 * turnIdx, outputTokens: 100 * turnIdx, cachedTokens: 200, contextWindowMax: 100_000 },
    });
    return {
      conversation_id: "conv_u1",
      response: `第 ${turnIdx} 轮回复完成。`,
      usage: {
        inputTokens: 2000 * turnIdx,
        outputTokens: 500 * turnIdx,
        cachedTokens: 400 * turnIdx,
        thinkingTokens: 100 * turnIdx,
        contextWindowMax: 100_000,
      },
    };
  });

  const mgr = new CollabChatManager({ rootDir, sessionFactory });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "Token统计测试", defaultCwd: rootDir });
  await mgr.sendOwnerMessage(chat.id, "第一轮提问");
  await mgr.sendOwnerMessage(chat.id, "第二轮提问");

  const formatted = mgr.formatChat(chat.id);
  const mod = formatted.members.find((m) => m.role === "moderator");
  assert.equal(mod.lastUsage.inputTokens, 4000);
  assert.equal(mod.lastUsage.outputTokens, 1000);
  assert.equal(mod.cumulativeUsage.turns, 2);
  assert.equal(mod.cumulativeUsage.inputTokens, 6000);
  assert.equal(mod.cumulativeUsage.outputTokens, 1500);
  assert.equal(mod.cumulativeUsage.cachedTokens, 1200);
  assert.equal(mod.cumulativeUsage.thinkingTokens, 300);
  assert.equal(mod.cumulativeUsage.totalTokens, 7800);

  const memberMsgs = formatted.timeline.filter((m) => m.kind === "member");
  assert.equal(memberMsgs.length, 2);
  assert.equal(memberMsgs[0].usage.inputTokens, 2000);
  assert.equal(memberMsgs[1].usage.inputTokens, 4000);

  assert.ok(formatted.usage);
  assert.equal(formatted.usage.cumulativeTotalTokens, 7800);
  assert.equal(formatted.usage.cumulativeCachedTokens, 1200);
});

test("Pre-turn Git checkpoints and rewindChat across code, chat, and both scopes", async (t) => {
  const rootDir = makeTempDir("wb-w2-cp-");
  const repoDir = path.join(rootDir, "demo-repo");
  initTempGitRepo(repoDir);
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const checkpointManager = new CheckpointManager(rootDir);
  let turnNum = 0;
  const sessionFactory = createFakeSessionFactory(async () => {
    turnNum += 1;
    if (turnNum === 1) {
      fs.writeFileSync(path.join(repoDir, "app.txt"), "v2-modified\n", "utf8");
      fs.writeFileSync(path.join(repoDir, "extra.txt"), "new-file\n", "utf8");
      return { conversation_id: "conv_dev_1", response: "已修改 app.txt 并新增 extra.txt。" };
    }
    fs.writeFileSync(path.join(repoDir, "app.txt"), "v3-modified\n", "utf8");
    return { conversation_id: "conv_dev_1", response: "再次修改 app.txt 为 v3。" };
  });

  const mgr = new CollabChatManager({
    rootDir,
    checkpointManager,
    sessionFactory,
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({
    title: "快照回滚测试",
    defaultCwd: repoDir,
    initialRoles: [{ role: "dev", label: "研发" }],
  });

  await mgr.sendOwnerMessage(chat.id, "@研发 请修改 app.txt");
  const cps = mgr.listCheckpoints(chat.id);
  assert.equal(cps.length, 1);
  assert.equal(cps[0].canRewind, true);
  const cp1 = cps[0];

  const afterTurn1 = mgr.formatChat(chat.id);
  const devMsg1 = afterTurn1.timeline.find((m) => m.kind === "member" && m.sender.role === "dev");
  assert.equal(devMsg1.checkpointId, cp1.id);
  assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"), "v2-modified\n");
  assert.equal(fs.existsSync(path.join(repoDir, "extra.txt")), true);

  // 1) scope='code': restores files & creates safety backup, keeps timeline messages
  const codeRewind = await mgr.rewindChat(chat.id, { checkpointId: cp1.id, scope: "code" });
  assert.equal(codeRewind.ok, true);
  assert.equal(codeRewind.scope, "code");
  assert.ok(codeRewind.backupCheckpoint?.id);
  assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"), "v1\n");
  assert.equal(fs.existsSync(path.join(repoDir, "extra.txt")), false);
  assert.ok(
    codeRewind.chat.timeline.some((m) => m.id === devMsg1.id),
    "code-only rewind preserves existing dev message",
  );

  // 2) scope='chat': truncates timeline & clears member conversationId without touching files
  fs.writeFileSync(path.join(repoDir, "app.txt"), "kept-by-chat-only\n", "utf8");
  const chatRewind = await mgr.rewindChat(chat.id, { checkpointId: cp1.id, scope: "chat" });
  assert.equal(chatRewind.ok, true);
  assert.equal(chatRewind.scope, "chat");
  assert.equal(chatRewind.backupCheckpoint, null);
  assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"), "kept-by-chat-only\n");
  assert.ok(!chatRewind.chat.timeline.some((m) => m.id === devMsg1.id), "dev reply removed on chat rewind");
  const devAfterChatRewind = chatRewind.chat.members.find((m) => m.role === "dev");
  assert.equal(devAfterChatRewind.conversationId, "");

  // 3) scope='both': run another turn then rewind both code and chat
  await mgr.sendOwnerMessage(chat.id, "@研发 写 v3");
  assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"), "v3-modified\n");
  const bothRewind = await mgr.rewindChat(chat.id, { checkpointId: cp1.id, scope: "both" });
  assert.equal(bothRewind.ok, true);
  assert.equal(bothRewind.scope, "both");
  assert.ok(bothRewind.backupCheckpoint?.id);
  assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"), "v1\n");
  assert.ok(!bothRewind.chat.timeline.some((m) => m.kind === "member" && m.text.includes("v3")));
});

test("forkChat deep-clones up to target messageId and resets member sessions cleanly", async (t) => {
  const rootDir = makeTempDir("wb-w2-fork-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  let n = 0;
  const sessionFactory = createFakeSessionFactory(async () => {
    n += 1;
    return { conversation_id: `conv_fork_${n}`, response: `回复 #${n}` };
  });

  const mgr = new CollabChatManager({ rootDir, sessionFactory });
  t.after(() => mgr.stop());

  const src = mgr.createChat({ title: "主对话", defaultCwd: rootDir, permissionMode: "safe_auto" });
  await mgr.sendOwnerMessage(src.id, "第一轮需求");
  await mgr.sendOwnerMessage(src.id, "第二轮需求");

  const fullSrc = mgr.formatChat(src.id);
  const firstModReply = fullSrc.timeline.find((m) => m.kind === "member" && m.text.includes("#1"));
  assert.ok(firstModReply);

  const forkRes = mgr.forkChat(src.id, { messageId: firstModReply.id, title: "分支实验" });
  assert.equal(forkRes.ok, true);
  const forked = forkRes.chat;
  assert.notEqual(forked.id, src.id);
  assert.equal(forked.title, "分支实验");
  assert.equal(forked.permissionMode, "safe_auto");
  assert.equal(forked.forkedFrom.chatId, src.id);
  assert.equal(forked.forkedFrom.messageId, firstModReply.id);
  assert.ok(forked.timeline.some((m) => m.text.includes("#1")));
  assert.ok(!forked.timeline.some((m) => m.text.includes("#2")));
  assert.ok(forked.members.every((m) => !m.conversationId));

  // Source chat remains untouched
  const srcAfter = mgr.formatChat(src.id);
  assert.ok(srcAfter.timeline.some((m) => m.text.includes("#2")));
  assert.ok(srcAfter.members[0].conversationId);

  // Verify persisted index records forkedFromChatId
  mgr.chatStore.flushSync();
  const indexData = JSON.parse(fs.readFileSync(path.join(rootDir, "state", "chats", "index.json"), "utf8"));
  const forkedIndexEntry = indexData.chats.find((c) => c.id === forked.id);
  assert.equal(forkedIndexEntry.forkedFromChatId, src.id);
});

test("compactMemberContext summarizes, closes warm session, resets usage/conversationId, and injects summary on next turn", async (t) => {
  const rootDir = makeTempDir("wb-w2-compact-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  let callCount = 0;
  const sessionFactory = createFakeSessionFactory(async (prompt) => {
    callCount += 1;
    if (prompt.includes("上下文压缩")) {
      return {
        conversation_id: "conv_compact_1",
        response: "## 当前目标\n完成 Wave 2 接线\n## 关键决策\n采用零依赖方案",
      };
    }
    return {
      conversation_id: `conv_compact_${callCount}`,
      response: `常规回复 ${callCount}`,
      usage: { inputTokens: 3000, outputTokens: 600, contextWindowMax: 100_000 },
    };
  });

  const mgr = new CollabChatManager({ rootDir, sessionFactory });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "压缩测试", defaultCwd: rootDir });
  const mod = chat.members.find((m) => m.role === "moderator");
  await mgr.sendOwnerMessage(chat.id, "开始推进 Wave 2");

  const firstSession = sessionFactory.sessions[0];
  assert.equal(firstSession.alive, true);
  assert.ok(mgr.formatChat(chat.id).members[0].cumulativeUsage);

  const compactRes = await mgr.compactMemberContext(chat.id, { memberId: mod.id });
  assert.equal(compactRes.ok, true);
  assert.equal(compactRes.memberId, mod.id);
  assert.ok(compactRes.summary.includes("完成 Wave 2 接线"));
  assert.equal(firstSession.closed, true, "warm session should be closed");

  const modAfterCompact = compactRes.chat.members.find((m) => m.id === mod.id);
  assert.equal(modAfterCompact.conversationId, "");
  assert.equal(modAfterCompact.cumulativeUsage, null);
  assert.equal(modAfterCompact.lastUsage, null);
  assert.ok(compactRes.chat.timeline.some((m) => m.meta?.eventType === "context_compacted"));

  // Next turn spawns a fresh session and receives the compacted handover summary
  await mgr.sendOwnerMessage(chat.id, "继续下一步");
  assert.equal(sessionFactory.sessions.length, 2);
  const freshPrompt = sessionFactory.sessions[1].prompts[0] || "";
  assert.ok(freshPrompt.includes("上阶段上下文压缩交接摘要"));
  assert.ok(freshPrompt.includes("采用零依赖方案"));
});

test("runAutomationTask creates tagged chat, waits for completion, and sends plain-text external notification", async (t) => {
  const rootDir = makeTempDir("wb-w2-auto-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const externalSent = [];
  const sessionFactory = createFakeSessionFactory(async () => ({
    conversation_id: "conv_auto_1",
    response: "**巡检结果**：全部 `4` 项服务健康运行。",
  }));

  const mgr = new CollabChatManager({
    rootDir,
    sessionFactory,
    externalSender: async (sessionId, text, meta) => {
      externalSent.push({ sessionId, text, meta });
    },
  });
  t.after(() => mgr.stop());

  // Missing prompt returns error gracefully
  const invalidRes = await mgr.runAutomationTask({ name: "空任务", prompt: "" });
  assert.equal(invalidRes.ok, false);
  assert.ok(invalidRes.error);

  const res = await mgr.runAutomationTask({
    id: "auto_job_1",
    name: "每日服务巡检",
    cwd: rootDir,
    permissionMode: "safe_auto",
    prompt: "检查服务健康状态",
    sendToExternalSessionId: "ext_session_ops",
  });

  assert.equal(res.ok, true);
  assert.ok(res.chatId);
  assert.ok(res.summary.includes("全部"));
  assert.equal(res.error, "");

  const createdChat = mgr.formatChat(res.chatId);
  assert.equal(createdChat.title, "[定时任务] 每日服务巡检");
  assert.equal(createdChat.permissionMode, "safe_auto");
  assert.equal(createdChat.isAutomation, true);

  assert.equal(externalSent.length, 1);
  assert.equal(externalSent[0].sessionId, "ext_session_ops");
  assert.ok(!externalSent[0].text.includes("**"), "Markdown stripped for plain-text external delivery");
  assert.ok(!externalSent[0].text.includes("`"), "inline code backticks stripped");
  assert.ok(externalSent[0].text.includes("每日服务巡检"));
});

test("Quick Entry: createChat with initialPrompt and initialAttachments immediately sends first message", async (t) => {
  const rootDir = makeTempDir("wb-w2-quick-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  let capturedPrompt = "";
  const sessionFactory = createFakeSessionFactory(async (prompt) => {
    capturedPrompt = prompt;
    return { conversation_id: "conv_qe_1", response: "已收到附件与问题，开始排查。" };
  });

  const mgr = new CollabChatManager({ rootDir, sessionFactory });
  t.after(() => mgr.stop());

  const logPath = path.join(rootDir, "error.log");
  fs.writeFileSync(logPath, "TypeError: cannot read property foo\n", "utf8");

  const chat = mgr.createChat({
    defaultCwd: rootDir,
    initialPrompt: "帮我看下这个报错日志",
    initialAttachments: [{ name: "error.log", kind: "text", path: logPath, size: 1024, lines: 1 }],
  });

  const done = await waitForCondition(() => {
    const c = mgr.formatChat(chat.id);
    return Boolean(c?.timeline?.some((m) => m.kind === "member" && m.text.includes("开始排查")));
  });
  assert.ok(done, "moderator replied to Quick Entry initialPrompt");
  const finalChat = mgr.formatChat(chat.id);
  const ownerMsg = finalChat.timeline.find((m) => m.kind === "owner");
  assert.ok(ownerMsg);
  assert.equal(ownerMsg.text, "帮我看下这个报错日志");
  assert.equal(ownerMsg.attachments.length, 1);
  assert.equal(ownerMsg.attachments[0].name, "error.log");
  assert.ok(capturedPrompt.includes(logPath));
});

test("Wave 4 regression: rewindChat mode:'code' preserves timeline & conversationId, backupCheckpointId present, and scope:'chat'/mode:'conversation' supports pure messageId", async (t) => {
  const rootDir = makeTempDir("wb-w4-rewind-");
  const repoDir = path.join(rootDir, "demo-repo");
  initTempGitRepo(repoDir);
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const checkpointManager = new CheckpointManager({ stateDir: path.join(rootDir, "state") });
  let turnNum = 0;
  const sessionFactory = createFakeSessionFactory(async () => {
    turnNum += 1;
    if (turnNum === 1) {
      fs.writeFileSync(path.join(repoDir, "app.txt"), "turn-1-change\n", "utf8");
      return { conversation_id: "conv_dev_keep", response: "第一轮修改完成" };
    }
    fs.writeFileSync(path.join(repoDir, "app.txt"), "turn-2-change\n", "utf8");
    return { conversation_id: "conv_dev_keep", response: "第二轮修改完成" };
  });

  const mgr = new CollabChatManager({
    rootDir,
    checkpointManager,
    sessionFactory,
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({
    title: "Wave4回滚兼容测试",
    defaultCwd: repoDir,
    initialRoles: [{ role: "dev", label: "研发" }],
  });

  await mgr.sendOwnerMessage(chat.id, "@研发 第一轮改动");
  await mgr.sendOwnerMessage(chat.id, "@研发 第二轮改动");

  const cps = mgr.listCheckpoints(chat.id);
  assert.ok(cps.length >= 2);
  // Oldest checkpoint was captured before turn 1 (v1)
  const oldestCp = cps[cps.length - 1];
  const beforeRewind = mgr.formatChat(chat.id);
  const devReply1 = beforeRewind.timeline.find((m) => m.kind === "member" && m.text.includes("第一轮修改完成"));
  const devReply2 = beforeRewind.timeline.find((m) => m.kind === "member" && m.text.includes("第二轮修改完成"));
  assert.ok(devReply1 && devReply2);
  const devMemberBefore = beforeRewind.members.find((m) => m.role === "dev");
  assert.equal(devMemberBefore.conversationId, "conv_dev_keep");

  // 1) Passing mode:'code' (alias for scope:'code') restores files, returns backupCheckpointId,
  //    and strictly preserves timeline messages AND member conversationId
  const codeRes = await mgr.rewindChat(chat.id, { checkpointId: oldestCp.id, mode: "code" });
  assert.equal(codeRes.ok, true);
  assert.equal(codeRes.scope, "code");
  assert.ok(codeRes.backupCheckpoint?.id);
  assert.equal(codeRes.backupCheckpointId, codeRes.backupCheckpoint.id);
  assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"), "v1\n");
  assert.ok(codeRes.chat.timeline.some((m) => m.id === devReply1.id), "turn 1 reply preserved");
  assert.ok(codeRes.chat.timeline.some((m) => m.id === devReply2.id), "turn 2 reply preserved");
  assert.equal(
    codeRes.chat.members.find((m) => m.role === "dev").conversationId,
    "conv_dev_keep",
    "code-only rewind must NOT clear member conversationId",
  );

  // 2) Validation errors
  await assert.rejects(() => mgr.rewindChat(chat.id, { mode: "bad_mode" }), (e) => e.statusCode === 400);
  await assert.rejects(() => mgr.rewindChat(chat.id, { mode: "code" }), (e) => e.statusCode === 400);
  await assert.rejects(() => mgr.rewindChat(chat.id, { scope: "chat" }), (e) => e.statusCode === 400);
  await assert.rejects(
    () => mgr.rewindChat(chat.id, { scope: "chat", messageId: "msg_nonexistent_999" }),
    (e) => e.statusCode === 404,
  );

  // 3) Pure messageId rewind with mode:'conversation' (mapped to scope:'chat', NO checkpointId)
  fs.writeFileSync(path.join(repoDir, "app.txt"), "untouched-by-chat-rewind\n", "utf8");
  const convRewind = await mgr.rewindChat(chat.id, { messageId: devReply1.id, mode: "conversation" });
  assert.equal(convRewind.ok, true);
  assert.equal(convRewind.scope, "chat");
  assert.equal(convRewind.backupCheckpoint, null);
  assert.equal(convRewind.backupCheckpointId, "");
  assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"), "untouched-by-chat-rewind\n");
  assert.ok(convRewind.chat.timeline.some((m) => m.id === devReply1.id), "target messageId retained");
  assert.ok(!convRewind.chat.timeline.some((m) => m.id === devReply2.id), "later messages truncated");
  assert.equal(
    convRewind.chat.members.find((m) => m.role === "dev").conversationId,
    "",
    "chat rewind resets member conversationId",
  );
});

test("Wave 4 regression: forkChat honors upToMessageId and messageId aliases, and compactMemberContext works on forked chat", async (t) => {
  const rootDir = makeTempDir("wb-w4-fork-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  let seq = 0;
  const sessionFactory = createFakeSessionFactory(async (prompt) => {
    seq += 1;
    if (prompt.includes("上下文压缩")) {
      return { conversation_id: `conv_cmp_${seq}`, response: "压缩结论：保留第一轮核心决策。" };
    }
    return {
      conversation_id: `conv_f_${seq}`,
      response: `里程碑回复 #${seq}`,
      usage: { inputTokens: 1500, outputTokens: 300, contextWindowMax: 100_000 },
    };
  });

  const mgr = new CollabChatManager({ rootDir, sessionFactory });
  t.after(() => mgr.stop());

  const src = mgr.createChat({ title: "源对话", defaultCwd: rootDir });
  await mgr.sendOwnerMessage(src.id, "需求 1");
  await mgr.sendOwnerMessage(src.id, "需求 2");
  await mgr.sendOwnerMessage(src.id, "需求 3");

  const fullSrc = mgr.formatChat(src.id);
  const reply1 = fullSrc.timeline.find((m) => m.kind === "member" && m.text.includes("#1"));
  const reply2 = fullSrc.timeline.find((m) => m.kind === "member" && m.text.includes("#2"));
  assert.ok(reply1 && reply2);

  // Fork via upToMessageId (admin-server / frontend alias)
  const forkByAlias = mgr.forkChat(src.id, { upToMessageId: reply1.id, title: "按upToMessageId分叉" });
  assert.equal(forkByAlias.ok, true);
  assert.equal(forkByAlias.chat.title, "按upToMessageId分叉");
  assert.equal(forkByAlias.chat.forkedFrom.messageId, reply1.id);
  assert.ok(forkByAlias.chat.timeline.some((m) => m.text.includes("#1")));
  assert.ok(!forkByAlias.chat.timeline.some((m) => m.text.includes("#2")));
  assert.ok(!forkByAlias.chat.timeline.some((m) => m.text.includes("#3")));

  // Fork via messageId directly
  const forkByMsgId = mgr.forkChat(src.id, { messageId: reply2.id, title: "按messageId分叉" });
  assert.equal(forkByMsgId.ok, true);
  assert.equal(forkByMsgId.chat.forkedFrom.messageId, reply2.id);
  assert.ok(forkByMsgId.chat.timeline.some((m) => m.text.includes("#1")));
  assert.ok(forkByMsgId.chat.timeline.some((m) => m.text.includes("#2")));
  assert.ok(!forkByMsgId.chat.timeline.some((m) => m.text.includes("#3")));

  // compactMemberContext on forked chat resets session & injects summary cleanly
  await mgr.sendOwnerMessage(forkByAlias.chat.id, "在分叉上继续推进");
  const mod = forkByAlias.chat.members.find((m) => m.role === "moderator");
  const compactRes = await mgr.compactMemberContext(forkByAlias.chat.id, { memberId: mod.id });
  assert.equal(compactRes.ok, true);
  assert.ok(compactRes.summary.includes("保留第一轮核心决策"));
  assert.equal(compactRes.chat.members.find((m) => m.id === mod.id).conversationId, "");
});
