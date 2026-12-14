import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import { WorktreeManager } from "../src/worktree-manager.mjs";
import { WorkspaceStore } from "../src/workspace-store.mjs";
import { AgyStreamSession } from "../src/agy-pool.mjs";
import { execAgyCli } from "../src/agent-runner.mjs";

function makeTempDir(prefix = "workbench-wt-fix-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

function initGitRepo(repoDir, { branch = "main", withOrigin = false, featureBranch = "" } = {}) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", branch], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), `repo ${path.basename(repoDir)}\n`);
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

  if (withOrigin) {
    const bareDir = `${repoDir}.origin.git`;
    execFileSync("git", ["init", "--bare", bareDir], { stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", bareDir], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", branch], { cwd: repoDir, stdio: "ignore" });
    if (featureBranch) {
      execFileSync("git", ["checkout", "-b", featureBranch], { cwd: repoDir, stdio: "ignore" });
      fs.writeFileSync(path.join(repoDir, "feature.txt"), `branch ${featureBranch}\n`);
      execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", `feat: ${featureBranch}`], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["push", "-u", "origin", featureBranch], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["checkout", branch], { cwd: repoDir, stdio: "ignore" });
    }
  }
}

function createFakeSessionFactory(responder) {
  let seq = 0;
  return ({ role, chatId, memberId, cwd, args, env, onConversationId }) => {
    const id = `conv-fake-${++seq}`;
    let closed = false;
    onConversationId?.(id);
    return {
      conversationId: id,
      cwd,
      args,
      env,
      get alive() {
        return !closed;
      },
      async sendTurn(prompt) {
        if (closed) throw new Error("session closed");
        const reply = await responder({ role, chatId, memberId, cwd, prompt, args, env });
        return {
          conversation_id: id,
          status: "SUCCESS",
          response: typeof reply === "string" ? reply : reply.response,
          workLog: [],
        };
      },
      close() {
        closed = true;
      },
      async closeAndWait() {
        closed = true;
      },
    };
  };
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

test("preparePeerMrWorktree binds isolated worktree strictly to peer member and never pollutes chat.worktree", async () => {
  const dir = makeTempDir("workbench-peer-wt-iso-");
  const repoA = path.join(dir, "repo-a");
  const repoB = path.join(dir, "repo-b");
  const worktreesDir = path.join(dir, "worktrees");
  initGitRepo(repoA);
  initGitRepo(repoB, { withOrigin: true, featureBranch: "peer/mr-505" });

  const seenCwds = [];
  const wtMgr = new WorktreeManager({
    rootDir: dir,
    worktreesDir,
    config: { autoInstallDeps: false, repoMap: { "repo-b": repoB } },
    logger: makeSilentLogger(),
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createFakeSessionFactory(({ role, cwd }) => {
      seenCwds.push({ role, cwd });
      return "OK";
    }),
    worktreeManager: wtMgr,
    logger: makeSilentLogger(),
  });
  mgr.attach({ worktreeManager: wtMgr });

  try {
    const chat = mgr.createChat({ title: "日常开发群", defaultCwd: repoA });
    const mod = chat.members.find((m) => m.role === "moderator");

    const inv = await mgr.inviteMember(
      chat.id,
      {
        role: "mr_review",
        reviewMode: "peer_review",
        mrUrl: "https://github.com/acme/repo-b/pull/505",
        repoName: "repo-b",
        sourceBranch: "peer/mr-505",
        autoStart: false,
      },
      { invitedBy: "主管理" },
    );

    const prep = await mgr.preparePeerMrWorktree(chat.id, {
      memberId: inv.member.id,
      waitForDeps: false,
    });
    assert.equal(prep.ok, true);
    assert.equal(prep.ownedWorktree, true);
    assert.equal(fs.existsSync(prep.worktreePath), true);

    const rawChat = mgr._getRawChat(chat.id);
    const peerMember = rawChat.members.find((m) => m.id === inv.member.id);
    assert.equal(rawChat.worktree, null, "peer_review worktree must NOT pollute chat.worktree");
    assert.equal(fs.realpathSync(peerMember.worktreePath), fs.realpathSync(prep.worktreePath));
    assert.equal(fs.realpathSync(peerMember.cwd), fs.realpathSync(prep.worktreePath));
    assert.equal(peerMember.ownedWorktree, true);

    // Moderator and newly added members must stay on repoA, unaffected by peer MR worktree
    assert.equal(fs.realpathSync(mgr.getEffectiveCwd(rawChat, mod)), fs.realpathSync(repoA));

    // Removing peer member deletes its worktree and leaves moderator completely healthy
    await mgr.removeMember(chat.id, peerMember.id);
    assert.equal(fs.existsSync(prep.worktreePath), false);
    assert.equal(rawChat.worktree, null);

    await mgr.sendOwnerMessage(chat.id, "继续在主仓工作");
    await waitFor(() => seenCwds.length >= 1);
    assert.equal(fs.realpathSync(seenCwds[0].cwd), fs.realpathSync(repoA));
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Local member worktree on different repo does not pollute chat.worktree, and updateChat(defaultCwd) detaches stale chat.worktree", async () => {
  const dir = makeTempDir("workbench-wt-local-update-");
  const repoA = path.join(dir, "repo-a");
  const repoB = path.join(dir, "repo-b");
  const worktreesDir = path.join(dir, "worktrees");
  initGitRepo(repoA);
  initGitRepo(repoB, { withOrigin: true, featureBranch: "feat/mr-77" });

  const spawned = [];
  const wtMgr = new WorktreeManager({
    rootDir: dir,
    worktreesDir,
    config: { autoInstallDeps: false, repoMap: { "repo-b": repoB } },
    logger: makeSilentLogger(),
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createFakeSessionFactory(({ role, memberId, cwd }) => {
      spawned.push({ role, memberId, cwd });
      return "DONE";
    }),
    worktreeManager: wtMgr,
    logger: makeSilentLogger(),
  });
  mgr.attach({ worktreeManager: wtMgr });

  try {
    // 1. Occupy repoB in chatOcc so another chat targeting repoB must isolate it
    const chatOcc = mgr.createChat({ title: "占用 repoB", defaultCwd: repoB });
    assert.ok(chatOcc.id);

    // 2. Chat1 defaults to repoA, invites a dev explicitly scoped to repoB -> must NOT pollute chat1.worktree
    const chat1 = mgr.createChat({ title: "主仓 repoA", defaultCwd: repoA });
    const devBRes = await mgr.inviteMember(
      chat1.id,
      { role: "dev", label: "研发·B仓", cwd: repoB },
      { invitedBy: "我" },
    );
    await mgr.sendOwnerMessage(chat1.id, "@研发·B仓 检查下 repoB");
    await waitFor(() => spawned.some((s) => s.memberId === devBRes.member.id));

    const rawChat1 = mgr._getRawChat(chat1.id);
    const devB = rawChat1.members.find((m) => m.id === devBRes.member.id);
    assert.equal(rawChat1.worktree, null, "dev on different repoB must NOT pollute chat1.worktree");
    assert.equal(devB.ownedWorktree, true);
    assert.ok(devB.worktreePath && fs.existsSync(devB.worktreePath));
    assert.equal(
      fs.realpathSync(mgr.getEffectiveCwd(rawChat1, rawChat1.members.find((m) => m.role === "moderator"))),
      fs.realpathSync(repoA),
    );

    // 3. Occupy repoA in chat1 and create chat2 on repoA -> creates shared chat2.worktree;
    //    then updateChat(chat2, { defaultCwd: repoB }) must detach chat2.worktree so new defaultCwd is NOT shadowed!
    const chat2 = mgr.createChat({ title: "并发 repoA 群", defaultCwd: repoA });
    const devARes = await mgr.inviteMember(chat2.id, { role: "dev", label: "研发·A仓" }, { invitedBy: "我" });
    await mgr.sendOwnerMessage(chat2.id, "@研发·A仓 开始干活");
    await waitFor(() => spawned.some((s) => s.memberId === devARes.member.id));

    const rawChat2 = mgr._getRawChat(chat2.id);
    assert.ok(rawChat2.worktree?.worktreePath, "chat2 should create shared chat-level worktree for repoA");
    const oldChat2Wt = rawChat2.worktree.worktreePath;
    const mod2 = rawChat2.members.find((m) => m.role === "moderator");
    assert.equal(fs.realpathSync(mgr.getEffectiveCwd(rawChat2, mod2)), fs.realpathSync(oldChat2Wt));

    // Update chat2 defaultCwd to repoB -> chat2.worktree must be detached, ownership transferred to devA, moderator switches to repoB
    mgr.updateChat(chat2.id, { defaultCwd: repoB });
    assert.equal(rawChat2.worktree, null, "updateChat(defaultCwd) must detach mismatched chat.worktree");
    const devA = rawChat2.members.find((m) => m.id === devARes.member.id);
    assert.equal(devA.ownedWorktree, true, "ownership of detached worktree should transfer to member still using it");
    assert.equal(fs.realpathSync(mgr.getEffectiveCwd(rawChat2, mod2)), fs.realpathSync(repoB));

    // 4. MR-bound dev on empty-defaultCwd chat stores durable repoPath in chat.defaultCwd (not ephemeral worktreePath)
    const mrChat = mgr.createChat({ title: "独立 MR 群", defaultCwd: "" });
    const mrDevRes = await mgr.inviteMember(mrChat.id, { role: "dev", label: "研发·MR" }, { invitedBy: "我" });
    const rawMrChat = mgr._getRawChat(mrChat.id);
    const mrDev = rawMrChat.members.find((m) => m.id === mrDevRes.member.id);
    const fakeMrMember = {
      id: "mem_mr_77",
      role: "mr_review",
      engine: "mr_gateway",
      label: "MR评审",
      pairedDevMemberId: mrDev.id,
      status: "reviewing",
      mr: { repoId: "2001", mrId: "77", repoName: "repo-b", sourceBranch: "feat/mr-77", targetBranch: "main" },
    };
    rawMrChat.members.push(fakeMrMember);

    await mgr._prepareDevWorktreeIfNeeded(rawMrChat, mrDev, fakeMrMember);
    assert.equal(mrDev.ownedWorktree, true);
    assert.ok(rawMrChat.worktree?.worktreePath);
    assert.equal(
      fs.realpathSync(rawMrChat.defaultCwd),
      fs.realpathSync(repoB),
      "chat.defaultCwd should store durable repoPath rather than ephemeral managed worktreePath",
    );
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("removeMember and _finalizeMrState synchronously clear chat.worktree and member cwd/worktreePath references (including normalized path matches)", async () => {
  const dir = makeTempDir("workbench-wt-cleanup-sync-");
  const repoDir = path.join(dir, "example-server");
  const worktreesDir = path.join(dir, "worktrees");
  initGitRepo(repoDir, { withOrigin: true, featureBranch: "feat/mr-601" });

  const wtMgr = new WorktreeManager({
    rootDir: dir,
    worktreesDir,
    config: { autoInstallDeps: false, repoMap: { "example-server": repoDir } },
    logger: makeSilentLogger(),
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createFakeSessionFactory(() => "OK"),
    worktreeManager: wtMgr,
    logger: makeSilentLogger(),
  });
  mgr.attach({ worktreeManager: wtMgr });

  try {
    // Part A: removeMember cleans up member.ownedWorktree AND clears matching chat.worktree (with trailing slash / symlink variance)
    const chatA = mgr.createChat({ title: "成员移出清理联动", defaultCwd: repoDir });
    const wtA = await wtMgr.prepareWorktree({
      ownerId: "test-a",
      repoName: "example-server",
      mrId: "601",
      sourceBranch: "feat/mr-601",
      forceIsolated: true,
      slug: "remove-test",
    });
    const invA = await mgr.inviteMember(chatA.id, { role: "dev", label: "研发·待移出" }, { invitedBy: "我" });
    const qaA = await mgr.inviteMember(chatA.id, { role: "qa", label: "测试·同目录" }, { invitedBy: "我" });
    const rawChatA = mgr._getRawChat(chatA.id);
    const devA = rawChatA.members.find((m) => m.id === invA.member.id);
    const qaMemberA = rawChatA.members.find((m) => m.id === qaA.member.id);
    devA.repoPath = repoDir;
    devA.worktreePath = wtA.worktreePath;
    devA.cwd = wtA.worktreePath;
    devA.ownedWorktree = true;
    qaMemberA.cwd = `${wtA.worktreePath}/`;
    // Deliberately store normalized/trailing-slash variant on chat.worktree
    rawChatA.worktree = {
      repoPath: repoDir,
      worktreePath: `${fs.realpathSync(wtA.worktreePath)}/`,
      branch: "feat/mr-601",
      owned: true,
    };

    await mgr.removeMember(chatA.id, devA.id);
    assert.equal(fs.existsSync(wtA.worktreePath), false, "owned worktree directory must be removed");
    assert.equal(rawChatA.worktree, null, "chat.worktree referencing deleted worktree must be cleared");
    assert.equal(devA.worktreePath, "");
    assert.equal(devA.ownedWorktree, false);
    assert.equal(devA.cwd, "");
    assert.equal(qaMemberA.cwd, "", "other member cwd pointing to deleted worktree must also be cleared");
    assert.equal(
      fs.realpathSync(mgr.getEffectiveCwd(rawChatA, rawChatA.members.find((m) => m.role === "moderator"))),
      fs.realpathSync(repoDir),
    );

    // Part B: _finalizeMrState cleans up MR worktree AND clears chat.worktree + dev worktreePath/ownedWorktree/cwd
    const chatB = mgr.createChat({ title: "MR合入清理联动", defaultCwd: repoDir });
    const wtB = await wtMgr.prepareWorktree({
      ownerId: "test-b",
      repoName: "example-server",
      mrId: "601",
      sourceBranch: "feat/mr-601",
      forceIsolated: true,
      slug: "finalize-test",
    });
    const invB = await mgr.inviteMember(chatB.id, { role: "dev", label: "研发·合入" }, { invitedBy: "我" });
    const rawChatB = mgr._getRawChat(chatB.id);
    const devB = rawChatB.members.find((m) => m.id === invB.member.id);
    devB.repoPath = repoDir;
    devB.worktreePath = wtB.worktreePath;
    devB.cwd = wtB.worktreePath;
    devB.ownedWorktree = true;
    rawChatB.worktree = {
      repoPath: repoDir,
      worktreePath: `${wtB.worktreePath}/`,
      branch: "feat/mr-601",
      owned: true,
    };
    const mrMemberB = {
      id: "mem_mr_601",
      role: "mr_review",
      label: "MR评审",
      roleTag: "MR 评审",
      builtin: false,
      engine: "mr_gateway",
      pairedDevMemberId: devB.id,
      status: "reviewing",
      mr: {
        repoId: "470110",
        mrId: "601",
        repoName: "example-server",
        title: "测试合入",
        sourceBranch: "feat/mr-601",
        targetBranch: "main",
      },
    };
    rawChatB.members.push(mrMemberB);

    await mgr._finalizeMrState(rawChatB, mrMemberB, "merged", "已合入");
    assert.equal(fs.existsSync(wtB.worktreePath), false, "MR worktree must be removed on finalize");
    assert.equal(rawChatB.worktree, null, "chat.worktree must be cleared on _finalizeMrState");
    assert.equal(devB.worktreePath, "");
    assert.equal(devB.ownedWorktree, false);
    assert.equal(devB.cwd, "", "dev.cwd pointing to deleted MR worktree must be cleared");
    assert.equal(fs.realpathSync(mgr.getEffectiveCwd(rawChatB, devB)), fs.realpathSync(repoDir));
    assert.equal(
      fs.realpathSync(mgr.getEffectiveCwd(rawChatB, rawChatB.members.find((m) => m.role === "moderator"))),
      fs.realpathSync(repoDir),
    );

    // Part C: archiving a chat cleans up worktree AND clears references so unarchiving never revives stale worktree
    const chatC = mgr.createChat({ title: "归档清理联动", defaultCwd: repoDir });
    const wtC = await wtMgr.prepareWorktree({
      ownerId: "test-c",
      repoName: "example-server",
      mrId: "601",
      sourceBranch: "feat/mr-601",
      forceIsolated: true,
      slug: "archive-test",
    });
    const rawChatC = mgr._getRawChat(chatC.id);
    rawChatC.worktree = { repoPath: repoDir, worktreePath: wtC.worktreePath, branch: "feat/mr-601", owned: true };
    mgr.updateChat(chatC.id, { status: "archived" });
    await waitFor(() => !fs.existsSync(wtC.worktreePath) && rawChatC.worktree === null);
    mgr.updateChat(chatC.id, { status: "active" });
    assert.equal(rawChatC.worktree, null);
    assert.equal(
      fs.realpathSync(mgr.getEffectiveCwd(rawChatC, rawChatC.members[0])),
      fs.realpathSync(repoDir),
    );
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("getEffectiveCwd skips non-existent directories in priority order and self-heals stale persisted chat.worktree & legacy MR migration", async () => {
  const dir = makeTempDir("workbench-cwd-fallback-");
  const wsDir = path.join(dir, "ws-folder");
  const repoDir = path.join(dir, "example-server");
  const cfgDefaultDir = path.join(dir, "cfg-default");
  const cfgFallbackDir = path.join(dir, "cfg-fallback");
  const missingMemberWt = path.join(dir, "deleted-member-wt");
  const missingMemberCwd = path.join(dir, "deleted-member-cwd");
  const missingChatWt = path.join(dir, "state", "worktrees", "example-server-mr-497");
  const missingChatDefault = path.join(dir, "deleted-chat-default");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(cfgDefaultDir, { recursive: true });
  fs.mkdirSync(cfgFallbackDir, { recursive: true });

  const wsStore = new WorkspaceStore({ statePath: path.join(dir, "state", "workspaces.json"), logger: makeSilentLogger() });
  const ws = wsStore.create({ name: "TestWS", folders: [wsDir] });

  // Pre-seed a stale persisted chat (like chat_1796911241153_36) whose chat.worktree points to a deleted directory
  const chatsDir = path.join(dir, "state", "chats");
  fs.mkdirSync(chatsDir, { recursive: true });
  const staleChatId = "chat_stale_worktree_36";
  const staleChatPayload = {
    id: staleChatId,
    title: "存量残留失效 worktree 对话",
    status: "active",
    workspaceId: ws.id,
    defaultCwd: repoDir,
    worktree: {
      repoPath: repoDir,
      worktreePath: missingChatWt,
      branch: "peer/mr-505",
      owned: true,
    },
    createdAt: Date.now() - 10000,
    updatedAt: Date.now() - 5000,
    members: [
      {
        id: "mem_mod_36",
        role: "moderator",
        label: "主管理",
        roleTag: "主管理",
        builtin: true,
        engine: "agy",
        cwd: "",
        worktreePath: "",
        status: "idle",
      },
    ],
    timeline: [],
    resources: [],
  };
  fs.writeFileSync(path.join(chatsDir, `${staleChatId}.json`), JSON.stringify(staleChatPayload, null, 2));
  fs.writeFileSync(
    path.join(chatsDir, "index.json"),
    JSON.stringify({
      version: 3,
      chats: [{ id: staleChatId, title: staleChatPayload.title, status: "active", updatedAt: staleChatPayload.updatedAt }],
    }),
  );

  const spawned = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    workspaceStore: wsStore,
    config: { defaultCwd: cfgDefaultDir },
    agentConfig: { cwd: cfgFallbackDir },
    sessionFactory: createFakeSessionFactory(({ cwd, prompt }) => {
      spawned.push({ cwd, prompt });
      return "自愈成功";
    }),
    logger: makeSilentLogger(),
  });

  try {
    // 1. Stale persisted chat auto-heals on sendOwnerMessage without ENOENT
    await mgr.sendOwnerMessage(staleChatId, "请继续排查");
    await waitFor(() => spawned.length >= 1);
    assert.equal(fs.realpathSync(spawned[0].cwd), fs.realpathSync(repoDir));
    assert.equal(
      spawned[0].prompt.includes("[工作区 Worktree]"),
      false,
      "context snapshot must not advertise deleted worktree path",
    );

    // 2. Verify full fallback chain step by step
    const chatObj = {
      id: "chat_chain",
      workspaceId: ws.id,
      defaultCwd: missingChatDefault,
      worktree: { worktreePath: missingChatWt, repoPath: repoDir },
    };
    const memberObj = {
      worktreePath: missingMemberWt,
      cwd: missingMemberCwd,
      repoPath: repoDir,
    };

    // Skips missing member.worktreePath, member.cwd, chat.worktree.worktreePath, chat.defaultCwd -> hits wsFirstFolder
    assert.equal(fs.realpathSync(mgr.getEffectiveCwd(chatObj, memberObj)), fs.realpathSync(wsDir));

    // Without workspace, skips missing paths -> hits member.repoPath (example-server-mr-497 style fallback to repoPath)
    chatObj.workspaceId = "";
    assert.equal(fs.realpathSync(mgr.getEffectiveCwd(chatObj, memberObj)), fs.realpathSync(repoDir));

    // Without member.repoPath -> hits chat.worktree.repoPath
    memberObj.repoPath = "";
    assert.equal(fs.realpathSync(mgr.getEffectiveCwd(chatObj, memberObj)), fs.realpathSync(repoDir));

    // Without chat.worktree.repoPath -> hits _config.defaultCwd
    chatObj.worktree.repoPath = path.join(dir, "missing-repo");
    assert.equal(fs.realpathSync(mgr.getEffectiveCwd(chatObj, memberObj)), fs.realpathSync(cfgDefaultDir));

    // If _config.defaultCwd also missing -> hits _config.fallbackCwd
    mgr._config.defaultCwd = path.join(dir, "missing-cfg-default");
    assert.equal(fs.realpathSync(mgr.getEffectiveCwd(chatObj, memberObj)), fs.realpathSync(cfgFallbackDir));

    // If _config.fallbackCwd also missing -> hits this.rootDir
    mgr._config.fallbackCwd = path.join(dir, "missing-cfg-fallback");
    assert.equal(fs.realpathSync(mgr.getEffectiveCwd(chatObj, memberObj)), fs.realpathSync(dir));

    // 3. Legacy mr-reviews.json migration drops deleted worktreePath and falls back to existing repoPath
    const legacyDir = makeTempDir("workbench-legacy-mr-mig-");
    const legacyStateDir = path.join(legacyDir, "state");
    fs.mkdirSync(legacyStateDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyStateDir, "mr-reviews.json"),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: "mr_470110_497",
            repoId: "470110",
            mrId: "497",
            repoName: "example-server",
            title: "历史失效 worktree MR",
            status: "reviewing",
            repoPath: repoDir,
            worktreePath: missingChatWt,
            ownedWorktree: true,
            sourceBranch: "feat/mr-497",
            timeline: [],
          },
        ],
      }),
    );
    const legacyMgr = new CollabChatManager({ rootDir: legacyDir, logger: makeSilentLogger() });
    try {
      const migrated = legacyMgr.listChats().find((c) => c.title.includes("!497"));
      assert.ok(migrated);
      assert.equal(migrated.worktree, null, "deleted legacy worktreePath must not populate chat.worktree");
      assert.equal(fs.realpathSync(migrated.defaultCwd), fs.realpathSync(repoDir));
      const migDev = migrated.members.find((m) => m.role === "dev");
      assert.equal(migDev.worktreePath, "");
      assert.equal(migDev.ownedWorktree, false);
      assert.equal(fs.realpathSync(migDev.cwd), fs.realpathSync(repoDir));
    } finally {
      await legacyMgr.stop();
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgyStreamSession and execAgyCli report explicit missing-cwd errors instead of misleading binary ENOENT", async () => {
  const dir = makeTempDir("workbench-spawn-enoent-");
  const missingCwd = path.join(dir, "deleted-worktree-dir");
  const missingBin = path.join(dir, "definitely-no-such-agy-binary");

  try {
    // 1. AgyStreamSession with valid executable + missing cwd -> explicit missing working directory error
    const sMissingCwd = new AgyStreamSession({
      agyBin: process.execPath,
      args: ["-e", "process.exit(0)"],
      cwd: missingCwd,
      initTimeoutMs: 5000,
    });
    await assert.rejects(
      () => sMissingCwd.readyPromise,
      (err) => {
        assert.equal(err.spawnError, true);
        assert.equal(err.causeCode, "ENOENT");
        assert.equal(err.missingCwd, true);
        assert.equal(err.cwd, missingCwd);
        assert.ok(err.message.includes("工作目录不存在"), `expected missing cwd hint, got: ${err.message}`);
        assert.ok(err.message.includes(missingCwd), `expected cwd path in error, got: ${err.message}`);
        assert.equal(err.message.includes(`spawn ${process.execPath} ENOENT`), false);
        return true;
      },
    );

    // 2. AgyStreamSession with missing binary + existing cwd -> regular binary ENOENT (NOT misclassified as missing cwd)
    const sMissingBin = new AgyStreamSession({
      agyBin: missingBin,
      args: [],
      cwd: dir,
      initTimeoutMs: 5000,
    });
    await assert.rejects(
      () => sMissingBin.readyPromise,
      (err) => {
        assert.equal(err.spawnError, true);
        assert.equal(err.causeCode, "ENOENT");
        assert.equal(err.missingCwd, undefined);
        assert.match(err.message, /ENOENT/);
        assert.equal(err.message.includes("工作目录不存在"), false);
        return true;
      },
    );

    // 3. execAgyCli with valid executable + missing cwd -> explicit missing working directory error
    await assert.rejects(
      () => execAgyCli(["-e", "process.exit(0)"], { agyBin: process.execPath, cwd: missingCwd, timeoutMs: 5000 }),
      (err) => {
        assert.equal(err.spawnError, true);
        assert.equal(err.causeCode, "ENOENT");
        assert.equal(err.missingCwd, true);
        assert.equal(err.cwd, missingCwd);
        assert.ok(err.message.includes("工作目录不存在"), `expected missing cwd hint, got: ${err.message}`);
        assert.ok(err.message.includes(missingCwd), `expected cwd path in error, got: ${err.message}`);
        return true;
      },
    );

    // 4. execAgyCli with missing binary + existing cwd -> regular binary ENOENT
    await assert.rejects(
      () => execAgyCli([], { agyBin: missingBin, cwd: dir, timeoutMs: 5000 }),
      (err) => {
        assert.equal(err.spawnError, true);
        assert.equal(err.causeCode, "ENOENT");
        assert.equal(err.missingCwd, undefined);
        assert.match(err.message, /ENOENT/);
        assert.equal(err.message.includes("工作目录不存在"), false);
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
