import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  stageFile,
  unstageFile,
  discardFile,
  commitChanges,
  listBranches,
  checkoutBranch,
  getFileStatuses,
} from "../src/git-ops.mjs";

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  }).trim();
}

function createTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-git-ops-test-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo Repo\n", "utf8");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

test("git-ops: stage, unstage, discard (tracked & untracked), and commit workflows", async () => {
  const repo = createTempRepo();
  try {
    // 1. Modify tracked file, stage -> unstage -> discard
    const readmePath = path.join(repo, "README.md");
    fs.writeFileSync(readmePath, "# Modified Content\n", "utf8");

    const stRes = await stageFile(repo, "README.md");
    assert.equal(stRes.ok, true);
    let statuses = await getFileStatuses(repo);
    assert.equal(statuses.files["README.md"].staged, true);

    const unstRes = await unstageFile(repo, "README.md");
    assert.equal(unstRes.ok, true);
    statuses = await getFileStatuses(repo);
    assert.equal(statuses.files["README.md"].staged, false);
    assert.equal(statuses.files["README.md"].unstaged, true);

    const discRes = await discardFile(repo, "README.md");
    assert.equal(discRes.ok, true);
    assert.equal(discRes.tracked, true);
    assert.equal(fs.readFileSync(readmePath, "utf8"), "# Demo Repo\n");

    // 2. Untracked file discard removes it cleanly
    const tempFile = path.join(repo, "scratch.tmp");
    fs.writeFileSync(tempFile, "temporary", "utf8");
    const discUntracked = await discardFile(repo, "scratch.tmp");
    assert.equal(discUntracked.tracked, false);
    assert.equal(fs.existsSync(tempFile), false);

    // 3. Stage & commit with shell-metacharacter message (proves no shell interpolation)
    const sentinelPath = path.join(repo, "SHOULD_NOT_EXIST");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "app.js"), "console.log('ok');\n", "utf8");
    const specialMsg = `feat: safe $(touch ${sentinelPath}) \`uname\` "quoted"`;
    const commitRes = await commitChanges(repo, { message: specialMsg, stageAll: true });
    assert.equal(commitRes.ok, true);
    assert.ok(commitRes.shortCommit.length >= 7);
    assert.equal(fs.existsSync(sentinelPath), false, "commit message must never execute shell commands");
    assert.equal(git(repo, ["log", "-1", "--pretty=%s"]), specialMsg);

    // 4. Reject commit with empty message or no staged changes
    await assert.rejects(() => commitChanges(repo, { message: "   " }), (err) => err.statusCode === 400);
    await assert.rejects(() => commitChanges(repo, { message: "nothing staged" }), (err) => err.statusCode === 400);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("git-ops: listBranches and checkoutBranch (create and switch)", async () => {
  const repo = createTempRepo();
  try {
    let info = await listBranches(repo);
    assert.equal(info.current, "main");
    assert.equal(info.branches.length, 1);
    assert.equal(info.branches[0].name, "main");
    assert.equal(info.branches[0].current, true);

    const created = await checkoutBranch(repo, { branch: "feat/terminal-pty", create: true });
    assert.equal(created.ok, true);
    assert.equal(created.branch, "feat/terminal-pty");
    assert.equal(created.previousBranch, "main");
    assert.equal(created.created, true);

    info = await listBranches(repo);
    assert.equal(info.current, "feat/terminal-pty");
    assert.equal(info.branches.length, 2);

    // Duplicate create rejected with 409
    await assert.rejects(
      () => checkoutBranch(repo, { branch: "feat/terminal-pty", create: true }),
      (err) => err.statusCode === 409,
    );

    const switched = await checkoutBranch(repo, { branch: "main", create: false });
    assert.equal(switched.branch, "main");
    assert.equal(switched.previousBranch, "feat/terminal-pty");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("git-ops: blocks path traversal, .git access, symlink escape, and argument injection", async () => {
  const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-git-outside-"));
  const repo = createTempRepo();
  try {
    const secretFile = path.join(outerDir, "secret.txt");
    fs.writeFileSync(secretFile, "top-secret", "utf8");

    // Create symlink directory inside repo pointing outside repo
    const escapeLink = path.join(repo, "escape-link");
    fs.symlinkSync(outerDir, escapeLink);

    // Path traversal blocked (403)
    await assert.rejects(() => stageFile(repo, "../outside.txt"), (err) => err.statusCode === 403);
    await assert.rejects(() => discardFile(repo, "sub/../../outside.txt"), (err) => err.statusCode === 403);
    await assert.rejects(() => stageFile(repo, secretFile), (err) => err.statusCode === 403);

    // .git internals blocked (403)
    await assert.rejects(() => stageFile(repo, ".git/config"), (err) => err.statusCode === 403);
    await assert.rejects(() => discardFile(repo, ".git/HEAD"), (err) => err.statusCode === 403);

    // Symlink escape blocked (403)
    await assert.rejects(() => discardFile(repo, "escape-link/secret.txt"), (err) => err.statusCode === 403);
    assert.equal(fs.existsSync(secretFile), true, "outside file must never be deleted via symlink");

    // Argument / flag injection blocked (400)
    await assert.rejects(() => stageFile(repo, "--all"), (err) => err.statusCode === 400);
    await assert.rejects(() => unstageFile(repo, "-A"), (err) => err.statusCode === 400);
    await assert.rejects(() => discardFile(repo, "--force"), (err) => err.statusCode === 400);
    await assert.rejects(() => checkoutBranch(repo, { branch: "--detach" }), (err) => err.statusCode === 400);
    await assert.rejects(() => checkoutBranch(repo, { branch: "-b evil" }), (err) => err.statusCode === 400);
    await assert.rejects(() => checkoutBranch(repo, { branch: "feat;rm -rf /" }), (err) => err.statusCode === 400);

    // Non-git directory rejected (400)
    await assert.rejects(() => listBranches(outerDir), (err) => err.statusCode === 400);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outerDir, { recursive: true, force: true });
  }
});
