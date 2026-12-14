import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CheckpointManager,
  buildCompactPrompt,
  buildForkChatData,
} from "../src/checkpoint-manager.mjs";

function makeTempDir(prefix = "workbench-cp-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createTempGitRepo(baseDir) {
  const repoDir = path.join(baseDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init");
  git(repoDir, "config", "user.email", "test@example.com");
  git(repoDir, "config", "user.name", "Test User");
  fs.writeFileSync(path.join(repoDir, "app.txt"), "v1-initial\n");
  fs.writeFileSync(path.join(repoDir, "keep.txt"), "keep-v1\n");
  fs.mkdirSync(path.join(repoDir, "sub"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "sub", "nested.txt"), "nested-v1\n");
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "-m", "initial commit");
  return repoDir;
}

test("CheckpointManager captures non-invasive Git snapshots, rewinds files accurately, and supports undo-rewind via safety backup", async () => {
  const tmpDir = makeTempDir();
  const stateDir = path.join(tmpDir, "state");
  const repoDir = createTempGitRepo(tmpDir);
  const mgr = new CheckpointManager({ stateDir });

  try {
    const initialHead = git(repoDir, "rev-parse", "HEAD");
    const initialBranch = git(repoDir, "rev-parse", "--abbrev-ref", "HEAD");

    // Create an untracked file & modify a tracked file BEFORE snapshot 1
    fs.writeFileSync(path.join(repoDir, "app.txt"), "v1-modified\n");
    fs.writeFileSync(path.join(repoDir, "untracked-t1.txt"), "hello-t1\n");
    // Also stage something in the user's real index to verify captureSnapshot NEVER touches user's .git/index
    fs.writeFileSync(path.join(repoDir, "keep.txt"), "staged-by-user\n");
    git(repoDir, "add", "keep.txt");
    const stagedBefore = git(repoDir, "diff", "--cached", "--name-only");
    assert.equal(stagedBefore, "keep.txt");

    // 1. Capture Snapshot T1
    const cp1 = await mgr.captureSnapshot({
      chatId: "chat_git_1",
      turnId: "turn_1",
      messageId: "msg_1",
      memberId: "mem_dev",
      memberLabel: "研发",
      cwd: repoDir,
      summary: "Before refactor",
    });

    assert.equal(cp1.isGitRepo, true);
    assert.equal(cp1.canRewind, true);
    assert.equal(cp1.headCommit, initialHead);
    assert.equal(cp1.branch, initialBranch);
    assert.match(cp1.treeHash, /^[0-9a-f]{40}$/);

    // Verify user's HEAD, branch, and staged index were completely untouched!
    assert.equal(git(repoDir, "rev-parse", "HEAD"), initialHead);
    assert.equal(git(repoDir, "rev-parse", "--abbrev-ref", "HEAD"), initialBranch);
    assert.equal(git(repoDir, "diff", "--cached", "--name-only"), "keep.txt");

    // 2. Simulate agent edits after T1 (modify tracked, delete untracked & nested, create new file in new dir)
    fs.writeFileSync(path.join(repoDir, "app.txt"), "v2-broken-refactor\n");
    fs.unlinkSync(path.join(repoDir, "untracked-t1.txt"));
    fs.unlinkSync(path.join(repoDir, "sub", "nested.txt"));
    fs.mkdirSync(path.join(repoDir, "newdir"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "newdir", "created-t2.txt"), "agent-new-file\n");

    // 3. Rewind back to T1
    const rewindRes = await mgr.rewindCode("chat_git_1", cp1.id);
    assert.equal(rewindRes.ok, true);
    assert.equal(rewindRes.restoredCheckpointId, cp1.id);
    assert.ok(rewindRes.backupCheckpointId, "rewindCode must capture a pre-rewind safety backup");
    assert.ok(rewindRes.filesRemoved.includes("newdir/created-t2.txt"));

    // Verify workspace matches T1 bit-for-bit!
    assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"), "v1-modified\n");
    assert.equal(fs.readFileSync(path.join(repoDir, "untracked-t1.txt"), "utf8"), "hello-t1\n");
    assert.equal(fs.readFileSync(path.join(repoDir, "sub", "nested.txt"), "utf8"), "nested-v1\n");
    assert.equal(fs.existsSync(path.join(repoDir, "newdir", "created-t2.txt")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "newdir")), false, "empty directory should be pruned cleanly");
    assert.equal(git(repoDir, "rev-parse", "HEAD"), initialHead, "HEAD must not be rewritten by rewind");

    // 4. Undo the rewind by rewinding to the automatic backupCheckpointId!
    const undoRes = await mgr.rewindCode("chat_git_1", rewindRes.backupCheckpointId);
    assert.equal(undoRes.ok, true);
    assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"), "v2-broken-refactor\n");
    assert.equal(fs.existsSync(path.join(repoDir, "untracked-t1.txt")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "sub", "nested.txt")), false);
    assert.equal(fs.readFileSync(path.join(repoDir, "newdir", "created-t2.txt"), "utf8"), "agent-new-file\n");

    // 5. Inspect listing, getCheckpoint with patch, and pruneChat
    const list = mgr.listCheckpoints("chat_git_1");
    assert.equal(list.length, 3); // cp1 + pre-rewind backup + pre-undo backup
    const fetched = mgr.getCheckpoint("chat_git_1", cp1.id, { includePatch: true });
    assert.equal(fetched.id, cp1.id);
    assert.ok(typeof fetched.patch === "string" && fetched.patch.includes("v1-modified"));

    assert.equal(mgr.pruneChat("chat_git_1"), true);
    assert.equal(mgr.listCheckpoints("chat_git_1").length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CheckpointManager enforces maxPerChat cap (50) and handles non-Git directories gracefully", async () => {
  const tmpDir = makeTempDir();
  const stateDir = path.join(tmpDir, "state");
  const plainDir = path.join(tmpDir, "plain-folder");
  fs.mkdirSync(plainDir, { recursive: true });
  const mgr = new CheckpointManager({ stateDir, maxPerChat: 5 });

  try {
    for (let i = 1; i <= 7; i++) {
      const cp = await mgr.captureSnapshot({
        chatId: "chat_cap",
        cwd: plainDir,
        summary: `snapshot #${i}`,
      });
      assert.equal(cp.isGitRepo, false);
      assert.equal(cp.canRewind, false);
    }
    const list = mgr.listCheckpoints("chat_cap");
    assert.equal(list.length, 5);
    assert.equal(list[0].summary, "snapshot #7");
    assert.equal(list[4].summary, "snapshot #3");

    // Attempting rewind on non-git snapshot throws cleanly
    await assert.rejects(() => mgr.rewindCode("chat_cap", list[0].id), /restorable Git tree/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildForkChatData deep-clones up to messageId and strips all runtime state without mutating source", () => {
  const sourceChat = {
    id: "chat_orig_1",
    title: "重构权限引擎",
    status: "active",
    pinned: true,
    pinnedAt: 12345,
    workspaceId: "ws_1",
    defaultCwd: "/workspace/agent-workbench",
    autoHandoffCap: 8,
    linkedChannel: { sessionId: "4_group", sessionTitle: "研发群" },
    checkpoint: { inFlight: { mem_1: { lastActivity: "running" } } },
    pendingQuestions: [{ id: "q1" }],
    pendingPermissions: [{ id: "p1" }],
    members: [
      {
        id: "mem_mod",
        role: "moderator",
        label: "主管理",
        model: "gemini-2.5-pro",
        conversationId: "conv-mod-live",
        status: "busy",
        busy: true,
        pendingJobs: [{ id: "job1" }],
        currentTask: "old task",
      },
      {
        id: "mem_dev",
        role: "dev",
        label: "研发·内核",
        model: "claude-sonnet-4-5",
        provider: "claude",
        ownedPaths: ["src/permission-guard.mjs"],
        conversationId: "conv-dev-live",
        status: "busy",
        liveWorkLog: [{ id: "t1" }],
      },
    ],
    timeline: [
      { id: "m1", kind: "owner", text: "第一轮需求" },
      { id: "m2", kind: "agent", text: "主管理拆解完成" },
      { id: "m3", kind: "agent", text: "后续跑偏的分支回复" },
    ],
    resources: [{ id: "res_1", title: "设计稿" }],
  };

  const forked = buildForkChatData(sourceChat, { messageId: "m2" });

  // Source chat must not be mutated
  assert.equal(sourceChat.timeline.length, 3);
  assert.equal(sourceChat.members[0].conversationId, "conv-mod-live");
  assert.equal(sourceChat.linkedChannel.sessionId, "4_group");

  // Forked payload assertions
  assert.equal(forked.title, "重构权限引擎 (分叉)");
  assert.equal(forked.timeline.length, 2);
  assert.equal(forked.timeline[1].id, "m2");
  assert.equal(forked.forkedFrom.chatId, "chat_orig_1");
  assert.equal(forked.forkedFrom.messageId, "m2");
  assert.equal(forked.linkedChannel, null);
  assert.equal(forked.checkpoint, null);
  assert.deepEqual(forked.pendingQuestions, []);
  assert.deepEqual(forked.pendingPermissions, []);
  assert.equal(forked.pinned, false);
  assert.equal(forked.autoHandoffCap, undefined);
  assert.equal(forked.autoHandoffChainCount, undefined);

  // Members have runtime state cleared & configs preserved
  assert.equal(forked.members.length, 2);
  for (const m of forked.members) {
    assert.equal(m.conversationId, "");
    assert.equal(m.status, "idle");
    assert.equal(m.lastSeenMsgId, "m2");
    assert.equal(m.busy, undefined);
    assert.equal(m.pendingJobs, undefined);
    assert.equal(m.liveWorkLog, undefined);
  }
  assert.equal(forked.initialRoles.length, 1);
  assert.equal(forked.initialRoles[0].label, "研发·内核");
  assert.equal(forked.initialRoles[0].provider, "claude");

  // Unknown messageId throws 404 error
  assert.throws(() => buildForkChatData(sourceChat, { messageId: "missing_id" }), /Message not found/i);
});

test("buildCompactPrompt extracts modified files, confirmed decisions, open tasks, and member boundaries", () => {
  const chat = {
    id: "chat_compact_1",
    title: "权限治理与快照回滚",
    defaultCwd: "/workspace/agent-workbench",
    permissionMode: "safe_auto",
    timeline: [
      {
        id: "m1",
        kind: "owner",
        sender: { label: "主人" },
        text: "请实现分级权限审批和 Git 无侵入快照",
      },
      {
        id: "m2",
        kind: "owner",
        sender: { label: "主人" },
        askUserQuestionResponse: {
          items: [
            { header: "快照存储", selectedLabels: ["git write-tree 隔离索引"], otherText: "" },
          ],
        },
        text: "已确认采用 git write-tree",
      },
      {
        id: "m3",
        kind: "agent",
        sender: { label: "研发·内核与治理" },
        text: "已完成 permission-guard.mjs 实现",
        workLog: [
          {
            kind: "tool",
            toolName: "write_file",
            verb: "Wrote",
            rawPath: "src/permission-guard.mjs",
            diffStats: { added: 420, removed: 0 },
          },
        ],
      },
    ],
  };

  const member = {
    label: "研发·内核与治理",
    role: "dev",
    roleTag: "研发",
    specialty: "多CLI引擎适配、分级权限审批、快照回滚",
    ownedPaths: ["src/permission-guard.mjs", "src/checkpoint-manager.mjs"],
    currentTask: "补齐 checkpoint-manager 单测",
    planSteps: [
      { title: "实现权限守卫", status: "done" },
      { title: "实现快照回滚并跑绿单测", status: "in_progress" },
    ],
  };

  const prompt = buildCompactPrompt(chat, member);
  assert.match(prompt, /\/compact/);
  assert.match(prompt, /src\/permission-guard\.mjs \(\+420\/-0\)/);
  assert.match(prompt, /快照存储: git write-tree 隔离索引/);
  assert.match(prompt, /实现快照回滚并跑绿单测/);
  assert.match(prompt, /文件边界 \(ownedPaths\)/);
  assert.match(prompt, /核心目标与已确认决策/);
  assert.match(prompt, /已改文件与代码现状/);
  assert.match(prompt, /未完待办与下一步/);
  assert.match(prompt, /约束与避坑/);
});
