import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { CollabChatManager, buildAgyArgs, buildRoleSystemPrompt } from "../src/collab-chat-manager.mjs";
import {
  bindPeerWorktreeToMember,
  claimMatchingPeerWorktree,
  clearPeerWorktreeRef,
  collectCleanupPeerWorktrees,
  collectMemberExtraReadDirs,
  collectPeerWorktreeOccupiedPaths,
  collectPluginCommandPolicies,
  isPeerReviewMember,
  pruneMissingPeerWorktrees,
  recordChatPeerWorktree,
  resolveMemberPermissionProfile,
  resolveMemberProtectedPaths,
} from "../src/collab/peer-worktree-binding.mjs";
import {
  buildMemberTurnPermissionHook,
  createCollabAgySession,
  createPooledAgySessionFromProfile,
} from "../src/collab/permission-wiring.mjs";
import { compileRoleSystemPrompt } from "../src/collab/prompt-engine.mjs";
import { PermissionGuard } from "../src/permission-guard.mjs";
import { WorktreeManager } from "../src/worktree-manager.mjs";

function makeTempDir(prefix = "wb-peer-perm-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir, branch = "feat/demo") {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "peer-test@example.local"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Peer Test"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "base\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["checkout", "-b", branch], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "feature.txt"), "change\n", "utf8");
  execFileSync("git", ["add", "feature.txt"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "feature commit"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["checkout", "main"], { cwd: repoDir, stdio: "ignore" });
}

function createFakeSessionFactory(onTurn) {
  const sessions = [];
  const factory = (opts) => {
    const sess = {
      opts,
      alive: true,
      closed: false,
      conversationId: opts.resumeConversationId || "",
      prompts: [],
      async sendTurn(prompt, _timeout, turnOpts = {}) {
        sess.prompts.push(prompt);
        const res = onTurn ? await onTurn({ prompt, opts, sess, turnOpts }) : { response: "ok", conversation_id: "c1" };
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
    sessions.push(sess);
    return sess;
  };
  factory.sessions = sessions;
  return factory;
}

function createMockAcpSpawn(handler) {
  return (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    let closed = false;
    const finishExit = (code = 0) => {
      if (closed) return;
      closed = true;
      child.exitCode = code;
      child.stdout.end();
      child.stderr.end();
      queueMicrotask(() => child.emit("close", code));
    };
    const send = (obj) => {
      if (!closed) child.stdout.write(`${JSON.stringify(obj)}\n`);
    };
    let buf = "";
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        handler({ msg: JSON.parse(line), send, child, finishExit, bin, args, opts });
      }
    });
    child.stdin.on("finish", () => {
      setImmediate(() => {
        if (!closed && child.exitCode === null) finishExit(0);
      });
    });
    child.kill = () => {
      finishExit(0);
      return true;
    };
    queueMicrotask(() => {
      if (!closed) child.emit("spawn");
    });
    return child;
  };
}

function createMockWorktreeManager(rootDir) {
  const worktreesDir = path.join(rootDir, "state", "worktrees");
  fs.mkdirSync(worktreesDir, { recursive: true });
  const prepared = [];
  const cleaned = [];
  let seq = 0;
  return {
    worktreesDir,
    prepared,
    cleaned,
    getOccupiedPaths: () => new Set(),
    resolveLocalRepoPath: (repoName, explicitPath) => explicitPath || "",
    isLinkedWorktree: (dirPath) => {
      try {
        return fs.statSync(path.join(dirPath, ".git")).isFile();
      } catch {
        return false;
      }
    },
    startDepsWarmup: () => {},
    isWarming: () => false,
    waitForDepsWarmup: async () => {},
    async prepareWorktree(args) {
      seq += 1;
      const wtPath = path.join(worktreesDir, `${args.slug || "wt"}-${seq}`);
      fs.mkdirSync(wtPath, { recursive: true });
      fs.writeFileSync(path.join(wtPath, ".git"), "gitdir: /mock/gitdir\n", "utf8");
      const entry = {
        repoPath: args.inputRepoPath || path.join(rootDir, "repo"),
        worktreePath: wtPath,
        ownedWorktree: true,
        headSha: `abc000${seq}`,
        sourceBranch: args.sourceBranch,
        note: `mock wt ${wtPath}`,
      };
      prepared.push({ ...args, ...entry });
      return entry;
    },
    async cleanupWorktree(args) {
      cleaned.push({ ...args });
      if (args.worktreePath && fs.existsSync(args.worktreePath)) {
        fs.rmSync(args.worktreePath, { recursive: true, force: true });
      }
      return true;
    },
  };
}

