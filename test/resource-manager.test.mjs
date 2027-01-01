import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { buildToolWorkLogEntry, readConversationTranscriptWorkLog } from "../src/agy-pool.mjs";
import {
  DEFAULT_PREVIEW_DOMAIN_SUFFIX,
  ResourceManager,
  buildDefaultPreviewDomain,
  classifyResourceTier,
  detectResourceKindFromPath,
  extractUrlsFromText,
  formatAutoTestTitle,
  isNoisyAutoFilePath,
  isNoisyAutoResource,
  isNoisyAutoUrl,
  isTestOrCheckCommand,
  normalizePreviewDomain,
  parseTestOutput,
  resolvePortlessAliasName,
  stripAnsi,
} from "../src/resource-manager.mjs";

function makeTempDir(prefix = "wb-res-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function httpGetText(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk.toString("utf8");
        });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      })
      .on("error", reject);
  });
}

test("agy-pool preserves rawPath, rawCommand, and up to 16000-char fullOutput while staying backward compatible", () => {
  const longPath = "/Users/example/projects/deep/nested/folder/src/components/ResourceWorkbench.mjs";
  const editEntry = buildToolWorkLogEntry({
    stepIndex: 2,
    toolName: "edit_file",
    parameters: { Path: longPath, Target: "const a = 1;", Replacement: "const a = 2;" },
    output: "Edited file (+1/-1 lines)",
    state: "DONE",
  });
  assert.equal(editEntry.target, "src/components/ResourceWorkbench.mjs");
  assert.equal(editEntry.rawPath, longPath);
  assert.equal(editEntry.rawCommand, "");
  assert.equal(editEntry.fullOutput, "");
  assert.deepEqual(editEntry.diffStats, { added: 1, removed: 1 });

  const longCmd = `node --test ${"test/very-long-suite-name-".repeat(8)}resource.test.mjs --reporter=spec`;
  const bigHead = "START_MARKER\n" + "x".repeat(9000);
  const bigTail = "y".repeat(9000) + "\n# tests 12\n# pass 12\n# fail 0\nEND_MARKER";
  const bigOutput = `${bigHead}\n${bigTail}\nCommand exited with code 0`;

  const cmdEntry = buildToolWorkLogEntry({
    stepIndex: 3,
    toolName: "run_command",
    parameters: { CommandLine: longCmd },
    output: bigOutput,
    state: "DONE",
  });
  assert.equal(cmdEntry.target.length, 140);
  assert.equal(cmdEntry.rawCommand, longCmd);
  assert.equal(cmdEntry.exitCode, 0);
  assert.ok(cmdEntry.outputPreview.length <= 3500);
  assert.ok(cmdEntry.fullOutput.length <= 16000);
  assert.ok(cmdEntry.fullOutput.length > 3500);
  assert.ok(cmdEntry.fullOutput.includes("START_MARKER"));
  assert.ok(cmdEntry.fullOutput.includes("END_MARKER"));

  // Transcript parsing preserves rawPath, rawCommand, and fullOutput
  const tmpBrain = makeTempDir("wb-brain-");
  try {
    const cid = "conv-trace-1";
    const logDir = path.join(tmpBrain, cid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const rows = [
      { type: "USER_INPUT", step_index: 1, content: "run tests and edit doc" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        tool_calls: [
          { name: "write_file", args: { Path: longPath, Content: "# Doc\nhello" } },
          { name: "run_command", args: { CommandLine: longCmd } },
        ],
      },
      { type: "GENERIC", step_index: 3, content: "Wrote file" },
      { type: "GENERIC", step_index: 4, content: bigOutput },
    ];
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const parsed = readConversationTranscriptWorkLog(cid, { brainDirs: [tmpBrain] });
    assert.equal(parsed.found, true);
    assert.equal(parsed.turns.length, 1);
    const [w1, w2] = parsed.turns[0].workLog;
    assert.equal(w1.rawPath, longPath);
    assert.equal(w2.rawCommand, longCmd);
    assert.equal(w2.exitCode, 0);
    assert.ok(w2.fullOutput.length > 3500 && w2.fullOutput.length <= 16000);
    assert.ok(w2.fullOutput.includes("END_MARKER"));
  } finally {
    fs.rmSync(tmpBrain, { recursive: true, force: true });
  }
});

test("Helpers: stripAnsi, detectResourceKindFromPath, extractUrlsFromText, and parseTestOutput across runners", () => {
  assert.equal(stripAnsi("\x1b[32mPASS\x1b[0m\r\n\x1b]0;title\x07done"), "PASS\ndone");

  assert.equal(detectResourceKindFromPath("/repo/docs/design.md"), "doc");
  assert.equal(detectResourceKindFromPath("/repo/spec.mdx"), "doc");
  assert.equal(detectResourceKindFromPath("/repo/snap.png"), "evidence");
  assert.equal(detectResourceKindFromPath("/repo/demo.mp4"), "evidence");
  assert.equal(detectResourceKindFromPath("/repo/src/index.mjs"), "artifact");

  const urls = extractUrlsFromText(
    "预览地址：http://127.0.0.1:5173/dashboard，文档见 [RFC](https://example.com/docs/abc(v1))，重复 http://127.0.0.1:5173/dashboard。",
  );
  assert.deepEqual(urls, [
    "http://127.0.0.1:5173/dashboard",
    "https://example.com/docs/abc(v1)",
  ]);

  // 1. node --test
  const nodeRes = parseTestOutput(
    [
      "✔ alpha (12ms)",
      "✖ beta (5ms)",
      "AssertionError [ERR_ASSERTION]: 1 == 2",
      "# tests 10",
      "# pass 8",
      "# fail 1",
      "# skipped 1",
      "# duration_ms 412.6",
    ].join("\n"),
    { exitCode: 1, command: "node --test" },
  );
  assert.equal(nodeRes.runner, "node:test");
  assert.equal(nodeRes.passed, 8);
  assert.equal(nodeRes.failed, 1);
  assert.equal(nodeRes.skipped, 1);
  assert.equal(nodeRes.total, 10);
  assert.equal(nodeRes.durationMs, 413);
  assert.equal(nodeRes.status, "failed");
  assert.ok(nodeRes.failureHighlights.some((l) => l.includes("AssertionError")));

  // 1b. node --test (Node 22 spec reporter with ℹ prefix)
  const nodeSpecRes = parseTestOutput(
    ["✔ alpha (2ms)", "ℹ tests 4", "ℹ suites 0", "ℹ pass 4", "ℹ fail 0", "ℹ duration_ms 88.2"].join("\n"),
    { exitCode: 0, command: "node --test" },
  );
  assert.equal(nodeSpecRes.runner, "node:test");
  assert.equal(nodeSpecRes.passed, 4);
  assert.equal(nodeSpecRes.failed, 0);
  assert.equal(nodeSpecRes.total, 4);
  assert.equal(nodeSpecRes.durationMs, 88);
  assert.equal(nodeSpecRes.status, "passed");

  // 2. vitest (with ANSI)
  const vitestRes = parseTestOutput(
    "\x1b[32m Test Files \x1b[0m 2 passed (2)\n\x1b[32m      Tests \x1b[0m 1 failed | 14 passed | 2 skipped (17)\n   Duration  1.45s",
    { exitCode: 1, command: "pnpm vitest run" },
  );
  assert.equal(vitestRes.runner, "vitest");
  assert.equal(vitestRes.passed, 14);
  assert.equal(vitestRes.failed, 1);
  assert.equal(vitestRes.skipped, 2);
  assert.equal(vitestRes.total, 17);
  assert.equal(vitestRes.durationMs, 1450);
  assert.equal(vitestRes.status, "failed");

  // 3. jest
  const jestRes = parseTestOutput(
    "Test Suites: 2 passed, 2 total\nTests:       1 skipped, 9 passed, 10 total\nTime:        2.5 s",
    { exitCode: 0, command: "npx jest" },
  );
  assert.equal(jestRes.runner, "jest");
  assert.equal(jestRes.passed, 9);
  assert.equal(jestRes.failed, 0);
  assert.equal(jestRes.skipped, 1);
  assert.equal(jestRes.total, 10);
  assert.equal(jestRes.durationMs, 2500);
  assert.equal(jestRes.status, "passed");

  // 4. pytest (with warnings)
  const pytestRes = parseTestOutput(
    "================= 2 failed, 7 passed, 1 skipped, 3 warnings in 1.85s =================",
    { exitCode: 1, command: "pytest" },
  );
  assert.equal(pytestRes.runner, "pytest");
  assert.equal(pytestRes.passed, 7);
  assert.equal(pytestRes.failed, 2);
  assert.equal(pytestRes.skipped, 1);
  assert.equal(pytestRes.durationMs, 1850);
  assert.equal(pytestRes.status, "failed");

  // 5. go test
  const goRes = parseTestOutput(
    "--- PASS: TestAdd (0.00s)\n--- PASS: TestSub (0.01s)\n--- FAIL: TestMul (0.02s)\nFAIL\tgithub.com/acme/calc\t0.150s",
    { exitCode: 1, command: "go test ./..." },
  );
  assert.equal(goRes.runner, "go");
  assert.equal(goRes.passed, 2);
  assert.equal(goRes.failed, 1);
  assert.equal(goRes.durationMs, 150);
  assert.equal(goRes.status, "failed");

  // 6. cargo test (multi-target)
  const cargoRes = parseTestOutput(
    [
      "test result: ok. 5 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.12s",
      "test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.08s",
    ].join("\n"),
    { exitCode: 0, command: "cargo test" },
  );
  assert.equal(cargoRes.runner, "cargo");
  assert.equal(cargoRes.passed, 8);
  assert.equal(cargoRes.failed, 0);
  assert.equal(cargoRes.skipped, 1);
  assert.equal(cargoRes.durationMs, 200);
  assert.equal(cargoRes.status, "passed");
});

test("Workspaces deduplication, primary selection, unrestricted preview paths with ~ expansion, and workspace-scoped guard (403)", () => {
  const rootDir = makeTempDir("wb-root-");
  const wsMain = path.join(rootDir, "ws-main");
  const wsDev = path.join(rootDir, "ws-dev");
  const wsMainSymlink = path.join(rootDir, "ws-main-link");
  const outsideSibling = path.join(rootDir, "ws-main-evil");
  const outsideBrainScratch = path.join(rootDir, "external-gemini-brain", "9a125f92-6e6c-4fd2-adcb-08237939321e", "scratch");
  const fakeBrain = path.join(rootDir, "fake-brain");
  const devBrainDir = path.join(fakeBrain, "conv-dev-1");

  fs.mkdirSync(wsMain, { recursive: true });
  fs.mkdirSync(wsDev, { recursive: true });
  fs.mkdirSync(outsideSibling, { recursive: true });
  fs.mkdirSync(outsideBrainScratch, { recursive: true });
  fs.mkdirSync(devBrainDir, { recursive: true });
  fs.symlinkSync(wsMain, wsMainSymlink);

  fs.writeFileSync(path.join(wsDev, "ok.txt"), "hello");
  fs.writeFileSync(path.join(outsideSibling, "secret.txt"), "top-secret");
  fs.writeFileSync(
    path.join(outsideBrainScratch, "final-01-settings-quota-daily.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  fs.symlinkSync(path.join(outsideSibling, "secret.txt"), path.join(wsDev, "escape-link.txt"));
  fs.writeFileSync(path.join(devBrainDir, "plan.md"), "# Plan");

  const rm = new ResourceManager({ rootDir, brainDirs: [fakeBrain], logger: { log() {}, warn() {}, error() {} } });
  const chat = {
    id: "chat_sec_1",
    defaultCwd: wsMain,
    members: [
      { id: "m_mod", role: "moderator", label: "主管理", cwd: wsMainSymlink, conversationId: "conv-mod-1" },
      { id: "m_dev", role: "dev", label: "研发", worktreePath: wsDev, cwd: wsDev, conversationId: "conv-dev-1" },
    ],
    timeline: [
      { id: "msg_1", ts: 1000, sender: { memberId: "m_dev", role: "dev", label: "研发" }, text: "done" },
    ],
    resources: [],
  };

  try {
    const workspaces = rm.getChatWorkspaces(chat);
    assert.equal(workspaces.length, 2, "Symlink to wsMain should deduplicate with wsMain");
    assert.equal(workspaces[0].path, fs.realpathSync(wsDev));
    assert.equal(workspaces[0].isPrimary, true);
    assert.equal(workspaces[0].kind, "worktree");
    assert.deepEqual(workspaces[0].memberLabels, ["研发"]);

    // Preview path resolution allows workspace, brain, outside absolute paths, symlinks, and ~/ home expansion
    assert.equal(rm.assertPathAllowed(chat, path.join(wsDev, "ok.txt")), fs.realpathSync(path.join(wsDev, "ok.txt")));
    assert.equal(rm.assertPathAllowed(chat, path.join(devBrainDir, "plan.md")), fs.realpathSync(path.join(devBrainDir, "plan.md")));
    assert.equal(
      rm.assertPathAllowed(chat, path.join(outsideSibling, "secret.txt")),
      fs.realpathSync(path.join(outsideSibling, "secret.txt")),
    );
    assert.equal(
      rm.assertPathAllowed(chat, path.join(outsideBrainScratch, "final-01-settings-quota-daily.png")),
      fs.realpathSync(path.join(outsideBrainScratch, "final-01-settings-quota-daily.png")),
    );
    assert.equal(
      rm.assertPathAllowed(chat, path.join(wsDev, "escape-link.txt")),
      fs.realpathSync(path.join(outsideSibling, "secret.txt")),
    );
    const tildeRel = ".gemini/antigravity-cli/brain/9a125f92-6e6c-4fd2-adcb-08237939321e/scratch/demo.png";
    const resolvedTilde = rm.assertPathAllowed(chat, `~/${tildeRel}`);
    assert.ok(resolvedTilde.startsWith(fs.realpathSync(os.homedir())));
    assert.ok(resolvedTilde.endsWith(path.join("scratch", "demo.png")));
    assert.equal(rm.assertPathAllowed(chat, "~"), fs.realpathSync(os.homedir()));

    // Basic invalid inputs (empty / whitespace / NUL byte) still rejected with 403
    for (const invalidPath of ["", "   ", `${path.join(wsDev, "ok.txt")}\0.png`]) {
      assert.throws(
        () => rm.assertPathAllowed(chat, invalidPath),
        (err) => err instanceof Error && err.statusCode === 403,
        `Expected 403 for invalid path ${JSON.stringify(invalidPath)}`,
      );
    }

    // Strict workspace boundary guard (used by destructive terminal/git/rewind operations) still rejects outside paths
    for (const badPath of [
      "/etc/passwd",
      path.join(outsideSibling, "secret.txt"),
      path.join(wsDev, "..", "ws-main-evil", "secret.txt"),
      path.join(wsDev, "escape-link.txt"),
      `${path.join(wsDev, "ok.txt")}\0.png`,
    ]) {
      assert.throws(
        () => rm.assertPathInWorkspace(chat, badPath),
        (err) => err instanceof Error && err.statusCode === 403,
        `Expected 403 from assertPathInWorkspace for ${badPath}`,
      );
    }

    // Outside workspace preview & directory browsing work seamlessly
    const outsideImgPreview = rm.readFilePreview(chat, {
      filePath: path.join(outsideBrainScratch, "final-01-settings-quota-daily.png"),
    });
    assert.equal(outsideImgPreview.kind, "image");
    assert.equal(outsideImgPreview.mimeType, "image/png");
    assert.ok(outsideImgPreview.rawUrl.includes("/files/raw?path="));

    const outsideTextPreview = rm.readFilePreview(chat, {
      filePath: path.join(outsideSibling, "secret.txt"),
    });
    assert.equal(outsideTextPreview.content, "top-secret");

    const outsideTree = rm.listDirectory(chat, { cwd: outsideBrainScratch });
    assert.ok(outsideTree.entries.some((e) => e.name === "final-01-settings-quota-daily.png"));

    const outsideSearch = rm.searchFiles(chat, { cwd: outsideBrainScratch, query: "quota" });
    assert.ok(outsideSearch.files.some((f) => f.name === "final-01-settings-quota-daily.png"));

    // registerExplicitResource expands ~/ path instead of prefixing primaryCwd
    const tildeRes = rm.registerExplicitResource(chat, {
      kind: "evidence",
      title: "Home Scratch Shot",
      path: `~/${tildeRel}`,
    });
    assert.equal(tildeRes.path, resolvedTilde);
    assert.ok(tildeRes.rawUrl.includes(encodeURIComponent(resolvedTilde)));

    // Missing file returns 404, directory returns structured 200 directory preview
    assert.throws(
      () => rm.readFilePreview(chat, { filePath: path.join(outsideSibling, "does-not-exist.png") }),
      (err) => err instanceof Error && err.statusCode === 404,
    );
    const outsideDirPreview = rm.readFilePreview(chat, { filePath: outsideSibling });
    assert.equal(outsideDirPreview.kind, "directory");
    assert.equal(outsideDirPreview.mimeType, "inode/directory");
    assert.equal(outsideDirPreview.rawUrl, "");
    assert.equal(outsideDirPreview.path, fs.realpathSync(outsideSibling));
    assert.ok(Array.isArray(outsideDirPreview.entries));

    // Evidence save & safe resolution / traversal rejection
    const saved = rm.saveEvidenceFile(chat, {
      name: "截图.png",
      dataBase64: "data:image/png;base64," + Buffer.from("fake-png-bytes").toString("base64"),
      title: "首页截图",
    });
    assert.ok(saved.url.startsWith(`/api/resource-files/${encodeURIComponent(chat.id)}/`));
    const fileName = saved.meta.fileName;
    const resolved = rm.resolveResourceFile(chat.id, fileName);
    assert.ok(resolved);
    assert.equal(resolved.mimeType, "image/png");
    assert.equal(resolved.size, Buffer.from("fake-png-bytes").length);

    assert.equal(rm.resolveResourceFile(chat.id, "../secret.txt"), null);
    assert.equal(rm.resolveResourceFile("../other", fileName), null);
    assert.equal(rm.resolveResourceFile(chat.id, "subdir/file.png"), null);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Git diff handles working mode (staged/unstaged/untracked/deleted/binary/large), branch mode (MR targetBranch), unborn repo, and non-git dir", async () => {
  const rootDir = makeTempDir("wb-git-");
  const repoDir = path.join(rootDir, "repo");
  const nonGitDir = path.join(rootDir, "plain");
  const unbornDir = path.join(rootDir, "unborn");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.mkdirSync(unbornDir, { recursive: true });

  const rm = new ResourceManager({ rootDir, logger: { log() {}, warn() {}, error() {} } });

  try {
    // 1. Non-git dir
    const plainChat = { id: "c_plain", defaultCwd: nonGitDir, members: [], timeline: [], resources: [] };
    const nonGitDiff = await rm.getGitDiff(plainChat, { cwd: nonGitDir });
    assert.equal(nonGitDiff.isGitRepo, false);
    assert.equal(nonGitDiff.files.length, 0);

    // 2. Unborn repo (0 commits): staged + edited + untracked
    git(unbornDir, ["init"]);
    fs.writeFileSync(path.join(unbornDir, "staged.txt"), "line1\n");
    git(unbornDir, ["add", "staged.txt"]);
    fs.writeFileSync(path.join(unbornDir, "staged.txt"), "line1\nline2\n");
    fs.writeFileSync(path.join(unbornDir, "untracked.txt"), "brand new\n");
    const unbornChat = { id: "c_unborn", defaultCwd: unbornDir, members: [], timeline: [], resources: [] };
    const unbornDiff = await rm.getGitDiff(unbornChat, { cwd: unbornDir, mode: "working" });
    assert.equal(unbornDiff.isGitRepo, true);
    assert.equal(unbornDiff.files.filter((f) => f.path === "staged.txt").length, 1);
    assert.equal(unbornDiff.files.find((f) => f.path === "staged.txt").added, 2);
    assert.equal(unbornDiff.files.find((f) => f.path === "untracked.txt").status, "?");

    // 3. Full git repo with main -> feat/work
    git(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "app.js"), "const a = 1;\nconst b = 2;\n");
    fs.writeFileSync(path.join(repoDir, "to-delete.txt"), "bye\n");
    fs.writeFileSync(path.join(repoDir, "committed.js"), "export const x = 1;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "initial"]);

    git(repoDir, ["checkout", "-b", "feat/work"]);
    fs.writeFileSync(path.join(repoDir, "committed.js"), "export const x = 2;\nexport const y = 3;\n");
    git(repoDir, ["add", "committed.js"]);
    git(repoDir, ["commit", "-m", "feat change"]);

    // Working tree changes: unstaged edit, staged new file, deleted file, untracked text, untracked binary, large file (>600 lines)
    fs.writeFileSync(path.join(repoDir, "app.js"), "const a = 10;\nconst b = 2;\nconst c = 3;\n");
    fs.writeFileSync(path.join(repoDir, "staged-new.js"), "export const ok = true;\n");
    git(repoDir, ["add", "staged-new.js"]);
    fs.rmSync(path.join(repoDir, "to-delete.txt"));
    fs.writeFileSync(path.join(repoDir, "untracked.md"), "# Hello\nWorld\n");
    fs.writeFileSync(path.join(repoDir, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    fs.writeFileSync(
      path.join(repoDir, "huge.txt"),
      Array.from({ length: 750 }, (_, i) => `row-${i + 1}`).join("\n") + "\n",
    );

    const chat = {
      id: "c_git",
      defaultCwd: repoDir,
      members: [
        { id: "m_mr", role: "mr_review", label: "MR评审", mr: { repoId: "1", mrId: "42", targetBranch: "main" } },
      ],
      timeline: [],
      resources: [],
    };

    // Working mode
    const workDiff = await rm.getGitDiff(chat, { cwd: repoDir, mode: "working" });
    assert.equal(workDiff.isGitRepo, true);
    assert.equal(workDiff.branch, "feat/work");
    assert.equal(workDiff.mode, "working");
    assert.equal(workDiff.files.find((f) => f.path === "committed.js"), undefined, "Committed change excluded in working mode");

    const appFile = workDiff.files.find((f) => f.path === "app.js");
    assert.ok(appFile);
    assert.equal(appFile.status, "M");
    assert.equal(appFile.added, 2);
    assert.equal(appFile.removed, 1);
    assert.ok(appFile.hunks.length >= 1);
    assert.ok(appFile.hunks[0].lines.some((l) => l.type === "del" && l.content === "const a = 1;"));
    assert.ok(appFile.hunks[0].lines.some((l) => l.type === "add" && l.content === "const a = 10;"));

    const stagedNew = workDiff.files.find((f) => f.path === "staged-new.js");
    assert.equal(stagedNew?.status, "A");
    const delFile = workDiff.files.find((f) => f.path === "to-delete.txt");
    assert.equal(delFile?.status, "D");
    const untrackedMd = workDiff.files.find((f) => f.path === "untracked.md");
    assert.equal(untrackedMd?.status, "?");
    assert.equal(untrackedMd?.added, 2);
    const binFile = workDiff.files.find((f) => f.path === "bin.dat");
    assert.equal(binFile?.isBinary, true);
    const hugeFile = workDiff.files.find((f) => f.path === "huge.txt");
    assert.equal(hugeFile?.truncated, true);
    assert.equal(hugeFile?.added, 750);
    assert.equal(hugeFile?.hunks[0].lines.length, 600);

    // Branch mode (auto picks targetBranch="main" from MR member)
    const branchDiff = await rm.getGitDiff(chat, { cwd: repoDir, mode: "branch" });
    assert.equal(branchDiff.mode, "branch");
    assert.equal(branchDiff.targetBranch, "main");
    assert.ok(branchDiff.baseRef.length >= 7);
    assert.ok(branchDiff.files.some((f) => f.path === "committed.js"), "Committed branch change included in branch mode");
    assert.ok(branchDiff.files.some((f) => f.path === "app.js"), "Working tree change included in branch mode");
    assert.ok(branchDiff.files.some((f) => f.path === "untracked.md"), "Untracked file included in branch mode");
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("File tree, fuzzy file search, and multi-format readFilePreview", () => {
  const rootDir = makeTempDir("wb-files-");
  const ws = path.join(rootDir, "proj");
  fs.mkdirSync(path.join(ws, "src", "components"), { recursive: true });
  fs.mkdirSync(path.join(ws, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
  fs.mkdirSync(path.join(ws, "dist"), { recursive: true });

  fs.writeFileSync(path.join(ws, "README.md"), "# Title\nHello markdown\n");
  fs.writeFileSync(path.join(ws, "package.json"), '{"name":"demo","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(ws, "index.html"), "<html><body>Hi</body></html>");
  fs.writeFileSync(path.join(ws, "src", "components", "PanelView.ts"), "export const x: number = 42;\n");
  fs.writeFileSync(path.join(ws, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  fs.writeFileSync(path.join(ws, "demo.mp4"), Buffer.from([0x00, 0x00, 0x00, 0x18]));
  fs.writeFileSync(path.join(ws, "doc.pdf"), "%PDF-1.4\n");
  fs.writeFileSync(path.join(ws, "raw.bin"), Buffer.from([0x00, 0x02, 0x03, 0x04]));
  fs.writeFileSync(path.join(ws, ".env"), "SECRET=1\n");
  fs.writeFileSync(path.join(ws, "node_modules", "pkg", "index.js"), "module.exports = 1;");
  fs.writeFileSync(path.join(ws, "dist", "bundle.js"), "console.log(1);");

  const rm = new ResourceManager({ rootDir, logger: { log() {}, warn() {}, error() {} } });
  const chat = { id: "chat_files_1", defaultCwd: ws, members: [], timeline: [], resources: [] };

  try {
    // 1. listDirectory hides ignored & dotfiles by default, dirs first
    const rootTree = rm.listDirectory(chat, { cwd: ws });
    assert.equal(rootTree.entries[0].type, "dir");
    assert.equal(rootTree.entries[0].name, "src");
    assert.ok(!rootTree.entries.some((e) => e.name === ".env" || e.name === "node_modules" || e.name === "dist" || e.name === ".git"));

    const hiddenTree = rm.listDirectory(chat, { cwd: ws, showHidden: true });
    assert.ok(hiddenTree.entries.some((e) => e.name === ".env"));
    assert.ok(hiddenTree.entries.some((e) => e.name === "dist"));

    // Escape attempt in relPath rejected
    assert.throws(
      () => rm.listDirectory(chat, { cwd: ws, relPath: "../../etc" }),
      (err) => err.statusCode === 403,
    );

    // 2. searchFiles substring & fuzzy match
    const searchSub = rm.searchFiles(chat, { cwd: ws, query: "Panel" });
    assert.equal(searchSub.files.length, 1);
    assert.equal(searchSub.files[0].relPath, "src/components/PanelView.ts");

    const searchFuzzy = rm.searchFiles(chat, { cwd: ws, query: "pvts" });
    assert.ok(searchFuzzy.files.some((f) => f.name === "PanelView.ts"));
    assert.ok(!searchFuzzy.files.some((f) => f.relPath.includes("node_modules")));

    // 3. readFilePreview formats & truncation
    const md = rm.readFilePreview(chat, { filePath: path.join(ws, "README.md") });
    assert.equal(md.kind, "markdown");
    assert.equal(md.language, "markdown");
    assert.equal(md.lineCount, 3);
    assert.ok(md.rawUrl.includes(`/api/chats/${encodeURIComponent(chat.id)}/files/raw?path=`));

    const ts = rm.readFilePreview(chat, { filePath: path.join(ws, "src", "components", "PanelView.ts") });
    assert.equal(ts.kind, "code");
    assert.equal(ts.language, "typescript");

    const js = rm.readFilePreview(chat, { filePath: path.join(ws, "package.json") });
    assert.equal(js.kind, "json");

    const html = rm.readFilePreview(chat, { filePath: path.join(ws, "index.html") });
    assert.equal(html.kind, "html");

    const img = rm.readFilePreview(chat, { filePath: path.join(ws, "shot.png") });
    assert.equal(img.kind, "image");
    assert.equal(img.mimeType, "image/png");

    const vid = rm.readFilePreview(chat, { filePath: path.join(ws, "demo.mp4") });
    assert.equal(vid.kind, "video");
    assert.equal(vid.mimeType, "video/mp4");

    const pdf = rm.readFilePreview(chat, { filePath: path.join(ws, "doc.pdf") });
    assert.equal(pdf.kind, "pdf");

    const bin = rm.readFilePreview(chat, { filePath: path.join(ws, "raw.bin") });
    assert.equal(bin.kind, "binary");

    // Truncation at maxBytes
    const bigTxt = path.join(ws, "big.txt");
    fs.writeFileSync(bigTxt, "A".repeat(4000));
    const trunc = rm.readFilePreview(chat, { filePath: bigTxt, maxBytes: 1024 });
    assert.equal(trunc.truncated, true);
    assert.equal(trunc.content.length, 1024);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("syncChatResources extraction, deduplication, state preservation, and rerunTestResource", async () => {
  const rootDir = makeTempDir("wb-sync-");
  const ws = path.join(rootDir, "app");
  const fakeBrain = path.join(rootDir, "brain");
  const devBrain = path.join(fakeBrain, "conv-dev-99");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.join(devBrain, ".system_generated", "logs"), { recursive: true });

  const designDocPath = path.join(ws, "DESIGN.md");
  fs.writeFileSync(designDocPath, "# Resource Panel Architecture\nDetails here.\n");
  fs.writeFileSync(path.join(devBrain, "walkthrough.md"), "# Walkthrough Report\nAll green.\n");
  fs.writeFileSync(path.join(devBrain, "walkthrough.md.resolved.0"), "backup");
  fs.writeFileSync(path.join(devBrain, ".system_generated", "logs", "ignored.md"), "# Should be ignored");
  fs.writeFileSync(path.join(devBrain, "ui_proof.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  // Create a real runnable test file for rerunTestResource
  const sampleTestFile = path.join(ws, "sample.test.mjs");
  fs.writeFileSync(
    sampleTestFile,
    `import test from "node:test";
import assert from "node:assert/strict";
test("passing check", () => { assert.equal(1 + 1, 2); });
`,
  );

  const events = [];
  const rm = new ResourceManager({
    rootDir,
    brainDirs: [fakeBrain],
    logger: { log() {}, warn() {}, error() {} },
    onEvent: (type, payload) => events.push({ type, payload }),
  });

  const chat = {
    id: "chat_sync_1",
    defaultCwd: ws,
    updatedAt: 5000,
    members: [
      { id: "m_dev", role: "dev", label: "研发", cwd: ws, conversationId: "conv-dev-99" },
      {
        id: "m_mr",
        role: "mr_review",
        label: "MR评审",
        status: "reviewing",
        createdAt: 4000,
        mr: {
          repoId: "470110",
          mrId: "512",
          repoName: "demo-server",
          title: "feat: workbench",
          mrUrl: "https://git.example.com/org/demo-server/-/merge_requests?mrId=512&repoId=470110",
          sourceBranch: "feat/wb",
          targetBranch: "master",
        },
      },
    ],
    timeline: [
      {
        id: "msg_1",
        ts: 2000,
        sender: { memberId: "m_dev", role: "dev", label: "研发" },
        text: "设计文档已同步：https://example.com/docs/design-123 ，本地预览在 http://localhost:5173/demo",
        workLog: [
          {
            id: "tool_1_write_file",
            kind: "tool",
            toolName: "write_file",
            verb: "Wrote",
            target: "DESIGN.md",
            rawPath: designDocPath,
            diffStats: { added: 2, removed: 0 },
          },
          {
            id: "tool_2_run_command",
            kind: "tool",
            toolName: "run_command",
            verb: "Ran",
            target: "node --test sample.test.mjs",
            rawCommand: "node --test sample.test.mjs",
            state: "error",
            exitCode: 1,
            durationMs: 250,
            fullOutput: "not ok 1 - initial fail\n# tests 1\n# pass 0\n# fail 1\n",
          },
        ],
        attachments: [],
      },
    ],
    resources: [],
  };

  try {
    const first = rm.syncChatResources(chat);
    assert.equal(first.changed, true);

    const docs = chat.resources.filter((r) => r.kind === "doc");
    assert.ok(docs.some((d) => d.path === fs.realpathSync(designDocPath) && d.title === "Resource Panel Architecture"));
    assert.ok(docs.some((d) => d.subtype === "brain_doc" && d.title === "Walkthrough Report"));
    assert.ok(!docs.some((d) => d.path.includes(".system_generated") || d.path.includes(".resolved")));
    assert.ok(docs.some((d) => d.subtype === "external_doc" && d.url.includes("example.com/docs/design-123")));

    const testRes = chat.resources.find((r) => r.kind === "test");
    assert.ok(testRes);
    assert.equal(testRes.status, "failed");
    assert.equal(testRes.testStats.failed, 1);
    assert.ok(testRes.logFile && fs.existsSync(testRes.logFile));

    const browserRes = chat.resources.find((r) => r.kind === "browser");
    assert.ok(browserRes);
    assert.equal(browserRes.url, "http://localhost:5173/demo");

    const evRes = chat.resources.find((r) => r.kind === "evidence");
    assert.ok(evRes);
    assert.equal(evRes.title, "ui_proof.png");

    const mrRes = chat.resources.find((r) => r.kind === "artifact" && r.subtype === "mr");
    assert.ok(mrRes);
    assert.match(mrRes.title, /demo-server !512/);

    // Second sync produces no change and no duplicates
    const countBefore = chat.resources.length;
    const second = rm.syncChatResources(chat);
    assert.equal(second.changed, false);
    assert.equal(chat.resources.length, countBefore);

    // Pin & link evidence to test, ensure preserved across sync
    rm.updateChatResource(chat, evRes.id, { pinned: true, linkedTestId: testRes.id });
    rm.syncChatResources(chat);
    const updatedEv = chat.resources.find((r) => r.id === evRes.id);
    assert.equal(updatedEv.pinned, true);
    assert.equal(updatedEv.linkedTestId, testRes.id);

    // Rerun test resource locally -> flips from failed to passed!
    const updates = [];
    const rerunResult = await rm.rerunTestResource(chat, testRes.id, {
      onUpdate: (r) => updates.push(r.status),
    });
    assert.deepEqual(updates, ["running", "passed"]);
    assert.equal(rerunResult.status, "passed");
    assert.equal(rerunResult.exitCode, 0);
    assert.equal(rerunResult.testStats.passed, 1);
    assert.equal(rerunResult.testStats.failed, 0);
    assert.ok(events.some((e) => e.type === "resource_updated"));

    // Subsequent syncChatResources MUST NOT overwrite the newer rerun result with older timeline failure!
    rm.syncChatResources(chat);
    assert.equal(chat.resources.find((r) => r.id === testRes.id).status, "passed");

    // Summary counts
    const summary = rm.computeResourceSummary(chat);
    assert.equal(summary.docs, 3);
    assert.equal(summary.tests, 1);
    assert.equal(summary.testsFailed, 0);
    assert.equal(summary.browsers, 1);
    assert.equal(summary.evidence, 1);

    // Remove resource
    assert.equal(rm.removeChatResource(chat, browserRes.id), true);
    assert.equal(chat.resources.some((r) => r.id === browserRes.id), false);
    // Re-sync does not resurrect dismissed resource
    rm.syncChatResources(chat);
    assert.equal(chat.resources.some((r) => r.url === "http://localhost:5173/demo"), false);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Preview server manager: detectPreviewScripts, static server, command server with URL detection, restart, and stopAllForChat cleanup", async () => {
  const rootDir = makeTempDir("wb-srv-");
  const ws = path.join(rootDir, "web");
  fs.mkdirSync(path.join(ws, "public"), { recursive: true });
  fs.writeFileSync(path.join(ws, "public", "index.html"), "<h1>Static Hello</h1>");
  fs.writeFileSync(
    path.join(ws, "package.json"),
    JSON.stringify({
      name: "demo-web",
      scripts: { dev: "vite", preview: "vite preview", test: "node --test" },
    }),
  );

  // Tiny inline server script that honors process.env.PORT and logs colored URL
  const cmdServerScript = path.join(ws, "mini-server.mjs");
  fs.writeFileSync(
    cmdServerScript,
    `import http from "node:http";
const port = Number(process.env.PORT || 0);
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("cmd-server-ok:" + port);
});
server.listen(port, "127.0.0.1", () => {
  const p = server.address().port;
  console.log("\\x1b[36mReady at http://127.0.0.1:" + p + "\\x1b[0m");
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
  );

  const serverEvents = [];
  const rm = new ResourceManager({
    rootDir,
    portlessEnabled: false,
    logger: { log() {}, warn() {}, error() {} },
    onEvent: (type, payload) => {
      if (type === "preview_server") serverEvents.push(payload);
    },
  });

  const chat = { id: "chat_srv_1", defaultCwd: ws, members: [], timeline: [], resources: [] };

  try {
    // 1. detectPreviewScripts
    const detected = rm.detectPreviewScripts(chat, ws);
    assert.equal(detected.hasStaticIndex, true);
    assert.equal(detected.staticDefaultDir, fs.realpathSync(path.join(ws, "public")));
    assert.deepEqual(
      detected.scripts.map((s) => s.name),
      ["dev", "preview"],
    );

    // 2. Static preview server
    const staticSrv = await rm.startPreviewServer(chat, {
      cwd: path.join(ws, "public"),
      mode: "static",
      label: "静态页",
    });
    assert.equal(staticSrv.status, "running");
    assert.match(staticSrv.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const staticResp = await httpGetText(staticSrv.url);
    assert.equal(staticResp.status, 200);
    assert.match(staticResp.body, /Static Hello/);

    // Verify browser resource auto-registered
    assert.ok(chat.resources.some((r) => r.kind === "browser" && r.subtype === "preview_server" && r.previewServerId === staticSrv.id));

    // 3. Command preview server
    const cmdSrv = await rm.startPreviewServer(chat, {
      cwd: ws,
      mode: "command",
      command: `node ${JSON.stringify(cmdServerScript)}`,
      label: "Node Dev Server",
    });
    assert.equal(cmdSrv.status, "running");
    assert.ok(cmdSrv.port > 0);
    assert.equal(cmdSrv.url, `http://127.0.0.1:${cmdSrv.port}`);

    const cmdResp = await httpGetText(cmdSrv.url);
    assert.equal(cmdResp.status, 200);
    assert.equal(cmdResp.body, `cmd-server-ok:${cmdSrv.port}`);

    const logs = rm.getPreviewServerLogs(chat.id, cmdSrv.id);
    assert.ok(logs && logs.logs.some((l) => l.text.includes("Ready at http://127.0.0.1:")));
    assert.equal(rm.listPreviewServers(chat.id).length, 2);
    assert.equal(rm.computeResourceSummary(chat).runningServers, 2);

    // 4. Restart preserves serverId and starts cleanly on a working port
    const restarted = await rm.restartPreviewServer(chat, cmdSrv.id);
    assert.equal(restarted.id, cmdSrv.id);
    assert.equal(restarted.status, "running");
    const restartedResp = await httpGetText(restarted.url);
    assert.equal(restartedResp.status, 200);
    assert.equal(restartedResp.body, `cmd-server-ok:${restarted.port}`);

    // 5. stopAllForChat stops both static and command servers cleanly
    const stoppedCount = await rm.stopAllForChat(chat.id);
    assert.equal(stoppedCount, 2);
    assert.equal(rm.listPreviewServers(chat.id).length, 0);
    assert.equal(rm.getPreviewServer(cmdSrv.id), null);
    assert.ok(serverEvents.some((e) => e.action === "started"));
    assert.ok(serverEvents.some((e) => e.action === "stopped"));

    // Confirm ports are closed after stopAllForChat
    await assert.rejects(() => httpGetText(staticSrv.url));
    await assert.rejects(() => httpGetText(restarted.url));
  } finally {
    await rm.stopAll();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Preview domain helpers: buildDefaultPreviewDomain, normalizePreviewDomain, and resolvePortlessAliasName", () => {
  assert.equal(DEFAULT_PREVIEW_DOMAIN_SUFFIX, "localhost");

  // ASCII tokens from title
  const d1 = buildDefaultPreviewDomain({ id: "chat_1", title: "MR !504 app 修复登录" });
  assert.equal(d1, "mr-504-app.localhost");

  // Chinese-only title falls back to chat-<short6>
  const d2 = buildDefaultPreviewDomain({ id: "chat_zh_99", title: "登录态续期改造" });
  assert.match(d2, /^chat-[a-f0-9]{6}\.localhost$/);

  // Numeric-only ASCII tokens get chat- prefix
  const dNum = buildDefaultPreviewDomain({ id: "chat_num", title: "修复 504 报错" });
  assert.equal(dNum, "chat-504.localhost");

  // Max 48-char label clamp without trailing hyphen
  const dLong = buildDefaultPreviewDomain({
    id: "chat_long",
    title: "super-long-feature-branch-name-for-app-workbench-integration-test-case",
  });
  const longLabel = dLong.split(".")[0];
  assert.ok(longLabel.length <= 48);
  assert.ok(!longLabel.endsWith("-"));

  // Deduplication against existingDomains (case-insensitive)
  const dDup1 = buildDefaultPreviewDomain(
    { id: "chat_dup_a", title: "MR !504 app" },
    { existingDomains: ["MR-504-APP.localhost"] },
  );
  assert.notEqual(dDup1, "mr-504-app.localhost");
  assert.match(dDup1, /^mr-504-app-[a-f0-9]{6}\.localhost$/);
  assert.ok(dDup1.split(".")[0].length <= 48);

  const dDup2 = buildDefaultPreviewDomain(
    { id: "chat_dup_a", title: "MR !504 app" },
    { existingDomains: ["mr-504-app.localhost", dDup1] },
  );
  assert.equal(dDup2, "mr-504-app-2.localhost");

  // normalizePreviewDomain valid inputs
  assert.equal(normalizePreviewDomain("My-Chat.dev.example.test"), "my-chat.dev.example.test");
  assert.equal(normalizePreviewDomain("https://My-Chat.dev.example.test/"), "my-chat.dev.example.test");
  assert.equal(normalizePreviewDomain("http://foo-bar.dev.example.test///"), "foo-bar.dev.example.test");
  assert.equal(normalizePreviewDomain("my-slug", "dev.example.test"), "my-slug.dev.example.test");
  assert.equal(normalizePreviewDomain("my-slug"), "my-slug.localhost");

  // normalizePreviewDomain invalid inputs -> 400
  for (const bad of [
    "",
    "   ",
    "bad host.dev.example.test",
    "bad/path.dev.example.test",
    "https://ok.dev.example.test/subpath",
    "ok.dev.example.test:8443",
    "javascript:alert(1)",
    "-leading.dev.example.test",
    "trailing-.dev.example.test",
    "a..b.dev.example.test",
    "127.0.0.1",
  ]) {
    assert.throws(
      () => normalizePreviewDomain(bad),
      (err) => err instanceof Error && err.statusCode === 400,
      `Expected 400 for invalid domain "${bad}"`,
    );
  }

  // resolvePortlessAliasName
  assert.equal(resolvePortlessAliasName("some-conv.dev.example.test", "example.test"), "some-conv.dev");
  assert.equal(resolvePortlessAliasName("some-conv.localhost", "localhost"), "some-conv");
  assert.equal(resolvePortlessAliasName("other.invalid.org", "example.test"), "");
});

test("Unsafe default pnpm run dev blocking, repoCommands preset, bind-port, placeholders, dynamic port rebind, and portless alias cleanup", async () => {
  const rootDir = makeTempDir("wb-portless-");
  const ws = path.join(rootDir, "demo-hub");
  const fakePortlessDir = path.join(rootDir, ".portless");
  fs.mkdirSync(path.join(ws, "apps", "web", "dist"), { recursive: true });
  fs.mkdirSync(fakePortlessDir, { recursive: true });

  // Fake running portless state dir (uses current process.pid so isPidAlive is true)
  fs.writeFileSync(path.join(fakePortlessDir, "proxy.pid"), String(process.pid));
  fs.writeFileSync(path.join(fakePortlessDir, "proxy.tld"), "example.test\n");
  fs.writeFileSync(path.join(fakePortlessDir, "proxy.port"), "443\n");
  fs.writeFileSync(path.join(fakePortlessDir, "proxy.tls"), "1\n");
  const fakeCaPath = path.join(fakePortlessDir, "ca.pem");
  fs.writeFileSync(fakeCaPath, "-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----\n");

  // Monorepo workspace with unsafe default scripts + safe isolated script + static dist
  fs.writeFileSync(path.join(ws, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  fs.writeFileSync(path.join(ws, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n");
  fs.writeFileSync(path.join(ws, "apps", "web", "dist", "index.html"), "<h1>Built Web</h1>");
  fs.writeFileSync(
    path.join(ws, "package.json"),
    JSON.stringify({
      name: "demo-hub",
      scripts: {
        dev: "concurrently \"portless dev.app pnpm dev:api\" \"pnpm dev:web\"",
        "dev:web": "vite --host dev-web.example.test --open",
        "dev:turbo": "turbo run dev",
        "dev:all": "pnpm -r dev",
        "dev:auto": "AUTO_PORT0=1 node server.js",
        "preview:web": "vite preview --host 127.0.0.1",
      },
    }),
  );

  // Script that verifies placeholder expansion & env injection AND binds a DIFFERENT dynamic port (0)
  const rebindScript = path.join(ws, "rebind-server.mjs");
  const envCaptureFile = path.join(ws, "captured-env.json");
  fs.writeFileSync(
    rebindScript,
    `import fs from "node:fs";
import http from "node:http";
const argDomain = process.argv[2] || "";
const argUrl = process.argv[3] || "";
const argPort = process.argv[4] || "";
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("rebind-ok");
});
// Intentionally bind port 0 (different from injected PORT) to test dynamic portless rebinding
server.listen(0, "127.0.0.1", () => {
  const actualPort = server.address().port;
  fs.writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({
    argDomain,
    argUrl,
    argPort,
    PORT: process.env.PORT,
    PREVIEW_DOMAIN: process.env.PREVIEW_DOMAIN,
    PREVIEW_URL: process.env.PREVIEW_URL,
    PORTLESS_URL: process.env.PORTLESS_URL,
    NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
    actualPort,
  }));
  console.log("Listening at http://127.0.0.1:" + actualPort);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
  );

  const portlessCalls = [];
  const rm = new ResourceManager({
    rootDir,
    portlessEnabled: true,
    portlessStateDir: fakePortlessDir,
    portlessBin: "/mock/bin/portless",
    portlessRunner: async (bin, args, { env }) => {
      portlessCalls.push({ bin, args, tld: env.PORTLESS_TLD, port: env.PORTLESS_PORT, https: env.PORTLESS_HTTPS });
      return { code: 0, stdout: "ok", stderr: "" };
    },
    repoCommands: {
      "demo-hub": {
        name: "isolated-web",
        command: "pnpm --filter web dev --port {{port}} --host 127.0.0.1",
        label: "Demo Web 隔离启动",
      },
    },
    logger: { log() {}, warn() {}, error() {} },
  });

  const chat = {
    id: "chat_pl_1",
    title: "MR !504 app",
    previewDomain: "mr-504-app.dev.example.test",
    defaultCwd: ws,
    members: [],
    timeline: [],
    resources: [],
  };

  try {
    // 1. getPortlessStatus reads fake state dir cleanly
    const plStatus = rm.getPortlessStatus();
    assert.equal(plStatus.available, true);
    assert.equal(plStatus.running, true);
    assert.equal(plStatus.tld, "example.test");
    assert.equal(plStatus.port, 443);
    assert.equal(plStatus.https, true);
    assert.equal(plStatus.caPath, fakeCaPath);

    // 2. detectPreviewScripts separates safe vs blocked scripts, includes repoCommands preset & staticCandidates
    const detected = rm.detectPreviewScripts(chat, ws);
    assert.equal(detected.boundDomain, "mr-504-app.dev.example.test");
    assert.equal(detected.boundUrl, "https://mr-504-app.dev.example.test");
    assert.equal(detected.hasStaticIndex, true);
    assert.ok(detected.staticCandidates.some((c) => c.label === "apps/web/dist"));

    const safeNames = detected.scripts.map((s) => s.name);
    assert.ok(safeNames.includes("isolated-web"), "repoCommands preset should be in safe scripts");
    assert.ok(safeNames.includes("preview:web"), "safe vite preview should be in safe scripts");
    for (const unsafeName of ["dev", "dev:web", "dev:turbo", "dev:all", "dev:auto"]) {
      assert.ok(!safeNames.includes(unsafeName), `Unsafe script "${unsafeName}" must NOT appear in scripts`);
      assert.ok(
        detected.blockedScripts.some((b) => b.name === unsafeName && b.reason.length > 0),
        `Unsafe script "${unsafeName}" must be listed in blockedScripts with reason`,
      );
    }

    // 3. startPreviewServer blocks unsafe `pnpm run dev` / `pnpm dev` with HTTP 400
    for (const blockedCmd of ["pnpm run dev", "pnpm dev", "npm run dev", "yarn dev:web"]) {
      await assert.rejects(
        () => rm.startPreviewServer(chat, { cwd: ws, mode: "command", command: blockedCmd }),
        (err) =>
          err instanceof Error &&
          err.statusCode === 400 &&
          err.message.includes("https://mr-504-app.dev.example.test"),
        `Expected 400 block for "${blockedCmd}"`,
      );
    }
    assert.equal(portlessCalls.length, 0, "Blocked command must not register any portless alias");

    // 4. bind-port mode validates port range, binds portless alias, and removes alias on stop
    await assert.rejects(
      () => rm.startPreviewServer(chat, { mode: "bind-port", port: 80 }),
      (err) => err instanceof Error && err.statusCode === 400,
    );

    const boundSrv = await rm.startPreviewServer(chat, {
      mode: "bind-port",
      port: 4321,
      label: "外部调试服务",
    });
    assert.equal(boundSrv.mode, "bind-port");
    assert.equal(boundSrv.status, "running");
    assert.equal(boundSrv.port, 4321);
    assert.ok(boundSrv.gatewayPort > 0 && boundSrv.gatewayPort !== 4321);
    assert.equal(boundSrv.domain, "mr-504-app.dev.example.test");
    assert.equal(boundSrv.url, "https://mr-504-app.dev.example.test");
    assert.equal(boundSrv.localUrl, "http://127.0.0.1:4321");
    assert.equal(boundSrv.portlessAlias, "mr-504-app.dev");
    assert.equal(boundSrv.portlessActive, true);
    assert.deepEqual(portlessCalls[0].args, ["alias", "mr-504-app.dev", String(boundSrv.gatewayPort), "--force"]);
    assert.equal(portlessCalls[0].tld, "example.test");
    assert.equal(portlessCalls[0].port, "443");
    assert.equal(portlessCalls[0].https, "1");

    await rm.stopPreviewServer(chat.id, boundSrv.id);
    assert.deepEqual(portlessCalls[1].args, ["alias", "--remove", "mr-504-app.dev"]);
    assert.equal(rm.getPreviewServer(boundSrv.id).portlessActive, false);
    assert.equal(rm.getPreviewServer(boundSrv.id).portlessAlias, "");
    assert.equal(rm.getPreviewServer(boundSrv.id).gatewayPort, 0);

    // 5. command mode: placeholder expansion + env injection + dynamic port rebinding through gateway + stopAllForChat cleanup
    portlessCalls.length = 0;
    const cmdSrv = await rm.startPreviewServer(chat, {
      cwd: ws,
      mode: "command",
      command: `node ${JSON.stringify(rebindScript)} {{domain}} {{url}}`,
      label: "Rebind Test",
    });
    assert.equal(cmdSrv.status, "running");
    assert.equal(cmdSrv.domain, "mr-504-app.dev.example.test");
    assert.equal(cmdSrv.url, "https://mr-504-app.dev.example.test");
    assert.equal(cmdSrv.portlessActive, true);
    assert.equal(cmdSrv.portlessAlias, "mr-504-app.dev");
    assert.ok(cmdSrv.gatewayPort > 0 && cmdSrv.gatewayPort !== cmdSrv.port);

    const captured = JSON.parse(fs.readFileSync(envCaptureFile, "utf8"));
    assert.equal(captured.argDomain, "mr-504-app.dev.example.test");
    assert.equal(captured.argUrl, "https://mr-504-app.dev.example.test");
    assert.equal(captured.PREVIEW_DOMAIN, "mr-504-app.dev.example.test");
    assert.equal(captured.PREVIEW_URL, "https://mr-504-app.dev.example.test");
    assert.equal(captured.PORTLESS_URL, "https://mr-504-app.dev.example.test");
    assert.equal(captured.NODE_EXTRA_CA_CERTS, fakeCaPath);

    // Verify dynamic rebind updated server.port & server.localUrl while gateway forwards seamlessly without portless flicker
    assert.equal(cmdSrv.port, captured.actualPort);
    assert.equal(cmdSrv.localUrl, `http://127.0.0.1:${captured.actualPort}`);
    assert.deepEqual(portlessCalls[0].args, ["alias", "mr-504-app.dev", String(cmdSrv.gatewayPort), "--force"]);
    assert.equal(portlessCalls.length, 1, "Gateway dynamically follows rec.port without re-calling portless");

    // Both direct local endpoint AND gateway endpoint respond cleanly
    const resp = await httpGetText(cmdSrv.localUrl);
    assert.equal(resp.status, 200);
    assert.equal(resp.body, "rebind-ok");

    const gwResp = await httpGetText(`http://127.0.0.1:${cmdSrv.gatewayPort}/`);
    assert.equal(gwResp.status, 200);
    assert.equal(gwResp.body, "rebind-ok");

    // stopAllForChat removes registered portless alias, closes gateway, and shuts down process
    await rm.stopAllForChat(chat.id);
    assert.ok(
      portlessCalls.some((c) => c.args[0] === "alias" && c.args[1] === "--remove" && c.args[2] === "mr-504-app.dev"),
      "Expected stopAllForChat to remove registered portless alias",
    );
    await assert.rejects(() => httpGetText(cmdSrv.localUrl));
    await assert.rejects(() => httpGetText(`http://127.0.0.1:${cmdSrv.gatewayPort}/`));
  } finally {
    await rm.stopAll();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Monorepo workspace delegation resolution blocks delegated portless/open/hardcoded scripts and skips library/type watchers", async () => {
  const rootDir = makeTempDir("wb-mono-delegation-");
  const ws = path.join(rootDir, "demo-server");
  fs.mkdirSync(path.join(ws, "apps", "web"), { recursive: true });
  fs.mkdirSync(path.join(ws, "apps", "server"), { recursive: true });
  fs.mkdirSync(path.join(ws, "packages", "shared"), { recursive: true });
  fs.mkdirSync(path.join(ws, "packages", "sdk"), { recursive: true });
  fs.mkdirSync(path.join(ws, "packages", "omni-chat"), { recursive: true });
  fs.mkdirSync(path.join(ws, "projects", "docs"), { recursive: true });

  fs.writeFileSync(path.join(ws, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  fs.writeFileSync(path.join(ws, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n  - 'packages/*'\n  - 'projects/*'\n");

  fs.writeFileSync(
    path.join(ws, "package.json"),
    JSON.stringify({
      name: "demo",
      scripts: {
        dev: "concurrently 'pnpm run dev:shared' 'pnpm run dev:web' 'pnpm run dev:server'",
        "dev:web": "pnpm --filter @demo/web run dev",
        "dev:server": "pnpm --filter @demo/server run dev",
        "dev:server:no-watch": "pnpm --filter @demo/server run dev:no-watch",
        "dev:shared": "pnpm --filter @demo/shared run dev",
        "dev:sdk": "pnpm --filter @demo/sdk run dev",
        "dev:omni-chat": "pnpm --filter @demo/omni-chat run dev",
        "dev:types": "tsc --watch",
        "dev:bundle": "esbuild src/index.ts --watch",
        "dev:rollup": "rollup -c -w",
        "dev:swc": "swc src -d dist -w",
        "dev:test": "vitest",
        "dev:web-yarn": "yarn workspace @demo/web dev",
        "dev:web-npm": "npm -w @demo/web run dev",
        "preview:web": "pnpm --filter @demo/web run preview",
        "preview:docs": "pnpm --filter docs run preview",
      },
    }),
  );

  fs.writeFileSync(
    path.join(ws, "apps", "web", "package.json"),
    JSON.stringify({
      name: "@demo/web",
      scripts: {
        dev: "cross-env PORTLESS_TLD=example.test portless dev-web.demo vite --open https://dev.demo.example.test/",
        preview: "vite preview",
      },
    }),
  );

  fs.writeFileSync(
    path.join(ws, "apps", "server", "package.json"),
    JSON.stringify({
      name: "@demo/server",
      scripts: {
        dev: "rm -rf ./dist && portless dev.demo mwtsc --watch --run @midwayjs/mock/app",
      },
    }),
  );

  fs.writeFileSync(
    path.join(ws, "packages", "shared", "package.json"),
    JSON.stringify({ name: "@demo/shared", scripts: { dev: "tsc --watch" } }),
  );

  fs.writeFileSync(
    path.join(ws, "packages", "sdk", "package.json"),
    JSON.stringify({ name: "@demo/sdk", scripts: { dev: "tsc -p tsconfig.json --watch" } }),
  );

  fs.writeFileSync(
    path.join(ws, "packages", "omni-chat", "package.json"),
    JSON.stringify({
      name: "@demo/omni-chat",
      scripts: {
        dev: 'concurrently "pnpm run dev:js" "pnpm run dev:css"',
        "dev:js": "tsdown --watch --no-clean",
        "dev:css": "tailwindcss -i ./src/styles.css -o ./dist/styles.css --watch",
      },
    }),
  );

  // Package matched by directory basename (`docs`) under `projects/*`
  fs.writeFileSync(
    path.join(ws, "projects", "docs", "package.json"),
    JSON.stringify({
      name: "@demo/docs-site",
      scripts: {
        preview: "vitepress preview",
      },
    }),
  );

  const rm = new ResourceManager({
    rootDir,
    portlessEnabled: false,
    logger: { log() {}, warn() {}, error() {} },
  });
  const chat = {
    id: "chat_mono_1",
    title: "MR !600 demo",
    previewDomain: "mr-600-demo.dev.example.test",
    defaultCwd: ws,
    members: [],
    timeline: [],
    resources: [],
  };

  try {
    const detected = rm.detectPreviewScripts(chat, ws);
    const safeNames = detected.scripts.map((s) => s.name);
    const blockedNames = detected.blockedScripts.map((b) => b.name);

    // Safe delegated previews remain available
    assert.deepEqual(safeNames.sort(), ["preview:docs", "preview:web"]);

    // Root dev + delegated unsafe scripts are blocked with explanatory reasons
    for (const name of ["dev", "dev:web", "dev:server", "dev:web-yarn", "dev:web-npm"]) {
      assert.ok(blockedNames.includes(name), `Expected "${name}" to be in blockedScripts`);
      assert.ok(!safeNames.includes(name), `Expected "${name}" NOT to leak into safeScripts`);
    }
    const devWebBlocked = detected.blockedScripts.find((b) => b.name === "dev:web");
    assert.match(devWebBlocked.reason, /@demo\/web.*portless/);

    // Pure library/type/test watchers & nonexistent target scripts are completely excluded from scripts
    for (const skipped of [
      "dev:shared",
      "dev:sdk",
      "dev:omni-chat",
      "dev:server:no-watch",
      "dev:types",
      "dev:bundle",
      "dev:rollup",
      "dev:swc",
      "dev:test",
    ]) {
      assert.ok(!safeNames.includes(skipped), `Watcher/non-preview script "${skipped}" must not appear in safeScripts`);
    }

    // startPreviewServer blocks root aliases AND direct delegated commands with HTTP 400
    for (const cmd of [
      "pnpm run dev",
      "pnpm run dev:web",
      "pnpm dev:server",
      "pnpm --filter @demo/web run dev",
      "pnpm --filter @demo/server dev",
      "yarn workspace @demo/web dev",
      "npm -w @demo/web run dev",
    ]) {
      await assert.rejects(
        () => rm.startPreviewServer(chat, { cwd: ws, mode: "command", command: cmd }),
        (err) => err instanceof Error && err.statusCode === 400,
        `Expected 400 rejection for "${cmd}"`,
      );
    }
  } finally {
    await rm.stopAll();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Preview Keep-Alive + WebSocket gateway absorbs 200 concurrent burst requests, retries transient GET reset, proxies WS upgrade, and closes cleanly", async () => {
  const rootDir = makeTempDir("wb-gw-");
  const fakePortlessDir = path.join(rootDir, ".portless");
  fs.mkdirSync(fakePortlessDir, { recursive: true });
  fs.writeFileSync(path.join(fakePortlessDir, "proxy.pid"), String(process.pid));
  fs.writeFileSync(path.join(fakePortlessDir, "proxy.tld"), "example.test\n");
  fs.writeFileSync(path.join(fakePortlessDir, "proxy.port"), "443\n");
  fs.writeFileSync(path.join(fakePortlessDir, "proxy.tls"), "1\n");

  let activeConnections = 0;
  let peakConnections = 0;
  let flakyHits = 0;

  const upstream = http.createServer((req, res) => {
    if (req.url === "/flaky") {
      flakyHits++;
      if (flakyHits === 1) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("recovered-after-retry");
      return;
    }

    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          url: req.url,
          host: req.headers.host || "",
          cookie: req.headers.cookie || "",
        }),
      );
    }, 5);
  });

  upstream.on("connection", (sock) => {
    activeConnections++;
    if (activeConnections > peakConnections) peakConnections = activeConnections;
    sock.on("close", () => {
      activeConnections--;
    });
  });

  upstream.on("upgrade", (req, socket, head) => {
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `X-Echo-Host: ${req.headers.host || ""}`,
        `X-Echo-Path: ${req.url || ""}`,
        "",
        "",
      ].join("\r\n"),
    );
    if (head && head.length > 0) {
      socket.write(Buffer.concat([Buffer.from("echo:"), head]));
    }
    socket.on("data", (chunk) => {
      socket.write(Buffer.concat([Buffer.from("echo:"), chunk]));
    });
    socket.on("end", () => socket.end());
    socket.on("error", () => socket.destroy());
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  const portlessCalls = [];
  const rm = new ResourceManager({
    rootDir,
    portlessEnabled: true,
    portlessStateDir: fakePortlessDir,
    portlessBin: "/mock/bin/portless",
    portlessRunner: async (_bin, args) => {
      portlessCalls.push(args);
      return { code: 0, stdout: "ok", stderr: "" };
    },
    logger: { log() {}, warn() {}, error() {} },
  });

  const chat = {
    id: "chat_gw_1",
    title: "vite burst",
    previewDomain: "vite-burst.dev.example.test",
    defaultCwd: rootDir,
    members: [],
    timeline: [],
    resources: [],
  };

  try {
    const srv = await rm.startPreviewServer(chat, {
      mode: "bind-port",
      port: upstreamPort,
      label: "Vite Heavy Backend",
    });
    assert.equal(srv.port, upstreamPort);
    assert.equal(srv.localUrl, `http://127.0.0.1:${upstreamPort}`);
    assert.equal(srv.url, "https://vite-burst.dev.example.test");
    assert.ok(srv.gatewayPort > 0 && srv.gatewayPort !== upstreamPort);
    assert.deepEqual(portlessCalls[0], ["alias", "vite-burst.dev", String(srv.gatewayPort), "--force"]);

    // 1. Burst 200 concurrent unpooled requests (simulating portless H2->H1 fanout with Connection: close)
    const burstCount = 200;
    const burstResults = await Promise.all(
      Array.from({ length: burstCount }, (_, idx) =>
        new Promise((resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port: srv.gatewayPort,
              path: `/@fs/mod-${idx}.mjs`,
              method: "GET",
              agent: false,
              headers: {
                Host: "vite-burst.dev.example.test",
                Cookie: `sid=token_${idx}`,
                Connection: "close",
              },
            },
            (res) => {
              let body = "";
              res.on("data", (c) => {
                body += c.toString("utf8");
              });
              res.on("end", () => resolve({ status: res.statusCode, body }));
            },
          );
          req.on("error", reject);
          req.end();
        }),
      ),
    );

    const okCount = burstResults.filter((r) => r.status === 200).length;
    assert.equal(okCount, burstCount, "All 200 concurrent burst requests must return 200 OK");
    const sample = JSON.parse(burstResults[42].body);
    assert.equal(sample.url, "/@fs/mod-42.mjs");
    assert.equal(sample.host, "vite-burst.dev.example.test");
    assert.equal(sample.cookie, "sid=token_42");
    assert.ok(peakConnections <= 32, `Expected pooled upstream connections <= 32, got ${peakConnections}`);

    // 2. Transient GET socket reset retries once on fresh connection -> 200 OK
    const flakyRes = await httpGetText(`http://127.0.0.1:${srv.gatewayPort}/flaky`);
    assert.equal(flakyRes.status, 200);
    assert.equal(flakyRes.body, "recovered-after-retry");
    assert.equal(flakyHits, 2);

    // 3. WebSocket upgrade passthrough (101 Switching Protocols + bidirectional echo)
    const wsResult = await new Promise((resolve, reject) => {
      const sock = net.connect(srv.gatewayPort, "127.0.0.1");
      let buf = "";
      let upgraded = false;
      sock.on("connect", () => {
        sock.write(
          [
            "GET /ws?token=abc HTTP/1.1",
            "Host: vite-burst.dev.example.test",
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version: 13",
            "",
            "",
          ].join("\r\n"),
        );
      });
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (!upgraded && buf.includes("\r\n\r\n")) {
          upgraded = true;
          sock.write("ping-hmr");
        } else if (upgraded && buf.includes("echo:ping-hmr")) {
          sock.destroy();
          resolve(buf);
        }
      });
      sock.on("error", reject);
      const t = setTimeout(() => {
        sock.destroy();
        reject(new Error(`WS upgrade timeout, received: ${buf}`));
      }, 3000);
      t.unref?.();
      sock.on("close", () => clearTimeout(t));
    });
    assert.match(wsResult, /^HTTP\/1\.1 101 Switching Protocols/);
    assert.match(wsResult, /X-Echo-Host: vite-burst\.dev\.example\.test/);
    assert.match(wsResult, /X-Echo-Path: \/ws\?token=abc/);
    assert.match(wsResult, /echo:ping-hmr/);

    // 4. stopPreviewServer closes gateway socket and removes portless alias cleanly
    const gwPort = srv.gatewayPort;
    await rm.stopPreviewServer(chat.id, srv.id);
    assert.deepEqual(portlessCalls[1], ["alias", "--remove", "vite-burst.dev"]);
    await assert.rejects(() => httpGetText(`http://127.0.0.1:${gwPort}/`));
  } finally {
    await rm.stopAll();
    await new Promise((resolve) => {
      upstream.close(resolve);
      upstream.closeAllConnections?.();
    });
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Command preview server pins {{port}} against noisy sub-process URLs and adopts clean root origin only when {{port}} is absent", async () => {
  const rootDir = makeTempDir("wb-port-pin-");
  const ws = path.join(rootDir, "app");
  fs.mkdirSync(ws, { recursive: true });

  // Script A: receives {{port}} via CLI arg, logs noisy sub-process asset & proxy URLs before/after startup
  const pinnedScript = path.join(ws, "pinned-server.mjs");
  const pinnedInfoFile = path.join(ws, "pinned-info.json");
  fs.writeFileSync(
    pinnedScript,
    `import fs from "node:fs";
import http from "node:http";
const pinnedPort = Number(process.argv[2] || process.env.PORT || 0);
console.log("Fetching http://127.0.0.1:14202/@fs/node_modules/roboto.woff2");
console.log("Internal child proxy ready at http://127.0.0.1:14202/");
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("pinned-ok:" + pinnedPort);
});
server.listen(pinnedPort, "127.0.0.1", () => {
  fs.writeFileSync(${JSON.stringify(pinnedInfoFile)}, JSON.stringify({ pinnedPort, envPort: process.env.PORT }));
  console.log("Server ready on http://127.0.0.1:" + pinnedPort + "/");
  setTimeout(() => {
    console.log("Runtime proxy request http://127.0.0.1:14202/@fs/other.woff2");
    console.log("Secondary worker http://127.0.0.1:14203/");
  }, 30);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
  );

  // Script B: no {{port}} in command; logs noisy non-root URL first, then clean root origin, then noisy later URLs
  const autoScript = path.join(ws, "auto-server.mjs");
  const autoInfoFile = path.join(ws, "auto-info.json");
  fs.writeFileSync(
    autoScript,
    `import fs from "node:fs";
import http from "node:http";
console.log("Warmup fetch http://127.0.0.1:14202/@fs/font.woff2?v=1");
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("auto-ok");
});
server.listen(0, "127.0.0.1", () => {
  const actualPort = server.address().port;
  fs.writeFileSync(${JSON.stringify(autoInfoFile)}, JSON.stringify({ actualPort }));
  console.log("Listening on http://127.0.0.1:" + actualPort + "/");
  setTimeout(() => {
    console.log("Asset request http://127.0.0.1:9999/@fs/x.js");
    console.log("Other helper daemon http://127.0.0.1:8888/");
  }, 30);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
  );

  const rm = new ResourceManager({
    rootDir,
    portlessEnabled: false,
    logger: { log() {}, warn() {}, error() {} },
  });
  const chat = {
    id: "chat_pin_1",
    title: "Port Pin Test",
    defaultCwd: ws,
    members: [],
    timeline: [],
    resources: [],
  };

  try {
    // 1. {{port}} pinned: must NOT be hijacked by 14202/@fs/... or 14202/ or 14203/
    const pinnedSrv = await rm.startPreviewServer(chat, {
      cwd: ws,
      mode: "command",
      command: `node ${JSON.stringify(pinnedScript)} {{port}}`,
      label: "Pinned Server",
    });
    // Wait briefly so post-startup noisy logs also get processed
    await new Promise((r) => setTimeout(r, 120));

    const pinnedInfo = JSON.parse(fs.readFileSync(pinnedInfoFile, "utf8"));
    const latestPinned = rm.getPreviewServer(pinnedSrv.id);
    assert.equal(latestPinned.port, pinnedInfo.pinnedPort);
    assert.equal(String(pinnedInfo.pinnedPort), pinnedInfo.envPort);
    assert.equal(latestPinned.localUrl, `http://127.0.0.1:${pinnedInfo.pinnedPort}`);
    assert.equal(latestPinned.url, `http://127.0.0.1:${pinnedInfo.pinnedPort}`);
    assert.ok(!latestPinned.localUrl.includes("14202"));
    assert.ok(!latestPinned.localUrl.includes(".woff2"));

    const pinnedResp = await httpGetText(latestPinned.localUrl);
    assert.equal(pinnedResp.status, 200);
    assert.equal(pinnedResp.body, `pinned-ok:${pinnedInfo.pinnedPort}`);

    // 2. Non-{{port}} command: ignores 14202/@fs/font.woff2?v=1, adopts clean root origin actualPort, ignores later 9999/@fs/x.js & 8888/
    const autoSrv = await rm.startPreviewServer(chat, {
      cwd: ws,
      mode: "command",
      command: `node ${JSON.stringify(autoScript)}`,
      label: "Auto Origin Server",
    });
    await new Promise((r) => setTimeout(r, 120));

    const autoInfo = JSON.parse(fs.readFileSync(autoInfoFile, "utf8"));
    const latestAuto = rm.getPreviewServer(autoSrv.id);
    assert.equal(latestAuto.port, autoInfo.actualPort);
    assert.equal(latestAuto.localUrl, `http://127.0.0.1:${autoInfo.actualPort}`);
    assert.equal(latestAuto.url, `http://127.0.0.1:${autoInfo.actualPort}`);
    assert.ok(!latestAuto.localUrl.endsWith("/"));

    const autoResp = await httpGetText(latestAuto.localUrl);
    assert.equal(autoResp.status, 200);
    assert.equal(autoResp.body, "auto-ok");
  } finally {
    await rm.stopAll();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("ResourceManager searchFilesAsync/index cache invalidation and syncChatResources fast-path & disk invalidation", async () => {
  const rootDir = makeTempDir("wb-res-cache-root-");
  const ws = path.join(rootDir, "ws");
  const brainBase = path.join(rootDir, "brain");
  const convId = "conv-cache-test-1";
  const brainConvDir = path.join(brainBase, convId);
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(brainConvDir, { recursive: true });

  const readmePath = path.join(ws, "README.md");
  const docPath = path.join(ws, "DESIGN.md");
  fs.writeFileSync(readmePath, "# Repo Readme\nHello\n", "utf8");
  fs.writeFileSync(docPath, "# Initial Title\nHello\n", "utf8");
  fs.writeFileSync(path.join(ws, "src", "alpha.js"), "export const a = 1;\n", "utf8");

  const rm = new ResourceManager({
    rootDir,
    brainDirs: [brainBase],
    logger: { log() {}, warn() {}, error() {} },
  });
  const chat = {
    id: "chat_cache_1",
    defaultCwd: ws,
    members: [{ id: "m1", role: "dev", label: "研发", cwd: ws, conversationId: convId }],
    timeline: [
      {
        id: "msg1",
        ts: Date.now() - 1000,
        sender: { memberId: "m1", label: "研发" },
        workLog: [{ kind: "tool", toolName: "write_file", rawPath: docPath, verb: "Created" }],
      },
    ],
    resources: [],
  };

  try {
    // 1. searchFiles & searchFilesAsync return matching results and invalidate when root dir changes
    const s1 = rm.searchFiles(chat, { cwd: ws, query: "alpha" });
    assert.equal(s1.files.length, 1);
    assert.equal(s1.files[0].relPath, "src/alpha.js");
    assert.ok(s1.files[0].size > 0);

    const sAsync = await rm.searchFilesAsync(chat, { cwd: ws, query: "readme" });
    assert.equal(sAsync.files.length, 1);
    assert.equal(sAsync.files[0].name, "README.md");

    // Adding a file at workspace root bumps root mtime -> cache invalidates immediately
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(path.join(ws, "extra-new.md"), "# Extra\n", "utf8");
    const sNew = await rm.searchFilesAsync(chat, { cwd: ws, query: "extra-new" });
    assert.equal(sNew.files.length, 1);
    assert.equal(sNew.files[0].name, "extra-new.md");

    // 2. syncChatResources hits fast-path on unchanged repeat, yet detects markdown title edit & new brain file immediately
    const r1 = rm.syncChatResources(chat);
    assert.equal(r1.changed, true);
    assert.equal(chat.resources.find((r) => r.kind === "doc").title, "Initial Title");

    const r2 = rm.syncChatResources(chat);
    assert.equal(r2.changed, false);

    // Edit markdown title on disk -> must re-read & update title
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(docPath, "# Updated Architecture Title\nHello world\n", "utf8");
    const r3 = rm.syncChatResources(chat);
    assert.equal(r3.changed, true);
    assert.equal(chat.resources.find((r) => r.path === fs.realpathSync(docPath)).title, "Updated Architecture Title");

    // Add new brain doc -> must invalidate brain dir mtime and discover it
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(path.join(brainConvDir, "plan.md"), "# Execution Plan\n", "utf8");
    const r4 = rm.syncChatResources(chat);
    assert.equal(r4.changed, true);
    assert.ok(chat.resources.some((r) => r.subtype === "brain_doc" && r.title === "Execution Plan"));

    // In-place diffStats & same-length trailing URL edits invalidate extraction cache cleanly
    chat.timeline[0].workLog[0].diffStats = { added: 12, removed: 3 };
    chat.timeline[0].text = `${"x".repeat(300)} http://localhost:3001/a`;
    const r5 = rm.syncChatResources(chat);
    assert.equal(r5.changed, true);
    assert.ok(chat.resources.some((r) => r.url === "http://localhost:3001/a"));
    chat.timeline[0].text = `${"x".repeat(300)} http://localhost:3002/b`;
    const r6 = rm.syncChatResources(chat);
    assert.equal(r6.changed, true);
    assert.ok(chat.resources.some((r) => r.url === "http://localhost:3002/b"));
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Resource noise filtering: noisy URLs, config/scratch docs, diagnostic commands, readable test titles, tiering, legacy pruning & explicit preservation", async () => {
  // 1. Direct helper checks — noisy URLs
  for (const badUrl of [
    "http://127.0.0.1:18765",
    "http://127.0.0.1:18765/api/chats",
    "http://127.0.0.1:18766",
    "http://localhost:18765/",
    "http://localhost:18766/api/status",
    "http://localhost:3000/api/users",
    "http://127.0.0.1:8080/health",
    "http://localhost:4000/healthz",
    "http://localhost:4000/status",
    "http://localhost:9000/metrics",
    "http://127.0.0.1:54321/",
    "https://ui-194c69.localhost/api/health",
    "http://localhost:5173/assets/app.js",
  ]) {
    assert.equal(isNoisyAutoUrl(badUrl), true, `Expected noisy URL to be filtered: ${badUrl}`);
  }
  assert.equal(
    isNoisyAutoUrl("http://localhost:5173/demo", { contextLine: "curl -s http://localhost:5173/demo" }),
    true,
    "curl line local URL must be filtered",
  );
  assert.equal(
    isNoisyAutoUrl("http://localhost:5173/demo", { contextLine: "GET http://localhost:5173/demo HTTP/1.1" }),
    true,
    "HTTP method debug line must be filtered",
  );
  assert.equal(
    isNoisyAutoUrl("http://localhost:5173/demo", {
      command: "node --test test/a.test.mjs",
      contextLine: "Local: http://localhost:5173/demo",
      fromCommandOutput: true,
    }),
    true,
    "Local URL printed during test run must be filtered",
  );
  assert.equal(isNoisyAutoUrl("https://ui-194c69.localhost"), false, "Isolated *.localhost preview domain must be kept");
  assert.equal(isNoisyAutoUrl("https://ui-194c69.localhost/dashboard"), false);
  assert.equal(
    isNoisyAutoUrl("http://localhost:5173/demo", { contextLine: "本地预览在 http://localhost:5173/demo" }),
    false,
  );
  assert.equal(
    isNoisyAutoUrl("http://localhost:5173/", {
      command: "vite --port 5173",
      contextLine: "  ➜  Local:   http://localhost:5173/",
      fromCommandOutput: true,
    }),
    false,
  );

  // 2. Direct helper checks — noisy docs & scratch files
  for (const badPath of [
    "/repo/AGENTS.md",
    "/repo/CLAUDE.md",
    "/repo/skills/foo/SKILL.md",
    "/repo/README.md",
    "/brain/conv-1/task.md",
    "/brain/conv-1/scratch/report.md",
    "/brain/conv-1/scratch/tmp-shot.png",
    "/repo/.dev-runtime/state/report.md",
    "/repo/node_modules/pkg/DESIGN.md",
    "/brain/conv-1/walkthrough.md.resolved.0",
    "/brain/conv-1/walkthrough.md.metadata.json",
    "/repo/tmp-out.log",
    "/repo/payload.json",
    "/repo/notes.txt",
  ]) {
    assert.equal(
      isNoisyAutoFilePath(badPath, { baseDir: "/repo", kind: badPath.endsWith(".png") ? "evidence" : "doc" }),
      true,
      `Expected noisy path to be filtered: ${badPath}`,
    );
  }
  for (const goodPath of [
    "/repo/DESIGN.md",
    "/repo/docs/architecture.md",
    "/brain/conv-1/walkthrough.md",
    "/brain/conv-1/implementation_plan.md",
    "/brain/conv-1/ui_proof.png",
  ]) {
    assert.equal(
      isNoisyAutoFilePath(goodPath, { baseDir: "/repo", kind: goodPath.endsWith(".png") ? "evidence" : "doc" }),
      false,
      `Expected deliverable path to be kept: ${goodPath}`,
    );
  }

  // 2b. Regression: historical brain_doc with non-empty repo baseDir MUST still check REL_NOISY_PATH_SEGMENTS (tmp/temp/logs/dist/build/out)
  for (const noisyBrainPath of [
    "/Users/demo/.gemini/antigravity-cli/brain/conv-1/tmp/draft-report.md",
    "/Users/demo/.gemini/antigravity-cli/brain/conv-1/temp/check.md",
    "/Users/demo/.gemini/antigravity-cli/brain/conv-1/logs/run-summary.md",
    "/Users/demo/.gemini/antigravity-cli/brain/conv-1/dist/output.md",
    "/tmp/wb-test-99/brain/conv-1/tmp/nested.md",
    "/brain/tmp/direct.md",
  ]) {
    assert.equal(
      isNoisyAutoFilePath(noisyBrainPath, { baseDir: "/Users/demo/repo", kind: "doc", isBrain: true }),
      true,
      `Expected brain_doc under noisy relative segment to be filtered even when baseDir is repo root: ${noisyBrainPath}`,
    );
    assert.equal(
      isNoisyAutoResource(
        {
          kind: "doc",
          subtype: "brain_doc",
          path: noisyBrainPath,
          source: "auto",
          pinned: false,
          manual: false,
        },
        { primaryCwd: "/Users/demo/repo" },
      ),
      true,
      `Expected historical brain_doc resource to be pruned even with primaryCwd set: ${noisyBrainPath}`,
    );
  }
  assert.equal(
    isNoisyAutoFilePath("/tmp/wb-test-99/brain/conv-1/walkthrough.md", {
      baseDir: "/tmp/wb-test-99/repo",
      kind: "doc",
      isBrain: true,
    }),
    false,
    "Deliverable brain_doc inside OS /tmp test dir must NOT false-positive on leading /tmp",
  );

  // 3. Direct helper checks — diagnostic commands rejected, real tests normalized
  for (const nonTestCmd of [
    `node -e "console.log('npm test vitest')"`,
    "node --check src/resource-manager.mjs",
    "node -c src/ui/workbench.js",
    "curl -s http://127.0.0.1:18766/api/chats?tap=1",
    `grep -rn "vitest" src/`,
    `rg -n "jest|pytest|eslint" src/ test/`,
    "git diff test/resource-manager.test.mjs",
    "git status --short",
    "ls -la playwright-report",
    "cat package.json",
    `echo "npm run test passed"`,
    "vitest --version",
    "playwright install chromium",
  ]) {
    assert.equal(isTestOrCheckCommand(nonTestCmd), false, `Expected diagnostic command to be rejected: ${nonTestCmd}`);
  }

  const longNodeCmd =
    "cd /Users/demo/project/worktree && unset WORKBENCH_ADMIN_PORT && node --test test/resource-manager.test.mjs test/resource-api.test.mjs 2>&1 | tail -n 30";
  assert.equal(isTestOrCheckCommand(longNodeCmd), true);
  assert.equal(formatAutoTestTitle(longNodeCmd), "单测 · resource-manager.test.mjs 等 2 项");
  assert.equal(isTestOrCheckCommand("npm run test:oss"), true);
  assert.equal(formatAutoTestTitle("npm run test:oss"), "npm · test:oss");
  assert.equal(isTestOrCheckCommand("pnpm --filter web typecheck"), true);
  assert.equal(formatAutoTestTitle("pnpm --filter web typecheck"), "web · typecheck");
  assert.equal(isTestOrCheckCommand("npx tsc --noEmit"), true);
  assert.equal(formatAutoTestTitle("npx tsc --noEmit"), "TypeScript 类型检查");
  assert.equal(isTestOrCheckCommand("pytest tests/test_api.py"), true);
  assert.equal(formatAutoTestTitle("pytest tests/test_api.py"), "pytest · test_api.py");

  // 4. End-to-end syncChatResources + legacy pruning + explicit preservation
  const rootDir = makeTempDir("wb-noise-root-");
  const ws = path.join(rootDir, "repo");
  const fakeBrain = path.join(rootDir, "brain");
  const convDir = path.join(fakeBrain, "conv-noise-1");
  fs.mkdirSync(path.join(ws, "scratch"), { recursive: true });
  fs.mkdirSync(path.join(ws, ".dev-runtime"), { recursive: true });
  fs.mkdirSync(path.join(ws, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(ws, "public"), { recursive: true });
  fs.mkdirSync(path.join(convDir, "scratch"), { recursive: true });

  const designPath = path.join(ws, "DESIGN.md");
  const agentsPath = path.join(ws, "AGENTS.md");
  const claudePath = path.join(ws, "CLAUDE.md");
  const skillPath = path.join(ws, "SKILL.md");
  const readmePath = path.join(ws, "README.md");
  const scratchDocPath = path.join(ws, "scratch", "draft.md");
  const devRuntimeDocPath = path.join(ws, ".dev-runtime", "out.md");
  const nmDocPath = path.join(ws, "node_modules", "pkg", "GUIDE.md");

  fs.writeFileSync(designPath, "# 架构设计\n");
  fs.writeFileSync(agentsPath, "# AGENTS\n");
  fs.writeFileSync(claudePath, "# CLAUDE\n");
  fs.writeFileSync(skillPath, "# SKILL\n");
  fs.writeFileSync(readmePath, "# README\n");
  fs.writeFileSync(scratchDocPath, "# Scratch\n");
  fs.writeFileSync(devRuntimeDocPath, "# Runtime\n");
  fs.writeFileSync(nmDocPath, "# Vendor\n");
  fs.writeFileSync(path.join(ws, "public", "index.html"), "<h1>Preview</h1>");

  fs.writeFileSync(path.join(convDir, "task.md"), "# Task Checklist\n");
  fs.writeFileSync(path.join(convDir, "walkthrough.md"), "# 最终验收报告\n");
  fs.writeFileSync(path.join(convDir, "proof.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(convDir, "scratch", "tmp.md"), "# Temp Scratch\n");
  fs.writeFileSync(path.join(convDir, "scratch", "tmp.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const rm = new ResourceManager({
    rootDir,
    brainDirs: [fakeBrain],
    portlessEnabled: false,
    logger: { log() {}, warn() {}, error() {} },
  });

  const chat = {
    id: "chat_noise_e2e",
    defaultCwd: ws,
    updatedAt: 9000,
    members: [
      { id: "m_dev", role: "dev", label: "研发", cwd: ws, conversationId: "conv-noise-1" },
      {
        id: "m_mr",
        role: "mr_review",
        label: "MR评审",
        status: "reviewing",
        mr: { repoId: "99", mrId: "777", repoName: "demo", title: "feat: calm ui", mrUrl: "https://git.example.com/demo/-/merge_requests/777" },
      },
    ],
    timeline: [
      {
        id: "msg_noise",
        ts: 5000,
        sender: { memberId: "m_dev", role: "dev", label: "研发" },
        text: [
          "隔离预览域名：https://ui-194c69.localhost",
          "调试命令：curl -s http://127.0.0.1:18766/api/chats",
          "健康检查：http://localhost:3000/health 和 http://localhost:3000/metrics 和 http://127.0.0.1:18765/",
          "临时探针：GET http://localhost:5173/check",
        ].join("\n"),
        workLog: [
          { kind: "tool", toolName: "write_file", rawPath: designPath, verb: "Wrote" },
          { kind: "tool", toolName: "edit_file", rawPath: agentsPath, verb: "Edited" },
          { kind: "tool", toolName: "edit_file", rawPath: claudePath, verb: "Edited" },
          { kind: "tool", toolName: "edit_file", rawPath: skillPath, verb: "Edited" },
          { kind: "tool", toolName: "edit_file", rawPath: readmePath, verb: "Edited" },
          { kind: "tool", toolName: "write_file", rawPath: scratchDocPath, verb: "Wrote" },
          { kind: "tool", toolName: "write_file", rawPath: devRuntimeDocPath, verb: "Wrote" },
          { kind: "tool", toolName: "write_file", rawPath: nmDocPath, verb: "Wrote" },
          {
            kind: "tool",
            toolName: "run_command",
            rawCommand: `rg -n "vitest" src/`,
            exitCode: 0,
            fullOutput: "http://127.0.0.1:4321/api/debug\n",
          },
          {
            kind: "tool",
            toolName: "run_command",
            rawCommand: `node -e "console.log('http://127.0.0.1:4321')"`,
            exitCode: 0,
            fullOutput: "http://127.0.0.1:4321\n",
          },
          {
            kind: "tool",
            toolName: "run_command",
            rawCommand: "node --check src/resource-manager.mjs",
            exitCode: 0,
            fullOutput: "",
          },
          {
            kind: "tool",
            toolName: "run_command",
            rawCommand: "cd /tmp/demo && node --test test/resource-manager.test.mjs",
            exitCode: 0,
            fullOutput: "ℹ tests 2\nℹ pass 2\nℹ fail 0\nhttp://127.0.0.1:53210/\n",
          },
        ],
        attachments: [],
      },
    ],
    // Pre-existing legacy noisy auto resources + pinned legacy item
    resources: [
      {
        id: "res_old_18765",
        dedupeKey: "browser:url:http://127.0.0.1:18765/",
        kind: "browser",
        subtype: "local_url",
        title: "127.0.0.1:18765/",
        url: "http://127.0.0.1:18765/",
        source: "auto",
        pinned: false,
        manual: false,
      },
      {
        id: "res_old_rg",
        dedupeKey: "test:cmd:oldrg",
        kind: "test",
        title: `rg -n "vitest" src/`,
        command: `rg -n "vitest" src/`,
        source: "auto",
        pinned: false,
        manual: false,
      },
      {
        id: "res_old_taskmd",
        dedupeKey: `doc:path:${path.join(convDir, "task.md")}`,
        kind: "doc",
        subtype: "brain_doc",
        title: "Task Checklist",
        path: path.join(convDir, "task.md"),
        source: "auto",
        pinned: false,
        manual: false,
      },
      {
        id: "res_old_brain_tmp",
        dedupeKey: `doc:path:${path.join(convDir, "tmp", "legacy-draft.md")}`,
        kind: "doc",
        subtype: "brain_doc",
        title: "Legacy Brain Tmp Doc",
        path: path.join(convDir, "tmp", "legacy-draft.md"),
        source: "auto",
        pinned: false,
        manual: false,
      },
      {
        id: "res_old_pinned",
        dedupeKey: "browser:url:http://127.0.0.1:18766/pinned-keep",
        kind: "browser",
        title: "Pinned Legacy Debug",
        url: "http://127.0.0.1:18766/pinned-keep",
        source: "auto",
        pinned: true,
        manual: false,
      },
    ],
  };

  try {
    // Explicit agent & manual resources (must bypass auto noise filter)
    rm.registerExplicitResource(chat, { kind: "doc", title: "显式登记的 README", path: readmePath }, { source: "agent" });
    rm.registerExplicitResource(chat, { kind: "browser", title: "手动调试地址", url: "http://127.0.0.1:18766/custom" }, { source: "manual" });
    await rm.startPreviewServer(chat, { mode: "static", cwd: path.join(ws, "public"), label: "静态预览服" });

    rm.syncChatResources(chat);
    const all = chat.resources;

    // Legacy & newly extracted noise must all be gone
    assert.ok(!all.some((r) => r.id === "res_old_18765"), "Legacy 127.0.0.1:18765 auto resource should be pruned");
    assert.ok(!all.some((r) => r.id === "res_old_rg"), "Legacy rg auto test resource should be pruned");
    assert.ok(!all.some((r) => r.id === "res_old_taskmd"), "Legacy task.md brain resource should be pruned");
    assert.ok(!all.some((r) => r.id === "res_old_brain_tmp"), "Legacy brain_doc under tmp/ should be pruned even with primaryCwd set");
    assert.ok(!all.some((r) => r.path && /(?:AGENTS|CLAUDE|SKILL)\.md$/i.test(r.path)), "AGENTS/CLAUDE/SKILL.md must be filtered");
    assert.ok(!all.some((r) => r.path && /(?:\/scratch\/|\/\.dev-runtime\/|\/node_modules\/)/i.test(r.path)), "scratch/.dev-runtime/node_modules must be filtered");
    assert.ok(!all.some((r) => r.kind === "browser" && r.source === "auto" && !r.pinned && !r.manual && r.url && /(?:18765|18766|\/health|\/metrics|\/api\/|53210|5173)/.test(r.url)), "Noisy auto browser URLs must be filtered");
    assert.ok(!all.some((r) => r.kind === "test" && /rg\b|node\s+-e|node\s+--check/.test(r.command || "")), "Diagnostic commands must not be captured as tests");

    // High-value resources preserved with tier === "primary"
    const designDoc = all.find((r) => r.path === fs.realpathSync(designPath));
    assert.ok(designDoc && designDoc.tier === "primary", "DESIGN.md deliverable must be primary");
    const walkthroughDoc = all.find((r) => r.subtype === "brain_doc" && r.title === "最终验收报告");
    assert.ok(walkthroughDoc && walkthroughDoc.tier === "primary", "walkthrough.md must be primary");
    const proofEv = all.find((r) => r.kind === "evidence" && r.title === "proof.png");
    assert.ok(proofEv && proofEv.tier === "primary", "proof.png must be primary");
    const previewDomainRes = all.find((r) => r.url === "https://ui-194c69.localhost/");
    assert.ok(previewDomainRes && previewDomainRes.subtype === "preview_url" && previewDomainRes.tier === "primary", "*.localhost preview URL must be primary");
    const mrRes = all.find((r) => r.subtype === "mr");
    assert.ok(mrRes && mrRes.tier === "primary", "MR resource must be primary");
    const srvRes = all.find((r) => r.source === "preview_server");
    assert.ok(srvRes && srvRes.tier === "primary", "Active preview server must be primary");
    const explicitReadme = all.find((r) => r.source === "agent" && r.title === "显式登记的 README");
    assert.ok(explicitReadme && explicitReadme.tier === "primary", "Explicit agent register_resource must bypass noise filter");
    const manualUrl = all.find((r) => r.source === "manual" && r.title === "手动调试地址");
    assert.ok(manualUrl && manualUrl.tier === "primary", "Manual resource must bypass noise filter");
    const pinnedOld = all.find((r) => r.id === "res_old_pinned");
    assert.ok(pinnedOld && pinnedOld.tier === "primary", "Pinned legacy resource must never be pruned");

    // Auto real test has clean readable title + secondary tier, and pinning promotes to primary
    const testRes = all.find((r) => r.kind === "test");
    assert.ok(testRes, "Real node --test must be captured");
    assert.equal(testRes.title, "单测 · resource-manager.test.mjs");
    assert.equal(testRes.tier, "secondary");
    assert.equal(classifyResourceTier(testRes), "secondary");
    assert.equal(isNoisyAutoResource(testRes), false);

    rm.updateChatResource(chat, testRes.id, { pinned: true });
    assert.equal(testRes.tier, "primary", "Pinning secondary test must promote tier to primary");
  } finally {
    await rm.stopAllForChat(chat.id);
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Directory resources: registerExplicitResource, legacy syncChatResources normalization, symlink & readFilePreview directory contract", () => {
  const rootDir = makeTempDir("wb-dir-res-");
  const ws = path.join(rootDir, "ws");
  const realDir = path.join(ws, "deliverables");
  const mdLikeDir = path.join(ws, "notes.md");
  const pngLikeDir = path.join(ws, "shots.png");
  const symlinkDir = path.join(ws, "deliverables-link");
  const brokenLink = path.join(ws, "broken-link");
  const regularFile = path.join(ws, "plain.txt");
  fs.mkdirSync(path.join(realDir, "sub"), { recursive: true });
  fs.mkdirSync(mdLikeDir, { recursive: true });
  fs.mkdirSync(pngLikeDir, { recursive: true });
  fs.writeFileSync(path.join(realDir, "index.txt"), "hello", "utf8");
  fs.writeFileSync(path.join(realDir, "sub", "deep.js"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(realDir, ".secret"), "hidden", "utf8");
  fs.writeFileSync(regularFile, "not a directory", "utf8");
  fs.symlinkSync(realDir, symlinkDir);
  fs.symlinkSync(path.join(ws, "missing-target"), brokenLink);

  const rm = new ResourceManager({ rootDir, brainDirs: [], logger: { log() {}, warn() {}, error() {} } });
  const chat = { id: "chat_dir_res", defaultCwd: ws, members: [], timeline: [], resources: [] };

  try {
    // 1. Explicit directory registration (omitted kind, extension-like dir names, doc/evidence, symlink, trailing slash, dir hints)
    const autoDir = rm.registerExplicitResource(chat, { path: `${mdLikeDir}/` });
    assert.equal(autoDir.kind, "artifact");
    assert.equal(autoDir.subtype, "dir");
    assert.equal(autoDir.mimeType, "inode/directory");
    assert.equal(autoDir.rawUrl, "");
    assert.equal(autoDir.url, "");
    assert.equal(autoDir.title, "notes.md");

    const docDir = rm.registerExplicitResource(chat, { kind: "doc", path: symlinkDir }, { source: "manual" });
    assert.equal(docDir.kind, "doc");
    assert.equal(docDir.subtype, "dir");
    assert.equal(docDir.mimeType, "inode/directory");
    assert.equal(docDir.path, fs.realpathSync(realDir));
    assert.equal(docDir.rawUrl, "");
    assert.equal(docDir.url, "");
    assert.equal(docDir.title, "deliverables");

    const evDir = rm.registerExplicitResource(
      chat,
      {
        kind: "evidence",
        path: pngLikeDir,
        url: `/api/chats/${chat.id}/files/raw?path=${encodeURIComponent(pngLikeDir)}`,
        rawUrl: `/api/chats/${chat.id}/files/raw?path=${encodeURIComponent(pngLikeDir)}`,
      },
      { source: "agent" },
    );
    assert.equal(evDir.kind, "evidence");
    assert.equal(evDir.subtype, "dir");
    assert.equal(evDir.mimeType, "inode/directory");
    assert.equal(evDir.rawUrl, "");
    assert.equal(evDir.url, "");

    const dirWithExtUrl = rm.registerExplicitResource(
      chat,
      {
        kind: "artifact",
        path: realDir,
        url: "https://example.com/folder-overview",
        rawUrl: `/api/chats/${chat.id}/files/raw?path=${encodeURIComponent(realDir)}`,
      },
      { source: "agent" },
    );
    assert.equal(dirWithExtUrl.subtype, "dir");
    assert.equal(dirWithExtUrl.rawUrl, "");
    assert.equal(dirWithExtUrl.url, "https://example.com/folder-overview");

    // Root "/" title handled cleanly
    const rootSlashDir = rm.registerExplicitResource(chat, { path: "/" });
    assert.equal(rootSlashDir.subtype, "dir");
    assert.equal(rootSlashDir.title, "/");

    // Explicit dir/folder hint on non-file non-dir path normalizes to artifact/dir; regular file stays file
    const hintDir = rm.registerExplicitResource(chat, { kind: "folder", path: brokenLink });
    assert.equal(hintDir.kind, "artifact");
    assert.equal(hintDir.subtype, "dir");
    assert.equal(hintDir.mimeType, "inode/directory");
    assert.equal(hintDir.rawUrl, "");

    const regularWithHint = rm.registerExplicitResource(chat, { kind: "dir", path: regularFile });
    assert.notEqual(regularWithHint.subtype, "dir");
    assert.ok(regularWithHint.rawUrl.includes("/files/raw?path="));

    // Broken symlink without dir hint must not crash or classify as directory
    const brokenRes = rm.registerExplicitResource(chat, { path: brokenLink });
    assert.notEqual(brokenRes.subtype, "dir");

    // 2. Legacy persisted directory resources are normalized on syncChatResources
    const legacyDocDir = path.join(ws, "legacy-docs");
    const legacyEvDir = path.join(ws, "legacy-media");
    fs.mkdirSync(legacyDocDir, { recursive: true });
    fs.mkdirSync(legacyEvDir, { recursive: true });
    const legacyChat = {
      id: "chat_dir_legacy",
      defaultCwd: ws,
      members: [],
      timeline: [],
      resources: [
        {
          id: "res_legacy_doc_dir",
          dedupeKey: `doc:path:${legacyDocDir}`,
          kind: "doc",
          subtype: "markdown",
          title: "Legacy Docs",
          path: legacyDocDir,
          rawUrl: `/api/chats/chat_dir_legacy/files/raw?path=${encodeURIComponent(legacyDocDir)}`,
          mimeType: "text/markdown; charset=utf-8",
          source: "auto",
          pinned: true,
        },
        {
          id: "res_legacy_ev_dir",
          dedupeKey: `evidence:path:${legacyEvDir}`,
          kind: "evidence",
          subtype: "image",
          title: "Legacy Shots",
          path: legacyEvDir,
          url: `/api/chats/chat_dir_legacy/files/raw?path=${encodeURIComponent(legacyEvDir)}`,
          rawUrl: `/api/chats/chat_dir_legacy/files/raw?path=${encodeURIComponent(legacyEvDir)}`,
          mimeType: "image/png",
          source: "manual",
        },
      ],
    };
    const firstSync = rm.syncChatResources(legacyChat);
    assert.equal(firstSync.changed, true);
    const normDoc = legacyChat.resources.find((r) => r.id === "res_legacy_doc_dir");
    const normEv = legacyChat.resources.find((r) => r.id === "res_legacy_ev_dir");
    assert.equal(normDoc.subtype, "dir");
    assert.equal(normDoc.mimeType, "inode/directory");
    assert.equal(normDoc.rawUrl, "");
    assert.equal(normDoc.pinned, true);
    assert.equal(normDoc.title, "Legacy Docs");
    assert.equal(normEv.subtype, "dir");
    assert.equal(normEv.mimeType, "inode/directory");
    assert.equal(normEv.rawUrl, "");
    assert.equal(normEv.url, "");
    assert.equal(rm.syncChatResources(legacyChat).changed, false);

    // 3. readFilePreview returns structured directory preview payload (with showHidden & counts)
    const dirPreview = rm.readFilePreview(chat, { filePath: symlinkDir });
    assert.equal(dirPreview.kind, "directory");
    assert.equal(dirPreview.name, "deliverables");
    assert.equal(dirPreview.mimeType, "inode/directory");
    assert.equal(dirPreview.rawUrl, "");
    assert.equal(dirPreview.showHidden, false);
    assert.equal(dirPreview.truncated, false);
    assert.equal(dirPreview.totalEntries, 2);
    assert.equal(dirPreview.dirCount, 1);
    assert.equal(dirPreview.fileCount, 1);
    assert.deepEqual(dirPreview.entries.map((e) => e.name), ["sub", "index.txt"]);

    const dirPreviewHidden = rm.readFilePreview(chat, { filePath: symlinkDir, showHidden: true });
    assert.equal(dirPreviewHidden.showHidden, true);
    assert.ok(dirPreviewHidden.entries.some((e) => e.name === ".secret"));
    assert.equal(dirPreviewHidden.totalEntries, 3);

    assert.throws(
      () => rm.readFilePreview(chat, { filePath: path.join(realDir, "missing.txt") }),
      (err) => err instanceof Error && err.statusCode === 404,
    );
    assert.throws(
      () => rm.readFilePreview(chat, { filePath: `${realDir}\0bad` }),
      (err) => err instanceof Error && err.statusCode === 403,
    );

    // 4. listDirectory and searchFiles work on directory resource root with escape guard
    const search = rm.searchFiles(chat, { cwd: symlinkDir, query: "deep" });
    assert.equal(search.files.length, 1);
    assert.equal(search.files[0].relPath, "sub/deep.js");
    assert.throws(
      () => rm.listDirectory(chat, { cwd: symlinkDir, relPath: "../../etc" }),
      (err) => err.statusCode === 403,
    );
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Explicit file-link resources deduplicate with write_file, keep hard-noise guards, and count in primaryTotal", () => {
  const rootDir = makeTempDir("wb-explicit-link-rm-");
  const ws = path.join(rootDir, "ws");
  const scratchDir = path.join(ws, "scratch");
  const nmDir = path.join(ws, "node_modules", "dep");
  fs.mkdirSync(scratchDir, { recursive: true });
  fs.mkdirSync(nmDir, { recursive: true });

  const docPath = path.join(ws, "final-report.md");
  const scratchShot = path.join(scratchDir, "proof_shot.png");
  const nmShot = path.join(nmDir, "ignored.png");
  fs.writeFileSync(docPath, "# Final Deliverable\n", "utf8");
  fs.writeFileSync(scratchShot, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(nmShot, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const rm = new ResourceManager({ rootDir, brainDirs: [], portlessEnabled: false, logger: { log() {}, warn() {}, error() {} } });
  const chat = {
    id: "chat_explicit_link_rm",
    defaultCwd: ws,
    members: [{ id: "m_dev", role: "dev", label: "研发", cwd: ws }],
    timeline: [
      {
        id: "msg_1",
        ts: 1000,
        kind: "member",
        sender: { memberId: "m_dev", role: "dev", label: "研发" },
        text: [
          `[最终交付报告](file://${docPath})`,
          `[实测截图](file://${scratchShot})`,
          `[不应收录](file://${nmShot})`,
        ].join("\n"),
        workLog: [{ kind: "tool", toolName: "write_file", rawPath: docPath, verb: "Wrote" }],
        attachments: [],
      },
    ],
    resources: [],
  };

  try {
    rm.syncChatResources(chat);
    const docs = chat.resources.filter((r) => r.kind === "doc");
    assert.equal(docs.length, 1, "write_file + explicit file link must deduplicate by canonical path");
    assert.equal(docs[0].title, "Final Deliverable");
    assert.equal(docs[0].meta?.explicitFileLink, true);
    assert.equal(docs[0].meta?.linkText, "最终交付报告");

    assert.equal(classifyResourceTier({ kind: "artifact", source: "auto", meta: { explicitFileLink: true } }), "primary");
    assert.equal(isNoisyAutoResource({ kind: "evidence", source: "auto", path: scratchShot, meta: { explicitFileLink: true } }, { primaryCwd: ws }), false);
    assert.equal(isNoisyAutoResource({ kind: "evidence", source: "auto", path: nmShot, meta: { explicitFileLink: true } }, { primaryCwd: ws }), true);

    const summary = rm.computeResourceSummary(chat);
    assert.equal(summary.total, 2);
    assert.equal(summary.primaryTotal, 2);
    assert.equal(summary.docs, 1);
    assert.equal(summary.evidence, 1);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Explicit file-link re-reference by moderator preserves original creator attribution and backfills empty legacy creator", () => {
  const rootDir = makeTempDir("wb-explicit-creator-");
  const ws = path.join(rootDir, "ws");
  const assetsDir = path.join(ws, "public-mvp", "assets");
  fs.mkdirSync(assetsDir, { recursive: true });
  const sheetPng = path.join(ws, "qa_contact_sheet.png");
  const manifestJson = path.join(assetsDir, "assets-manifest.json");
  const legacyDoc = path.join(ws, "legacy-summary.md");
  fs.writeFileSync(sheetPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(manifestJson, "{}", "utf8");
  fs.writeFileSync(legacyDoc, "# Legacy Summary\n", "utf8");

  const rm = new ResourceManager({ rootDir, brainDirs: [], portlessEnabled: false, logger: { log() {}, warn() {}, error() {} } });
  const chat = {
    id: "chat_creator_preserve",
    defaultCwd: ws,
    members: [
      { id: "m_dev_core", role: "dev", label: "dev-core", cwd: ws },
      { id: "m_mod", role: "moderator", label: "主管理", cwd: ws },
    ],
    timeline: [
      {
        id: "msg_dev",
        ts: 1000,
        kind: "member",
        sender: { memberId: "m_dev_core", role: "dev", label: "dev-core" },
        text: `已产出 [拼接截图](file://${sheetPng})、[清单](file://${manifestJson}) 与 [资产目录](file://${assetsDir})。`,
        workLog: [],
        attachments: [],
      },
      {
        id: "msg_mod",
        ts: 2000,
        kind: "member",
        sender: { memberId: "m_mod", role: "moderator", label: "主管理" },
        text: `汇总：[截图](file://${sheetPng})、[清单](file://${manifestJson})、[资产目录](file://${assetsDir})、[旧报告](file://${legacyDoc})。`,
        workLog: [],
        attachments: [],
      },
    ],
    resources: [
      {
        id: "res_legacy_no_creator",
        dedupeKey: `doc:path:${fs.realpathSync(legacyDoc)}`,
        kind: "doc",
        subtype: "markdown",
        title: "Legacy Summary",
        path: fs.realpathSync(legacyDoc),
        source: "auto",
        memberId: "",
        memberLabel: "",
        summary: "",
        meta: { explicitFileLink: true },
      },
    ],
  };

  try {
    rm.syncChatResources(chat);
    const byPath = new Map();
    for (const r of chat.resources) { if (r.path) byPath.set(r.path, r); if (r.meta?.originalPath) byPath.set(r.meta.originalPath, r); }

    for (const p of [sheetPng, manifestJson, assetsDir]) {
      const rec = byPath.get(fs.realpathSync(p));
      assert.ok(rec, `Missing resource for ${p}`);
      assert.equal(rec.memberId, "m_dev_core", `memberId overwritten for ${p}`);
      assert.equal(rec.memberLabel, "dev-core", `memberLabel overwritten for ${p}`);
      assert.match(rec.summary, /dev-core/, `summary overwritten for ${p}`);
    }

    const backfilled = byPath.get(fs.realpathSync(legacyDoc));
    assert.ok(backfilled);
    assert.equal(backfilled.memberId, "m_mod");
    assert.equal(backfilled.memberLabel, "主管理");
    assert.match(backfilled.summary, /主管理/);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
