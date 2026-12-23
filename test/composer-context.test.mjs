import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildComposerCatalog,
  compileComposerContextBlock,
  estimatePromptTokens,
  resolveDynamicContext,
} from "../src/composer-context.mjs";

function makeTempDir(prefix = "workbench-composer-ctx-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSkill(baseDir, folderName, { name, description, body = "Instructions." }) {
  const dir = path.join(baseDir, folderName);
  fs.mkdirSync(dir, { recursive: true });
  const content = `---\nname: ${name}\ndescription: "${description}"\n---\n\n# ${name}\n\n${body}\n`;
  const filePath = path.join(dir, "SKILL.md");
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

test("buildComposerCatalog merges SKILL.md roots, lets project override global, and supports fuzzy filtering", () => {
  const dir = makeTempDir();
  const homeDir = path.join(dir, "home");
  const cwd = path.join(dir, "project");

  try {
    writeSkill(path.join(homeDir, ".gemini", "antigravity-cli", "builtin", "skills"), "builtin-helper", {
      name: "builtin-helper",
      description: "Builtin AGY workflow helper",
    });
    writeSkill(path.join(homeDir, ".gemini", "config", "plugins", "demo-plugin", "skills"), "plugin-tool", {
      name: "plugin-tool",
      description: "Plugin provided audit tool",
    });
    writeSkill(path.join(homeDir, ".codex", "skills"), "shared-skill", {
      name: "shared-skill",
      description: "Global codex version",
    });
    writeSkill(path.join(homeDir, ".agents", "skills"), "agents-only", {
      name: "agents-only",
      description: "Agents global skill",
    });
    writeSkill(path.join(homeDir, ".claude", "skills"), "claude-only", {
      name: "claude-only",
      description: "Claude global skill",
    });
    const projectSharedPath = writeSkill(path.join(cwd, ".claude", "skills"), "shared-skill", {
      name: "shared-skill",
      description: "Project override version",
    });

    const extensionsManager = {
      listAll({ cwd: scannedCwd }) {
        assert.equal(scannedCwd, cwd);
        return {
          skills: [
            { id: "ext-s1", name: "ext-skill", description: "From extensionsManager", source: "ext", scope: "global", path: "/tmp/ext/SKILL.md" },
            { id: "ext-shared", name: "shared-skill", description: "Global ext version", source: "ext", scope: "global", path: "/tmp/shared/SKILL.md" },
          ],
          mcpServers: [
            { id: "m1", name: "github-mcp", transport: "stdio", enabled: true, source: "mcp_config", healthMessage: "配置正常" },
          ],
          rules: [
            { id: "r1", name: "AGENTS.md", description: "Repo coding guidelines", source: "project-agents", scope: "project", path: path.join(cwd, "AGENTS.md") },
          ],
        };
      },
      listTemplates() {
        return [
          { id: "t1", cmd: "/review-pr", title: "Review PR", desc: "Check diff and tests", prompt: "Please review this PR.", scope: "global" },
        ];
      },
    };

    const catalog = buildComposerCatalog({ extensionsManager, cwd, homeDir });
    assert.equal(catalog.ok, true);
    assert.equal(catalog.counts.skills, 6);
    assert.equal(catalog.counts.mcpServers, 1);
    assert.equal(catalog.counts.rules, 1);
    assert.equal(catalog.counts.templates, 1);

    const shared = catalog.skills.find((s) => s.name === "shared-skill");
    assert.equal(shared.scope, "project");
    assert.equal(shared.path, projectSharedPath);
    assert.equal(shared.description, "Project override version");
    assert.equal(shared.command, "/shared-skill");
    assert.equal(shared.mention, "@skill:shared-skill");

    assert.ok(catalog.skills.some((s) => s.name === "builtin-helper" && s.source === "agy-builtin"));
    assert.ok(catalog.skills.some((s) => s.name === "plugin-tool" && s.source === "plugin:demo-plugin"));
    assert.ok(catalog.skills.some((s) => s.name === "agents-only"));
    assert.ok(catalog.skills.some((s) => s.name === "claude-only"));
    assert.ok(catalog.skills.some((s) => s.name === "ext-skill"));
    assert.equal(catalog.mcpServers[0].mention, "@mcp:github-mcp");
    assert.equal(catalog.rules[0].mention, "@rule:AGENTS.md");
    assert.equal(catalog.templates[0].command, "/review-pr");

    // Fuzzy query & kind filter
    const filtered = buildComposerCatalog({ extensionsManager, cwd, homeDir, query: "plgtool", kind: "skill", limit: 5 });
    assert.equal(filtered.counts.skills, 1);
    assert.equal(filtered.skills[0].name, "plugin-tool");
    assert.equal(filtered.counts.mcpServers, 0);
    assert.equal(filtered.counts.templates, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveDynamicContext supports git diff/staged/branch, terminal, browser, and guarded file_range", () => {
  const dir = makeTempDir();
  const repo = path.join(dir, "repo");
  const outsideFile = path.join(dir, "outside-secret.txt");

  try {
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE", "utf8");

    const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.com");

    const srcFile = path.join(repo, "app.js");
    fs.writeFileSync(srcFile, "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n", "utf8");
    git("add", "app.js");
    git("commit", "-m", "initial commit");

    // Stage one edit and leave another unstaged
    fs.writeFileSync(srcFile, "const a = 10;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n", "utf8");
    git("add", "app.js");
    fs.writeFileSync(srcFile, "const a = 10;\nconst b = 20;\nconst c = 3;\nconst d = 4;\n", "utf8");

    // Symlink escape and sensitive .env file
    const escapeLink = path.join(repo, "escape.txt");
    fs.symlinkSync(outsideFile, escapeLink);
    fs.writeFileSync(path.join(repo, ".env"), "API_KEY=demo", "utf8");
    fs.writeFileSync(path.join(repo, ".env.example"), "API_KEY=", "utf8");

    const diffRes = resolveDynamicContext({ kind: "diff", cwd: repo });
    assert.equal(diffRes.ok, true);
    assert.equal(diffRes.item.kind, "diff");
    assert.match(diffRes.item.content, /const b = 20/);

    const stagedRes = resolveDynamicContext({ kind: "staged", cwd: repo });
    assert.match(stagedRes.item.content, /const a = 10/);

    const branchRes = resolveDynamicContext({ kind: "branch", cwd: repo });
    assert.match(branchRes.item.content, /Branch: main/);
    assert.match(branchRes.item.content, /initial commit/);

    // Terminal output strips ANSI sequences
    const terminalManager = {
      listTerminals: (chatId) => (chatId === "c1" ? [{ termId: "t1", title: "dev", lastActivityAt: 100 }] : []),
      getBuffer: () => ({ termId: "t1", title: "dev", status: "running", buffer: "\u001b[32mPASS\u001b[0m line1\r\nline2\r\nline3" }),
    };
    const termRes = resolveDynamicContext({ kind: "terminal", chatId: "c1", params: { lines: 10 }, terminalManager });
    assert.equal(termRes.ok, true);
    assert.ok(!termRes.item.content.includes("\u001b["));
    assert.match(termRes.item.content, /PASS line1/);

    // Browser context includes URL, title, console error, and failed network request
    const browserBridge = {
      getConsoleLogs: () => ({
        navState: { url: "https://preview.example/app", title: "Preview App" },
        entries: [{ text: "TypeError: boom" }],
      }),
      getNetworkLogs: () => ({
        navState: { url: "https://preview.example/app", title: "Preview App" },
        entries: [{ method: "POST", url: "/api/save", status: 500, statusText: "Server Error" }],
      }),
    };
    const browserRes = resolveDynamicContext({ kind: "browser", chatId: "c1", browserBridge });
    assert.match(browserRes.item.content, /Preview App/);
    assert.match(browserRes.item.content, /TypeError: boom/);
    assert.match(browserRes.item.content, /500.*POST.*\/api\/save/);

    // file_range happy path & .env.example allowed
    const rangeRes = resolveDynamicContext({ kind: "file_range", cwd: repo, params: { path: "app.js", startLine: 2, endLine: 3 } });
    assert.equal(rangeRes.item.path, "app.js");
    assert.match(rangeRes.item.content, /^2: const b = 20;\n3: const c = 3;$/);

    const exampleRes = resolveDynamicContext({ kind: "file_range", cwd: repo, params: { path: ".env.example" } });
    assert.equal(exampleRes.ok, true);

    // Guardrails: traversal, symlink escape, and sensitive .env must be rejected (403)
    assert.throws(() => resolveDynamicContext({ kind: "file_range", cwd: repo, params: { path: "../outside-secret.txt" } }), (err) => err.statusCode === 403);
    assert.throws(() => resolveDynamicContext({ kind: "file_range", cwd: repo, params: { path: "escape.txt" } }), (err) => err.statusCode === 403);
    assert.throws(() => resolveDynamicContext({ kind: "file_range", cwd: repo, params: { path: ".env" } }), (err) => err.statusCode === 403);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("compileComposerContextBlock and estimatePromptTokens compile skill directives and mixed CJK/ASCII tokens", () => {
  const empty = compileComposerContextBlock("hello world", []);
  assert.equal(empty.text, "hello world");
  assert.equal(empty.invokedSkills.length, 0);
  assert.equal(empty.attachedContexts.length, 0);

  const compiled = compileComposerContextBlock("帮我检查这次改动", [
    { kind: "skill", name: "simplify-codebase", path: "/skills/simplify-codebase/SKILL.md", description: "Audit complexity", scope: "global", source: "codex" },
    { kind: "mcp", name: "github-mcp", transport: "stdio", description: "GitHub API" },
    { kind: "rule", name: "AGENTS.md", path: "/repo/AGENTS.md", description: "Repo rules" },
    { kind: "diff", label: "Git Diff", summary: "1 file changed", content: "+ const x = 1;", truncated: true },
  ]);

  assert.equal(compiled.invokedSkills.length, 1);
  assert.equal(compiled.invokedSkills[0].name, "simplify-codebase");
  assert.equal(compiled.attachedContexts.length, 3);
  assert.match(compiled.text, /指定调用 Skill/);
  assert.match(compiled.text, /\/skills\/simplify-codebase\/SKILL\.md/);
  assert.match(compiled.text, /github-mcp/);
  assert.match(compiled.text, /AGENTS\.md/);
  assert.match(compiled.text, /已按长度上限截断/);
  assert.match(compiled.text, /帮我检查这次改动$/);
  assert.ok(compiled.estimatedTokens > estimatePromptTokens("帮我检查这次改动"));

  // CJK should count higher per char than ASCII
  const asciiTok = estimatePromptTokens("abcdefgh");
  const cjkTok = estimatePromptTokens("你好世界测试文本");
  assert.ok(cjkTok > asciiTok);
});
