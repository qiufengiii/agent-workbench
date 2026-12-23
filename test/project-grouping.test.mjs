import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  formatProjectId,
  formatProjectLabel,
  parseGitdirPointer,
  resolveProjectGroup,
  resolveProjectIdForPath,
  groupChatsByProject,
} from "../src/project-grouping.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("parseGitdirPointer handles absolute and relative gitdir lines", () => {
  assert.equal(
    parseGitdirPointer("gitdir: /tmp/demo/.git/worktrees/wt1\n", "/tmp/wt1"),
    path.resolve("/tmp/demo/.git/worktrees/wt1"),
  );
  assert.equal(
    parseGitdirPointer("gitdir: ../../../demo/.git/worktrees/wt2\n", "/tmp/state/worktrees/wt2"),
    path.resolve("/tmp/demo/.git/worktrees/wt2"),
  );
  assert.equal(parseGitdirPointer("not a gitdir file", "/tmp/wt"), "");
});

test("real git repo and linked git worktrees normalize to the same main repository projectId", () => {
  const sandbox = makeTempDir("wb-proj-group-");
  try {
    const fakeHome = path.join(sandbox, "home");
    const repoDir = path.join(fakeHome, "demo-app");
    const worktreeDir = path.join(sandbox, "linked-wt-feature");
    const nestedDir = path.join(worktreeDir, "src", "components");
    const managedWtDir = path.join(fakeHome, "demo-app", "state", "worktrees", "demo-app-99999_1");

    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# demo\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    // Create external linked worktree + subdirectory inside it
    execFileSync("git", ["worktree", "add", "-b", "feat/one", worktreeDir, "HEAD"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    fs.mkdirSync(nestedDir, { recursive: true });

    // Create managed worktree under state/worktrees/<repo>-<id>
    fs.mkdirSync(path.dirname(managedWtDir), { recursive: true });
    execFileSync("git", ["worktree", "add", "--detach", managedWtDir, "HEAD"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    const mainRes = resolveProjectGroup(repoDir, { homeDir: fakeHome });
    const wtRes = resolveProjectGroup(worktreeDir, { homeDir: fakeHome });
    const nestedRes = resolveProjectGroup(nestedDir, { homeDir: fakeHome });
    const managedRes = resolveProjectGroup(managedWtDir, { homeDir: fakeHome });

    assert.equal(mainRes.projectId, "~/demo-app");
    assert.equal(mainRes.projectLabel, "demo-app");
    assert.equal(mainRes.isWorktree, false);
    assert.equal(mainRes.source, "git-dir");

    assert.equal(wtRes.projectId, mainRes.projectId);
    assert.equal(wtRes.projectLabel, "demo-app");
    assert.equal(wtRes.isWorktree, true);
    assert.equal(wtRes.source, "git-worktree");

    assert.equal(nestedRes.projectId, mainRes.projectId);
    assert.equal(nestedRes.isWorktree, true);
    assert.equal(nestedRes.source, "git-worktree");

    assert.equal(managedRes.projectId, mainRes.projectId);
    assert.equal(managedRes.isWorktree, true);
    assert.equal(managedRes.source, "git-worktree");

    // groupChatsByProject collapses main + linked + managed chats into one group
    const grouped = groupChatsByProject(
      [
        { id: "c1", defaultCwd: repoDir, updatedAt: 100 },
        { id: "c2", defaultCwd: worktreeDir, updatedAt: 300 },
        { id: "c3", worktreePath: managedWtDir, updatedAt: 200 },
        { id: "c4", defaultCwd: "" },
      ],
      { homeDir: fakeHome },
    );

    assert.equal(grouped.groups.length, 1);
    assert.equal(grouped.groups[0].projectId, "~/demo-app");
    assert.equal(grouped.groups[0].count, 3);
    assert.equal(grouped.groups[0].worktreeCount, 2);
    assert.equal(grouped.groups[0].updatedAt, 300);
    assert.equal(grouped.ungrouped.length, 1);
    assert.equal(grouped.ungrouped[0].id, "c4");

    // Cleanup git worktree metadata before removing temp dir
    execFileSync("git", ["worktree", "remove", "--force", worktreeDir], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["worktree", "remove", "--force", managedWtDir], { cwd: repoDir, stdio: "ignore" });
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("fallback handles non-existent state/worktrees paths, repoMap, and bare labels", () => {
  const fakeHome = "/tmp/wb-synth-home";
  const mapped = resolveProjectGroup(`${fakeHome}/workbench/state/worktrees/my-service-mr-42`, {
    homeDir: fakeHome,
    repoMap: { "my-service": `${fakeHome}/code/my-service` },
  });
  assert.equal(mapped.projectId, "~/code/my-service");
  assert.equal(mapped.projectLabel, "my-service");
  assert.equal(mapped.isWorktree, true);
  assert.equal(mapped.source, "state-worktree");

  const inferred = resolveProjectGroup(`${fakeHome}/demo-repo/state/worktrees/demo-repo-123456_7`, {
    homeDir: fakeHome,
  });
  assert.equal(inferred.projectId, "~/demo-repo");
  assert.equal(inferred.projectLabel, "demo-repo");
  assert.equal(inferred.isWorktree, true);

  assert.equal(resolveProjectIdForPath("", { homeDir: fakeHome }), "");
  assert.equal(formatProjectId(`${fakeHome}/pkg`, { homeDir: fakeHome }), "~/pkg");
  assert.equal(formatProjectLabel("/tmp/bare-repo.git"), "bare-repo");
});