function createMockReviewPluginHost(skillDir) {
  const permissionPolicy = {
    id: "mock-review-cli",
    evaluateCommand({ command }) {
      const cmd = String(command || "").trim();
      if (/^reviewcli\s+mr\s+(?:merge|close)\b/i.test(cmd)) {
        return { decision: "deny", reason: "mock policy forbids merge/close", category: "plugin_denied" };
      }
      if (/^reviewcli\s+mr\s+(?:view|diff|comments|checks|comment|review)\b/i.test(cmd)) {
        return { decision: "allow", reason: "mock policy allows read/comment", category: "plugin_allowed" };
      }
      return null;
    },
  };
  return {
    permissionPolicy,
    getCollabExtensions: () => [
      {
        id: "mock-review-ext",
        permissionPolicy,
        getRepoRoleRules: () => [
          {
            id: "mock-repo-rule",
            name: "Mock Repo Rule",
            repos: ["demo-repo"],
            skillDir,
            roles: { mr_review: { peer_review: { entry: "SKILL.md" } } },
          },
        ],
      },
    ],
    getPrimaryCodeReview: () => null,
  };
}

test("peer-worktree-binding: record dedupe, priority claim, prune, clear, protected paths, and plugin policies", (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const repoDir = path.join(rootDir, "demo-repo");
  const wt1 = path.join(rootDir, "wt-1");
  const wt2 = path.join(rootDir, "wt-2");
  const wt3 = path.join(rootDir, "wt-3");
  const wtGone = path.join(rootDir, "wt-gone");
  const skillDir = path.join(rootDir, "skill-docs");
  for (const d of [repoDir, wt1, wt2, wt3, skillDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(wt3, ".git"), "gitdir: /mock/wt3\n", "utf8");
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Review guide\n", "utf8");

  const chat = { id: "chat_1", defaultCwd: repoDir, peerMrWorktrees: [] };
  recordChatPeerWorktree(chat, {
    worktreePath: wt1,
    repoPath: repoDir,
    repoId: "r1",
    mrId: "101",
    repoName: "org/demo-repo",
    sourceBranch: "feat/a",
    headSha: "111",
    ownedWorktree: true,
    ownerKey: "chat_1:peer_mr:101",
  });
  // Overwrite by same repoId+mrId with wt2
  recordChatPeerWorktree(chat, {
    worktreePath: wt2,
    repoPath: repoDir,
    repoId: "r1",
    mrId: "101",
    repoName: "org/demo-repo",
    sourceBranch: "feat/a",
    headSha: "222",
    ownedWorktree: true,
    ownerKey: "chat_1:peer_mr:101",
  });
  assert.equal(chat.peerMrWorktrees.length, 1);
  assert.equal(chat.peerMrWorktrees[0].headSha, "222");

  // Add second MR entry and a dead path entry
  recordChatPeerWorktree(chat, {
    worktreePath: wt1,
    repoPath: repoDir,
    repoId: "r2",
    mrId: "202",
    repoName: "org/other-repo",
    sourceBranch: "feat/b",
    headSha: "333",
    ownedWorktree: true,
    ownerKey: "chat_1:peer_mr:202",
  });
  recordChatPeerWorktree(chat, {
    worktreePath: wtGone,
    repoPath: repoDir,
    repoId: "r3",
    mrId: "303",
    repoName: "org/gone",
    sourceBranch: "feat/gone",
    ownedWorktree: true,
  });

  // Occupied paths exclude ownerKey and missing dirs
  assert.deepEqual(collectPeerWorktreeOccupiedPaths(chat, "chat_1:peer_mr:202"), [wt2]);
  assert.equal(collectCleanupPeerWorktrees(chat).length, 3);

  // Prune removes missing directory
  pruneMissingPeerWorktrees(chat);
  assert.equal(chat.peerMrWorktrees.length, 2);

  // Priority (1): exact (repoId, mrId)
  const claimed1 = claimMatchingPeerWorktree(chat, { repoId: "r1", mrId: "101" });
  assert.equal(claimed1?.worktreePath, wt2);
  assert.equal(claimed1?.headSha, "222");
  assert.equal(chat.peerMrWorktrees.length, 1);

  // Priority (3) conflict guard: single remaining entry r2/202 must NOT bind to r9/999
  assert.equal(claimMatchingPeerWorktree(chat, { repoId: "r9", mrId: "999" }), null);
  assert.equal(chat.peerMrWorktrees.length, 1);

  // Priority (2): (repoName, sourceBranch) with basename match
  const claimed2 = claimMatchingPeerWorktree(chat, { repoName: "other-repo", sourceBranch: "feat/b" });
  assert.equal(claimed2?.worktreePath, wt1);
  assert.equal(chat.peerMrWorktrees.length, 0);

  // Priority (3): single remaining entry without conflicting ID/branch
  recordChatPeerWorktree(chat, {
    worktreePath: wt2,
    repoPath: repoDir,
    sourceBranch: "feat/unlabeled",
    headSha: "444",
    ownedWorktree: true,
  });
  const claimed3 = claimMatchingPeerWorktree(chat, { repoId: "r10", mrId: "1000" });
  assert.equal(claimed3?.worktreePath, wt2);
  assert.equal(claimed3?.ownedWorktree, true);

  // Explicit linked cwd outside managed dir binds without claiming ownership
  const wtMgr = { worktreesDir: path.join(rootDir, "managed") };
  const explicitMember = { role: "mr_review", mrReviewMode: "peer_review", engine: "agy", cwd: "" };
  const bindRes = bindPeerWorktreeToMember(chat, explicitMember, { explicitCwd: wt3, explicitRepoPath: repoDir }, wtMgr);
  assert.equal(bindRes.bound?.worktreePath, wt3);
  assert.equal(explicitMember.ownedWorktree, false);
  assert.equal(explicitMember.cwd, wt3);
  assert.equal(explicitMember.repoPath, repoDir);

  // clearPeerWorktreeRef removes exact path
  recordChatPeerWorktree(chat, { worktreePath: wt1, repoPath: repoDir, ownedWorktree: true });
  assert.equal(clearPeerWorktreeRef(chat, wt1), true);
  assert.equal(chat.peerMrWorktrees.length, 0);

  // Helpers: role profile, protected paths, extra read dirs, plugin policies
  const peerMember = {
    role: "mr_review",
    mrReviewMode: "peer_review",
    engine: "agy",
    cwd: wt1,
    worktreePath: wt1,
    repoPath: repoDir,
    peerMr: { repoName: "demo-repo" },
  };
  const gatewayMember = { role: "mr_review", mrReviewMode: "author_gateway", engine: "mr_gateway" };
  assert.equal(isPeerReviewMember(peerMember), true);
  assert.equal(isPeerReviewMember(gatewayMember), false);
  assert.equal(resolveMemberPermissionProfile(peerMember), "peer_review");
  assert.equal(resolveMemberPermissionProfile(gatewayMember), "");
  assert.deepEqual(resolveMemberProtectedPaths(chat, peerMember, wt1), [repoDir]);
  assert.deepEqual(resolveMemberProtectedPaths(chat, peerMember, repoDir), []);
  assert.deepEqual(resolveMemberProtectedPaths(chat, gatewayMember, wt1), []);

  const pluginHost = createMockReviewPluginHost(skillDir);
  recordChatPeerWorktree(chat, { worktreePath: wt2, repoPath: repoDir, ownedWorktree: true });
  const extraReadDirs = collectMemberExtraReadDirs({
    chat,
    member: peerMember,
    workspace: null,
    config: {},
    pluginHost,
    resolvedCwd: wt1,
  });
  assert.ok(extraReadDirs.includes(skillDir));
  assert.ok(extraReadDirs.includes(wt2));
  assert.ok(!extraReadDirs.includes(wt1));

  const policies = collectPluginCommandPolicies(pluginHost);
  assert.equal(policies.length, 1);
  assert.equal(policies[0].id, "mock-review-cli");
});

test("CollabChatManager: same-turn prepare_mr_worktree -> invite_role binds worktree, recycles idle session, and deleteChat cleans claimed + unclaimed", async (t) => {
  const rootDir = makeTempDir();
  const repoDir = path.join(rootDir, "demo-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const wtMgr = createMockWorktreeManager(rootDir);
  const sessions = createFakeSessionFactory(async () => ({ response: "ok", conversation_id: "conv_peer_1" }));
  const mgr = new CollabChatManager({
    rootDir,
    worktreeManager: wtMgr,
    sessionFactory: sessions,
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "peer-wt-bind", defaultCwd: repoDir, permissionMode: "full_auto" });

  // First prepare a worktree with no mr_review member yet (MR !101)
  const prep1 = await mgr.preparePeerMrWorktree(chat.id, {
    repoId: "10",
    mrId: "101",
    repoName: "org/demo-repo",
    sourceBranch: "feat/mr-101",
    repoPath: repoDir,
    waitForDeps: false,
  });
  assert.equal(prep1.ok, true);
  const rawChat = mgr._getRawChat(chat.id);
  assert.equal(rawChat.peerMrWorktrees.length, 1);
  assert.ok(mgr.getOccupiedRepoPaths().has(prep1.worktreePath));
  assert.ok(!mgr.getOccupiedRepoPaths(`${chat.id}:peer_mr:101`).has(prep1.worktreePath));

  // Prepare a second unclaimed worktree (MR !202) to verify deleteChat cleans unclaimed worktrees too
  const prep2 = await mgr.preparePeerMrWorktree(chat.id, {
    repoId: "10",
    mrId: "202",
    repoName: "org/demo-repo",
    sourceBranch: "feat/mr-202",
    repoPath: repoDir,
    waitForDeps: false,
  });
  assert.equal(rawChat.peerMrWorktrees.length, 2);

  // Now invite peer_review for MR !101 -> should claim prep1 and leave prep2 unclaimed
  const invited = await mgr.inviteMember(
    chat.id,
    {
      role: "mr_review",
      reviewMode: "peer_review",
      repoId: "10",
      mrId: "101",
      repoName: "org/demo-repo",
      sourceBranch: "feat/mr-101",
      autoStart: false,
      prepareWorktree: true,
    },
    { invitedBy: "主管理" },
  );
  assert.equal(invited.member.worktreePath, prep1.worktreePath);
  assert.equal(invited.member.cwd, prep1.worktreePath);
  assert.equal(invited.member.repoPath, repoDir);
  assert.equal(invited.member.ownedWorktree, true);
  assert.equal(invited.member.peerMr.headSha, prep1.headSha);
  assert.equal(rawChat.peerMrWorktrees.length, 1);
  assert.equal(rawChat.peerMrWorktrees[0].mrId, "202");
  // Redundant prepareWorktree should have been skipped because member.worktreePath was already bound
  assert.equal(wtMgr.prepared.length, 2);

  // Preparing MR !303 via mrUrl must NOT overwrite existing MR !101 reviewer
  const prep3 = await mgr.preparePeerMrWorktree(chat.id, {
    mrUrl: "https://example.com/org/demo-repo/-/merge_requests/303",
    repoId: "10",
    repoName: "org/demo-repo",
    sourceBranch: "feat/mr-303",
    repoPath: repoDir,
    waitForDeps: false,
  });
  const peerMemberObj = rawChat.members.find((m) => m.id === invited.member.id);
  assert.equal(peerMemberObj.worktreePath, prep1.worktreePath);
  assert.equal(peerMemberObj.peerMr.mrId, "101");
  assert.equal(rawChat.peerMrWorktrees.length, 2);

  // Verify idle session recycling when preparePeerMrWorktree updates an existing peer member's cwd
  const warmSess = mgr._ensureMemberSession(rawChat, peerMemberObj);
  assert.equal(warmSess.opts.permissionProfile, "peer_review");
  assert.equal(warmSess.alive, true);
  const prep1Refresh = await mgr.preparePeerMrWorktree(chat.id, {
    memberId: peerMemberObj.id,
    repoId: "10",
    mrId: "101",
    repoName: "org/demo-repo",
    sourceBranch: "feat/mr-101-v2",
    repoPath: repoDir,
    waitForDeps: false,
  });
  assert.equal(peerMemberObj.cwd, prep1Refresh.worktreePath);
  assert.equal(warmSess.alive, false);

  // Simulate persisted reload with one missing unclaimed worktree path
  const missingWt = path.join(rootDir, "missing-wt");
  rawChat.peerMrWorktrees.push({ worktreePath: missingWt, repoPath: repoDir, ownedWorktree: true, ownerKey: "stale" });
  const normalized = mgr._normalizeLoadedChat(rawChat);
  assert.equal(normalized.peerMrWorktrees.some((e) => e.worktreePath === missingWt), false);
  assert.equal(normalized.peerMrWorktrees.some((e) => e.worktreePath === prep2.worktreePath), true);
  assert.equal(normalized.peerMrWorktrees.some((e) => e.worktreePath === prep3.worktreePath), true);

  // Verify case "invite_role" forwards worktreePath & repoPath
  const wtExplicit = path.join(rootDir, "explicit-wt");
  fs.mkdirSync(wtExplicit, { recursive: true });
  fs.writeFileSync(path.join(wtExplicit, ".git"), "gitdir: /mock/explicit\n", "utf8");
  const modMember = rawChat.members.find((m) => m.role === "moderator");
  const actionRes = await mgr._executeGroupAction(
    rawChat,
    modMember,
    {
      type: "invite_role",
      role: "mr_review",
      reviewMode: "peer_review",
      repoId: "10",
      mrId: "404",
      repoName: "org/demo-repo",
      worktreePath: wtExplicit,
      repoPath: repoDir,
      autoStart: false,
    },
    null,
    null,
  );
  assert.equal(actionRes.ok, true);
  const member404 = rawChat.members.find((m) => m.id === actionRes.memberId);
  assert.equal(member404.worktreePath, wtExplicit);
  assert.equal(member404.repoPath, repoDir);
  assert.equal(member404.ownedWorktree, false);

  // deleteChat cleans both claimed (prep1Refresh) and unclaimed (prep2, prep3) managed worktrees, NOT external wtExplicit
  await mgr.deleteChat(chat.id, { cleanupWorktree: true });
  const cleanedPaths = wtMgr.cleaned.map((c) => c.worktreePath);
  assert.ok(cleanedPaths.includes(prep1Refresh.worktreePath));
  assert.ok(cleanedPaths.includes(prep2.worktreePath));
  assert.ok(cleanedPaths.includes(prep3.worktreePath));
  assert.ok(!cleanedPaths.includes(wtExplicit));
});

test("CollabChatManager: AddDirs mounts external Skill dir read-only even with empty workspaceId, while keeping allowedRoots writable-only", async (t) => {
  const rootDir = makeTempDir();
  const repoDir = path.join(rootDir, "demo-repo");
  const wtDir = path.join(rootDir, "wt-peer");
  const skillDir = path.join(rootDir, "ext-skill");
  for (const d of [repoDir, wtDir, skillDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(wtDir, ".git"), "gitdir: /mock/wt\n", "utf8");
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# External rule\n", "utf8");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const pluginHost = createMockReviewPluginHost(skillDir);
  const capturedPermissionArgs = [];
  const fakeGuard = {
    evaluateAction: (args) => {
      capturedPermissionArgs.push(args);
      return { allowed: true, denied: false, requiresApproval: false, category: "read", mode: args.mode, riskLevel: "low" };
    },
    listPending: () => [],
  };
  const mgr = new CollabChatManager({
    rootDir,
    pluginHost,
    permissionGuard: fakeGuard,
    sessionFactory: createFakeSessionFactory(async () => ({ response: "ok", conversation_id: "c1" })),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "no-ws-peer", defaultCwd: repoDir, workspaceId: "", permissionMode: "full_auto" });
  const rawChat = mgr._getRawChat(chat.id);
  const invited = await mgr.inviteMember(
    chat.id,
    {
      role: "mr_review",
      reviewMode: "peer_review",
      repoName: "demo-repo",
      worktreePath: wtDir,
      repoPath: repoDir,
      autoStart: false,
    },
    { invitedBy: "主管理" },
  );
  const peerMember = rawChat.members.find((m) => m.id === invited.member.id);

  // AddDirs includes external Skill dir even though chat.workspaceId === ""
  const addDirs = mgr.getEffectiveAddDirs(rawChat, peerMember, wtDir);
  assert.ok(addDirs.includes(skillDir));
  assert.ok(!addDirs.includes(wtDir));

  // WritableAddDirs must exclude external Skill dir and protected main repo
  const writableDirs = mgr.getWritableAddDirs(rawChat, peerMember, wtDir);
  assert.ok(!writableDirs.includes(skillDir));
  assert.ok(!writableDirs.includes(repoDir));

  // Pool profile carries permissionProfile: "peer_review" for peer_review and "" for moderator
  const peerProfile = mgr._buildPoolProfileForMember(rawChat, peerMember);
  const modMember = rawChat.members.find((m) => m.role === "moderator");
  const modProfile = mgr._buildPoolProfileForMember(rawChat, modMember);
  assert.equal(peerProfile.permissionProfile, "peer_review");
  assert.equal(modProfile.permissionProfile, "");
  assert.ok(peerProfile.addDirs.includes(skillDir));

  // createPooledAgySessionFromProfile forwards permissionProfile
  const pooled = createPooledAgySessionFromProfile(mgr, { ...peerProfile, spawnFn: createMockAcpSpawn(() => {}) }, {
    defaultProviderId: "agy",
    resolveCanonicalProviderBin: () => "agy",
    buildAgyArgs,
  });
  assert.ok(pooled);
  await pooled.closeAndWait({ immediate: true }).catch(() => {});

  // buildMemberTurnPermissionHook separates writable allowedRoots from extraReadRoots and passes new contract fields
  const rt = mgr._getRuntime(rawChat.id, peerMember.id);
  const hook = buildMemberTurnPermissionHook({
    manager: mgr,
    chat: rawChat,
    member: peerMember,
    rt,
    effectiveCwd: wtDir,
    effectiveAddDirs: addDirs,
    writableAddDirs: writableDirs,
    effectivePermissionMode: "readonly",
  });
  assert.equal(hook.interactivePermission, true);
  assert.equal(typeof hook.onPermissionRequest, "function");
  const res = await hook.onPermissionRequest({ toolName: "read_file", targetPath: path.join(skillDir, "SKILL.md") });
  assert.equal(res.allowed, true);
  assert.equal(capturedPermissionArgs.length, 1);
  const passed = capturedPermissionArgs[0];
  assert.ok(!passed.allowedRoots.includes(skillDir));
  assert.ok(!passed.allowedRoots.includes(repoDir));
  assert.ok(passed.allowedRoots.includes(wtDir));

  // Prompt wording check (compact & legacy)
  const compactCompiled = compileRoleSystemPrompt({
    chat: rawChat,
    member: peerMember,
    workspace: null,
    pluginHost,
    compactMode: true,
    triggerPrompt: "review MR",
  });
  assert.match(compactCompiled.prompt, /权限模式：readonly · peer_review/);
  assert.match(compactCompiled.prompt, /外部规则文档与隔离 Worktree/);
  assert.match(compactCompiled.prompt, /严禁修改任何代码文件/);

  const legacyPrompt = buildRoleSystemPrompt(rawChat, peerMember, {
    pluginHost,
    compactMode: false,
  });
  assert.match(legacyPrompt, /只读模式 \(readonly · peer_review\)/);
  assert.match(legacyPrompt, /隔离 Worktree 跑定向单测\/类型检查/);
});

test("E2E mock ACP peer_review: auto-allows readonly tools, skill reads, mock plugin CLI, worktree tests, browser ctl & bridge; hard-denies writes, git push/commit, main-repo writes, merge/close with zero approval popups", async (t) => {
  const rootDir = makeTempDir();
  const repoDir = path.join(rootDir, "demo-repo");
  const skillDir = path.join(rootDir, "ext-skill");
  const wtDir = path.join(rootDir, "state", "worktrees", "demo-repo-peer-mr-7");
  initGitRepo(repoDir, "feat/demo");
  execFileSync("git", ["worktree", "add", "--detach", wtDir, "feat/demo"], { cwd: repoDir, stdio: "ignore" });
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Generic Review Skill\n", "utf8");
  t.after(() => {
    try {
      execFileSync("git", ["worktree", "remove", "--force", wtDir], { cwd: repoDir, stdio: "ignore" });
    } catch {}
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const pluginHost = createMockReviewPluginHost(skillDir);
  const guard = new PermissionGuard({ dataDir: path.join(rootDir, "state") });
  const wtMgr = new WorktreeManager({ rootDir });

  const cases = [
    { id: 1001, expectAllow: true, name: "read_file", rawInput: { Path: path.join(skillDir, "SKILL.md") } },
    { id: 1002, expectAllow: true, name: "run_command", rawInput: { CommandLine: "git merge-tree --write-tree HEAD main 2>/dev/null" } },
    { id: 1003, expectAllow: true, name: "run_command", rawInput: { CommandLine: "reviewcli mr view 7" } },
    { id: 1004, expectAllow: true, name: "run_command", rawInput: { CommandLine: "reviewcli mr comment 7 --body 'LGTM note'" } },
    { id: 1005, expectAllow: true, name: "run_command", rawInput: { CommandLine: `cd ${wtDir} && npx vitest run test/sample.test.ts` } },
    { id: 1006, expectAllow: true, name: "run_command", rawInput: { CommandLine: `cd ${wtDir} && npx tsc --noEmit` } },
    { id: 1007, expectAllow: true, name: "run_command", rawInput: { CommandLine: `node "$WORKBENCH_BROWSER_CTL" state --live` } },
    { id: 1008, expectAllow: true, name: "run_command", rawInput: { CommandLine: `curl -s "$WORKBENCH_BRIDGE_URL/api/chats/${"chat_demo"}/state"` } },
    { id: 2001, expectAllow: false, name: "write_file", rawInput: { Path: path.join(wtDir, "x.js"), Content: "bad" } },
    { id: 2002, expectAllow: false, name: "edit_file", rawInput: { Path: path.join(wtDir, "README.md"), Target: "base", Replacement: "hack" } },
    { id: 2003, expectAllow: false, name: "run_command", rawInput: { CommandLine: "git push origin feat/demo" } },
    { id: 2004, expectAllow: false, name: "run_command", rawInput: { CommandLine: "git commit -m 'bad'" } },
    { id: 2005, expectAllow: false, name: "run_command", rawInput: { CommandLine: `touch ${path.join(repoDir, "dirty.txt")}` } },
    { id: 2006, expectAllow: false, name: "run_command", rawInput: { CommandLine: "reviewcli mr merge 7" } },
    { id: 2007, expectAllow: false, name: "run_command", rawInput: { CommandLine: "reviewcli mr close 7" } },
  ];

  const results = new Map();
  let promptId = null;
  let caseIdx = 0;
  const spawnFn = createMockAcpSpawn(({ msg, send }) => {
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      return;
    }
    if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_peer_e2e" } });
      return;
    }
    if (msg.method === "session/set_model" || msg.method === "session/set_config_option" || msg.method === "session/set_mode") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    if (msg.method === "session/prompt") {
      promptId = msg.id;
      const first = cases[caseIdx++];
      send({
        jsonrpc: "2.0",
        id: first.id,
        method: "session/request_permission",
        params: {
          sessionId: "sess_peer_e2e",
          toolCall: { toolCallId: `tc_${first.id}`, name: first.name, rawInput: first.rawInput },
          options: [
            { optionId: "allow_once_id", kind: "allow_once" },
            { optionId: "reject_once_id", kind: "reject_once" },
          ],
        },
      });
      return;
    }
    if (typeof msg.id === "number" && msg.id >= 1000) {
      results.set(msg.id, msg.result?.outcome?.optionId || "");
      if (caseIdx < cases.length) {
        const next = cases[caseIdx++];
        send({
          jsonrpc: "2.0",
          id: next.id,
          method: "session/request_permission",
          params: {
            sessionId: "sess_peer_e2e",
            toolCall: { toolCallId: `tc_${next.id}`, name: next.name, rawInput: next.rawInput },
            options: [
              { optionId: "allow_once_id", kind: "allow_once" },
              { optionId: "reject_once_id", kind: "reject_once" },
            ],
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "sess_peer_e2e", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Review done" } } },
        });
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      }
    }
  });

  const events = [];
  const mgr = new CollabChatManager({
    rootDir,
    pluginHost,
    permissionGuard: guard,
    worktreeManager: wtMgr,
    sessionFactory: (opts) => createCollabAgySession({ ...opts, buildAgyArgs, spawnFn, agyBin: "agy" }),
  });
  t.after(() => mgr.stop());
  mgr.onEvent((ev) => events.push(ev));

  const chat = mgr.createChat({ title: "peer-e2e", defaultCwd: repoDir, workspaceId: "", permissionMode: "full_auto" });
  await mgr.inviteMember(
    chat.id,
    {
      role: "mr_review",
      reviewMode: "peer_review",
      repoName: "demo-repo",
      worktreePath: wtDir,
      repoPath: repoDir,
      autoStart: true,
      initialMessage: "Run peer review checks",
    },
    { invitedBy: "主管理" },
  );

  const deadline = Date.now() + 6000;
  while (Date.now() < deadline && results.size < cases.length) {
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.equal(events.some((e) => e.type === "permission_requested"), false, "peer_review must trigger zero manual approval popups");
  for (const c of cases) {
    assert.equal(
      results.get(c.id),
      c.expectAllow ? "allow_once_id" : "reject_once_id",
      `case ${c.id} (${c.name} ${JSON.stringify(c.rawInput)}) expected ${c.expectAllow ? "allow" : "deny"}`,
    );
  }
});

test("Regression: mid-turn preparePeerMrWorktree updates dynamic permission roots without reopening turn; main repo remains protected", async (t) => {
  const rootDir = makeTempDir("wb-peer-dyn-wt-");
  const repoDir = path.join(rootDir, "demo-repo");
  const skillDir = path.join(rootDir, "ext-skill");
  initGitRepo(repoDir, "feat/dyn");
  execFileSync("git", ["remote", "add", "origin", repoDir], { cwd: repoDir, stdio: "ignore" });
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Dynamic WT rule\n", "utf8");

  const pluginHost = createMockReviewPluginHost(skillDir);
  const guard = new PermissionGuard({ dataDir: path.join(rootDir, "state") });
  const wtMgr = new WorktreeManager({ rootDir, config: { autoInstallDeps: false } });
  const events = [];
  const results = new Map();
  let cases = [];
  let caseIdx = 0;
  let promptId = null;
  let mgr = null;
  let chatId = "";
  let peerMemberId = "";
  let preparedWtPath = "";

  const sendNext = (send) => {
    if (caseIdx >= cases.length) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess_dyn_wt", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Dynamic wt checked" } } },
      });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      return;
    }
    const next = cases[caseIdx++];
    send({
      jsonrpc: "2.0",
      id: next.id,
      method: "session/request_permission",
      params: {
        sessionId: "sess_dyn_wt",
        toolCall: { toolCallId: `tc_dyn_${next.id}`, name: next.name, rawInput: next.rawInput },
        options: [
          { optionId: "allow_once_id", kind: "allow_once" },
          { optionId: "reject_once_id", kind: "reject_once" },
        ],
      },
    });
  };

  const spawnFn = createMockAcpSpawn(({ msg, send }) => {
    if (msg.method === "initialize") { send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }); return; }
    if (msg.method === "session/new") { send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_dyn_wt" } }); return; }
    if (msg.method === "session/set_model" || msg.method === "session/set_config_option" || msg.method === "session/set_mode") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    if (msg.method === "session/prompt") {
      promptId = msg.id;
      void (async () => {
        // Mid-turn worktree preparation: member started on main repoDir without worktreePath.
        const wtRes = await mgr.preparePeerMrWorktree(chatId, {
          memberId: peerMemberId,
          repoName: "demo-repo",
          sourceBranch: "feat/dyn",
          repoPath: repoDir,
          waitForDeps: false,
        });
        preparedWtPath = wtRes.worktreePath;
        cases = [
          { id: 3001, expectAllow: true, name: "run_command", rawInput: { CommandLine: `cd ${preparedWtPath} && npx vitest run test/sample.test.ts` } },
          { id: 3002, expectAllow: false, name: "run_command", rawInput: { CommandLine: `cd ${repoDir} && npx vitest run test/sample.test.ts` } },
          { id: 3003, expectAllow: false, name: "run_command", rawInput: { CommandLine: `touch ${path.join(repoDir, "dirty.txt")}` } },
          { id: 3004, expectAllow: false, name: "write_file", rawInput: { Path: path.join(repoDir, "hack.js"), Content: "bad" } },
          { id: 3005, expectAllow: true, name: "read_file", rawInput: { Path: path.join(skillDir, "SKILL.md") } },
        ];
        sendNext(send);
      })();
      return;
    }
    if (typeof msg.id === "number" && msg.id >= 3000) {
      results.set(msg.id, msg.result?.outcome?.optionId || "");
      sendNext(send);
    }
  });

  mgr = new CollabChatManager({
    rootDir,
    pluginHost,
    permissionGuard: guard,
    worktreeManager: wtMgr,
    sessionFactory: (opts) => createCollabAgySession({ ...opts, buildAgyArgs, spawnFn, agyBin: "agy" }),
  });
  t.after(async () => {
    if (chatId) await mgr.deleteChat(chatId, { cleanupWorktree: true }).catch(() => {});
    await mgr.stop();
    if (preparedWtPath && fs.existsSync(preparedWtPath)) {
      try { execFileSync("git", ["worktree", "remove", "--force", preparedWtPath], { cwd: repoDir, stdio: "ignore" }); } catch {}
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  mgr.onEvent((ev) => events.push(ev));

  const chat = mgr.createChat({ title: "peer-dyn-wt", defaultCwd: repoDir, workspaceId: "", permissionMode: "full_auto" });
  chatId = chat.id;
  const invited = await mgr.inviteMember(
    chat.id,
    {
      role: "mr_review",
      reviewMode: "peer_review",
      repoName: "demo-repo",
      repoPath: repoDir,
      sourceBranch: "feat/dyn",
      autoStart: true,
      initialMessage: "Prepare isolated worktree mid-turn and run checks",
    },
    { invitedBy: "主管理" },
  );
  peerMemberId = invited.member.id;
  assert.equal(invited.member.worktreePath, "");
  assert.equal(invited.member.cwd, repoDir);

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && results.size < 5) {
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.ok(preparedWtPath && fs.existsSync(preparedWtPath), "isolated worktree must be created mid-turn");
  assert.equal(results.size, 5, "all mid-turn permission checks must complete");
  assert.equal(events.some((e) => e.type === "permission_requested"), false, "zero manual approval popups");
  for (const c of cases) {
    assert.equal(
      results.get(c.id),
      c.expectAllow ? "allow_once_id" : "reject_once_id",
      `case ${c.id} (${c.name} ${JSON.stringify(c.rawInput)}) expected ${c.expectAllow ? "allow" : "deny"}`,
    );
  }
});

test("Regression P2 #4: unbound chat.peerMrWorktrees protects entry.repoPath and getPluginCommandPolicies updates dynamically", async (t) => {
  const rootDir = makeTempDir("wb-peer-p2-");
  const repoDir = path.join(rootDir, "demo-repo");
  const wtDir = path.join(rootDir, "state", "worktrees", "demo-repo-peer-unclaimed");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });
  fs.writeFileSync(path.join(wtDir, ".git"), "gitdir: /mock/unclaimed\n", "utf8");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  let dynamicAllow = false;
  const pluginHost = {
    getCollabExtensions: () => [
      {
        id: "dyn-policy-ext",
        permissionPolicy: {
          id: "dyn-cli",
          evaluateCommand({ command }) {
            if (/^dyncli\s+inspect\b/i.test(String(command || "").trim())) {
              return dynamicAllow
                ? { decision: "allow", reason: "dynamically enabled", category: "plugin_allowed" }
                : { decision: "deny", reason: "initially blocked", category: "plugin_denied" };
            }
            return null;
          },
        },
      },
    ],
  };

  const guard = new PermissionGuard({ dataDir: path.join(rootDir, "state") });
  const mgr = new CollabChatManager({
    rootDir,
    pluginHost,
    permissionGuard: guard,
    sessionFactory: createFakeSessionFactory(async () => ({ response: "ok", conversation_id: "c1" })),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "peer-unbound-p2", defaultCwd: repoDir, workspaceId: "", permissionMode: "full_auto" });
  const rawChat = mgr._getRawChat(chat.id);
  const invited = await mgr.inviteMember(
    chat.id,
    { role: "mr_review", reviewMode: "peer_review", repoName: "demo-repo", repoPath: repoDir, autoStart: false },
    { invitedBy: "主管理" },
  );
  const peerMember = rawChat.members.find((m) => m.id === invited.member.id);
  assert.equal(peerMember.worktreePath, "");
  assert.equal(peerMember.cwd, repoDir);

  // Same-path entry must NOT mark repoDir protected
  recordChatPeerWorktree(rawChat, { worktreePath: repoDir, repoPath: repoDir, ownedWorktree: false });
  assert.deepEqual(resolveMemberProtectedPaths(rawChat, peerMember, repoDir), []);
  clearPeerWorktreeRef(rawChat, repoDir);

  // Distinct isolated worktree entry in chat.peerMrWorktrees MUST protect entry.repoPath even when member is unbound
  recordChatPeerWorktree(rawChat, { worktreePath: wtDir, repoPath: repoDir, ownedWorktree: true, ownerKey: `${chat.id}:peer_mr:99` });
  assert.deepEqual(resolveMemberProtectedPaths(rawChat, peerMember, repoDir), [repoDir]);

  const rt = mgr._getRuntime(rawChat.id, peerMember.id);
  const hook = buildMemberTurnPermissionHook({
    manager: mgr,
    chat: rawChat,
    member: peerMember,
    rt,
    effectiveCwd: repoDir,
    effectivePermissionMode: "readonly",
  });

  // Unbound member: isolated worktree test allowed; main repo test & write denied
  const wtTest = await hook.onPermissionRequest({ toolName: "run_command", command: `cd ${wtDir} && npx vitest run a.test.ts` });
  const mainTest = await hook.onPermissionRequest({ toolName: "run_command", command: `cd ${repoDir} && npx vitest run a.test.ts` });
  const mainWrite = await hook.onPermissionRequest({ toolName: "run_command", command: `touch ${path.join(repoDir, "dirty.txt")}` });
  assert.equal(wtTest.allowed, true);
  assert.equal(mainTest.allowed, false);
  assert.equal(mainWrite.allowed, false);

  // Dynamic plugin command policy getter reflects live updates without rebuilding hook
  const beforePolicy = await hook.onPermissionRequest({ toolName: "run_command", command: "dyncli inspect 1" });
  assert.equal(beforePolicy.allowed, false);
  dynamicAllow = true;
  const afterPolicy = await hook.onPermissionRequest({ toolName: "run_command", command: "dyncli inspect 1" });
  assert.equal(afterPolicy.allowed, true);
});
